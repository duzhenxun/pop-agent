/**
 * 跨引擎并行交叉验证协调器（子 Agent 卡片 + 方案 A 硬只读/无会话 + 附件透传）。
 *
 * 链路：
 *   1. 从当前会话提取上一轮问答（用户上一问 + 当前引擎上一答），并解析本次附带的图片/文件附件；
 *   2. 对用户 `@` 的一个或多个引擎（含自身）并行发起只读验证（同会话同引擎防重）：
 *      - 每个引擎以一张 `SubagentRunView` 子 Agent 卡片直接呈现在被验证的助手消息下方，
 *        实时展示运行状态、当前工具、工具次数、token/费用、流式输出预览，并支持卡片右上角直接停止；
 *      - 建会话透传 `ephemeral: true, readOnly: true`（Pi 只读工具白名单 + `--no-session`、
 *        Codex `sandbox: "read-only"` + `ephemeral: true`、Claude `disallowedTools` + `persistSession: false`、
 *        Agy `mode: "plan"` + 跳过项目库写回）；
 *      - 统一挂 `deny-writes` + `ask` 审批保护；
 *      - 硬超时与手动停止均通过 `Promise.race` + 宽限时间强制落定，单引擎卡死不阻塞批次汇总；
 *      - 严格跟踪 `turn_end.reason` 与 `error` 事件，部分正文 + 报错绝不误报成功；
 *      - `finally` 中调用 `closeSession` + `deleteSession`（带超时保护），非原生无会话引擎删除失败时显式告警；
 *   3. 同批次所有引擎落定后，聚合各方结论为一条结构化对比消息，自动回流到当前会话（`queue` 模式）。
 */
import { randomUUID } from "node:crypto";
import { clearUnattendedPolicy, setUnattendedPolicy } from "../approval/unattended.js";
import type { EngineEvent, EnginePort } from "../engine/port.js";
import type { AttachmentRef, EngineTaskItem, ProtocolError, SubagentRunView, UiMessage } from "../protocol.js";
import { resolveAttachments } from "./attachment-resolve.js";

const MAX_QUESTION_CHARS = 8_000;
const MAX_ANSWER_CHARS = 16_000;
const MAX_ENGINE_OUTPUT_CHARS = 12_000;
const MAX_CARD_PREVIEW_CHARS = 12_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_INTERRUPT_GRACE_MS = 3_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const STREAM_PUBLISH_INTERVAL_MS = 250;

const SUGGEST_LINE_RE = /^\s*\[\[action:suggest:[^\]]*\]\]\s*$/gm;

export type LastExchange = {
	question: string | null;
	answer: string;
	answerModel?: string;
};

export type VerifyTargetEntry = {
	name: string;
	label: string;
	engine: EnginePort;
	/** true = 引擎原生支持不落盘（pi / codex / claude / fake）；false = 先建临时会话、跑完调用 deleteSession 删除 */
	nativeNoSession?: boolean;
	/** 准备目标引擎会话审批模式（交叉验证默认全部放行 `allow`，允许自由执行验证脚本） */
	prepareVerifySession: (sessionId: string) => void;
	/** 清理临时会话在目标 runtime 上留下的审批模式记录 */
	cleanupSessionMeta: (sessionId: string) => void;
};

export type CrossEngineTaskKind = "verify" | "delegate" | "pk";

export type CrossEngineVerifyInput = {
	conversationId: string;
	workspace: string;
	sourceEngineName: string;
	sourceEngineLabel: string;
	messages: readonly UiMessage[];
	/** 允许显示的引擎白名单（空数组 = 不限制） */
	enabledEngines: readonly string[];
	/** 用户本次 @ 的目标引擎名列表 */
	engines: readonly string[];
	/** 可选：按引擎各自独立的任务拆分（支持一句消息里 @A 做 X @B 做 Y） */
	tasks?: readonly EngineTaskItem[];
	/** 用户跟在 @引擎 后面的补充说明 */
	instruction?: string;
	/** 用户原始输入文本 */
	rawText?: string;
	/** 模式：`verify` = 会话内 @ 委派/交叉验证（默认）；`pk` = 新问题多引擎独立作答并汇总对比 */
	mode?: "verify" | "pk";
	/** 用户本次随消息附带的图片/文件附件 */
	attachments?: AttachmentRef[];
};

export type CrossEngineVerifyStarted = {
	batchId: string;
	conversationId: string;
	engines: Array<{ name: string; label: string; runId: string }>;
};

export type EngineVerifyOutcome = {
	engineName: string;
	engineLabel: string;
	runId: string;
	status: "ok" | "failed" | "stopped";
	text: string;
	model?: string;
	durationMs: number;
	error?: string;
	nativeNoSession?: boolean;
	cleanupWarning?: string;
	/** 该引擎本次实际执行的任务类型（verify / delegate / pk） */
	taskKind?: CrossEngineTaskKind;
	/** 该引擎本次领到的任务指令（用于分工汇总时标明各自职责） */
	taskInstruction?: string;
	/** 该引擎本次的短任务标题 */
	taskTitle?: string;
};

export type VerifyUploadStore = {
	read: (id: string) => Promise<{ bytes: Buffer; mime: string } | null>;
	pathOf?: (id: string) => string | null | Promise<string | null>;
};

export type CrossEngineVerifyDeps = {
	/** 把单条跨引擎验证运行态写入子 Agent 卡片通道，并绑定卡片「停止」按钮回调 */
	publishRun: (run: SubagentRunView, onInterrupt?: () => Promise<void> | void) => void;
	resolveEngine: (name: string) => VerifyTargetEntry | null;
	deliverResult: (conversationId: string, text: string) => Promise<void>;
	notify: (text: string, level: "info" | "warn" | "error", conversationId?: string) => void;
	uploadStore?: VerifyUploadStore;
	canDeliver?: (conversationId: string) => boolean;
	timeoutMs?: number;
	interruptGraceMs?: number;
	cleanupTimeoutMs?: number;
	now?: () => number;
	log?: (text: string, meta?: Record<string, unknown>) => void;
};

function textOfUiMessage(message: UiMessage): string {
	return message.blocks
		.filter((block): block is { kind: "text"; text: string } => block.kind === "text")
		.map((block) => block.text)
		.join("\n\n")
		.trim();
}

