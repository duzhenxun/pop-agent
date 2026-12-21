/**
 * 子代理运行时（引擎侧，唯一允许碰 SDK 的地方）。
 *
 * 一次子代理 = **一个真实的 pi 会话**（自己的 session 文件、自己的工具白名单、自己的上下文）：
 *   - 会话文件紧挨着父会话归档：`<父会话目录>/<父会话名>/subagents/<runId>.jsonl`，
 *     既不污染侧栏的项目清单（那里只读一层 *.jsonl），事后又能被 pi 找到；
 *   - 工具白名单来自模板（`read, grep, ...`）：Explore/Plan 只拿到只读工具；
 *   - 上下文隔离：子会话只看到任务原文，看不到父会话的历史（也就不会把父上下文读脏）。
 *
 * 并发：`setConcurrency(n)` 决定同时几个在跑，超出的排队（面板显示「排队中」）。
 * 状态变化通过 `subscribe` 推给宿主，宿主再投影进快照 —— 引擎不认识任何 UI 类型。
 */
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { requirePiBundle } from "./pi-loader.js";
import { mapSessionEvent } from "./pi-events.js";
import { scheduledCost } from "../util/pricing-index.js";
import { readSessionStats } from "../session/session-stats.js";
import {
	createWorktree,
	removeWorktree,
	resolveMainRepoRoot,
	runWorktreeGit,
	sanitizeBranchName,
	sanitizeWorktreeSlug,
} from "../files/worktree.js";
import type { SubagentEnginePort, SubagentRequest } from "./port.js";
import type { SubagentRunView } from "../protocol.js";

type AnyRecord = Record<string, unknown>;

const asRecord = (value: unknown): AnyRecord =>
	typeof value === "object" && value !== null ? (value as AnyRecord) : {};

/** 面板上能看的结果正文上限（子代理动辄几千字，快照不能跟着涨） */
const RESULT_CHARS = 4000;
/** 「正在跑的工具」那行摘要的上限：卡片里就一行，长了会撑破卡片 */
const ACTIVE_TOOL_CHARS = 160;
/** 存活记录上限：跑满一天的会话不该在内存里无限堆（面板只显示当前会话的，旧的其实是历史） */
const MAX_RUNS = 60;
/** 状态推进的节流：正文增量很频繁，面板只需要「大概每秒一次」的刷新 */
const EMIT_INTERVAL_MS = 300;
/**
 * 单个子代理的**墙钟**上限。
 *
 * `session.prompt()` 没有任何超时参数，模板里的 `maxTurns` 也只在 `message_end` 时才检查 ——
 * 一个卡在长工具调用 / provider 静默断流（不报错也不结束）的子会话可以永远挂着：
 * 它占着一个并发槽（超了上限就再也不会起新的）、持续烧 token，
 * 而且宿主侧只能靠用户手动点「停止」。
 */
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
/** 具备写入或命令执行能力的工具名：只要模板含其中任一项，并发写入时即触发 git worktree 隔离 */
const WRITE_CAPABLE_TOOLS = new Set(["edit", "write", "bash"]);

/** 判定一组工具白名单是否具备写文件 / 执行命令能力（只读档位仅含 read/grep/find/ls） */
export function isWriteCapableTools(tools: readonly string[]): boolean {
	return tools.some((tool) => WRITE_CAPABLE_TOOLS.has(tool.trim().toLowerCase()));
}

type IsolatedWorktree = {
	repoRoot: string;
	worktreePath: string;
	branch: string;
	baseOid: string;
};

type WorktreeInspection = {
	dirtyCount: number;
	commitsAhead: number;
	inspected: boolean;
};

/** 生成隔离 worktree 产物的结构化脚注，交给父 Agent 汇总与决定是否合并/清理 */
export function formatWorktreeArtifactFooter(info: {
	branch: string;
	worktreePath: string;
	dirtyCount: number;
	commitsAhead: number;
	inspected?: boolean;
}): string {
	const changeLine =
		info.inspected === false
			? "- 改动: 无法自动检测（已保守保留工作区与分支）"
			: `- 改动: ${info.dirtyCount} 个未提交文件 / ${info.commitsAhead} 个新提交`;
	return [
		"---",
		"[Worktree 隔离产物]",
		`- 分支: ${info.branch}`,
		`- 目录: ${info.worktreePath}`,
		changeLine,
		"- 提示: 请在汇总后决定是否合并该分支或通过 Worktree 菜单清理。",
	].join("\n");
}

