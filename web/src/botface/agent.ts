/**
 * botface/agent.ts —— 「一个 bot = 一个 Agent 身份」的模型与实时状态投影。
 *
 * 把服务端快照里的四类真实数据统一投射成 Bot 列表与实时表情：
 *   1. 当前主会话 Agent（`snapshot.engine` / `snapshot.running` / `snapshot.pendingApproval`）
 *   2. 本会话按需临时生成的动态专家（`dynamic:<role>` 或任意未注册为常驻模板的子代理运行）
 *   3. 本会话动态发起的跨引擎委派（`delegate:<engine>` / `cross-verify:<engine>`）
 *   4. 用户自建的常驻专家模板（`snapshot.subagentProfiles`）
 */
import { engineBrandName } from "../brand.ts";
import { engineKeyFromDelegatedProfile } from "../delegated-display.ts";
import { localizeSubagentLabel } from "../subagent-labels.ts";
import type {
	PendingApproval,
	RunningState,
	Snapshot,
	SubagentProfileView,
	SubagentRunView,
} from "../types.ts";
import { shapeForBotIdentity, type BotShapeId } from "./shapes.ts";
import { dominantState, STATE_LABEL, type BotFaceState } from "./state.ts";

/** 完成后的眯眼笑与绿色回传光束保持时长（毫秒），过期自动收工断开连线 */
export const SUCCESS_HOLD_MS = 3_200;

/** bot 可用性：决定它能不能上场，也决定不可用时脸显示什么状态 */
export type BotAvailability =
	/** 模型有效、开关打开、能调度 → 可以上场 */
	| "ready"
	/** 角色存在，但未启用 / 引擎不支持 / 模型或工具缺失 → 花名册可见，置灰不可调度 */
	| "config_incomplete"
	/** 最近一次运行报错 → 显式标出错误状态 */
	| "error";

export type BotKind = "main" | "dynamic" | "subagent" | "delegated";

export type BotAgent = {
	id: string;
	kind: BotKind;
	/** 显示名，比如「Explore」「Plan」或主引擎名 */
	name: string;
	/** 这个 bot 干什么用（一句话） */
	role: string;
	/** 绑定的引擎（pi / codex / claude / opencode / dsh …） */
	engine: string;
	/** 实际生效的模型 `provider/model`；空 = 没配 */
	model?: string;
	/** true = 模板自身未固定模型，跟随当前会话模型 */
	inheritedModel?: boolean;
	/** 工具白名单；null = 由引擎自身沙箱管理而非逐工具勾选 */
	tools: string[] | null;
	/** 是否在全局模板库里启用 */
	enabled: boolean;
	/** 是否在当前项目下被单独点休眠 */
	projectDisabled?: boolean;
	/** 可用性（由 preflight 算出来） */
	availability: BotAvailability;
	/** 不可用的原因（给人看的一句话） */
	reason?: string;
	/** 头像用的色相偏移（预留） */
	hue?: number;
	/** 核心几何轮廓 ID（总指挥固定 circle，子代理按模板或语义/确定性哈希分配） */
	shape?: BotShapeId;
	/** 确定性对称符文种子（sigil 轮廓主纹章，其余非圆轮廓淡雅水纹） */
	sigilSeed?: string;
};

/** 单个 bot 此刻的实时运行摘要 */
export type BotRuntimeSummary = {
	state: BotFaceState;
	/** 面板上显示在脸旁边的实时状态说明 */
	detail: string;
	/** 当前正在跑或排队的并发数 */
	activeCount: number;
	/** 若处于完成后短暂庆祝窗口，记下回落到 idle 的时间戳，便于外部按需定时刷新 */
	holdUntil?: number;
	/** 当前聚焦的运行记录 ID（供中途纠偏 steer 使用） */
	activeRunId?: string;
	/** 当前聚焦运行是否支持单节点中途纠偏 */
	canSteer?: boolean;
	/** 最近一次发出的纠偏指令摘要 */
	lastSteer?: string;
	/** 卡片第 2 行直接展示的紧凑实时摘要（当前工具或简短任务） */
	liveSummary?: string;
};