function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n\n…（内容较长，已截断 ${text.length - limit} 字）`;
}

function stripSuggestionMarkers(text: string): string {
	return text.replace(SUGGEST_LINE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

async function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 从消息历史里提取「最近一轮完整问答」（最后一条有正文的助手回复 + 紧邻其前的用户提问） */
export function extractLastExchange(messages: readonly UiMessage[]): LastExchange | null {
	let answerIndex = -1;
	let answer = "";
	let answerModel: string | undefined;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (!message || message.role !== "assistant") continue;
		const text = textOfUiMessage(message);
		if (text !== "") {
			answerIndex = i;
			answer = text;
			answerModel = message.model;
			break;
		}
	}
	if (answerIndex < 0) return null;

	let question: string | null = null;
	for (let i = answerIndex - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (!message || message.role !== "user") continue;
		const text = textOfUiMessage(message);
		if (text !== "") {
			question = text;
			break;
		}
	}
	return { question, answer, ...(answerModel ? { answerModel } : {}) };
}

/** 构造发给目标引擎的只读交叉验证提示词 */
export function buildVerifyPrompt(options: {
	workspace: string;
	sourceEngineLabel: string;
	exchange: LastExchange;
	instruction?: string;
	imageCount?: number;
}): string {
	const instruction = options.instruction?.trim() || "";
	const questionBlock = options.exchange.question
		? truncateText(options.exchange.question, MAX_QUESTION_CHARS)
		: "（上一轮无显式用户提问记录，请直接基于下方方案/回答进行验证）";
	const answerBlock = truncateText(options.exchange.answer, MAX_ANSWER_CHARS);
	const modelHint = options.exchange.answerModel ? `（模型：${options.exchange.answerModel}）` : "";
	const imageNote =
		options.imageCount && options.imageCount > 0
			? `\n- 本次验证附带了 ${options.imageCount} 张图片，请结合附图一并核验。`
			: "";

	return [
		"你正在参与一次「独立交叉验证」任务，请站在严格审稿人视角核验下面这份回答/方案。",
		"",
		"【工作准则】",
		"- 严禁互相吹捧与客套：不要说「整体很扎实」「方向正确」「修订明显改善」「做得很好」等捧场话，不要顺着原回答的框架附和；把原回答视为待证伪的假设，只按你自己的独立逻辑、代码事实与实测/查询数据说话。",
		`- 工作区目录：${options.workspace}（仅当原问题涉及该目录的代码或文件时才读取；若原问题属于公开知识、市场/数据或方法论分析，无需无故扫描工作区目录）`,
		`- 允许自由核验：你可以联网查询、读取文件、编写并运行临时验证脚本（临时文件优先放 /tmp）来实测数据与结论，但不要改动用户项目源码。${imageNote}`,
		"- 严禁派生子代理（不要调用 spawn_agent / invoke_subagent / Agent 等委派工具），必须独立一次完成。",
		"- 合并工具调用以提速：能用一条脚本一次拉取并算完的数据，不要拆成多次串行工具调用；控制在 1–2 分钟内收敛并输出最终结论，不要输出任何 `[[action:suggest:...]]` 标记。",
		"",
		"【用户的上一轮问题】",
		questionBlock,
		"",
		`【原引擎 ${options.sourceEngineLabel}${modelHint} 的回答/方案】`,
		answerBlock,
		"",
		"【本次验证要求】",
		instruction !== ""
			? instruction
			: "请仅基于你自己的独立逻辑、实测计算或查询到的数据逐项核验：1) 哪些数据、算术、事实或因果成立，给出你的复算/来源依据；2) 哪些存在错误、口径偏差、过度推演或未证实假设；3) 给出你独立的最终判断。",
	].join("\n");
}

const VERIFY_INTENT_RE =
	/验证|核验|复核|交叉|审稿|评审|审查|检查|核查|校验|挑刺|找茬|有没有问题|靠不靠谱|可不可行|对不对|准不准|错没错|\b(verify|review|audit|fact[- ]?check|double[- ]?check|sanity[- ]?check)\b/i;

const DELEGATE_CREATION_RE =
	/帮我?(?:出|写|画|做|设计|生成|起草|重构|实现|搭建|拟定|规划|列|给|整理)(?:一[份套版个条])?|(?:出|写|设计|生成|起草)(?:一[份套版个])?(?:技术)?(?:架构|方案|文档|设计|代码|脚本|计划|清单|报告)|\b(design|architect|write|draft|implement|build|create|generate|propose)\b/i;

/**
 * 判定单个被 `@` 引擎的任务语义：
 *   - `pk` 模式固定为同题 PK；
 *   - 留空指令（仅 `@Codex`）默认视为「交叉验证上一轮回答」；
 *   - 明确要求出方案/写架构/做调研等新产出 → 通用委派 `delegate`；
 *   - 明确要求核验/评审/检查且当前会话有上一轮回答 → 交叉验证 `verify`。
 */
export function classifyCrossEngineTaskKind(options: {
	mode?: "verify" | "pk";
	instruction?: string;
	hasExchange: boolean;
}): CrossEngineTaskKind {
	if (options.mode === "pk") return "pk";
	const clean = (options.instruction ?? "").trim();
	if (!options.hasExchange) return "delegate";
	if (clean === "") return "verify";
	if (DELEGATE_CREATION_RE.test(clean)) return "delegate";
	return VERIFY_INTENT_RE.test(clean) ? "verify" : "delegate";
}

/** 构造发给被委派子代理的通用任务提示词（用户指令第一优先，主会话上下文仅作可选参考） */
export function buildDelegatePrompt(options: {
	workspace: string;
	sourceEngineLabel: string;
	exchange: LastExchange | null;
	instruction: string;
	imageCount?: number;
}): string {
	const taskText = truncateText(
		options.instruction.trim() || "请结合附带文件完成用户委派的任务。",
		MAX_QUESTION_CHARS,
	);
	const imageNote =
		options.imageCount && options.imageCount > 0
			? `\n- 本次任务附带了 ${options.imageCount} 张图片，请结合附图一并完成。`
			: "";

	const lines = [
		"你正在作为被委派的子代理执行用户的专项任务，请完全独立、直接、高质量地完成下方要求。",
		"",
		"【工作准则】",
		"- 严禁客套与空泛铺垫，直接基于你的独立工程判断、代码事实或实测/查询结果给出清晰、可落地的产出。",
		`- 工作区目录：${options.workspace}（仅当任务涉及该目录的代码或文件时才读取；若任务属于通用架构设计、公开知识或方法论分析，无需无故扫描工作区目录）`,
		`- 允许自由调研与验证：你可以联网查询、读取文件、编写并运行临时脚本（临时文件优先放 /tmp），但不要改动用户项目源码。${imageNote}`,
		"- 严禁派生子代理（不要调用 spawn_agent / invoke_subagent / Agent 等委派工具），必须独立一次完成。",
		"- 合并工具调用以提速，控制在 1–2 分钟内收敛并输出最终结果，不要输出任何 `[[action:suggest:...]]` 标记。",
		"",
		"【本次委派任务】",
		taskText,
	];

	if (options.exchange) {
		const modelHint = options.exchange.answerModel ? `（模型：${options.exchange.answerModel}）` : "";
		lines.push(
			"",
			"【当前主会话最近上下文（仅供参考）】",
			"仅当上方任务明确引用了当前讨论内容（如「基于上面的需求」「接着刚才的方案」）时参考；如果上方任务是全新独立问题，请直接按任务本身作答，不要强行点评或复述下方内容。",
		);
		if (options.exchange.question) {
			lines.push("", "用户上一轮提问：", truncateText(options.exchange.question, 4_000));
		}
		lines.push(
			"",
			`主引擎 ${options.sourceEngineLabel}${modelHint} 上一轮回复：`,
			truncateText(options.exchange.answer, 8_000),
		);
	}

	return lines.join("\n");
}

function formatDuration(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function compactCardDescription(
	label: string,
	instruction?: string,
	taskKind: CrossEngineTaskKind = "delegate",
): string {
	const clean = (instruction ?? "").replace(/\s+/g, " ").trim();
	if (clean === "") {
		if (taskKind === "pk") return "同题 PK";
		if (taskKind === "verify") return "交叉验证上一轮";
		return label;
	}
	return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
}

/** 把通用子代理委派（含单引擎委派、多引擎同题并行、多引擎各自独立分工）的结果聚合成回流消息 */
export function formatAggregatedDelegateMessage(options: {
	outcomes: readonly EngineVerifyOutcome[];
	instruction?: string;
	rawText?: string;
	hasPerEngineTasks?: boolean;
	sourceEngineLabel?: string;
}): string {
	const labels = options.outcomes.map((item) => item.engineLabel).join("、");
	const allNativeNoSession = options.outcomes.every((item) => item.nativeNoSession === true);
	const sessionNote = allNativeNoSession
		? "原生无会话模式"
		: "原生无会话 / 临时会话完成后已尝试清理";
	const single = options.outcomes.length === 1;
	const isSplitTasks = options.hasPerEngineTasks === true && options.outcomes.length > 1;
	const headerLines = [
		single
			? `[跨引擎子代理委派完成] 已完成对 ${labels} 的子代理委派任务（${sessionNote}）。`
			: isSplitTasks
				? `[跨引擎子代理分工汇总] 已并行完成 ${options.outcomes.length} 个引擎（${labels}）的各自独立任务（${sessionNote}）。`
				: `[跨引擎子代理委派汇总] 已并行完成 ${options.outcomes.length} 个引擎（${labels}）的委派任务（${sessionNote}）。`,
	];
	if (options.rawText?.trim()) {
		headerLines.push(`用户发起指令：${options.rawText.trim()}`);
	} else if (options.instruction?.trim()) {
		headerLines.push(`委派任务：${options.instruction.trim()}`);
	}

	const sections = options.outcomes.map((outcome) => {
		const metaParts = [formatDuration(outcome.durationMs)];
		if (outcome.model) metaParts.unshift(outcome.model);
		const meta = `（${metaParts.join(" · ")}）`;
		const warnings = outcome.cleanupWarning ? `\n\n> ⚠️ ${outcome.cleanupWarning}` : "";
		const shortTask = (outcome.taskTitle ?? outcome.taskInstruction ?? "").replace(/\s+/g, " ").trim();
		const taskSuffix =
			shortTask !== ""
				? `（任务：${shortTask.length > 48 ? `${shortTask.slice(0, 48)}…` : shortTask}）`
				: outcome.taskKind === "verify"
					? "（任务：交叉验证上一轮）"
					: "";

		if (outcome.status === "ok") {
			const body =
				outcome.text.trim() !== ""
					? truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)
					: "（该引擎未返回正文内容）";
			return `### 委派 ${outcome.engineLabel}${taskSuffix} ${meta}\n${body}${warnings}`;
		}
		if (outcome.status === "stopped") {
			const partial =
				outcome.text.trim() !== ""
					? `\n\n以下为停止前的部分输出（不完整）：\n${truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)}`
					: "";
			return `### 委派 ${outcome.engineLabel}${taskSuffix} 已停止 ${meta}\n${outcome.error || "该引擎的委派任务已被手动停止。"}${partial}${warnings}`;
		}
		const partial =
			outcome.text.trim() !== ""
				? `\n\n以下为报错前的部分输出（仅供参考，不完整）：\n${truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)}`
				: "";
		return `### 委派 ${outcome.engineLabel}${taskSuffix} 执行失败 ${meta}\n原因：${outcome.error || "未知错误"}${partial}${warnings}`;
	});

	const hostLabel = options.sourceEngineLabel?.trim() ? `（${options.sourceEngineLabel.trim()}）` : "";
	const closingLines = single
		? [
				`请你作为当前主会话引擎${hostLabel}，承接以上子代理委派结果回复用户：`,
				"1. 若子代理已给出完整产出（如架构设计、方案或分析），请直接提炼核心要点、做关键补充或风险提示，不要机械复述全文；",
				"2. 若发现事实错误、遗漏或与当前项目现状不符之处，直接指出并修正；",
				"3. 给出清晰的下一步推进建议（如是否继续细化或落地实施）。",
			]
		: isSplitTasks
			? [
					`请你作为当前主会话引擎${hostLabel}，按各引擎各自负责的子任务整合以上产出：`,
					"1. 对照每家领到的独立分工，把各部分串联成一份结构统一、可直接落地的整体方案/结论；",
					"2. 若不同引擎的产出之间存在前提冲突、接口不一致或遗漏，直接指出并给出你的裁决；",
					"3. 禁止客套与机械复读，直接输出整合后的结果。",
				]
			: [
					`请你作为当前主会话引擎${hostLabel}，综合对比以上各引擎的独立产出：`,
					"1. 提炼各家的核心思路、关键差异与各自优缺点；",
					"2. 禁止客套或各打五十大板，直接给出你的综合推荐方案或最终结论。",
				];

	return [headerLines.join("\n"), "", ...sections.flatMap((section) => [section, ""]), "---", ...closingLines].join(
		"\n",
	);
}

