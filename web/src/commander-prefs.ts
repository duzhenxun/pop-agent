/**
 * 「指挥模式（纯粹总指挥）」与「按项目启停子代理岗位」的前端状态与操作入口。
 *
 * 事实源全部在服务端快照 `snapshot.settings`（经 `setSettings` 落盘并广播）：
 *   - 会话级指挥模式：`snapshot.settings.sessionPrefs.commander`（会话 id 数组）
 *   - 项目级禁用岗位：`snapshot.settings.projectPrefs.disabledSubagents`（workspace → profileId[]）
 *
 * 唯一例外是「还没发出第一条消息的新会话空白页」：此时服务端尚未生成会话 id，
 * 先暂存在模块级 `newChatCommander` 中；发出第一条消息调 `new_chat` 时随请求带上 `commander: true`，
 * 服务端建出会话那一下直接写入 `sessionPrefs.commander`，首轮即处于纯粹总指挥模式。
 */
import { useSyncExternalStore } from "react";
import { getAppState, useAppSelector } from "./store.ts";
import type { ProjectPrefs, SessionPrefs, Snapshot } from "./types.ts";
import { setSettings } from "./ws.ts";

let newChatCommander = false;
const commanderListeners = new Set<() => void>();

function notifyNewChatCommander(): void {
	for (const fn of commanderListeners) fn();
}

export function getNewChatCommander(): boolean {
	return newChatCommander;
}

export function setNewChatCommander(next: boolean): void {
	if (newChatCommander === next) return;
	newChatCommander = next;
	notifyNewChatCommander();
}

/** 供 `ws.ts` 的 `newChat()` 在真正发建会话请求时消费一次并复位 */
export function consumeNewChatCommander(): boolean {
	const val = newChatCommander;
	if (val) {
		newChatCommander = false;
		notifyNewChatCommander();
	}
	return val;
}

function subscribeNewChatCommander(listener: () => void): () => void {
	commanderListeners.add(listener);
	return () => commanderListeners.delete(listener);
}

/** 解析当前视图所属的工作区绝对路径（去末尾斜杠，与服务端 canonical key 对齐） */
export function normalizeWorkspaceKey(ws: string | null | undefined): string {
	if (!ws) return "";
	const trimmed = ws.trim();
	if (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith("\\"))) {
		return trimmed.slice(0, -1);
	}
	return trimmed;
}

export function resolveCurrentWorkspace(
	snapshot: Snapshot | null,
	newSessionWorkspace?: string | null,
): string {
	if (newSessionWorkspace) return normalizeWorkspaceKey(newSessionWorkspace);
	if (!snapshot) return "";
	const activeId = snapshot.active.conversationId;
	const own = activeId ? snapshot.conversations.find((c) => c.id === activeId) : undefined;
	return normalizeWorkspaceKey(own?.workspace || snapshot.files?.root || "");
}

/** 读取指定项目下被禁用的子代理岗位 id 集合 */
export function disabledSubagentsOf(
	snapshot: Snapshot | null,
	workspace: string,
): Set<string> {
	const map = snapshot?.settings.projectPrefs.disabledSubagents;
	if (!map || !workspace) return new Set();
	const key = normalizeWorkspaceKey(workspace);
	const direct = map[key];
	if (direct) return new Set(direct);
	// 兼容服务端 realpath 软链差异（如 macOS /tmp vs /private/tmp）：末尾路径匹配兜底
	for (const [k, list] of Object.entries(map)) {
		if (normalizeWorkspaceKey(k) === key) return new Set(list);
	}
	return new Set();
}

/** 订阅当前会话（或新会话空白页）是否开启了「指挥模式」 */
export function useCommanderMode(
	conversationId: string | null,
	isNewSession: boolean,
): boolean {
	const snapshot = useAppSelector((s) => s.snapshot);
	const pendingNew = useSyncExternalStore(
		subscribeNewChatCommander,
		getNewChatCommander,
		getNewChatCommander,
	);
	if (isNewSession || !conversationId) return pendingNew;
	return Boolean(snapshot?.settings.sessionPrefs.commander?.includes(conversationId));
}

/** 一键开/关当前会话（或待建新会话）的指挥模式；从关闭切为开启时，若右侧分栏未开则自动展开指挥室 */
export function toggleCommanderMode(
	conversationId: string | null,
	isNewSession: boolean,
): void {
	if (isNewSession || !conversationId) {
		const nextOn = !newChatCommander;
		setNewChatCommander(nextOn);
		if (nextOn) requestOpenCommandRoom({ onlyIfClosed: true });
		return;
	}
	const snap = getAppState().snapshot;
	const cur: SessionPrefs = snap?.settings.sessionPrefs ?? {
		pinned: [],
		archived: [],
		order: [],
	};
	const list = cur.commander ?? [];
	const enabled = list.includes(conversationId);
	const nextCommander = enabled
		? list.filter((id) => id !== conversationId)
		: [...list, conversationId];
	setSettings({
		sessionPrefs: {
			...cur,
			commander: nextCommander,
		},
	});
	if (!enabled) requestOpenCommandRoom({ onlyIfClosed: true });
}

/** 按当前项目目录一键启用 / 休眠某个子代理岗位（如纯后端项目休眠 `ui`） */
export function toggleProjectSubagent(workspace: string, profileId: string): void {
	const key = normalizeWorkspaceKey(workspace);
	if (!key || !profileId) return;
	const snap = getAppState().snapshot;
	const cur: ProjectPrefs = snap?.settings.projectPrefs ?? {
		order: [],
		pinned: [],
		aliases: {},
		hidden: [],
	};
	const prevMap = cur.disabledSubagents ?? {};
	// 找已有键（避免同一路径写两份）
	const targetKey =
		Object.keys(prevMap).find((k) => normalizeWorkspaceKey(k) === key) ?? key;
	const list = prevMap[targetKey] ?? [];
	const isDisabled = list.includes(profileId);
	const nextList = isDisabled
		? list.filter((id) => id !== profileId)
		: [...list, profileId];
	const nextMap = { ...prevMap };
	if (nextList.length > 0) nextMap[targetKey] = nextList;
	else delete nextMap[targetKey];
	setSettings({
		projectPrefs: {
			...cur,
			disabledSubagents: nextMap,
		},
	});
}

/* ---- 打开右侧分栏「指挥室」大屏的轻量事件总线 ---- */

const OPEN_COMMAND_ROOM_EVENT = "pop-agent:open-command-room";

export type OpenCommandRoomDetail = {
	focusBotId?: string;
	/** true = 仅当右侧分栏当前未展开时才自动拉开（避免打断正在查看的文件或画布，手机窄屏也不遮挡输入框） */
	onlyIfClosed?: boolean;
};

export function requestOpenCommandRoom(
	input?: string | OpenCommandRoomDetail,
): void {
	const detail: OpenCommandRoomDetail =
		typeof input === "string" ? { focusBotId: input } : (input ?? {});
	window.dispatchEvent(
		new CustomEvent<OpenCommandRoomDetail>(OPEN_COMMAND_ROOM_EVENT, { detail }),
	);
}

export function onOpenCommandRoom(
	handler: (detail: OpenCommandRoomDetail) => void,
): () => void {
	const listener = (event: Event) => {
		const detail = (event as CustomEvent<OpenCommandRoomDetail>).detail ?? {};
		handler(detail);
	};
	window.addEventListener(OPEN_COMMAND_ROOM_EVENT, listener);
	return () => window.removeEventListener(OPEN_COMMAND_ROOM_EVENT, listener);
}