export type LiveBotEntry = {
	bot: BotAgent;
	runtime: BotRuntimeSummary;
};

export type TranslateFn = (zh: string, en?: string) => string;

const identityT: TranslateFn = (zh) => zh;

export type PreflightContext = {
	engine: string;
	sessionModel: string | null;
	subagentsCapable: boolean;
	subagentsEnabled: boolean;
	toolWhitelist: boolean;
	projectDisabledIds?: ReadonlySet<string>;
};

/** 静态预检：内置模板默认不填 `profile.model`，自动继承当前会话的 `snapshot.model` */
export function preflightSubagentProfile(
	profile: SubagentProfileView,
	ctx: PreflightContext,
	t: TranslateFn = identityT,
): {
	availability: BotAvailability;
	reason?: string;
	effectiveModel?: string;
	inheritedModel: boolean;
	projectDisabled: boolean;
} {
	const rawModel = profile.model?.trim() || undefined;
	const inheritedModel = !rawModel && Boolean(ctx.sessionModel);
	const effectiveModel = rawModel ?? (ctx.sessionModel || undefined);
	const projectDisabled = Boolean(ctx.projectDisabledIds?.has(profile.id));

	if (!ctx.subagentsCapable) {
		return {
			availability: "config_incomplete",
			reason: t(`当前引擎（${ctx.engine}）不支持子代理`, `Subagents not supported on ${ctx.engine}`),
			effectiveModel,
			inheritedModel,
			projectDisabled,
		};
	}
	if (!ctx.subagentsEnabled) {
		return { availability: "config_incomplete", reason: t("子代理总开关已关闭", "Subagents disabled"), effectiveModel, inheritedModel, projectDisabled };
	}
	if (!profile.enabled) {
		return { availability: "config_incomplete", reason: t("该角色已全局停用", "Role disabled globally"), effectiveModel, inheritedModel, projectDisabled };
	}
	if (projectDisabled) {
		return { availability: "config_incomplete", reason: t("本项目已停用", "Disabled for this project"), effectiveModel, inheritedModel, projectDisabled: true };
	}
	if (rawModel && !rawModel.includes("/")) {
		return { availability: "config_incomplete", reason: t("模型需写成 provider/model", "Model must be provider/model"), effectiveModel, inheritedModel, projectDisabled: false };
	}
	if (!effectiveModel) {
		return { availability: "config_incomplete", reason: t("未配置模型", "No model configured"), effectiveModel: undefined, inheritedModel: false, projectDisabled: false };
	}
	if (ctx.toolWhitelist && profile.tools.length === 0) {
		return { availability: "config_incomplete", reason: t("没有可用的工具权限", "No tools allowed"), effectiveModel, inheritedModel, projectDisabled: false };
	}
	return { availability: "ready", effectiveModel, inheritedModel, projectDisabled: false };
}

/** 为不同角色 / 引擎分配稳定的星云色相（总指挥冰电蓝；动态/自定义角色按稳定色盘分布，彼此色相分明） */
const DYNAMIC_HUE_PALETTE = [182, 32, 148, 268, 318, 198, 48, 286, 162, 14] as const;

export function hueForBotIdentity(id: string, engine?: string): number {
	const key = id.toLowerCase();
	if (key === "__main__") return 212; // 冰电蓝（总指挥）
	if (key === "readonly" || key === "explore" || key.includes("scout") || key.includes("research") || key.includes("调研") || key.includes("检索")) {
		return 182; // 极光青（只读调研类）
	}
	if (key === "execute" || key === "coder" || key === "general-purpose" || key.includes("策划") || key.includes("开发") || key.includes("实现")) {
		return 32; // 耀斑金橙（执行产出类）
	}
	if (key === "qa" || key.includes("test") || key.includes("review") || key.includes("verif") || key.includes("审校") || key.includes("验收") || key.includes("评审")) {
		return 148; // 翡翠能量绿（审校验收类）
	}
	if (key === "plan" || key.includes("arch") || key.includes("规划") || key.includes("分析") || key.includes("数据")) {
		return 268; // 星云紫（规划分析类）
	}
	if (key === "ui" || key.includes("design") || key.includes("front") || key.includes("文案") || key.includes("设计")) {
		return 318; // 霓虹洋红（设计创作类）
	}
	if (key.startsWith("delegate:") || key.startsWith("cross-verify:")) {
		if (engine === "codex") return 155;
		if (engine === "claude") return 24;
		if (engine === "dsh") return 216;
		if (engine === "opencode") return 286;
	}
	let hash = 0;
	for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
	return DYNAMIC_HUE_PALETTE[Math.abs(hash) % DYNAMIC_HUE_PALETTE.length]!;
}