/** 把同批次所有引擎的验证结果聚合成一条回流给当前引擎的消息 */
export function formatAggregatedVerifyMessage(options: {
	outcomes: readonly EngineVerifyOutcome[];
	instruction?: string;
	rawText?: string;
}): string {
	const labels = options.outcomes.map((item) => item.engineLabel).join("、");
	const allNativeNoSession = options.outcomes.every((item) => item.nativeNoSession === true);
	const sessionNote = allNativeNoSession
		? "原生无会话模式"
		: "原生无会话 / 临时会话完成后已尝试清理";
	const headerLines = [
		`[跨引擎交叉验证汇总] 已并行完成 ${options.outcomes.length} 个引擎（${labels}）的独立验证（${sessionNote}）。`,
	];
	if (options.rawText?.trim()) {
		headerLines.push(`用户发起指令：${options.rawText.trim()}`);
	} else if (options.instruction?.trim()) {
		headerLines.push(`验证重点：${options.instruction.trim()}`);
	}

	const sections = options.outcomes.map((outcome) => {
		const metaParts = [formatDuration(outcome.durationMs)];
		if (outcome.model) metaParts.unshift(outcome.model);
		const meta = `（${metaParts.join(" · ")}）`;
		const warnings = outcome.cleanupWarning ? `\n\n> ⚠️ ${outcome.cleanupWarning}` : "";

		if (outcome.status === "ok") {
			const body =
				outcome.text.trim() !== ""
					? truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)
					: "（该引擎未返回正文内容）";
			return `### ${outcome.engineLabel} 验证意见 ${meta}\n${body}${warnings}`;
		}
		if (outcome.status === "stopped") {
			const partial =
				outcome.text.trim() !== ""
					? `\n\n以下为停止前的部分输出（不完整）：\n${truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)}`
					: "";
			return `### ${outcome.engineLabel} 验证已停止 ${meta}\n${outcome.error || "该引擎的验证任务已被手动停止。"}${partial}${warnings}`;
		}
		const partial =
			outcome.text.trim() !== ""
				? `\n\n以下为报错前的部分输出（仅供参考，不完整）：\n${truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)}`
				: "";
		return `### ${outcome.engineLabel} 验证失败 ${meta}\n原因：${outcome.error || "未知错误"}${partial}${warnings}`;
	});

	return [
		headerLines.join("\n"),
		"",
		...sections.flatMap((section) => [section, ""]),
		"---",
		"请你（当前引擎）结合以上独立交叉验证意见，对照你上一轮的回答/方案做事实与逻辑裁决：",
		"1. 禁止客套、互相吹捧或无原则附和（不要说「审得很到位/很扎实」之类的话）；",
		"2. 只按独立逻辑与可复核证据/实测数据逐条判断：哪些指正有硬证据支持必须修正、哪些对方也有偏差或分歧并给出你的依据；",
		"3. 直接输出修正后的最终结论或方案。",
	].join("\n");
}