function buildIsolatedWorktreePrompt(isolation: IsolatedWorktree): string {
	return [
		"## Git Worktree 隔离执行环境",
		"你当前运行在独立的 Git worktree 中（与主工作区及其他并发子代理物理隔离）：",
		`- 工作目录: ${isolation.worktreePath}`,
		`- 分支: ${isolation.branch}`,
		"所有文件修改都会保留在该隔离目录与分支中，不会直接覆盖主工作区。",
		"完成后请在最终报告中清晰总结你修改/新增的文件及主要改动点。",
	].join("\n");
}

async function resolveHeadCommitOid(cwd: string): Promise<string | null> {
	const res = await runWorktreeGit({
		cwd,
		args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (!res.ok) return null;
	const oid = res.stdout.trim();
	return /^[0-9a-f]{40}$/i.test(oid) ? oid : null;
}

async function inspectIsolatedWorktree(worktreePath: string, baseOid: string): Promise<WorktreeInspection> {
	const [statusRes, revListRes] = await Promise.all([
		runWorktreeGit({
			cwd: worktreePath,
			args: ["status", "--porcelain"],
			readOnly: true,
			timeoutMs: 10_000,
		}),
		baseOid
			? runWorktreeGit({
					cwd: worktreePath,
					args: ["rev-list", "--count", `${baseOid}..HEAD`],
					readOnly: true,
					timeoutMs: 10_000,
				})
			: Promise.resolve({ ok: false, code: null, stdout: "", stderr: "", timedOut: false }),
	]);
	if (!statusRes.ok || !revListRes.ok) {
		return { dirtyCount: 0, commitsAhead: 0, inspected: false };
	}
	const dirtyCount = statusRes.stdout
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line !== "").length;
	const parsedAhead = Number.parseInt(revListRes.stdout.trim(), 10);
	const commitsAhead = Number.isFinite(parsedAhead) && parsedAhead > 0 ? parsedAhead : 0;
	return { dirtyCount, commitsAhead, inspected: true };
}

type RunState = {
	view: SubagentRunView;
	controller: AbortController;
	session: {
		prompt: (text: string) => Promise<void>;
		abort: () => Promise<void>;
		dispose: () => void;
		isStreaming?: boolean;
		steer?: (text: string) => Promise<unknown>;
	} | null;
	/** 已结算（完成 / 失败 / 中止），迟到的事件不再改状态 */
	settled: boolean;
	assistantTurns: number;
};

type PiSubagentsOptions = {
	agentDir: string;
	/** 引擎自己的会话根（默认交给 SDK 决定） */
	sessionDir?: string;
	/** 初始并发上限（宿主读到设置后会再同步一次） */
	concurrency?: number;
	/** 单个子代理的墙钟上限（默认 20 分钟；测试可调小） */
	timeoutMs?: number;
	/**
	 * 取父会话（AgentSession）。子会话**沿用父会话的模型运行时与模型**：
	 *   - 模型运行时里带着父会话已经注册好的 provider（有的 provider 只有扩展里才有，
	 *     子会话 `noExtensions` 时自己解析不到 → 直接报「没有注册这个 api」）；
	 *   - 模型跟随主对话当前的选择，用户换模型不用再去改每个模板。
	 * 引擎内部通道（不是 port 的一部分）：port 只描述「起/停/订阅」，不往外漏 SDK 对象。
	 */
	getParentSession?: (conversationId: string) => unknown | null;
	/** 是否在并发写入子代理时自动创建隔离 git worktree（默认 true，可通过 POP_AGENT_SUBAGENT_WORKTREE=0 关闭） */
	autoIsolateWorktree?: () => boolean;
	onNotice?: (text: string, level?: "info" | "warn" | "error") => void;
	now?: () => number;
};

/**
 * 子会话不加载扩展（noExtensions）：由扩展注册的 provider（api 是扩展自己的实现）
 * 在子会话里就找不到 —— SDK 只会甩一句英文「No API provider registered for api: xxx」。
 * 这里补一句人话，否则用户看到一屏英文完全不知道下一步该干嘛。
 */
function explainError(message: string): string {
	if (/No API provider registered for api:/i.test(message)) {
		return `${message}\n（子代理会话不加载扩展：这个模型是由扩展提供的。换一个内置 provider 的模型，或在子代理模板里指定模型。）`;
	}
	return message;
}

/** 给定父会话文件，算出子代理的会话目录（与父会话并列，不进项目清单） */
function subagentSessionDir(parentSessionPath: string | null, fallbackDir?: string): string | undefined {
	if (!parentSessionPath) return fallbackDir;
	return join(dirname(parentSessionPath), basename(parentSessionPath, ".jsonl"), "subagents");
}

export function createPiSubagents(options: PiSubagentsOptions): SubagentEnginePort {
	const now = options.now ?? (() => Date.now());
	const runs = new Map<string, RunState>();
	const order: string[] = [];
	const queue: string[] = [];
	const listeners = new Set<(run: SubagentRunView) => void>();
	let limit = Math.max(1, options.concurrency ?? 4);
	let active = 0;
	const lastEmit = new Map<string, number>();
	/** 按主仓库根追踪当前活跃的写子代理 runId，用于并发写入自动隔离 worktree */
	const activeWriteByRepo = new Map<string, Set<string>>();

	function shouldAutoIsolateWorktree(): boolean {
		if (process.env.POP_AGENT_SUBAGENT_WORKTREE === "0") return false;
		return options.autoIsolateWorktree ? options.autoIsolateWorktree() : true;
	}

	function releaseActiveWrite(repoRoot: string | null, runId: string): void {
		if (!repoRoot) return;
		const set = activeWriteByRepo.get(repoRoot);
		if (!set) return;
		set.delete(runId);
		if (set.size === 0) activeWriteByRepo.delete(repoRoot);
	}

	async function acquireIsolatedWorktree(
		state: RunState,
		request: SubagentRequest,
	): Promise<{ repoRoot: string | null; isolation: IsolatedWorktree | null }> {
		if (!isWriteCapableTools(request.profile.tools) || !shouldAutoIsolateWorktree()) {
			return { repoRoot: null, isolation: null };
		}
		const repoRoot = await resolveMainRepoRoot(request.workspace);
		if (!repoRoot) return { repoRoot: null, isolation: null };

		if (state.controller.signal.aborted || state.settled) {
			return { repoRoot: null, isolation: null };
		}

		let set = activeWriteByRepo.get(repoRoot);
		if (!set) {
			set = new Set<string>();
			activeWriteByRepo.set(repoRoot, set);
		}
		const needsIsolation = set.size >= 1;
		set.add(state.view.id);
		if (!needsIsolation) {
			return { repoRoot, isolation: null };
		}

		const sourceHeadOid = await resolveHeadCommitOid(request.workspace);
		if (state.controller.signal.aborted || state.settled) {
			return { repoRoot, isolation: null };
		}

		const rawRunKey = state.view.id.replace(/^sub-/, "");
		const slugSuffix =
			sanitizeWorktreeSlug(rawRunKey).slice(0, 12) || sanitizeWorktreeSlug(state.view.id).slice(0, 12) || "run";
		const slug = `sub-${slugSuffix}`;
		const branchRole = sanitizeBranchName(request.profile.id || "agent") || "agent";
		const branchSuffix =
			sanitizeBranchName(rawRunKey).slice(0, 8) || sanitizeBranchName(state.view.id).slice(0, 8) || "run";
		const branch = `sub/${branchRole}/${branchSuffix}`;

		const created = await createWorktree({
			repoPath: repoRoot,
			slug,
			branch,
			baseRef: sourceHeadOid ?? "HEAD",
			ownerType: "session",
			ownerConversationId: request.conversationId,
		});
		if (!created.ok) {
			options.onNotice?.(
				`并发写入子代理 ${state.view.label}（${state.view.id}）创建隔离 worktree 失败，已回退到原工作区：${created.message}`,
				"warn",
			);
			return { repoRoot, isolation: null };
		}

		return {
			repoRoot,
			isolation: {
				repoRoot,
				worktreePath: created.worktree.path,
				branch: created.worktree.branch ?? branch,
				baseOid: created.worktree.head || sourceHeadOid || "",
			},
		};
	}

	async function finalizeIsolatedWorktree(
		state: RunState,
		isolation: IsolatedWorktree | null,
		appendFooter: boolean,
	): Promise<void> {
		if (!isolation) return;
		const inspection = await inspectIsolatedWorktree(isolation.worktreePath, isolation.baseOid);
		if (inspection.inspected && inspection.dirtyCount === 0 && inspection.commitsAhead === 0) {
			const removed = await removeWorktree({
				repoPath: isolation.repoRoot,
				worktreePath: isolation.worktreePath,
				force: false,
				deleteBranch: true,
			});
			if (!removed.ok) {
				options.onNotice?.(`清理空闲子代理 worktree 失败（${isolation.worktreePath}）：${removed.message}`, "warn");
			}
			return;
		}
		if (!appendFooter) return;
		const footer = formatWorktreeArtifactFooter({
			branch: isolation.branch,
			worktreePath: isolation.worktreePath,
			dirtyCount: inspection.dirtyCount,
			commitsAhead: inspection.commitsAhead,
			inspected: inspection.inspected,
		});
		const baseResult = state.view.result?.trim();
		state.view.result = baseResult ? `${baseResult}\n\n${footer}` : footer;
	}

	function emit(run: SubagentRunView): void {
		for (const listener of listeners) {
			try {
				listener({ ...run, tokens: run.tokens ? { ...run.tokens } : undefined });
			} catch {
				// 宿主侧抛错不能打断子代理
			}
		}
	}

	/** 节流推：状态跃迁（开始/结束/失败）永远立刻推，正文增量按 300ms 拢一次 */
	function publish(state: RunState, immediate = false): void {
		const at = now();
		const last = lastEmit.get(state.view.id) ?? 0;
		if (!immediate && at - last < EMIT_INTERVAL_MS) return;
		lastEmit.set(state.view.id, at);
		emit(state.view);
	}

	function settle(state: RunState, patch: Partial<SubagentRunView>): void {
		if (state.settled) return;
		state.settled = true;
		// 结算了就不再「正在跑某个工具」（最后一个工具可能没来得及报 tool_end）
		state.view = {
			...state.view,
			...patch,
			activeTool: undefined,
			canSteer: false,
			endedAt: patch.endedAt ?? now(),
		};
		publish(state, true);
	}

	function trim(): void {
		while (order.length > MAX_RUNS) {
			const oldest = order.shift();
			if (!oldest) break;
			const state = runs.get(oldest);
			if (state && state.view.status === "running") {
				order.push(oldest);
				break;
			}
			runs.delete(oldest);
			lastEmit.delete(oldest);
		}
	}

	/** 模板里的模型引用：`provider/model`，取不到就算了（不让切换失败把这次委派打死） */
	async function applyModel(session: AnyRecord, reference: string | undefined): Promise<string | undefined> {
		const wanted = reference?.trim();
		if (!wanted) return undefined;
		const runtime = session.modelRuntime as { getAvailable?: () => Promise<unknown[]> } | undefined;
		if (!runtime?.getAvailable) return undefined;
		const [provider, ...rest] = wanted.split("/");
		const modelId = rest.join("/");
		try {
			const available = (await runtime.getAvailable()) as Array<{ provider?: string; id?: string }>;
			const match = available.find(
				(item) => String(item.provider) === provider && (modelId === "" || String(item.id) === modelId),
			);
			if (!match) {
				options.onNotice?.(`子代理模板里的模型 ${wanted} 不可用，改用默认模型`, "warn");
				return undefined;
			}
			await (session as unknown as { setModel: (model: unknown) => Promise<void> }).setModel(match);
			return modelId === "" ? String((match as { id?: string }).id ?? "") : modelId;
		} catch {
			return undefined;
		}
	}

	/**
	 * 一次尝试：建子会话 → 喂任务 → 等它停。返回失败原因（成功为 null），不落状态。
	 *
	 * `withExtensions`：子代理默认不加载扩展（快、可控）。但有的 provider 是扩展注册的，
	 * 那种模型在「无扩展」的子会话里会报 `No API provider registered for api:` ——
	 * 这时由 execute 用 `withExtensions` 再试一次（失败发生在花 token 之前，代价很小）。
	 */
	async function attempt(
		state: RunState,
		request: SubagentRequest,
		withExtensions: boolean,
		isolation: IsolatedWorktree | null,
	): Promise<string | null> {
		const { DefaultResourceLoader, SessionManager, createAgentSession } = (await requirePiBundle()).codingAgent;
		const effectiveWorkspace = isolation ? isolation.worktreePath : request.workspace;
		const childDir = subagentSessionDir(request.parentSessionPath, options.sessionDir);
		const sessionManager = SessionManager.create(effectiveWorkspace, childDir, {
			id: `${state.view.id.replace(/^sub-/, "")}${withExtensions ? "-x" : ""}`,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: effectiveWorkspace,
			agentDir: options.agentDir,
			// 子代理是「干活的手」，不是另一个助手：技能 / 提示模板 / 主题 / 上下文文件都不加载
			noExtensions: !withExtensions,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			appendSystemPrompt: isolation
				? [request.profile.systemPrompt, buildIsolatedWorktreePrompt(isolation)]
				: [request.profile.systemPrompt],
		});
		await resourceLoader.reload();
		const thinking = request.profile.thinking as never;
		const parent = asRecord(options.getParentSession?.(request.conversationId) ?? null);
		const parentRuntime = parent.modelRuntime as never;
		const parentModel = parent.model as never;
		const { session } = await createAgentSession({
			cwd: effectiveWorkspace,
			agentDir: options.agentDir,
			resourceLoader,
			sessionManager,
			tools: request.profile.tools,
			// 沿用父会话的模型运行时（provider 注册在它上面）与当前模型
			...(parentRuntime ? { modelRuntime: parentRuntime } : {}),
			...(parentModel && !request.profile.model ? { model: parentModel } : {}),
			...(thinking ? { thinkingLevel: thinking } : {}),
		});
		state.session = session as unknown as RunState["session"];
		state.view.sessionPath = sessionManager.getSessionFile() ?? undefined;
		const resolvedModel = await applyModel(session as unknown as AnyRecord, request.profile.model);
		if (resolvedModel) state.view.model = resolvedModel;
		else {
			const model = (session as unknown as { model?: { provider?: string; id?: string } }).model;
			if (model) state.view.model = `${String(model.provider ?? "?")}/${String(model.id ?? "?")}`;
		}
		publish(state, true);
		if (state.controller.signal.aborted) return "已停止";

		let text = "";
		let errorText: string | null = null;
		let settled: () => void = () => undefined;
		const done = new Promise<void>((resolve) => {
			settled = resolve;
		});
		const off = session.subscribe((event: unknown) => {
			const mapped = mapSessionEvent(event);
			const record = asRecord(event);
			if (mapped) {
				if (mapped.type === "text_delta") {
					text += mapped.text;
					state.view.result = text.length > RESULT_CHARS ? text.slice(-RESULT_CHARS) : text;
					publish(state);
					return;
				}
				if (mapped.type === "tool_start") {
					state.view.toolCalls = (state.view.toolCalls ?? 0) + 1;
					// 记下「现在在跑哪个工具」：卡片点开就能回答「它此刻在干什么」。
					// 只留一行摘要（完整参数在主会话那边才有展开需求）—— 快照每 300ms 推一次，不能跟着膨胀。
					state.view.activeTool = {
						name: mapped.name,
						argsSummary: (mapped.argsSummary ?? "").slice(0, ACTIVE_TOOL_CHARS),
						startedAt: now(),
					};
					publish(state);
					return;
				}
				if (mapped.type === "tool_end") {
					// 跑完了：还挂着就是「上一个工具」，清掉（下一个 tool_start 会重新填）
					state.view.activeTool = undefined;
					publish(state);
					return;
				}
				if (mapped.type === "usage" && mapped.final) {
					const current = state.view.tokens ?? { input: 0, output: 0, total: 0 };
					state.view.tokens = {
						input: current.input + mapped.input,
						output: current.output + mapped.output,
						total: current.total + mapped.input + mapped.output + mapped.cacheRead + mapped.cacheWrite,
					};
					// 花费：和主会话的 turn-events 同一套顺序 —— 模型配了分时价就按那个算，否则用引擎给的。
					// 两边都不给时，收尾的 `adoptSessionCost` 会从子会话文件里补上来。
					const cost = scheduledCost(state.view.model, mapped, Date.now()) ?? mapped.cost;
					if (cost) state.view.cost = (state.view.cost ?? 0) + cost;
					publish(state);
					return;
				}
				if (mapped.type === "model") {
					state.view.model = mapped.model;
					return;
				}
				if (mapped.type === "error") {
					errorText = mapped.message;
					return;
				}
				return;
			}
			if (record.type === "message_end") {
				const message = asRecord(record.message);
				if (message.role === "assistant") {
					state.assistantTurns += 1;
					const limitTurns = request.profile.maxTurns;
					if (limitTurns && state.assistantTurns > limitTurns) {
						errorText = `超过模板允许的最大轮次（${limitTurns}）`;
						void session.abort().catch(() => undefined);
					}
				}
				return;
			}
			if (record.type === "agent_settled") settled();
		});
		try {
			/**
			 * 墙钟超时：`prompt()` 没有超时参数，卡住的子会话会一直占并发槽 + 烧 token。
			 * 到点先 abort（尽量让它正常收尾），并且**不再等 prompt 的 Promise** ——
			 * 真正卡死的会话那个 Promise 是永远不会 resolve 的。
			 */
			const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
			let timer: ReturnType<typeof setTimeout> | null = null;
			const deadline = new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					errorText = errorText ?? `子代理超时（超过 ${minutes} 分钟没有结束）`;
					void session.abort().catch(() => undefined);
					resolve();
				}, timeoutMs);
				timer.unref?.();
			});
			let promptError: unknown = null;
			const prompt = session.prompt(request.task).catch((error: unknown) => {
				promptError = error;
			});
			try {
				await Promise.race([prompt, deadline]);
			} finally {
				if (timer) clearTimeout(timer);
			}
			if (promptError !== null) throw promptError instanceof Error ? promptError : new Error(String(promptError));
			// prompt() 返回后仍可能有收尾事件：给它 50ms（与宿主侧同一套做法）
			await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 50))]);
		} finally {
			off();
			try {
				session.dispose();
			} catch {
				// 已经关掉了
			}
			state.session = null;
		}
		if (state.controller.signal.aborted) return "已停止";
		return errorText;
	}

	/**
	 * 收尾时用**子会话文件**校准花费（用户 2026-11-02：「子代理这块还缺一个总费用」）。
	 *
	 * 为什么不只靠过程中的 usage 事件：引擎不一定每条都带 `cost`
	 * （provider 没配价、或者 SDK 只在写盘时才算钱），于是 token 有、金额永远是空的。
	 * 但 pi 写进会话 JSONL 的那份 usage 是有的 —— 和顶部「会话信息」用同一份事实源，
	 * 取大的那个（两边都是「这一次运行的总花费」，不存在相加关系）。
	 */
	async function adoptSessionCost(view: SubagentRunView): Promise<void> {
		const stats = await readSessionStats(view.sessionPath ?? null).catch(() => null);
		const fromFile = stats?.cost ?? 0;
		const best = Math.max(view.cost ?? 0, fromFile);
		view.cost = best > 0 ? best : undefined;
	}

	async function execute(state: RunState, request: SubagentRequest): Promise<void> {
		state.view.status = "running";
		state.view.canSteer = true;
		state.view.startedAt = now();
		publish(state, true);
		let claimedRepoRoot: string | null = null;
		let isolation: IsolatedWorktree | null = null;
		let worktreeFinalized = false;
		try {
			const acquired = await acquireIsolatedWorktree(state, request);
			claimedRepoRoot = acquired.repoRoot;
			isolation = acquired.isolation;
			if (state.controller.signal.aborted || state.settled) {
				if (isolation) {
					worktreeFinalized = true;
					await finalizeIsolatedWorktree(state, isolation, false);
				}
				if (!state.settled) {
					settle(state, { status: "aborted", error: "已停止", result: state.view.result });
				}
				return;
			}
			let error = await attempt(state, request, false, isolation);
			// 扩展注册的 provider 在「无扩展」子会话里找不到：装上扩展再试一次
			if (error !== null && /No API provider registered for api:/i.test(error)) {
				state.view.tokens = undefined;
				state.view.toolCalls = undefined;
				state.view.result = undefined;
				state.assistantTurns = 0;
				error = await attempt(state, request, true, isolation);
			}
			await adoptSessionCost(state.view);
			worktreeFinalized = true;
			await finalizeIsolatedWorktree(state, isolation, true);
			if (state.controller.signal.aborted) {
				settle(state, { status: "aborted", error: "已停止", result: state.view.result });
			} else if (error !== null) {
				settle(state, { status: "failed", error: explainError(error), result: state.view.result });
			} else {
				settle(state, { status: "completed", result: state.view.result });
			}
		} catch (caught) {
			if (!worktreeFinalized && isolation) {
				worktreeFinalized = true;
				await finalizeIsolatedWorktree(state, isolation, true).catch(() => undefined);
			}
			settle(state, {
				status: "failed",
				error: caught instanceof Error ? caught.message : String(caught),
				result: state.view.result,
			});
		} finally {
			if (!worktreeFinalized && isolation) {
				await finalizeIsolatedWorktree(state, isolation, false).catch(() => undefined);
			}
			releaseActiveWrite(claimedRepoRoot, state.view.id);
			try {
				state.session?.dispose();
			} catch {
				// 已经关掉了
			}
			state.session = null;
			active -= 1;
			pump();
		}
	}

	function pump(): void {
		while (active < limit && queue.length > 0) {
			const id = queue.shift();
			if (!id) return;
			const state = runs.get(id);
			if (!state || state.settled) continue;
			const request = (state as RunState & { request?: SubagentRequest }).request;
			if (!request) continue;
			active += 1;
			void execute(state, request);
		}
	}

	/** 停掉一个在跑 / 在排队的子代理（留一个本地函数：对象方法不能依赖 `this`，宿主拿到的可能是代理） */
	async function interrupt(id: string): Promise<void> {
		const state = runs.get(id);
		if (!state) return;
		const at = queue.indexOf(id);
		if (at >= 0) queue.splice(at, 1);
		state.controller.abort();
		if (state.view.status === "queued" || !state.session) {
			settle(state, { status: "aborted", error: "已停止" });
			pump();
			return;
		}
		try {
			await state.session.abort();
		} catch {
			// 已经停了
		}
	}

	/** 向运行中的单个子代理发送中途纠偏（Pi 原生 session.steer） */
	async function steer(runId: string, text: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) throw new Error("纠偏指令不能为空");
		const state = runs.get(runId);
		if (!state) throw new Error("没有这个子代理");
		if (state.settled || state.view.status !== "running") {
			throw new Error("该子代理当前不在运行中，无法纠偏");
		}
		if (!state.session) {
			throw new Error("子代理刚启动，请 1 秒后再发纠偏");
		}
		if (typeof state.session.steer !== "function") {
			throw new Error("当前引擎不支持对运行中的子代理单独纠偏");
		}
		if (state.session.isStreaming === false) {
			throw new Error("子代理刚启动，请 1 秒后再发纠偏");
		}
		try {
			await state.session.steer(trimmed);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`发送纠偏失败：${message}`);
		}
		state.view = { ...state.view, lastSteer: trimmed.slice(0, 120) };
		publish(state, true);
	}

	return {
		async start(request) {
			const id = `sub-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
			const view: SubagentRunView = {
				id,
				conversationId: request.conversationId,
				profile: request.profile.id,
				label: request.profile.label,
				description: request.description,
				status: "queued",
				task: request.task,
				startedAt: now(),
				canSteer: true,
				...(request.profile.shape ? { shape: request.profile.shape } : {}),
			};
			const state: RunState = {
				view,
				controller: new AbortController(),
				session: null,
				settled: false,
				assistantTurns: 0,
			};
			(state as RunState & { request?: SubagentRequest }).request = request;
			runs.set(id, state);
			order.push(id);
			queue.push(id);
			trim();
			emit(view);
			pump();
			return { id };
		},

		interrupt,
		steer,

		get(id) {
			const state = runs.get(id);
			return state ? { ...state.view, tokens: state.view.tokens ? { ...state.view.tokens } : undefined } : null;
		},

		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		setConcurrency(next) {
			limit = Math.min(12, Math.max(1, Math.round(next)));
			pump();
		},

		async dispose() {
			for (const id of runs.keys()) {
				await interrupt(id).catch(() => undefined);
			}
			listeners.clear();
		},
	};
}