/**
 * 为单条运行记录计算稳定的指挥室 Bot 身份键（左右卡片条与指挥室共用单一真源）：
 *   1. 跨引擎委派（`delegate:*` / `cross-verify:*`）→ `delegated:${run.profile}`；
 *   2. 命中已存角色模板（`pinnedProfileIds.has(run.profile)`）→ `run.profile`；
 *   3. 动态临时角色：若 `label` 非空且不等于 `run.profile`（或其去掉 `dynamic:` 前缀的值），
 *      则拼接 `${run.profile}::${cleanLabel}`，防止共用 `profile` 的不同动态角色被错误吞并；
 *      否则沿用 `run.profile`（兼容 `dynamic:竞品调研` 等历史与既有单测口径）。
 */
export function subagentBotKeyForRun(
	run: Pick<SubagentRunView, "profile" | "label">,
	pinnedProfileIds?: ReadonlySet<string>,
): string {
	if (engineKeyFromDelegatedProfile(run.profile) !== null) {
		return `delegated:${run.profile}`;
	}
	if (pinnedProfileIds?.has(run.profile)) {
		return run.profile;
	}
	const cleanLabel = (run.label ?? "").trim();
	const strippedProfile = run.profile.replace(/^dynamic:/, "");
	if (cleanLabel !== "" && cleanLabel !== run.profile && cleanLabel !== strippedProfile) {
		return `${run.profile}::${cleanLabel}`;
	}
	return run.profile;
}

/**
 * 单一视觉身份真源：推导单条小队运行记录的 `botId` / `hue` / `shape` / `sigilSeed`。
 * 左侧卡片条（`AgentsRunCard` / `AgentsRunStrip`）与右侧指挥室（`buildLiveBotsFromSnapshot`）共用，
 * 保证左右头像色相、几何轮廓、符文种子与点击聚焦 ID 完全一致。
 */
export function resolveSubagentVisualIdentity(
	run: Pick<SubagentRunView, "profile" | "label" | "shape">,
	engine: string,
	pinnedProfileIds?: ReadonlySet<string>,
): { botId: string; hue: number; shape: BotShapeId; sigilSeed: string } {
	const botId = subagentBotKeyForRun(run, pinnedProfileIds);
	const delegatedEngine = engineKeyFromDelegatedProfile(run.profile);
	if (delegatedEngine) {
		const displayName = engineBrandName(delegatedEngine, run.label);
		return {
			botId,
			hue: hueForBotIdentity(run.profile, delegatedEngine),
			shape: shapeForBotIdentity(run.profile, displayName, run.shape),
			sigilSeed: displayName || run.profile,
		};
	}

	const cleanLabel = (run.label ?? "").trim();
	if (pinnedProfileIds?.has(run.profile)) {
		return {
			botId,
			hue: hueForBotIdentity(run.profile, engine),
			shape: shapeForBotIdentity(run.profile, cleanLabel || undefined, run.shape),
			sigilSeed: cleanLabel || run.profile,
		};
	}

	const identitySeed = cleanLabel || run.profile.replace(/^dynamic:/, "") || run.profile;
	return {
		botId,
		hue: hueForBotIdentity(identitySeed, engine),
		shape: shapeForBotIdentity(run.profile, identitySeed, run.shape),
		sigilSeed: identitySeed,
	};
}