/** 构造「多引擎同题对比（PK）」提示词：每个引擎独立作答，不做互相吹捧 */
export function buildPkPrompt(options: {
	workspace: string;
	question: string;
	imageCount?: number;
}): string {
	const questionBlock = truncateText(options.question.trim() || "请结合附带文件回答用户问题。", MAX_QUESTION_CHARS);
	const imageNote =
		options.imageCount && options.imageCount > 0
			? `\n- 本次提问附带了 ${options.imageCount} 张图片，请结合附图作答。`
			: "";
	return [
		"你正在参与一次「多引擎同题独立作答（PK）」，请完全独立、直接、高质量地回答下方问题。",
		"",
		"【工作准则】",
		`- 工作区目录：${options.workspace}（仅当问题涉及该目录的代码或文件时才读取；严禁修改用户项目源码）${imageNote}`,
		"- 先给清晰结论，再给关键依据、可执行方案或取舍利弊，避免空泛套话；",
		"- 严禁派生子代理，不要输出任何 `[[action:suggest:...]]` 标记。",
		"",
		"【用户问题】",
		questionBlock,
	].join("\n");
}

/** 把同题 PK 各引擎的独立回答聚合成结构化对比消息回流给主会话（以当前主引擎为主视角做最终综合） */
export function formatAggregatedPkMessage(options: {
	outcomes: readonly EngineVerifyOutcome[];
	question?: string;
	sourceEngineLabel?: string;
}): string {
	const labels = options.outcomes.map((item) => item.engineLabel).join("、");
	const headerLines = [`[多引擎同题对比 PK] 已并行完成 ${options.outcomes.length} 个引擎（${labels}）的独立作答。`];
	if (options.question?.trim()) {
		headerLines.push(`原问题：${truncateText(options.question.trim(), 1200)}`);
	}
	const sections = options.outcomes.map((outcome) => {
		const metaParts = [formatDuration(outcome.durationMs)];
		if (outcome.model) metaParts.unshift(outcome.model);
		const meta = `（${metaParts.join(" · ")}）`;
		const warnings = outcome.cleanupWarning ? `\n\n> ⚠️ ${outcome.cleanupWarning}` : "";
		if (outcome.status === "ok") {
			const body =
				outcome.text.trim() !== ""
					? truncateText(outcome.text.trim(), MAX_ENGINE_OUTPUT_CHARS)
					: "（该引擎未返回正文内容）";
			return `### ${outcome.engineLabel} 独立回答 ${meta}\n${body}${warnings}`;
		}
		if (outcome.status === "stopped") {
			return `### ${outcome.engineLabel} 已停止 ${meta}\n${outcome.error || "该引擎的 PK 任务已被手动停止。"}${warnings}`;
		}
		return `### ${outcome.engineLabel} 执行失败 ${meta}\n原因：${outcome.error || "未知错误"}${warnings}`;
	});
	const hostLabel = options.sourceEngineLabel?.trim() ? `（${options.sourceEngineLabel.trim()}）` : "";
	return [
		headerLines.join("\n"),
		"",
		...sections.flatMap((section) => [section, ""]),
		"---",
		`请你作为当前主会话引擎${hostLabel}，以你的主观点综合审视以上各引擎的独立回答并给出最终结论：`,
		"1. 先给出你作为主视角的核心判断与立场（不要流于各打五十大板）；",
		"2. 用简明要点或对比表列出各家核心结论、关键分歧与各自盲区或错误；",
		"3. 取长补短，给出综合后的最优可执行方案或最终答案。",
	].join("\n");
}

