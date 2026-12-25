/**
 * 新建会话（ADR-0021 §2 收尾）——从 runtime 抽出（ADR-0010 的 400 行护栏）。
 *
 * 顺序讲究，所以集中一处：
 *   1. 用我们的 id 建 SDK 会话（文件落在 pi 的会话存储里，与 pi CLI 共用）；
 *   2. 在 opener 里登记（立刻可切、可发消息，不必等扫描回来）；
 *   3. 在内存里补一条会话元数据（侧栏立刻可见；扫描回来后以磁盘为准）。
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnginePort } from "../engine/port.js";
import {
	createWorktree,
	resolveMainRepoRoot,
	runWorktreeGit,
	sanitizeBranchName,
	sanitizeWorktreeSlug,
} from "../files/worktree.js";
import { defaultWorktreeStore, type WorktreeRecord } from "../files/worktree-store.js";
import type { ConversationMeta, UiMessage } from "../protocol.js";
import type { WorktreePrefs } from "../protocol-settings.js";
import type { SubagentProfileSpec } from "../subagents/profile-store.js";
import { canonicalCwd } from "../util/canonical-cwd.js";
import type { PiSessionOpener } from "./pi-opener.js";
import { DEFAULT_WORKTREE_PREFS } from "./settings.js";

/** 只读检查仓库是否存在未提交变更（禁用 optional lock，短超时，失败不触发误判） */
async function isDirDirty(dir: string): Promise<boolean> {
	const res = await runWorktreeGit({
		cwd: dir,
		args: ["status", "--porcelain"],
		readOnly: true,
		timeoutMs: 2500,
	});
	if (!res.ok) return false;
	return res.stdout.trim() !== "";
}