/** 把 `SubagentProfileView` 投影成 `BotAgent` */
export function botFromSubagentProfile(
	profile: SubagentProfileView,
	ctx: PreflightContext,
	t: TranslateFn = identityT,
): BotAgent {
	const check = preflightSubagentProfile(profile, ctx, t);
	return {
		id: profile.id,
		kind: "subagent",
		name: localizeSubagentLabel(profile.label || profile.id, t, profile.id),
		role: t(profile.description, profile.descriptionEn),
		engine: ctx.engine,
		model: check.effectiveModel,
		inheritedModel: check.inheritedModel,
		tools: ctx.toolWhitelist ? profile.tools : null,
		enabled: profile.enabled,
		projectDisabled: check.projectDisabled,
		availability: check.availability,
		reason: check.reason,
		hue: hueForBotIdentity(profile.id, ctx.engine),
		shape: shapeForBotIdentity(profile.id, profile.label, profile.shape),
		sigilSeed: profile.label || profile.id,
	};
}

/** 上场池：只有 ready 的能参与协作 */
export function readyPool(bots: readonly BotAgent[]): BotAgent[] {
	return bots.filter((b) => b.availability === "ready");
}

/** 可用性 → 不可用时的静态表情 */
export function expressionForAvailability(a: BotAvailability): "idle" | "sleeping" | "error" {
	if (a === "ready") return "idle";
	if (a === "error") return "error";
	return "sleeping";
}

function trimOneLine(text: string | undefined, max = 36): string {
	if (!text) return "";
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * 从属于某个子代理（或跨引擎委派）的一组运行记录，推导此刻的表情与一句话状态。
 *
 * 同一个模板可能同时并行跑多个实例（例如同时派 3 个 explore），
 * 用 `dominantState` 选优先级最高的表情，并统计活跃并发数。
 */
export function deriveSubagentRuntime(
	runs: readonly SubagentRunView[],
	now: number,
	t: TranslateFn = identityT,
	options?: { transient?: boolean },
): BotRuntimeSummary {
	if (runs.length === 0) {
		return { state: "idle", detail: t(STATE_LABEL.idle.zh, STATE_LABEL.idle.en), activeCount: 0 };
	}

	const running = runs.filter((r) => r.status === "running");
	const queued = runs.filter((r) => r.status === "queued");
	const activeCount = running.length + queued.length;

	if (running.length > 0) {
		const states: BotFaceState[] = running.map((r) => (r.activeTool ? "working" : "thinking"));
		const state = dominantState(states);
		// 优先展示正在调工具的那条，其次展示最新启动的那条
		const focus =
			running.find((r) => r.activeTool) ??
			[...running].sort((a, b) => b.startedAt - a.startedAt)[0];
		const steerMeta = {
			activeRunId: focus.id,
			canSteer: focus.canSteer === true,
			lastSteer: focus.lastSteer,
		};
		if (focus.activeTool) {
			const args = trimOneLine(focus.activeTool.argsSummary, 28);
			const detail = args
				? `${focus.activeTool.name} · ${args}`
				: t(`正在调用 ${focus.activeTool.name}`, `Running ${focus.activeTool.name}`);
			const liveSummary = args ? `${focus.activeTool.name} · ${args}` : focus.activeTool.name;
			return { state, detail, activeCount, ...steerMeta, liveSummary };
		}
		const desc = trimOneLine(focus.description, 30);
		const liveSummary = trimOneLine(focus.description, 22) || undefined;
		return {
			state,
			detail: desc ? t(`思考中 · ${desc}`, `Thinking · ${desc}`) : t(STATE_LABEL.thinking.zh, STATE_LABEL.thinking.en),
			activeCount,
			...steerMeta,
			liveSummary,
		};
	}

	if (queued.length > 0) {
		const desc = trimOneLine(queued[0].description, 28);
		return {
			state: "idle",
			detail: desc ? t(`排队中 · ${desc}`, `Queued · ${desc}`) : t(`排队中（${queued.length}）`, `Queued (${queued.length})`),
			activeCount,
		};
	}

	// 没有活跃运行：看最近一次结束的运行记录
	const latest = [...runs].sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0];
	const endedAt = latest.endedAt ?? latest.startedAt;

	if (latest.status === "failed") {
		const err = trimOneLine(latest.error || latest.description, 32);
		return {
			state: "error",
			detail: err ? t(`出错 · ${err}`, `Failed · ${err}`) : t(STATE_LABEL.error.zh, STATE_LABEL.error.en),
			activeCount: 0,
		};
	}

	if (latest.status === "completed") {
		const holdUntil = endedAt + SUCCESS_HOLD_MS;
		const desc = trimOneLine(latest.description, 26);
		const toolsSuffix = latest.toolCalls
			? t(`（${latest.toolCalls} 次工具）`, ` (${latest.toolCalls} tools)`)
			: "";
		if (now < holdUntil) {
			return {
				state: "success",
				detail: desc
					? t(`刚完成 · ${desc}`, `Just finished · ${desc}`)
					: t(`刚完成${toolsSuffix}`, `Just finished${toolsSuffix}`),
				activeCount: 0,
				holdUntil,
			};
		}
		if (options?.transient) {
			return {
				state: "idle",
				detail: desc
					? t(`已完成 · ${desc}`, `Done · ${desc}`)
					: `${t("已完成", "Done")}${toolsSuffix}`,
				activeCount: 0,
			};
		}
		return {
			state: "idle",
			detail: desc
				? t(`待命 · 上次：${desc}`, `Idle · Last: ${desc}`)
				: `${t(STATE_LABEL.idle.zh, STATE_LABEL.idle.en)}${toolsSuffix}`,
			activeCount: 0,
		};
	}

	// aborted
	if (options?.transient) {
		return { state: "idle", detail: t("已停止", "Stopped"), activeCount: 0 };
	}
	return { state: "idle", detail: t("已停止 · 待命", "Stopped · Idle"), activeCount: 0 };
}

