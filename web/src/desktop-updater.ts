/**
 * Tauri v2 桌面端后台静默更新桥接与更新日志解析（纯逻辑可单测）。
 *
 * 仅在 Tauri 桌面壳内生效（通过 `window.__TAURI_INTERNALS__.invoke` 调用 Rust 命令，
 * 不引入额外前端 SDK 依赖）；浏览器/CLI 访问时自动静默返回 null。
 */
import { useEffect, useState } from "react";
import type { Language } from "./language.ts";
import { formatCombo, isMacPlatform, parseCombo, type ShortcutMap } from "./shortcuts.ts";

export type DesktopUpdateState =
	| "idle"
	| "checking"
	| "downloading"
	| "ready"
	| "installing"
	| "up_to_date"
	| "error";

export type DesktopUpdateInfo = {
	state: DesktopUpdateState;
	currentVersion: string;
	version: string | null;
	pubDate: string | null;
	notes: string | null;
	releaseUrl: string | null;
	downloadedBytes: number;
	totalBytes: number | null;
	error: string | null;
};

type TauriInternals = {
	invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
};

const UPDATE_EVENT = "popagent:desktop-update";
export const DESKTOP_ZOOM_EVENT = "popagent:desktop-zoom";
export const DESKTOP_MENU_EVENT = "popagent:desktop-menu";

export type DesktopZoomAction = "in" | "out" | "reset";
export type DesktopUpgradeMode = "tauri" | "desktop-browser" | "terminal";

export const DESKTOP_MENU_PANELS = [
	"models",
	"skills",
	"prompts",
	"push",
	"plugins",
	"mcp",
	"voice",
	"agents",
	"cron",
	"computer",
	"uploads",
	"shares",
	"remote",
	"bug",
	"settings",
] as const;

export type DesktopMenuPanel = (typeof DESKTOP_MENU_PANELS)[number];

export const DESKTOP_MENU_SHORTCUTS = [
	"newChat",
	"newProject",
	"tempChat",
	"settings",
	"toggleRight",
	"projects",
	"toggleLeft",
	"files",
	"canvas",
	"terminal",
	"contentSearch",
	"commandPalette",
	"toggleMic",
	"pauseSpeech",
	"stopSpeech",
	"cheatSheet",
	"stopTurn",
] as const;

export type DesktopMenuShortcutId = (typeof DESKTOP_MENU_SHORTCUTS)[number];

export const DESKTOP_SETTINGS_TABS = [
	"agents",
	"ui",
	"general",
	"appearance",
	"theme",
	"language",
	"shortcuts",
] as const;

export type DesktopSettingsTab = (typeof DESKTOP_SETTINGS_TABS)[number];

export type DesktopMenuAction =
	| { kind: "panel"; panel: DesktopMenuPanel }
	| { kind: "shortcut"; id: DesktopMenuShortcutId }
	| { kind: "settings"; tab: DesktopSettingsTab };

const DESKTOP_MENU_PANEL_SET = new Set<string>(DESKTOP_MENU_PANELS);
const DESKTOP_MENU_SHORTCUT_SET = new Set<string>(DESKTOP_MENU_SHORTCUTS);
const DESKTOP_SETTINGS_TAB_SET = new Set<string>(DESKTOP_SETTINGS_TABS);

/** 解析 Rust 顶栏菜单发来的 `popagent:desktop-menu` 事件负载 */
export function parseDesktopMenuAction(detail: unknown): DesktopMenuAction | null {
	if (!detail || typeof detail !== "object") return null;
	const raw = (detail as { action?: unknown }).action;
	if (typeof raw !== "string") return null;
	if (raw.startsWith("settings:")) {
		const tab = raw.slice("settings:".length);
		return DESKTOP_SETTINGS_TAB_SET.has(tab) ? { kind: "settings", tab: tab as DesktopSettingsTab } : null;
	}
	if (raw.startsWith("panel:")) {
		const panel = raw.slice("panel:".length);
		return DESKTOP_MENU_PANEL_SET.has(panel) ? { kind: "panel", panel: panel as DesktopMenuPanel } : null;
	}
	if (raw.startsWith("shortcut:")) {
		const id = raw.slice("shortcut:".length);
		return DESKTOP_MENU_SHORTCUT_SET.has(id) ? { kind: "shortcut", id: id as DesktopMenuShortcutId } : null;
	}
	return null;
}

/**
 * 决定新会话「↑ 有新版 · 点此升级」的升级通道：
 * - Tauri 桌面壳内：始终走桌面原生更新器（绝不开终端跑 npm）；
 * - 外部浏览器连桌面 App 后端：引导回桌面 App 或发布页（同样不开终端跑 npm）；
 * - CLI / 独立网页版：在底部终端执行 npm 升级命令。
 */