export function createCrossEngineVerifier(deps: CrossEngineVerifyDeps) {
	const now = deps.now ?? Date.now;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
	const interruptGraceMs = deps.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
	const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
	/** 同会话正在跑交叉验证的引擎集合（防止重复连点开多批同引擎任务） */
	const runningByConversation = new Map<string, Set<string>>();

	const markRunning = (conversationId: string, engineName: string): void => {
		let set = runningByConversation.get(conversationId);
		if (!set) {
			set = new Set();
			runningByConversation.set(conversationId, set);
		}
		set.add(engineName);
	};

	const clearRunning = (conversationId: string, engineName: string): void => {
		const set = runningByConversation.get(conversationId);
		if (!set) return;
		set.delete(engineName);
		if (set.size === 0) runningByConversation.delete(conversationId);
	};

	const runOneEngine = async (options: {
		target: VerifyTargetEntry;
		runId: string;
		conversationId: string;
		workspace: string;
		prompt: string;
		images: Array<{ data: string; mimeType: string }>;
		description: string;
		taskSummary: string;
		taskKind: CrossEngineTaskKind;
		taskInstruction?: string;
		taskTitle?: string;
		startedAt: number;
		abortState: {
			stopped: boolean;
			stopReason?: string;
			activeSessionId: string | null;
			onStopRequested?: () => void;
		};
		onInterrupt: () => Promise<void>;
	}): Promise<EngineVerifyOutcome> => {
		const {
			target,
			runId,
			conversationId,
			workspace,
			prompt,
			images,
			description,
			taskSummary,
			taskKind,
			taskInstruction,
			taskTitle,
			startedAt,
			abortState,
			onInterrupt,
		} = options;
		const initialSessionId = `verify-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		let activeSessionId: string | null = null;
		let deleteHandle: string | null = null;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
		let graceTimer: ReturnType<typeof setTimeout> | null = null;
		let streamPushTimer: ReturnType<typeof setTimeout> | null = null;
		let timedOut = false;
		let cleanupWarning: string | undefined;

		const finalizedSegments: string[] = [];
		let currentSegment = "";
		let thinkingBuf = "";
		const recentTools: string[] = [];
		let usedModel: string | undefined;
		let lastError: string | null = null;
		let deniedToolReason: string | null = null;
		let turnEndReason: "done" | "interrupted" | "error" | null = null;
		let toolCalls = 0;
		let activeTool: SubagentRunView["activeTool"] | undefined;
		let inputTokens = 0;
		let outputTokens = 0;
		let totalCost = 0;
		let hasCost = false;

		const flushSegment = (): void => {
			if (currentSegment.trim() !== "") {
				finalizedSegments.push(currentSegment);
			}
			currentSegment = "";
		};

		const currentPreviewText = (): string => {
			const parts = currentSegment.trim() !== "" ? [...finalizedSegments, currentSegment] : finalizedSegments;
			const body = stripSuggestionMarkers(parts.join("\n\n"));
			const thought = thinkingBuf.trim();
			// 运行中正文尚未出来时，展示实时模型想法 + 工具步骤，避免长时间显示「还没有输出」
			if (body === "") {
				const blocks: string[] = [];
				if (recentTools.length > 0) {
					blocks.push(`【工具进度】\n${recentTools.slice(-6).join("\n")}`);
				}
				if (thought !== "") {
					const tailThought = thought.length > 3_000 ? `…${thought.slice(-3_000)}` : thought;
					blocks.push(`【💭 模型想法】\n${tailThought}`);
				}
				return truncateText(blocks.join("\n\n"), MAX_CARD_PREVIEW_CHARS);
			}
			if (thought !== "" && activeTool) {
				const tailThought = thought.length > 600 ? `…${thought.slice(-600)}` : thought;
				return truncateText(`${body}\n\n---\n【💭 当前想法】\n${tailThought}`, MAX_CARD_PREVIEW_CHARS);
			}
			return truncateText(body, MAX_CARD_PREVIEW_CHARS);
		};

		const publishCard = (
			status: SubagentRunView["status"],
			extra: { endedAt?: number; result?: string; error?: string } = {},
		): void => {
			if (streamPushTimer) {
				clearTimeout(streamPushTimer);
				streamPushTimer = null;
			}
			const totalTokens = inputTokens + outputTokens;
			const view: SubagentRunView = {
				id: runId,
				conversationId,
				profile: `cross-verify:${target.name}`,
				label: target.label,
				description,
				status,
				task: taskSummary,
				startedAt,
				...(extra.endedAt !== undefined ? { endedAt: extra.endedAt } : {}),
				...(usedModel ? { model: usedModel } : {}),
				...(totalTokens > 0 ? { tokens: { input: inputTokens, output: outputTokens, total: totalTokens } } : {}),
				...(hasCost && totalCost > 0 ? { cost: totalCost } : {}),
				...(toolCalls > 0 ? { toolCalls } : {}),
				...(status === "running" && activeTool ? { activeTool } : {}),
				...(extra.result !== undefined && extra.result !== "" ? { result: extra.result } : {}),
				...(extra.error !== undefined && extra.error !== "" ? { error: extra.error } : {}),
			};
			deps.publishRun(view, status === "running" ? onInterrupt : undefined);
		};

		const scheduleStreamPublish = (): void => {
			if (streamPushTimer) return;
			streamPushTimer = setTimeout(() => {
				streamPushTimer = null;
				if (!abortState.stopped && !timedOut) {
					publishCard("running", { result: currentPreviewText() });
				}
			}, STREAM_PUBLISH_INTERVAL_MS);
			streamPushTimer.unref?.();
		};

		const buildOutcome = (
			status: EngineVerifyOutcome["status"],
			text: string,
			error?: string,
		): EngineVerifyOutcome => ({
			engineName: target.name,
			engineLabel: target.label,
			runId,
			status,
			text,
			...(usedModel ? { model: usedModel } : {}),
			durationMs: now() - startedAt,
			...(error ? { error } : {}),
			...(target.nativeNoSession !== undefined ? { nativeNoSession: target.nativeNoSession } : {}),
			...(cleanupWarning ? { cleanupWarning } : {}),
			taskKind,
			...(taskInstruction ? { taskInstruction } : {}),
			...(taskTitle ? { taskTitle } : {}),
		});

		const runCleanup = async (): Promise<void> => {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = null;
			}
			if (graceTimer) {
				clearTimeout(graceTimer);
				graceTimer = null;
			}
			if (streamPushTimer) {
				clearTimeout(streamPushTimer);
				streamPushTimer = null;
			}
			activeTool = undefined;
			if (activeSessionId) {
				const sid = activeSessionId;
				clearUnattendedPolicy(sid);
				target.cleanupSessionMeta(sid);
				if (target.engine.closeSession) {
					await withTimeout(target.engine.closeSession(sid), cleanupTimeoutMs, "closeSession 超时").catch(
						() => undefined,
					);
				}
			}
			// 方案 A 清理：非原生无会话引擎跑完必须删除临时会话，删除失败显式记录告警，不静默吞掉
			if (deleteHandle && target.engine.deleteSession) {
				try {
					await withTimeout(target.engine.deleteSession(deleteHandle), cleanupTimeoutMs, "deleteSession 超时");
				} catch (error) {
					if (target.nativeNoSession !== true) {
						const msg = error instanceof Error ? error.message : String(error);
						cleanupWarning = `临时会话清理失败（${msg}），目标引擎历史中可能仍有残留`;
						deps.log?.("跨引擎验证临时会话清理失败", {
							engine: target.name,
							deleteHandle,
							message: msg,
						});
					}
				}
			}
			clearRunning(conversationId, target.name);
		};

		const formatCardFailure = (reason: string, partialText: string): string => {
			const parts = [reason];
			if (partialText !== "") {
				parts.push(`以下为报错前的部分输出（仅供参考，不完整）：\n${truncateText(partialText, MAX_CARD_PREVIEW_CHARS)}`);
			}
			if (cleanupWarning) parts.push(`⚠️ ${cleanupWarning}`);
			return parts.join("\n\n");
		};

		try {
			const created = await withTimeout(
				target.engine.createSession({
					sessionId: initialSessionId,
					workspace,
					ephemeral: true,
				}),
				Math.min(timeoutMs, 60_000),
				"创建临时验证会话超时",
			);
			activeSessionId = created.sessionId ?? initialSessionId;
			abortState.activeSessionId = activeSessionId;
			deleteHandle = created.engineSessionId ?? created.sessionPath ?? null;

			// 交叉验证默认全部放行（不进只读沙盒、不拦验证脚本），免得目标引擎因拉数据/跑脚本被拒而提前中止
			setUnattendedPolicy(activeSessionId, "allow");
			target.prepareVerifySession(activeSessionId);

			if (abortState.stopped) {
				const reason = abortState.stopReason ?? "手动停止";
				await runCleanup();
				publishCard("aborted", {
					endedAt: now(),
					result: cleanupWarning ? `${reason}\n\n⚠️ ${cleanupWarning}` : reason,
				});
				return buildOutcome("stopped", "", reason);
			}

			const onEvent = (event: EngineEvent): void => {
				switch (event.type) {
					case "text_delta":
						currentSegment += event.text;
						scheduleStreamPublish();
						break;
					case "thinking_delta":
						thinkingBuf += event.text;
						if (thinkingBuf.length > 12_000) thinkingBuf = thinkingBuf.slice(-8_000);
						scheduleStreamPublish();
						break;
					case "text_end": {
						const authoritative = event.text.trim() !== "" ? event.text : currentSegment;
						if (authoritative !== "") {
							finalizedSegments.push(authoritative);
						}
						currentSegment = "";
						scheduleStreamPublish();
						break;
					}
					case "tool_start":
						flushSegment();
						toolCalls += 1;
						activeTool = { name: event.name, argsSummary: event.argsSummary, startedAt: now() };
						recentTools.push(
							`⚙ ${event.name}${event.argsSummary ? ` ${event.argsSummary.replace(/\s+/g, " ").slice(0, 90)}` : ""}`,
						);
						if (recentTools.length > 12) recentTools.shift();
						publishCard("running", { result: currentPreviewText() });
						break;
					case "tool_end":
						if (recentTools.length > 0) {
							const lastIdx = recentTools.length - 1;
							const prefix = event.status === "failed" ? "✗" : "✓";
							recentTools[lastIdx] = (recentTools[lastIdx] ?? "").replace(/^⚙/, prefix);
						}
						activeTool = undefined;
						if (event.status === "failed" && /user denied|permission check failed|declined/i.test(event.output)) {
							deniedToolReason = event.output.replace(/\s+/g, " ").trim().slice(0, 180);
						}
						publishCard("running", { result: currentPreviewText() });
						break;
					case "usage":
						if (event.final !== false) {
							inputTokens += Math.max(0, event.input);
							outputTokens += Math.max(0, event.output);
							if (typeof event.cost === "number" && Number.isFinite(event.cost)) {
								totalCost += event.cost;
								hasCost = true;
							}
						}
						break;
					case "model":
						usedModel = event.model;
						publishCard("running", { result: currentPreviewText() });
						break;
					case "error":
						lastError = event.message;
						break;
					case "turn_end":
						turnEndReason = event.reason;
						break;
					default:
						break;
				}
			};

			// 硬超时 & 手动停止硬落定：中断后最多再等 interruptGraceMs，绝不让单个卡死引擎拖住整批汇总
			let forceSettle: ((kind: "timeout" | "stopped") => void) | null = null;
			const deadlinePromise = new Promise<{ kind: "timeout" | "stopped" }>((resolve) => {
				forceSettle = (kind) => resolve({ kind });
			});

			const triggerHardGrace = (kind: "timeout" | "stopped"): void => {
				if (graceTimer) return;
				graceTimer = setTimeout(() => {
					graceTimer = null;
					forceSettle?.(kind);
				}, interruptGraceMs);
			};

			abortState.onStopRequested = () => triggerHardGrace("stopped");

			timeoutTimer = setTimeout(() => {
				timedOut = true;
				if (activeSessionId) {
					void target.engine.interrupt(activeSessionId).catch(() => undefined);
				}
				triggerHardGrace("timeout");
			}, timeoutMs);

			const sendPromise = target.engine.sendMessage(
				activeSessionId,
				prompt,
				onEvent,
				images.length > 0 ? { images } : undefined,
			);
			// 防止强制退出后孤儿 promise 稍后 reject 引发 unhandledRejection
			sendPromise.catch(() => undefined);

			const raceOutcome = await Promise.race([
				sendPromise.then(
					() => ({ kind: "settled" as const }),
					(error: unknown) => ({ kind: "rejected" as const, error }),
				),
				deadlinePromise,
			]);

			if (raceOutcome.kind === "rejected") {
				throw raceOutcome.error;
			}

			flushSegment();
			const finalText = stripSuggestionMarkers(finalizedSegments.join("\n\n"));
			await runCleanup();

			const finishedAt = now();
			if (abortState.stopped || raceOutcome.kind === "stopped") {
				const reason = abortState.stopReason ?? "手动停止";
				const bodyParts = [reason];
				if (finalText !== "") bodyParts.push(truncateText(finalText, MAX_CARD_PREVIEW_CHARS));
				if (cleanupWarning) bodyParts.push(`⚠️ ${cleanupWarning}`);
				publishCard("aborted", { endedAt: finishedAt, result: bodyParts.join("\n\n") });
				return buildOutcome("stopped", finalText, reason);
			}
			if (timedOut || raceOutcome.kind === "timeout") {
				const reason = `验证超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`;
				publishCard("failed", { endedAt: finishedAt, error: formatCardFailure(reason, finalText) });
				return buildOutcome("failed", finalText, reason);
			}
			if (turnEndReason === "error" || lastError !== null) {
				const reason = lastError ?? "引擎异常结束（turn_end: error）";
				publishCard("failed", { endedAt: finishedAt, error: formatCardFailure(reason, finalText) });
				return buildOutcome("failed", finalText, reason);
			}
			if (turnEndReason === "interrupted") {
				const reason = "验证被引擎中断";
				const bodyParts = [reason];
				if (finalText !== "") bodyParts.push(truncateText(finalText, MAX_CARD_PREVIEW_CHARS));
				if (cleanupWarning) bodyParts.push(`⚠️ ${cleanupWarning}`);
				publishCard("aborted", { endedAt: finishedAt, result: bodyParts.join("\n\n") });
				return buildOutcome("stopped", finalText, reason);
			}

			if (finalText === "") {
				const reason = deniedToolReason
					? `目标引擎因工具权限被拒而提前中止，未输出正文（${deniedToolReason}）`
					: "目标引擎未返回任何正文内容";
				publishCard("failed", { endedAt: finishedAt, error: formatCardFailure(reason, "") });
				return buildOutcome("failed", "", reason);
			}

			const cardResult = cleanupWarning
				? `${truncateText(finalText, MAX_CARD_PREVIEW_CHARS)}\n\n⚠️ ${cleanupWarning}`
				: truncateText(finalText, MAX_CARD_PREVIEW_CHARS);
			publishCard("completed", { endedAt: finishedAt, result: cardResult });
			return buildOutcome("ok", finalText);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			flushSegment();
			const partialText = stripSuggestionMarkers(finalizedSegments.join("\n\n"));
			await runCleanup();
			const finishedAt = now();
			if (abortState.stopped) {
				const reason = abortState.stopReason ?? "手动停止";
				publishCard("aborted", {
					endedAt: finishedAt,
					result: cleanupWarning ? `${reason}\n\n⚠️ ${cleanupWarning}` : reason,
				});
				return buildOutcome("stopped", partialText, reason);
			}
			publishCard("failed", { endedAt: finishedAt, error: formatCardFailure(message, partialText) });
			return buildOutcome("failed", partialText, message);
		}
	};

	return {
		async start(
			input: CrossEngineVerifyInput,
		): Promise<
			{ ok: true; result: CrossEngineVerifyStarted; done: Promise<EngineVerifyOutcome[]> } | { ok: false; error: ProtocolError }
		> {
			const isPk = input.mode === "pk";
			const exchange = isPk ? null : extractLastExchange(input.messages);
			const pkQuestion = (input.instruction ?? input.rawText ?? "").trim();
			const hasAttachments = Boolean(input.attachments && input.attachments.length > 0);
			if (isPk && pkQuestion === "" && !hasAttachments) {
				return {
					ok: false,
					error: {
						code: "verify.empty_question",
						message: "请输入要让多引擎对比的问题",
					},
				};
			}

			// 建立按引擎索引的独立任务映射（若未传 tasks，则所有引擎共享 input.instruction）
			const taskMap = new Map<string, { instruction: string; titleHint?: string }>();
			for (const item of input.tasks ?? []) {
				const key = item.engine.trim();
				if (!key || taskMap.has(key)) continue;
				taskMap.set(key, {
					instruction: (item.instruction ?? "").trim(),
					...(item.titleHint?.trim() ? { titleHint: item.titleHint.trim() } : {}),
				});
			}

			// 仅当非 PK 模式、当前会话还没有上一轮回答、且存在留空任务（无指令且无附件）时才拒绝
			if (!isPk && !exchange && !hasAttachments) {
				const hasEmptyTask = input.engines.some((rawName) => {
					const name = rawName.trim();
					if (!name) return false;
					const perEngine = taskMap.get(name);
					const rawInstruction = perEngine ? perEngine.instruction : (input.instruction ?? "").trim();
					return rawInstruction === "";
				});
				if (hasEmptyTask) {
					return {
						ok: false,
						error: {
							code: "verify.no_context",
							message: "当前会话还没有上一轮回答可供其他引擎对比验证；如需直接委派新任务，请在 @引擎 后写明要求",
						},
					};
				}
			}

			const allowlist = input.enabledEngines.length > 0 ? new Set(input.enabledEngines) : null;
			const activeSet = runningByConversation.get(input.conversationId);
			const seen = new Set<string>();
			const targets: VerifyTargetEntry[] = [];
			const rejected: string[] = [];
			const alreadyRunning: string[] = [];

			for (const rawName of input.engines) {
				const name = rawName.trim();
				if (!name || seen.has(name)) continue;
				seen.add(name);
				if (allowlist && !allowlist.has(name) && name !== input.sourceEngineName) {
					rejected.push(`${name}（未在显示引擎中开启）`);
					continue;
				}
				const entry = deps.resolveEngine(name);
				if (!entry) {
					rejected.push(`${name}（引擎不可用）`);
					continue;
				}
				if (activeSet?.has(entry.name)) {
					alreadyRunning.push(entry.label);
					continue;
				}
				targets.push(entry);
			}

			if (targets.length === 0) {
				if (alreadyRunning.length > 0) {
					return {
						ok: false,
						error: {
							code: "verify.already_running",
							message: `${alreadyRunning.join("、")} 正在当前会话中执行子代理任务，请等待完成或先在子代理卡片中停止`,
						},
					};
				}
				return {
					ok: false,
					error: {
						code: "verify.no_target",
						message:
							rejected.length > 0
								? `没有可用的目标引擎：${rejected.join("、")}`
								: "请至少 @ 一个已开启显示的引擎",
					},
				};
			}

			const targetSpecs = targets.map((target) => {
				const perEngine = taskMap.get(target.name);
				const rawInstruction = perEngine ? perEngine.instruction : (input.instruction ?? "").trim();
				const titleHint = perEngine?.titleHint ?? (rawInstruction || undefined);
				const taskKind = classifyCrossEngineTaskKind({
					mode: input.mode,
					instruction: rawInstruction,
					hasExchange: exchange !== null,
				});
				return { target, rawInstruction, titleHint, taskKind };
			});

			// 解析本次附带的图片/文件附件（图片转 base64 视觉注入；非图片追加磁盘路径到每个引擎的指令中）
			let attachmentSuffix = "";
			let images: Array<{ data: string; mimeType: string }> = [];
			if (input.attachments && input.attachments.length > 0) {
				const resolved = await resolveAttachments("", input.attachments, deps.uploadStore);
				for (const name of resolved.missing) {
					deps.notify(`附件已失效（可能过期被清理）：${name}`, "warn", input.conversationId);
				}
				attachmentSuffix = resolved.promptText === "（见附件）" ? "" : resolved.promptText.trim();
				images = resolved.images;
			}

			const distinctInstructions = new Set(targetSpecs.map((spec) => spec.rawInstruction));
			const hasPerEngineTasks = targetSpecs.length > 1 && distinctInstructions.size > 1;
			const allVerifySameTask =
				!isPk && !hasPerEngineTasks && targetSpecs.every((spec) => spec.taskKind === "verify");

			const batchId = `${isPk ? "xpk" : allVerifySameTask ? "xverify" : "xdelegate"}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;

			const batchStartedAt = now();
			const launched = targetSpecs.map((spec, index) => {
				const { target, rawInstruction, titleHint, taskKind } = spec;
				markRunning(input.conversationId, target.name);
				const runId = `xv-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
				// 严格按 @ 书写顺序递增 1ms，保证卡片条按 @ 顺序从左到右稳定排列、运行中绝不互换位置
				const startedAt = batchStartedAt + index;

				const resolvedInstruction =
					attachmentSuffix !== ""
						? rawInstruction !== ""
							? `${rawInstruction}\n\n${attachmentSuffix}`
							: attachmentSuffix
						: rawInstruction !== ""
							? rawInstruction
							: images.length > 0
								? "（见附件）"
								: "";

				const prompt =
					taskKind === "pk"
						? buildPkPrompt({
								workspace: input.workspace,
								question: resolvedInstruction || pkQuestion,
								imageCount: images.length,
							})
						: taskKind === "verify" && exchange
							? buildVerifyPrompt({
									workspace: input.workspace,
									sourceEngineLabel: input.sourceEngineLabel,
									exchange,
									instruction: resolvedInstruction,
									imageCount: images.length,
								})
							: buildDelegatePrompt({
									workspace: input.workspace,
									sourceEngineLabel: input.sourceEngineLabel,
									exchange,
									instruction: resolvedInstruction,
									imageCount: images.length,
								});

				const description = compactCardDescription(target.label, titleHint ?? rawInstruction, taskKind);
				const sessionModeHint = target.nativeNoSession ? "原生无会话" : "临时会话用后即删";
				const attachHint =
					input.attachments && input.attachments.length > 0 ? ` · 附件 ${input.attachments.length} 份` : "";
				const taskSummary = [
					`[委派 ${target.label} · ${sessionModeHint} · 全部放行${attachHint}]`,
					rawInstruction || (isPk ? pkQuestion : "交叉验证上一轮回答/方案是否可行"),
				].join("\n");

				const abortState: {
					stopped: boolean;
					stopReason?: string;
					activeSessionId: string | null;
					onStopRequested?: () => void;
				} = {
					stopped: false,
					activeSessionId: null,
				};

				const onInterrupt = async (): Promise<void> => {
					abortState.stopped = true;
					abortState.stopReason = "用户手动停止";
					abortState.onStopRequested?.();
					if (abortState.activeSessionId) {
						await target.engine.interrupt(abortState.activeSessionId).catch(() => undefined);
					}
				};

				// 立刻落一张 running 子代理卡片到当前对话（无需等 createSession 返回，界面零延迟反馈）
				deps.publishRun(
					{
						id: runId,
						conversationId: input.conversationId,
						profile: `cross-verify:${target.name}`,
						label: target.label,
						description,
						status: "running",
						task: taskSummary,
						startedAt,
					},
					onInterrupt,
				);

				return {
					target,
					runId,
					startedAt,
					prompt,
					description,
					taskSummary,
					taskKind,
					taskInstruction: rawInstruction,
					taskTitle: titleHint,
					abortState,
					onInterrupt,
				};
			});

			const labelList = targets.map((item) => item.label).join("、");
			const allNative = targets.every((item) => item.nativeNoSession === true);
			const sessionTip = allNative ? "原生无会话" : "无会话 / 临时会话跑完即删";
			const skipNote = alreadyRunning.length > 0 ? `（已跳过运行中的 ${alreadyRunning.join("、")}）` : "";
			const imgNote = images.length > 0 ? `，已附带 ${images.length} 张图片` : "";
			deps.notify(
				isPk
					? `已启动多引擎同题 PK（${labelList}，${sessionTip}${imgNote}）${skipNote}，完成后自动汇总对比`
					: allVerifySameTask
						? `已委派 ${labelList} 执行交叉验证（${sessionTip}${imgNote}）${skipNote}，完成后自动汇总回流`
						: `已委派 ${labelList} 执行子代理任务（${sessionTip}${imgNote}）${skipNote}，完成后自动汇总回流`,
				"info",
				input.conversationId,
			);

			const done = Promise.all(
				launched.map(
					({
						target,
						runId,
						startedAt,
						prompt,
						description,
						taskSummary,
						taskKind,
						taskInstruction,
						taskTitle,
						abortState,
						onInterrupt,
					}) =>
						runOneEngine({
							target,
							runId,
							conversationId: input.conversationId,
							workspace: input.workspace,
							prompt,
							images,
							description,
							taskSummary,
							taskKind,
							...(taskInstruction ? { taskInstruction } : {}),
							...(taskTitle ? { taskTitle } : {}),
							startedAt,
							abortState,
							onInterrupt,
						}),
				),
			).then(async (outcomes) => {
				if (deps.canDeliver && !deps.canDeliver(input.conversationId)) {
					return outcomes;
				}
				if (outcomes.every((item) => item.status === "stopped")) {
					deps.notify(
						isPk ? `多引擎 PK（${labelList}）已全部取消` : `委派 ${labelList} 的子代理任务已全部取消`,
						"info",
						input.conversationId,
					);
					return outcomes;
				}
				const summary = isPk
					? formatAggregatedPkMessage({
							outcomes,
							question: pkQuestion,
							sourceEngineLabel: input.sourceEngineLabel,
						})
					: allVerifySameTask
						? formatAggregatedVerifyMessage({
								outcomes,
								instruction: input.instruction,
								rawText: input.rawText,
							})
						: formatAggregatedDelegateMessage({
								outcomes,
								instruction: input.instruction,
								rawText: input.rawText,
								hasPerEngineTasks,
								sourceEngineLabel: input.sourceEngineLabel,
							});
				try {
					await deps.deliverResult(input.conversationId, summary);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					deps.log?.("跨引擎子代理汇总回流失败", { conversationId: input.conversationId, message });
					deps.notify(`委派任务完成，但回流到当前会话失败：${message}`, "warn", input.conversationId);
				}
				return outcomes;
			});

			return {
				ok: true,
				result: {
					batchId,
					conversationId: input.conversationId,
					engines: launched.map(({ target, runId }) => ({
						name: target.name,
						label: target.label,
						runId,
					})),
				},
				done,
			};
		},
	};
}