/** 推导当前主会话 Agent 的实时运行状态 */
export function deriveMainAgentRuntime(
	snapshot: Snapshot,
	options: { suppressSessionState: boolean; lastMainDoneAt: number | null; now: number },
	t: TranslateFn = identityT,
): BotRuntimeSummary {
	if (options.suppressSessionState) {
		return { state: "idle", detail: t(STATE_LABEL.idle.zh, STATE_LABEL.idle.en), activeCount: 0 };
	}

	const activeId = snapshot.active.conversationId;
	const perConv = activeId ? snapshot.runningByConversation[activeId] : undefined;
	const isGlobalCurrent = snapshot.running.conversationId !== null && snapshot.running.conversationId === activeId;

	const status: RunningState["status"] = perConv?.status ?? (isGlobalCurrent ? snapshot.running.status : "idle");
	const activeTool = perConv?.activeTool ?? (isGlobalCurrent ? snapshot.running.activeTool : null);
	const retrying = perConv?.retrying ?? (isGlobalCurrent ? snapshot.running.retrying : null);
	const streamingText = perConv?.streamingText ?? (isGlobalCurrent ? snapshot.running.streamingText : "");
	const approval: PendingApproval | null = snapshot.pendingApproval;

	if (approval || status === "awaiting_approval") {
		const tool = approval?.toolName ? ` · ${approval.toolName}` : "";
		return {
			state: "needs-approval",
			detail: t(`等你确认${tool}`, `Needs approval${tool}`),
			activeCount: 1,
		};
	}

	if (status === "error") {
		return { state: "error", detail: t(STATE_LABEL.error.zh, STATE_LABEL.error.en), activeCount: 0 };
	}

	if (status === "streaming") {
		if (activeTool) {
			const args = trimOneLine(activeTool.argsSummary, 28);
			return {
				state: "working",
				detail: args
					? `${activeTool.name} · ${args}`
					: t(`正在调用 ${activeTool.name}`, `Running ${activeTool.name}`),
				activeCount: 1,
			};
		}
		if (retrying) {
			return {
				state: "thinking",
				detail: t(
					`自动重试 ${retrying.attempt}/${retrying.maxAttempts}`,
					`Retrying ${retrying.attempt}/${retrying.maxAttempts}`,
				),
				activeCount: 1,
			};
		}
		return {
			state: "thinking",
			detail: streamingText
				? t("正在生成回复…", "Generating reply…")
				: t(STATE_LABEL.thinking.zh, STATE_LABEL.thinking.en),
			activeCount: 1,
		};
	}

	if (options.lastMainDoneAt !== null) {
		const holdUntil = options.lastMainDoneAt + SUCCESS_HOLD_MS;
		if (options.now < holdUntil) {
			return {
				state: "success",
				detail: t("回复完成", "Reply complete"),
				activeCount: 0,
				holdUntil,
			};
		}
	}

	return { state: "idle", detail: t(STATE_LABEL.idle.zh, STATE_LABEL.idle.en), activeCount: 0 };
}