export function resolveUpgradeMode(env: { tauriAvailable: boolean; serverDesktop: boolean }): DesktopUpgradeMode {
	if (env.tauriAvailable) return "tauri";
	if (env.serverDesktop) return "desktop-browser";
	return "terminal";
}

function tauriInvoke(): TauriInternals["invoke"] | null {
	if (typeof window === "undefined") return null;
	const internals = (window as Window & { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
	return typeof internals?.invoke === "function" ? internals.invoke : null;
}

export function isTauriUpdaterAvailable(): boolean {
	return tauriInvoke() !== null;
}

/** 桌面 App 整页等比缩放（对应浏览器 Cmd/Ctrl + +/-/0，持久化保存） */
export async function desktopZoom(action: DesktopZoomAction): Promise<number | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	try {
		const scale = await invoke<number>("desktop_zoom", { action });
		return typeof scale === "number" && Number.isFinite(scale) ? scale : null;
	} catch {
		return null;
	}
}

/** 桌面 App 内单击打开外部网页/邮箱链接（直接交由系统默认浏览器新标签页打开，避免 WKWebView 吞掉 target="_blank"） */
export async function desktopOpenUrl(url: string): Promise<boolean> {
	const invoke = tauriInvoke();
	if (!invoke) return false;
	try {
		await invoke("desktop_open_url", { url });
		return true;
	} catch {
		return false;
	}
}

export type DesktopMenuShortcutBinding = {
	accelerator: string | null;
	labelSuffix: string | null;
};

/**
 * 将 `shortcuts.ts` 的规范组合键（如 `Mod+K`、`Ctrl+Backquote`、`Alt+L`）
 * 转成 Tauri v2 (`muda`) 原生菜单 accelerator 字符串。
 * 单修饰键（如 `RightMod`）或区分左右修饰键的绑定返回 null，避免系统菜单抢键或丢左右侧语义。
 */
export function comboToTauriAccelerator(combo: string | null | undefined): string | null {
	const parsed = parseCombo(combo);
	if (!parsed) return null;
	if (parsed.key === "" || parsed.modRight || parsed.altRight) return null;
	const parts: string[] = [];
	if (parsed.mod) parts.push("CmdOrCtrl");
	if (parsed.ctrl) parts.push("Control");
	if (parsed.shift) parts.push("Shift");
	if (parsed.alt) parts.push("Alt");
	parts.push(parsed.key);
	return parts.join("+");
}

/**
 * 为桌面顶栏菜单构造所有可同步动作的快捷键展示数据：
 * - `paused = true`（正在录制新快捷键时）：临时清掉原生 accelerator，避免按旧键被系统菜单截胡；
 * - `toggleMic`（支持长按说话）以及单修饰键/右修饰键：改用菜单文案后缀（如 `（右 ⌘）`），保留 WebView 原始 keydown/keyup。
 */
export function buildDesktopMenuShortcutBindings(
	map: Partial<ShortcutMap>,
	options: { mac?: boolean; paused?: boolean } = {},
): Record<string, DesktopMenuShortcutBinding> {
	const mac = options.mac ?? isMacPlatform();
	const paused = options.paused === true;
	const out: Record<string, DesktopMenuShortcutBinding> = {};
	for (const id of DESKTOP_MENU_SHORTCUTS) {
		const combo = map[id] ?? null;
		if (!combo) {
			out[id] = { accelerator: null, labelSuffix: null };
			continue;
		}
		const accel = id === "toggleMic" ? null : comboToTauriAccelerator(combo);
		if (accel) {
			out[id] = { accelerator: paused ? null : accel, labelSuffix: null };
		} else {
			out[id] = { accelerator: null, labelSuffix: formatCombo(combo, mac) };
		}
	}
	return out;
}

let lastSyncedShortcuts: ShortcutMap | null = null;
let shortcutPauseCount = 0;

async function pushDesktopMenuShortcuts(): Promise<void> {
	const invoke = tauriInvoke();
	if (!invoke || !lastSyncedShortcuts) return;
	const bindings = buildDesktopMenuShortcutBindings(lastSyncedShortcuts, {
		paused: shortcutPauseCount > 0,
	});
	try {
		await invoke("desktop_sync_menu_shortcuts", { bindings });
	} catch {
		// 旧版壳没有该命令时静默忽略
	}
}

/** 将当前快捷键配置同步到 Tauri 原生顶栏菜单（修改/清空/恢复默认时即时更新） */
export async function syncDesktopMenuShortcuts(map: ShortcutMap): Promise<void> {
	lastSyncedShortcuts = map;
	await pushDesktopMenuShortcuts();
}

/** 录制新快捷键期间临时暂停原生菜单 accelerator，退出录制后自动恢复 */
export function setDesktopMenuShortcutsPaused(paused: boolean): void {
	shortcutPauseCount = paused ? shortcutPauseCount + 1 : Math.max(0, shortcutPauseCount - 1);
	void pushDesktopMenuShortcuts();
}

export interface WindowTitleInput {
	/** 当前窗口所用 Agent 显示名（如 Antigravity / Claude Code / Codex / Pi） */
	agent?: string | null;
	/** 当前会话标题（新会话屏为「新对话」） */
	title?: string | null;
	/** 当前项目目录名 */
	project?: string | null;
	/** 兜底品牌名（尚未拿到引擎快照时使用） */
	brandName?: string | null;
	/** 无会话标题时的兜底文案（如「新会话」） */
	newSessionLabel?: string;
	/** 当前窗口是否有正在运行的对话轮次 */
	running?: boolean;
}

const DESKTOP_TITLE_SEGMENT_MAX = 32;

function cleanTitlePart(raw: string | null | undefined): string {
	return (raw ?? "").replace(/\s+/g, " ").trim();
}

function truncateTitlePart(text: string, maxChars: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

/**
 * 桌面端原生窗口标题（macOS Dock 右键菜单 / 窗口菜单 / Mission Control / Windows 任务栏）：
 * **当前 Agent 放最前面**（如 `Antigravity · 会话名 · 项目名`），多窗口并开时一眼看清每个窗口是哪个 Agent，
 * 会话名过长时温和截断，避免把 Agent 名或项目名挤掉。
 */
export function formatDesktopWindowTitle(input: WindowTitleInput): string {
	const agent = cleanTitlePart(input.agent);
	const rawTitle = cleanTitlePart(input.title);
	const title = rawTitle ? truncateTitlePart(rawTitle, DESKTOP_TITLE_SEGMENT_MAX) : "";
	const project = cleanTitlePart(input.project);
	const brand = cleanTitlePart(input.brandName) || "PopAgent";
	const newSession = cleanTitlePart(input.newSessionLabel) || "新会话";

	let base: string;
	if (agent) {
		const parts: string[] = [agent];
		if (title && title !== agent) parts.push(title);
		if (project && project !== title && project !== agent) parts.push(project);
		if (parts.length === 1) parts.push(newSession);
		base = parts.join(" · ");
	} else if (title) {
		base = project ? `${title} · ${project}` : `${title} · ${brand}`;
	} else {
		base = brand;
	}
	return input.running ? `● ${base}` : base;
}

/**
 * 浏览器标签页标题：保留「对话名在前」避免窄标签截断，同时补充当前 Agent 名。
 */
export function formatBrowserDocumentTitle(input: Omit<WindowTitleInput, "running">): string {
	const agent = cleanTitlePart(input.agent);
	const title = cleanTitlePart(input.title);
	const project = cleanTitlePart(input.project);
	const brand = cleanTitlePart(input.brandName) || "PopAgent";
	const newSession = cleanTitlePart(input.newSessionLabel) || "新会话";

	if (title) {
		const parts: string[] = [title];
		if (agent && agent !== title) parts.push(agent);
		if (project && project !== title && project !== agent) parts.push(project);
		if (parts.length === 1) parts.push(brand);
		return parts.join(" · ");
	}
	if (agent) {
		return project && project !== agent ? `${agent} · ${project}` : `${newSession} · ${agent}`;
	}
	return `${newSession} · ${brand}`;
}

let lastSyncedWindowTitle: string | null = null;

/** 重置原生窗口标题去重缓存（供单测隔离使用） */
export function resetDesktopWindowTitleCache(): void {
	lastSyncedWindowTitle = null;
}

/** 同步当前 Tauri 原生窗口标题（用于 macOS Dock 右键菜单与多窗口切换识别） */
export async function syncDesktopWindowTitle(title: string): Promise<boolean> {
	const invoke = tauriInvoke();
	if (!invoke) return false;
	const next = cleanTitlePart(title);
	if (!next || next === lastSyncedWindowTitle) return false;
	try {
		await invoke("desktop_set_window_title", { title: next });
		lastSyncedWindowTitle = next;
		return true;
	} catch {
		// 旧版桌面壳尚未暴露该命令时静默忽略
		return false;
	}
}

export async function fetchDesktopUpdateStatus(): Promise<DesktopUpdateInfo | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	try {
		return await invoke<DesktopUpdateInfo>("desktop_update_status");
	} catch {
		return null;
	}
}

export async function triggerDesktopCheckUpdate(): Promise<DesktopUpdateInfo | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	return invoke<DesktopUpdateInfo>("desktop_check_update");
}

