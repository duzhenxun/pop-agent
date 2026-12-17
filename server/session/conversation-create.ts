/**
 * 新建会话（ADR-0021 §2 收尾）——从 runtime 抽出（ADR-0010 的 400 行护栏）。
 *
 * 顺序讲究，所以集中一处：
 *   1. 用我们的 id 建 SDK 会话（文件落在 pi 的会话存储里，与 pi CLI 共用）；
 *   2. 在 opener 里登记（立刻可切、可发消息，不必等扫描回来）；
 *   3. 在内存里补一条会话元数据（侧栏立刻可见；扫描回来后以磁盘为准）。
 */
import { homedir } from "node:os";
import type { EnginePort } from "../engine/port.js";
import type { ConversationMeta, UiMessage } from "../protocol.js";
import type { SubagentProfileSpec } from "../subagents/profile-store.js";
import { canonicalCwd } from "../util/canonical-cwd.js";
import type { PiSessionOpener } from "./pi-opener.js";

type ConversationFactory = {
	/** workspace = 在哪个项目下新建（不传则继承当前会话/当前工作区） */
	create: (seedText: string, workspaceOverride?: string, seed?: ConversationSeed) => Promise<string>;
};

/**
 * 建会话时的**额外意图**（不传 = 普通新会话）。
 *
 * 两种都是「不是从零开始」的会话，但方向相反：
 *   - `ephemeral`：有历史，但**不存储**（临时探索，确认有用再转正）；
 *   - `fork`：有历史，且**已经存好了**（从旧会话的一条消息另起一条）。
 */
export type ConversationSeed = {
	/** 临时会话：只在内存里跑、不落盘，之后可以「保存为正式对话」 */
	ephemeral?: boolean;
	/** 归属常驻 Bot（路由到独立常驻 botEngine，按 Bot 策略选目录/模型/思考深度） */
	botId?: string;
	/** 归属多 Bot 群聊（落盘独立共享时间线） */
	groupId?: string;
	/**
	 * 派生：新会话的历史 = 源会话从根到 `messageId` 那条路径；`messageId` 缺省 = 源会话当前叶子。
	 * 给了 `startMessageId` 就改成「从这条消息起、到末尾为止」，之前的历史丢掉（2026-11-24）。
	 */
	fork?: {
		sourceConversationId: string;
		messageId?: string;
		startMessageId?: string;
		selectedUserIds?: string[];
	};
};