/**
 * 从整份服务端 `Snapshot` 构建实时 Bot 列表：
 *   1. 当前主会话引擎（第一行，实时反映主对话思考 / 调工具 / 待审批）
 *   2. `snapshot.subagentProfiles` 全部子代理模板（含各自的真实运行态）
 *   3. 本会话动态出现的跨引擎委派（如 `@codex` / `@claude`，不属静态模板但有真实运行记录）
 */
/** 把单条 `SubagentRunView` 映射为实时 `BotFaceState`（供对话流卡片与小队条直接渲染 3D 核心） */
export function faceStateForSubagentRun(run: SubagentRunView, now: number): BotFaceState {
	if (run.status === "running") return run.activeTool ? "working" : "thinking";
	if (run.status === "queued") return "idle";
	if (run.status === "failed") return "error";
	if (run.status === "completed") {
		const endedAt = run.endedAt ?? run.startedAt;
		return now < endedAt + SUCCESS_HOLD_MS ? "success" : "idle";
	}
	return "idle";
}

/**
 * 判断 `messages[index]` 是否为「新回合起点 user 消息」：
 *   - `steer !== true` 的 user 消息必然是回合起点；
 *   - `steer === true` 的 user 消息：若在它与前一条 user 消息之间已有 `assistant` 消息，
 *     说明上一轮已回复或被 `interrupt` 型插队结束、本条消息另起了一轮，同样视为回合起点；
 *     若紧跟在前一条 user 消息之后（中间无 `assistant` 消息），则是同轮中途插队，跳过。
 */
function isTurnStartUser(
	messages: readonly ({ role?: string; steer?: boolean } | null | undefined)[],
	index: number,
): boolean {
	const item = messages[index];
	if (!item || item.role !== "user") return false;
	if (item.steer !== true) return true;
	for (let j = index - 1; j >= 0; j -= 1) {
		const prev = messages[j];
		if (!prev) continue;
		if (prev.role === "assistant") return true;
		if (prev.role === "user") return false;
	}
	return false;
}

/**
 * 计算本轮起点 = 最后一条「新回合起点」用户消息的时间戳。
 * 保持零 JSX 纯 TS 依赖，便于服务端/单测直接加载。
 */
function findCurrentTurnContext(snapshot: Snapshot): {
	hasMessages: boolean;
	turnStartedAt: number | null;
	nonSteerUserCount: number;
	hasHistoryBeforeTurn: boolean;
	lastAssistantEndedAt: number | null;
} {
	const messages = Array.isArray(snapshot.active?.messages) ? snapshot.active.messages : [];
	if (messages.length === 0) {
		return {
			hasMessages: false,
			turnStartedAt: null,
			nonSteerUserCount: 0,
			hasHistoryBeforeTurn: false,
			lastAssistantEndedAt: null,
		};
	}

	let lastUserIdx = -1;
	let nonSteerUserCount = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (isTurnStartUser(messages, i)) {
			nonSteerUserCount += 1;
			if (lastUserIdx < 0) lastUserIdx = i;
		}
	}

	const turnStartedAt =
		lastUserIdx >= 0 && Number.isFinite(messages[lastUserIdx]!.ts)
			? messages[lastUserIdx]!.ts
			: null;

	const hasMoreBefore = Boolean(snapshot.active?.hasMoreBefore);
	const hasHistoryBeforeTurn =
		lastUserIdx >= 0
			? hasMoreBefore || messages.slice(0, lastUserIdx).some((m) => m && m.role === "assistant")
			: hasMoreBefore ||
				messages.some((m) => m && m.role === "assistant" && m.endedAt !== undefined);

	let lastAssistantEndedAt: number | null = null;
	for (let i = messages.length - 1; i > lastUserIdx; i -= 1) {
		const m = messages[i];
		if (m && m.role === "assistant") {
			if (typeof m.endedAt === "number" && Number.isFinite(m.endedAt)) {
				lastAssistantEndedAt = m.endedAt;
			}
			break;
		}
	}

	return {
		hasMessages: true,
		turnStartedAt,
		nonSteerUserCount,
		hasHistoryBeforeTurn,
		lastAssistantEndedAt,
	};
}