export async function installDesktopUpdateAndRestart(): Promise<void> {
	const invoke = tauriInvoke();
	if (!invoke) throw new Error("当前不在桌面 App 环境中");
	await invoke("desktop_install_and_restart");
}

export type DesktopUpgradeTriggerResult =
	| { mode: "unavailable" }
	| { mode: "dialog" }
	| { mode: "restarting"; info: DesktopUpdateInfo }
	| { mode: "checked"; info: DesktopUpdateInfo | null };

/**
 * 触发与桌面 App 菜单栏「检查更新…」一致的原生更新弹窗。
 * 若运行在尚未暴露 `desktop_show_upgrade_dialog` 的旧版桌面壳内，
 * 自动降级调用已有的 `desktop_update_status` / `desktop_check_update` / `desktop_install_and_restart`（仍绝不开终端）。
 */
export async function openDesktopUpgradeDialog(): Promise<DesktopUpgradeTriggerResult> {
	const invoke = tauriInvoke();
	if (!invoke) return { mode: "unavailable" };
	try {
		await invoke("desktop_show_upgrade_dialog");
		return { mode: "dialog" };
	} catch {
		const status = await fetchDesktopUpdateStatus();
		if (status?.state === "ready") {
			await installDesktopUpdateAndRestart();
			return { mode: "restarting", info: status };
		}
		const checked = await triggerDesktopCheckUpdate();
		return { mode: "checked", info: checked };
	}
}