export function createConversationFactory(options: {
	state: {
		conversations: ConversationMeta[];
		messages: Record<string, UiMessage[]>;
		activeId: string | null;
		/** 界面上当前选中的模型（新会话要沿用它，否则选择器显示的和实际跑的不是一个） */
		model: string | null;
		workspace: string;
		files: { root: string; treeVersion: number } | null;
		/** 建议按会话存（ADR-0022 §建议的生命周期）：新会话要确保没有残留 */
		actionsByConversation: Record<string, import("../protocol.js").ActionItem[]>;
		/** 会话统计（新会话要清零，否则第一帧带着上一个会话的上下文用量） */
		sessionStats: import("../protocol.js").SessionStats | null;
	};
	engine: EnginePort;
	opener: PiSessionOpener;
	nextId: (prefix: string) => string;
	/** 新会话的 id（默认 UUID，与 pi 一致；测试注入确定性 id） */
	newConversationId: () => string;
	now: () => number;
	titleChars: number;
	/** 这个项目该用哪个模型起头（runtime 给：显式默认 → 该项目最近用过的） */
	defaultModelFor?: (workspace: string) => string | null;
	/** 按 botId 查询常驻 Bot 规格 */
	botProfileOf?: (botId: string) => SubagentProfileSpec | null;
	/** 单 Bot 会话建好后通知宿主登记外部引擎索引 */
	onBotSessionCreated?: (info: {
		id: string;
		botId: string;
		engine: string;
		title: string;
		workspace: string;
		engineSessionId?: string;
		model?: string | null;
		now: number;
	}) => void;
	/** 新会话就绪后回调（runtime 用它拉模型列表） */
	onReady?: (conversationId: string) => Promise<void> | void;
}): ConversationFactory {
	return {
		async create(seedText: string, workspaceOverride?: string, seed?: ConversationSeed) {
			const { state } = options;
			const planned = options.newConversationId();
			const ephemeral = seed?.ephemeral === true;
			const botProfile = seed?.botId ? (options.botProfileOf?.(seed.botId) ?? null) : null;
			// 新会话沿用「当前会话/当前工作区」的目录（多项目：不把新会话丢回默认根）
			const previousWorkspace = state.activeId
				? state.conversations.find((item) => item.id === state.activeId)?.workspace
				: undefined;
			// 优先级：显式指定 > Bot 固定目录 / none 策略 > 当前会话目录 > 当前工作区
			const botWorkspace =
				botProfile?.workspaceMode === "fixed" && botProfile.workspace
					? botProfile.workspace
					: botProfile?.workspaceMode === "none"
						? homedir()
						: undefined;
			const rawWorkspace = workspaceOverride ?? botWorkspace ?? previousWorkspace ?? state.files?.root ?? state.workspace;
			const workspace = canonicalCwd(rawWorkspace);
			const title =
				seedText.replace(/\s+/g, " ").trim().slice(0, options.titleChars) ||
				(botProfile ? `${botProfile.label}` : "新对话");

			const {
				sessionPath,
				engineSessionId,
				sessionId: engineAssignedId,
			} = await options.engine.createSession({
				sessionId: planned,
				workspace,
				...(ephemeral ? { ephemeral: true } : {}),
				...(seed?.botId ? { botId: seed.botId } : {}),
				...(seed?.fork
					? {
							fork: {
								sourceSessionId: seed.fork.sourceConversationId,
								leafId: seed.fork.messageId,
								...(seed.fork.startMessageId ? { startId: seed.fork.startMessageId } : {}),
								...(seed.fork.selectedUserIds ? { selectedUserIds: seed.fork.selectedUserIds } : {}),
							},
						}
					: {}),
			});
			// 派生时引擎会给会话自己分配 id（pi 的 `createBranchedSession` 行为），必须改用它的：
			// 否则内存里的会话 id 和会话文件 header 里的对不上，扫盘后侧栏会多出一条重复会话
			const id = engineAssignedId ?? planned;
			// 模型优先级：Bot 显式配置模型 > 项目默认模型 > 当前选中模型（派生会话不动原模型）
			const wanted = seed?.fork
				? null
				: seed?.botId
					? (botProfile?.model ?? null)
					: (options.defaultModelFor?.(workspace) ?? state.model);
			if (wanted) {
				const switched = (await options.engine.switchModel?.(id, wanted)) ?? false;
				if (switched) {
					if (!seed?.botId) state.model = wanted;
				} else {
					const current = (await options.engine.currentModel?.(id)) ?? null;
					if (!seed?.botId) {
						state.model = current ? (current.provider ? `${current.provider}/${current.model}` : current.model) : null;
					}
				}
			} else if (!seed?.botId) {
				const current = (await options.engine.currentModel?.(id)) ?? null;
				if (current) {
					state.model = current.provider ? `${current.provider}/${current.model}` : current.model;
				}
			}
			if (botProfile?.thinking && options.engine.setThinkingLevel) {
				await options.engine.setThinkingLevel(id, botProfile.thinking).catch(() => undefined);
			}
			options.opener.register({ id, sessionPath, engineSessionId, title, workspace });
			if (seed?.botId) {
				const botEngineName = botProfile?.engine?.trim().toLowerCase() || "pi";
				options.onBotSessionCreated?.({
					id,
					botId: seed.botId,
					engine: botEngineName,
					title,
					workspace,
					...(engineSessionId ? { engineSessionId } : {}),
					model: wanted ?? null,
					now: options.now(),
				});
			}
			// 派生出来的会话**不是空的**：把刚复制过去的历史读回来，否则新会话界面上是一片空白
			state.messages[id] = seed?.fork ? await options.engine.readUiMessages(id) : [];
			state.conversations = [
				{
					id,
					title,
					createdAt: options.now(),
					updatedAt: options.now(),
					workspace,
					messageCount: state.messages[id]?.length ?? 0,
					...(ephemeral ? { ephemeral: true } : {}),
				},
				...state.conversations,
			];
			state.activeId = id;
			// 新会话从 0 开始：不先把统计清掉，第一帧快照还会带着上一个会话的上下文用量
			state.sessionStats = null;
			delete state.actionsByConversation[id]; // 新会话从零开始（不继承任何别的会话的建议）
			state.files = { root: workspace, treeVersion: (state.files?.treeVersion ?? 0) + 1 };
			await options.onReady?.(id);
			return id;
		},
	};
}

/**
 * 「新建会话」这个请求的处理（含错误归一化）。
 *
 * 从 runtime 抽出来：新建会话要顺带把**发起者自己的视图**指过去（ADR-0033），
 * 这几句放回 runtime 会破 400 行护栏。
 */
export function newConversationWith(deps: {
	create: (seedText: string, workspace?: string, seed?: ConversationSeed) => Promise<string>;
	clientView: { setActive: (clientId: string, conversationId: string) => void };
	notice: (text: string, level: "info" | "warn" | "error") => void;
	pushSnapshot: () => void;
}) {
	return async (workspace?: string, clientId?: string, seed?: ConversationSeed) => {
		try {
			const id = await deps.create("新对话", workspace, seed);
			// 每个客户端各记各的视图：不把发起者的指过来，它收到的快照仍是旧会话
			if (clientId) deps.clientView.setActive(clientId, id);
			deps.pushSnapshot(); // ← 少了这一句，侧栏不会更新（冒烟抓到过）
			return { ok: true as const, conversationId: id };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.notice(`新建会话失败：${message}`, "error");
			return { ok: false as const, error: { code: "session.create_failed", message } };
		}
	};
}