/**
 * 过滤并归一化属于「当前轮次」的子代理运行记录：
 *   1. 若快照中 `active.messages` 缺省或为空数组，兼容轻量测试快照，保留同会话全部运行；
 *   2. 否则按 `turnStartedAt` 只保留本轮运行（无用户消息时仅留活跃记录；新会话首轮 ≤1 条用户消息且无历史轮次时，
 *      放行早于首条消息启动的 `cross-verify:*` / `delegate:*`）；
 *   3. 防僵尸兜底：父会话主 Agent 已空闲且本轮最后一条助手消息已有 `endedAt` 时，
 *      对 `run.startedAt <= lastAssistantEndedAt` 且非独立跨引擎委派的残留 `running / queued` 记录投影为已结束 `completed`。
 */
function projectCurrentTurnRuns(
	rawRuns: readonly SubagentRunView[],
	snapshot: Snapshot,
	mainRuntime: BotRuntimeSummary,
): SubagentRunView[] {
	if (rawRuns.length === 0) return [];

	const activeConvId = snapshot.active?.conversationId ?? null;
	const {
		hasMessages,
		turnStartedAt,
		nonSteerUserCount,
		hasHistoryBeforeTurn,
		lastAssistantEndedAt,
	} = findCurrentTurnContext(snapshot);

	const parentIdle =
		mainRuntime.state !== "thinking" &&
		mainRuntime.state !== "working" &&
		mainRuntime.state !== "needs-approval";

	const projected: SubagentRunView[] = [];
	for (const run of rawRuns) {
		if (activeConvId && run.conversationId && run.conversationId !== activeConvId) {
			continue;
		}

		const isDelegated = engineKeyFromDelegatedProfile(run.profile) !== null;

		if (hasMessages) {
			if (turnStartedAt === null) {
				if (run.status !== "running" && run.status !== "queued") {
					continue;
				}
			} else if (run.startedAt < turnStartedAt) {
				const keepFirstTurnDelegated =
					nonSteerUserCount <= 1 && !hasHistoryBeforeTurn && isDelegated;
				if (!keepFirstTurnDelegated) {
					continue;
				}
			}
		}

		const isActiveRun = run.status === "running" || run.status === "queued";
		if (
			isActiveRun &&
			parentIdle &&
			lastAssistantEndedAt !== null &&
			!isDelegated &&
			run.startedAt <= lastAssistantEndedAt
		) {
			projected.push({
				...run,
				status: "completed",
				endedAt: lastAssistantEndedAt,
				activeTool: undefined,
				canSteer: false,
			});
			continue;
		}

		projected.push(run);
	}

	projected.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	return projected;
}