/** 判断目录是否已经是用户显式选定的 linked worktree（避免在 worktree 内重复嵌套创建） */
function isLinkedWorktreePath(targetPath: string): boolean {
	const canonical = canonicalCwd(targetPath);
	if (canonical === "") return false;
	try {
		if (defaultWorktreeStore().getRecord(canonical) !== null) return true;
	} catch {
		// 忽略注册表读取异常，继续通过 .git 文件判断
	}
	try {
		const dotGit = join(canonical, ".git");
		if (!statSync(dotGit).isFile()) return false;
		const content = readFileSync(dotGit, "utf8").trim();
		return /^gitdir:\s+.+[\\/]worktrees[\\/]/i.test(content);
	} catch {
		return false;
	}
}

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
	/** 用户在新会话界面显式选中的模型（优先级高于项目默认模型与项目历史模型） */
	model?: string;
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
		/** 按会话登记当前生效模型（建完新会话立刻落账，避免第一帧快照回退到旧值） */
		modelByConversation?: Record<string, string | null>;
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
	/** 这个项目该用哪个模型起头（旧单值接口，保留兼容单测；优先用 modelCandidatesFor） */
	defaultModelFor?: (workspace: string) => string | null;
	/** 按优先级返回这个项目的候选模型列表（项目显式默认 → 该项目最近会话模型），前一个失效时自动降级 */
	modelCandidatesFor?: (workspace: string) => readonly (string | null | undefined)[];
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
	/** 全局 Worktree 自动隔离偏好（缺省 DEFAULT_WORKTREE_PREFS） */
	worktreePrefs?: () => WorktreePrefs;
	/** 跨引擎检查指定主仓路径是否正被其它运行中会话占用 */
	isWorkspaceRunning?: (mainCheckoutPath: string, excludeConversationId?: string) => boolean;
	/** 运行时日志（worktree 创建/回落日志用） */
	log?: (message: string, ctx?: Record<string, unknown>) => void;
	/** 向用户提示告警（如显式指定的模型在新会话上切换失败） */
	notice?: (text: string, level: "info" | "warn" | "error", conversationId?: string) => void;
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
			let workspace: string;
			let createdWorktreeRecord: WorktreeRecord | null = null;
			if (seed?.botId && botProfile?.workspaceMode === "worktree" && !seed.fork) {
				if (workspaceOverride && isLinkedWorktreePath(workspaceOverride)) {
					workspace = canonicalCwd(workspaceOverride);
				} else {
					const baseRepo =
						botProfile.workspace?.trim() ||
						workspaceOverride?.trim() ||
						previousWorkspace ||
						state.files?.root ||
						state.workspace;
					const shortId = planned.slice(0, 8);
					const safeBotBranch = sanitizeBranchName(botProfile.id) || "bot";
					const wtResult = await createWorktree({
						repoPath: baseRepo,
						slug: `${botProfile.id}-${shortId}`,
						branch: `bot/${safeBotBranch}/${shortId}`,
						ownerType: "bot",
						ownerBotId: botProfile.id,
						ownerConversationId: planned,
					});
					if (wtResult.ok) {
						workspace = canonicalCwd(wtResult.worktree.path);
						createdWorktreeRecord = wtResult.record;
					} else {
						const warnMessage = `Bot「${botProfile.id}」创建隔离 worktree 失败（${wtResult.code}），已回落到原目录：${wtResult.message}`;
						if (options.log) {
							options.log(warnMessage, { botId: botProfile.id, baseRepo, code: wtResult.code });
						} else {
							console.warn(warnMessage);
						}
						workspace = canonicalCwd(baseRepo);
					}
				}
			} else {
				// 优先级：显式指定 > Bot 固定目录 / none 策略 > 当前会话目录 > 当前工作区
				const botWorkspace =
					botProfile?.workspaceMode === "fixed" && botProfile.workspace
						? botProfile.workspace
						: botProfile?.workspaceMode === "none"
							? homedir()
							: undefined;
				const rawWorkspace = workspaceOverride ?? botWorkspace ?? previousWorkspace ?? state.files?.root ?? state.workspace;
				const canonicalTarget = canonicalCwd(rawWorkspace);
				workspace = canonicalTarget;

				// 普通新会话的自动 Worktree 隔离（fork / ephemeral / Bot / 嵌套 worktree 均不自动创建）
				const prefs = options.worktreePrefs?.() ?? DEFAULT_WORKTREE_PREFS;
				if (
					!seed?.fork &&
					!ephemeral &&
					!seed?.botId &&
					!seed?.groupId &&
					prefs.autoMode !== "off" &&
					canonicalTarget !== "" &&
					!isLinkedWorktreePath(canonicalTarget)
				) {
					try {
						const mainRepoRoot = await resolveMainRepoRoot(canonicalTarget);
						const isMainCheckout = mainRepoRoot !== null && canonicalCwd(mainRepoRoot) === canonicalTarget;
						if (isMainCheckout && mainRepoRoot !== null) {
							let autoIsolateReason: "busy" | "dirty" | "always" | null = null;
							if (prefs.autoMode === "always") {
								autoIsolateReason = "always";
							} else if (prefs.autoMode === "smart") {
								if (options.isWorkspaceRunning?.(mainRepoRoot, planned)) {
									autoIsolateReason = "busy";
								} else if (await isDirDirty(mainRepoRoot)) {
									autoIsolateReason = "dirty";
								}
							}
							if (autoIsolateReason !== null) {
								const rawShortId = planned.slice(0, 8);
								const slugId = sanitizeWorktreeSlug(rawShortId) || "session";
								const branchId = sanitizeBranchName(rawShortId) || slugId;
								const branch = `auto/${branchId}`;
								const wtResult = await createWorktree({
									repoPath: mainRepoRoot,
									slug: `auto-${slugId}`,
									branch,
									ownerType: "session",
									ownerConversationId: planned,
								});
								if (wtResult.ok) {
									workspace = canonicalCwd(wtResult.worktree.path);
									createdWorktreeRecord = wtResult.record;
									const infoMessage = `[worktree] auto-isolated conversation ${planned} -> ${workspace} (${wtResult.record.branch}) reason=${autoIsolateReason}`;
									if (options.log) {
										options.log(infoMessage, {
											conversationId: planned,
											worktreePath: workspace,
											branch: wtResult.record.branch,
											reason: autoIsolateReason,
										});
									} else {
										console.info(infoMessage);
									}
								} else {
									const warnMessage = `[worktree] auto-isolate failed for conversation ${planned} (${wtResult.code}), falling back to ${canonicalTarget}: ${wtResult.message}`;
									if (options.log) {
										options.log(warnMessage, {
											conversationId: planned,
											baseRepo: mainRepoRoot,
											code: wtResult.code,
											reason: autoIsolateReason,
										});
									} else {
										console.warn(warnMessage);
									}
									workspace = canonicalTarget;
								}
							}
						}
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						const warnMessage = `[worktree] auto-isolate error for conversation ${planned}, falling back to ${canonicalTarget}: ${message}`;
						if (options.log) {
							options.log(warnMessage, { conversationId: planned, baseRepo: canonicalTarget });
						} else {
							console.warn(warnMessage);
						}
						workspace = canonicalTarget;
					}
				}
			}
			const title =
				seedText.replace(/\s+/g, " ").trim().slice(0, options.titleChars) ||
				(botProfile ? `${botProfile.label}` : "新对话");

			// 模型优先级（依次尝试，前一个失效时自动降级到下一个，避免旧默认配置短路直接掉回引擎兜底模型）：
			//   - 派生会话（fork）：保持原模型不动
			//   - 常驻 Bot：显式指定模型 > Bot 模板模型
			//   - 普通 / 临时新会话：新会话页显式选中的模型 > 项目默认模型 > 该项目最近会话模型 > 全局上次模型
			const rawCandidates: (string | null | undefined)[] = seed?.fork
				? []
				: seed?.botId
					? [seed.model, botProfile?.model]
					: [
							seed?.model,
							...(options.modelCandidatesFor
								? options.modelCandidatesFor(workspace)
								: [options.defaultModelFor?.(workspace)]),
							state.model,
						];
			const candidates: string[] = [];
			for (const item of rawCandidates) {
				const trimmed = item?.trim();
				if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
			}
			const preferredInitialModel = candidates[0];

			const {
				sessionPath,
				engineSessionId,
				sessionId: engineAssignedId,
				appliedModel: preAppliedModel,
			} = await options.engine.createSession({
				sessionId: planned,
				workspace,
				...(preferredInitialModel ? { model: preferredInitialModel } : {}),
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
			if (createdWorktreeRecord && id !== planned) {
				try {
					defaultWorktreeStore().upsertRecord({ ...createdWorktreeRecord, ownerConversationId: id });
				} catch {
					// 元数据更新失败不阻断会话创建
				}
			}

			let appliedModel: string | null = null;
			if (preAppliedModel && preferredInitialModel && preAppliedModel === preferredInitialModel) {
				appliedModel = preAppliedModel;
			} else {
				for (const candidate of candidates) {
					const switched = (await options.engine.switchModel?.(id, candidate)) ?? false;
					if (switched) {
						appliedModel = candidate;
						break;
					}
				}
			}
			if (seed?.model?.trim() && appliedModel !== seed.model.trim()) {
				const warnMessage = appliedModel
					? `新会话模型切换为「${seed.model.trim()}」失败，已改用「${appliedModel}」`
					: `新会话模型切换为「${seed.model.trim()}」失败，请确认当前引擎是否支持该模型`;
				options.notice?.(warnMessage, "warn", id);
				if (!options.notice) {
					if (options.log) options.log(warnMessage, { conversationId: id, wanted: seed.model, appliedModel });
					else console.warn(warnMessage);
				}
			}
			if (appliedModel === null) {
				const current = (await options.engine.currentModel?.(id)) ?? null;
				if (current) {
					appliedModel = current.provider ? `${current.provider}/${current.model}` : current.model;
				}
			}
			if (appliedModel !== null) {
				if (state.modelByConversation) state.modelByConversation[id] = appliedModel;
				if (!seed?.botId) state.model = appliedModel;
			} else if (!seed?.botId && candidates.length > 0) {
				state.model = null;
			}
			if (botProfile?.thinking && options.engine.setThinkingLevel) {
				await options.engine.setThinkingLevel(id, botProfile.thinking).catch(() => undefined);
			}
			options.opener.register({ id, sessionPath, engineSessionId, title, workspace, model: appliedModel });
			if (seed?.botId) {
				const botEngineName = botProfile?.engine?.trim().toLowerCase() || "pi";
				options.onBotSessionCreated?.({
					id,
					botId: seed.botId,
					engine: botEngineName,
					title,
					workspace,
					...(engineSessionId ? { engineSessionId } : {}),
					model: appliedModel,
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