/** 清理 Markdown 粗体/行内代码/链接标记，用于浮层里的简洁要点列表 */
function stripInlineMarkdown(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * 从 GitHub Release / `latest.json` 的双语或单语更新说明中提取适合浮层展示的精简要点。
 * 若正文同时包含中文与英文分段（如 `**新增功能与核心升级**` 与 `**Highlights & New Features**`），
 * 自动按当前界面语言挑选对应段落。
 */
export function extractUpdateHighlights(
	notes: string | null | undefined,
	language: Language,
	maxItems = 4,
): string[] {
	const raw = (notes ?? "").trim();
	if (raw === "") return [];

	const lines = raw.split(/\r?\n/);
	const zhBullets: string[] = [];
	const enBullets: string[] = [];
	const genericBullets: string[] = [];

	let section: "zh" | "en" | "generic" = "generic";
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed === "") continue;
		if (/^(?:#{1,4}\s*|\*\*)?(?:Highlights|New Features|What's Changed|Changelog|Changes)/i.test(trimmed)) {
			section = "en";
			continue;
		}
		if (/^(?:#{1,4}\s*|\*\*)?(?:新增|更新|变更|核心升级|修复|功能)/.test(trimmed) && !/^[-*•]\s+/.test(trimmed)) {
			section = "zh";
			continue;
		}
		const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
		if (!bulletMatch?.[1]) continue;
		const cleaned = stripInlineMarkdown(bulletMatch[1]);
		if (cleaned === "") continue;
		const clipped = cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
		if (section === "zh") zhBullets.push(clipped);
		else if (section === "en") enBullets.push(clipped);
		else genericBullets.push(clipped);
	}

	const preferred =
		language === "en"
			? enBullets.length > 0
				? enBullets
				: genericBullets.length > 0
					? genericBullets
					: zhBullets
			: zhBullets.length > 0
				? zhBullets
				: genericBullets.length > 0
					? genericBullets
					: enBullets;

	if (preferred.length > 0) return preferred.slice(0, maxItems);

	// 无列表项时退化为前几行纯文本摘要
	return lines
		.map((line) => stripInlineMarkdown(line.replace(/^#{1,6}\s*/, "")))
		.filter((line) => line !== "")
		.slice(0, maxItems)
		.map((line) => (line.length > 96 ? `${line.slice(0, 95)}…` : line));
}

/** 订阅 Rust 后台更新器推送的状态变化（仅桌面壳内激活） */
export function useDesktopUpdate(): DesktopUpdateInfo | null {
	const [info, setInfo] = useState<DesktopUpdateInfo | null>(null);

	useEffect(() => {
		if (!isTauriUpdaterAvailable()) return;
		let alive = true;

		void fetchDesktopUpdateStatus().then((initial) => {
			if (alive && initial) setInfo(initial);
		});

		const onUpdate = (event: Event) => {
			const detail = (event as CustomEvent<DesktopUpdateInfo>).detail;
			if (alive && detail && typeof detail.state === "string") {
				setInfo(detail);
			}
		};
		window.addEventListener(UPDATE_EVENT, onUpdate);
		return () => {
			alive = false;
			window.removeEventListener(UPDATE_EVENT, onUpdate);
		};
	}, []);

	return info;
}