export function buildLiveBotsFromSnapshot(
	snapshot: Snapshot | null,
	options: {
		suppressSessionState: boolean;
		lastMainDoneAt: number | null;
		now: number;
		projectDisabledIds?: ReadonlySet<string>;
	},
	t: TranslateFn = identityT,
): LiveBotEntry[] {
	if (!snapshot) return [];

	const currentEngineOpt = snapshot.engines.find((e) => e.name === snapshot.engine);
	const mainLabel = currentEngineOpt?.label || engineBrandName(snapshot.engine);
	const mainModel = snapshot.model ?? undefined;
	// 某些外部 ACP 引擎在未开会话前 snapshot.model 可能为 null，只要引擎本身在当前会话已激活就视为可用
	const mainHasModel = Boolean(mainModel) || snapshot.engine !== "pi";

	const mainBot: BotAgent = {
		id: "__main__",
		kind: "main",
		name: mainLabel,
		role: currentEngineOpt?.description
			? t(currentEngineOpt.description)
			: t("当前主会话引擎", "Active session engine"),
		engine: snapshot.engine,
		model: mainModel,
		tools: null,
		enabled: true,
		availability: mainHasModel ? "ready" : "config_incomplete",
		reason: mainHasModel ? undefined : t("未选择模型", "No model selected"),
		hue: hueForBotIdentity("__main__", snapshot.engine),
		shape: "circle",
	};
	const mainRuntime = deriveMainAgentRuntime(snapshot, options, t);

	const ctx: PreflightContext = {
		engine: snapshot.engine,
		sessionModel: snapshot.model,
		subagentsCapable: snapshot.engineCapabilities.subagents === true,
		subagentsEnabled: snapshot.subagentSettings?.enabled !== false,
		toolWhitelist: snapshot.engineCapabilities.subagentToolWhitelist !== false,
		projectDisabledIds: options.projectDisabledIds,
	};

	const pinnedProfileIds = new Set(snapshot.subagentProfiles.map((p) => p.id));
	const currentTurnRuns = options.suppressSessionState
		? []
		: projectCurrentTurnRuns(snapshot.subagents, snapshot, mainRuntime);
	const runsByBotId = new Map<string, SubagentRunView[]>();
	for (const run of currentTurnRuns) {
		const botId = subagentBotKeyForRun(run, pinnedProfileIds);
		const list = runsByBotId.get(botId);
		if (list) list.push(run);
		else runsByBotId.set(botId, [run]);
	}

	const reusePinned = snapshot.subagentSettings?.reusePinnedProfiles === true;
	const profileIds = new Set<string>();
	const subagentEntries: LiveBotEntry[] = snapshot.subagentProfiles
		.filter((profile) => {
			if (runsByBotId.has(profile.id)) return true;
			return reusePinned && profile.allowAsSubagent !== false;
		})
		.map((profile) => {
			profileIds.add(profile.id);
			const bot = botFromSubagentProfile(profile, ctx, t);
			const runtime = deriveSubagentRuntime(runsByBotId.get(profile.id) ?? [], options.now, t);
			return { bot, runtime };
		});

	// 动态临时角色与跨引擎委派仅从当前轮次 `currentTurnRuns` 按启动先后升序投影生成（左早右晚，与卡片条一致）
	const turnEntries: LiveBotEntry[] = [];
	for (const [botId, group] of runsByBotId) {
		if (profileIds.has(botId)) continue;
		const latest = group[group.length - 1]!;
		const visual = resolveSubagentVisualIdentity(latest, snapshot.engine, pinnedProfileIds);
		const engineKey = engineKeyFromDelegatedProfile(latest.profile);
		if (engineKey) {
			const displayName = engineBrandName(engineKey, latest.label);
			const bot: BotAgent = {
				id: visual.botId,
				kind: "delegated",
				name: displayName,
				role: latest.description || t("跨引擎委派任务", "Cross-engine delegated task"),
				engine: engineKey,
				model: latest.model,
				tools: null,
				enabled: true,
				availability: "ready",
				hue: visual.hue,
				shape: visual.shape,
				sigilSeed: visual.sigilSeed,
			};
			turnEntries.push({
				bot,
				runtime: deriveSubagentRuntime(group, options.now, t, { transient: true }),
			});
			continue;
		}

		const rawDisplayName = (latest.label ?? "").trim() || latest.profile.replace(/^dynamic:/, "") || latest.profile;
		const displayName = localizeSubagentLabel(rawDisplayName, t, latest.profile);
		const bot: BotAgent = {
			id: visual.botId,
			kind: "dynamic",
			name: displayName,
			role: latest.description || t("按需临时生成的专属角色", "On-demand specialist for this task"),
			engine: snapshot.engine,
			model: latest.model ?? (snapshot.model || undefined),
			inheritedModel: !latest.model && Boolean(snapshot.model),
			tools: null,
			enabled: true,
			availability: "ready",
			hue: visual.hue,
			shape: visual.shape,
			sigilSeed: visual.sigilSeed,
		};
		turnEntries.push({
			bot,
			runtime: deriveSubagentRuntime(group, options.now, t, { transient: true }),
		});
	}

	return [{ bot: mainBot, runtime: mainRuntime }, ...turnEntries, ...subagentEntries];
}
