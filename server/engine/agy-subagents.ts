/**
 * Antigravity（`agy acp`）原生子代理追踪器 + 历史还原。
 *
 * 工作原理：
 *   1. 父会话在 ACP 流中发起 `invoke_subagent` 工具调用时，立即创建 `running` 状态的卡片；
 *   2. `invoke_subagent` 返回 `{"conversationId": "<subSessionId>"}` 后，绑定到
 *      `<dataRoot>/brain/<subSessionId>/.system_generated/logs/transcript.jsonl`；
 *   3. 后台按 mtime 轮询子代理转录文件，实时提取模型、token、费用、已执行工具数、当前正在跑的工具、
 *      `send_message` 汇报正文与终态（`DONE` / `CANCELED` / `ERROR`）；
 *   4. 打开历史会话时，从父转录还原所有 `invoke_subagent` 记录及其子转录统计。
 */
import { statSync } from "node:fs";
import type { SubagentRunView, SubagentStatus } from "../protocol.js";
import { fallbackCost } from "../util/pricing-index.js";
import { isAgyMetaTool, normalizeTranscriptModel, summarizeToolInput, type ToolFacts } from "./agy-map.js";
import {
	agyTranscriptPath,
	decodeToolArgs,
	readAgyTranscript,
	type AgyTranscriptEntry,
} from "./agy-sessions.js";
import type { SubagentEnginePort, SubagentRequest } from "./port.js";

const MAX_RUNS = 60;
const RESULT_CHARS = 4000;
const ACTIVE_TOOL_CHARS = 160;
const POLL_INTERVAL_MS = 900;
/** 子转录超过 10 分钟无磁盘更新仍未结案，视为进程已退出中断，避免历史僵尸卡片一直转圈 */
const STALE_RUNNING_MS = 10 * 60_000;

const BUILTIN_LABELS: Record<string, string> = {
	research: "Research",
	self: "Self",
	"image-generator": "Image Generator",
	explore: "Explore",
	"general-purpose": "General purpose",
	plan: "Plan",
};

const KNOWN_ROLE_SUFFIXES = [
	"代码审查",
	"安全复核",
	"竞品调研",
	"方案策划",
	"数据分析",
	"前端微调",
	"质量验收",
	"质量审校",
	"故障排查",
	"界面诊断",
	"架构设计",
	"文案撰写",
	"需求分析",
	"接口开发",
	"性能优化",
	"安全审计",
	"代码重构",
	"用例编写",
	"问题诊断",
	"文档整理",
	"联调测试",
	"合规审校",
	"链路排查",
	"后端开发",
	"前端开发",
];

const GENERIC_4CHAR_ROLE_SUFFIX_RE =
	/([\u3400-\u9fff]{2}(?:调研|复核|审查|审校|分析|策划|设计|开发|微调|修复|排查|诊断|验收|测试|编写|整理|优化|巡检))$/;

const GENERIC_2CHAR_ROLE_SUFFIX_RE =
	/(调研|复核|审查|审校|分析|策划|设计|开发|微调|修复|排查|诊断|验收|测试|编写|整理|优化|巡检)$/;

function extractChineseRoleSuffix(text: string): string | null {
	for (const suffix of KNOWN_ROLE_SUFFIXES) {
		if (text.endsWith(suffix)) return suffix;
	}
	const match4 = GENERIC_4CHAR_ROLE_SUFFIX_RE.exec(text);
	if (match4?.[1] && !/[与和及的并把将对向从在]/.test(match4[1].slice(0, 2))) {
		return match4[1];
	}
	const match2 = GENERIC_2CHAR_ROLE_SUFFIX_RE.exec(text);
	if (match2?.[1]) return match2[1];
	return null;
}

/**
 * 从 `invoke_subagent` 的 `Role` 文本中提取简洁的角色展示名（彻底避免把英文 slug 或长任务名当角色名展示）。
 *
 * 规则：
 *   1. 清理首尾空白与常见前缀序号（如 `1. `、`1) `、`1、`）；
 *   2. 若包含 `：` / `:` / `—` / `–` / `·` / `|` / ` - `，取首段作为岗位短名（中文 ≤ 6 字直接采纳，7–14 字自动识别末尾职能后缀；纯拉丁 ≤ 20 字符且 ≤ 3 词）；
 *   3. 若不含分隔符：中文 ≤ 6 字（或纯拉丁 ≤ 20 字符且 ≤ 3 词）直接采纳；7–14 字中文长任务名自动提取末尾 4 字/2 字职能后缀（完整原文保留在 `view.description`）；其余返回 `null`。
 */
export function extractRoleLabel(role: string | undefined): string | null {
	if (!role) return null;
	const cleaned = role
		.trim()
		.replace(/^(?:\d+\s*[.)、]\s*)+/, "")
		.trim();
	if (!cleaned) return null;
	const sepMatch = /[：:—–·|]|\s+-\s+/.exec(cleaned);
	const head = (sepMatch ? cleaned.slice(0, sepMatch.index) : cleaned).trim();
	if (!head) return null;
	if (/[\r\n。.]/.test(head)) return null;
	if (/[\u3400-\u9fff]/.test(head)) {
		if (head.length <= 6) return head;
		if (head.length <= 14) return extractChineseRoleSuffix(head);
		return null;
	}
	const words = head.split(/\s+/).filter(Boolean);
	return head.length <= 20 && words.length <= 3 ? head : null;
}

export type ParentSubagentReceipt = {
	senderId: string;
	receivedAt: number;
	content: string;
};

type TrackedRun = {
	view: SubagentRunView;
	toolCallId?: string;
	childSessionId?: string;
	killRequested?: boolean;
	terminalByParent?: boolean;
	toolEndedAt?: number;
	receipt?: ParentSubagentReceipt;
	lastMtimeMs: number;
	lastSize: number;
	settled: boolean;
};

type ChildSnapshot = {
	startedAt: number;
	endedAt?: number;
	status: SubagentStatus;
	model?: string;
	tokens?: { input: number; output: number; total: number };
	cost?: number;
	toolCalls?: number;
	activeTool?: { name: string; argsSummary: string; startedAt: number };
	result?: string;
	error?: string;
};

const parseTime = (value: string | undefined): number => {
	if (!value) return 0;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : 0;
};

function pickString(record: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return "";
}

/**
 * 还原 compact transcript 截断后遗留的 JSON 原始字符串片段（开头带 `"`、含字面量 `\n`/`\"` 甚至末尾 `<truncated ... bytes>`），
 * 让结果正文恢复真实换行与 Markdown 结构。
 */
function unescapeTruncatedJsonString(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "") return "";
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed.trim();
		} catch {
			// 继续走下方容错反转义
		}
	}
	const looksJsonFragment =
		(trimmed.startsWith('"') && (trimmed.includes("\\n") || trimmed.includes("<truncated "))) ||
		(!trimmed.includes("\n") && (trimmed.match(/\\n/g)?.length ?? 0) >= 2);
	if (!looksJsonFragment) return trimmed;
	let body = trimmed.startsWith('"') ? trimmed.slice(1) : trimmed;
	if (body.endsWith('"') && !body.endsWith('\\"')) {
		body = body.slice(0, -1);
	}
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		if (ch === "\\" && i + 1 < body.length) {
			const next = body[i + 1]!;
			if (next === "n") {
				out += "\n";
				i += 1;
				continue;
			}
			if (next === "r") {
				if (body[i + 2] === "\\" && body[i + 3] === "n") i += 2;
				out += "\n";
				i += 1;
				continue;
			}
			if (next === "t") {
				out += "\t";
				i += 1;
				continue;
			}
			if (next === '"' || next === "\\" || next === "/") {
				out += next;
				i += 1;
				continue;
			}
		}
		out += ch;
	}
	return out.trim();
}

const UUID_EXACT_RE = /^[0-9a-f-]{36}$/i;
const CHILD_ID_KEYS = new Set([
	"conversationid",
	"conversation_id",
	"subagentid",
	"subagent_id",
	"agentid",
	"agent_id",
	"sessionid",
	"session_id",
]);

function extractChildIdFromText(text: string): string | null {
	if (!text) return null;
	// 1. 标准 JSON 或转义 JSON（如 \"conversationId\": \"<uuid>\"）
	const jsonLike =
		/\\?"(?:conversationId|conversation_id|subagentId|subagent_id|agentId|agent_id|sessionId|session_id)\\?"\s*:\s*\\?"([0-9a-f-]{36})\\?"/i.exec(
			text,
		);
	if (jsonLike?.[1]) return jsonLike[1];

	// 2. 纯文本键值（如 conversationId: <uuid> / sessionId=<uuid>）
	const plainKv =
		/\b(?:conversationId|conversation_id|subagentId|subagent_id|agentId|agent_id|sessionId|session_id)\b\s*[:=]\s*['"]?([0-9a-f-]{36})['"]?/i.exec(
			text,
		);
	if (plainKv?.[1]) return plainKv[1];

	// 3. 尝试 JSON.parse 后递归查找（兼容嵌套或二次 stringify）
	const trimmed = text.trim();
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]")) ||
		(trimmed.startsWith('"') && trimmed.endsWith('"'))
	) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			const found = extractChildIdFromUnknown(parsed, 0);
			if (found) return found;
		} catch {
			// 非合法 JSON，忽略
		}
	}
	return null;
}

function extractChildIdFromUnknown(value: unknown, depth: number): string | null {
	if (depth > 6 || value === null || value === undefined) return null;
	if (typeof value === "string") return extractChildIdFromText(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = extractChildIdFromUnknown(item, depth + 1);
			if (found) return found;
		}
		return null;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		for (const [key, val] of Object.entries(record)) {
			if (CHILD_ID_KEYS.has(key.toLowerCase()) && typeof val === "string" && UUID_EXACT_RE.test(val.trim())) {
				return val.trim();
			}
		}
		for (const val of Object.values(record)) {
			const found = extractChildIdFromUnknown(val, depth + 1);
			if (found) return found;
		}
	}
	return null;
}

/** 从 `invoke_subagent` 返回值（`output` 文本或 `rawOutput` 对象）中提取子会话 UUID */
export function extractChildSessionId(output: string, rawOutput?: unknown): string | null {
	if (rawOutput !== undefined) {
		const fromRaw = extractChildIdFromUnknown(rawOutput, 0);
		if (fromRaw) return fromRaw;
	}
	return extractChildIdFromText(output);
}

/** 解析父会话转录里的 `SYSTEM_MESSAGE` 子代理回执作为权威完成证据 */
export function extractParentSubagentReceipts(
	entries: AgyTranscriptEntry[],
	fallbackNow: number,
): Map<string, ParentSubagentReceipt> {
	const receipts = new Map<string, ParentSubagentReceipt>();
	for (const entry of entries) {
		if (entry.source !== "SYSTEM" || entry.type !== "SYSTEM_MESSAGE") continue;
		const raw = entry.content ?? "";
		if (!raw) continue;
		const entryTime = parseTime(entry.created_at);
		const blocks = raw.split(/(?=\[Message\])/);
		for (const block of blocks) {
			const senderMatch = /\[Message\][\s\S]*?\bsender=([0-9a-f-]{36})\b/i.exec(block);
			if (!senderMatch?.[1]) continue;
			const senderId = senderMatch[1].toLowerCase();
			const tsMatch = /\btimestamp=([^\s\]]+)/i.exec(block);
			const receivedAt = parseTime(tsMatch?.[1]) || entryTime || fallbackNow;
			const contentMatch = /\bcontent=([\s\S]*)$/i.exec(block);
			let text = (contentMatch?.[1] ?? "").trim();
			text = text.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
			const prev = receipts.get(senderId);
			receipts.set(senderId, {
				senderId,
				receivedAt: Math.max(prev?.receivedAt ?? 0, receivedAt),
				content: text || prev?.content || "",
			});
		}
	}
	return receipts;
}

const IGNORED_META_ENTRY_TYPES = new Set(["CHECKPOINT", "EPHEMERAL_MESSAGE", "TASK_BOUNDARY"]);

const NON_TOOL_RESULT_TYPES = new Set([
	"PLANNER_RESPONSE",
	"USER_INPUT",
	"USER_EXPLICIT",
	"SYSTEM_MESSAGE",
	...IGNORED_META_ENTRY_TYPES,
]);

function isToolResultEntry(entry: AgyTranscriptEntry): boolean {
	if (entry.source === "USER_EXPLICIT") return false;
	const type = (entry.type ?? "").trim().toUpperCase();
	if (!type || NON_TOOL_RESULT_TYPES.has(type)) return false;
	return true;
}

/** 解析子代理 `transcript.jsonl`，算出实时进度、用量与终态 */
export function inspectAgyChildTranscript(
	entries: AgyTranscriptEntry[],
	fileMtimeMs: number,
	nowMs: number,
): ChildSnapshot | null {
	if (entries.length === 0) return null;
	let startedAt = 0;
	let lastAt = 0;
	let model: string | undefined;
	let inputTokens = 0;
	let outputTokens = 0;
	let totalTokens = 0;
	let totalCost = 0;
	let toolCalls = 0;
	let sentMessageText = "";
	let lastPlannerText = "";

	type PendingCall = { name: string; args: Record<string, unknown>; startedAt: number };
	let pendingCalls: PendingCall[] = [];
	let sendMessageSettled = false;
	let lastPlanner: AgyTranscriptEntry | undefined;
	let lastPlannerAt = 0;
	let lastPlannerHasRealTools = false;
	let lastPlannerHasSendMessage = false;
	let lastMeaningfulEntry: AgyTranscriptEntry | undefined;

	for (const entry of entries) {
		const at = parseTime(entry.created_at);
		if (startedAt === 0 && at > 0) startedAt = at;
		if (at > 0) lastAt = at;
		const entryType = (entry.type ?? "").trim().toUpperCase();
		if (!IGNORED_META_ENTRY_TYPES.has(entryType)) {
			lastMeaningfulEntry = entry;
		}

		if (entryType === "PLANNER_RESPONSE") {
			pendingCalls = [];
			sendMessageSettled = false;
			lastPlanner = entry;
			if (at > 0) lastPlannerAt = at;
			lastPlannerHasRealTools = false;
			lastPlannerHasSendMessage = false;
			if (typeof entry.model === "string" && entry.model !== "") {
				const parsed = normalizeTranscriptModel(entry.model);
				model = parsed ? `${parsed.provider}/${parsed.model}` : entry.model;
			}
			const inp = Number(entry.input_tokens ?? 0);
			const out = Number(entry.output_tokens ?? 0);
			const cache = Number(entry.cache_read_tokens ?? 0);
			if (inp > 0 || out > 0 || cache > 0) {
				inputTokens += inp;
				outputTokens += out;
				totalTokens += inp + out + cache;
				const stepCost = fallbackCost(model, { input: inp, output: out, cacheRead: cache, cacheWrite: 0 }, at || nowMs);
				if (stepCost) totalCost += stepCost;
			}
			if (typeof entry.content === "string" && entry.content.trim() !== "") {
				lastPlannerText = entry.content.trim();
			}
			for (const call of entry.tool_calls ?? []) {
				const name = (call.name ?? "").trim() || "tool";
				const lower = name.toLowerCase();
				const decoded = decodeToolArgs(call.args);
				if (lower === "send_message") {
					lastPlannerHasSendMessage = true;
					const msg = pickString(decoded, "Message", "message");
					if (msg !== "") sentMessageText = msg;
					// send_message 不塞入阻塞终态的 pendingCalls
					continue;
				}
				if (isAgyMetaTool(name)) {
					// update_focus / update_steps / task_boundary 等元工具不阻塞终态
					continue;
				}
				toolCalls += 1;
				lastPlannerHasRealTools = true;
				pendingCalls.push({ name, args: decoded, startedAt: at || nowMs });
			}
			continue;
		}

		if (isToolResultEntry(entry)) {
			if (pendingCalls.length > 0) {
				pendingCalls.shift();
			} else if (lastPlannerHasSendMessage) {
				sendMessageSettled = true;
			}
		}
	}

	const lastEntry = entries[entries.length - 1]!;
	const effectiveLast = lastMeaningfulEntry ?? lastEntry;
	const rawResult = unescapeTruncatedJsonString(sentMessageText || lastPlannerText);
	const result = rawResult ? rawResult.slice(0, RESULT_CHARS) : undefined;

	let status: SubagentStatus = "running";
	let endedAt: number | undefined;
	let error: string | undefined;

	const isTerminalEntry = (entry: AgyTranscriptEntry, target: "CANCELED" | "ERROR"): boolean =>
		entry.status === target && !isToolResultEntry(entry);

	if (isTerminalEntry(lastEntry, "CANCELED") || isTerminalEntry(effectiveLast, "CANCELED")) {
		status = "aborted";
		endedAt = lastAt || fileMtimeMs || nowMs;
		error = "已停止";
	} else if (isTerminalEntry(lastEntry, "ERROR") || isTerminalEntry(effectiveLast, "ERROR")) {
		status = "failed";
		endedAt = lastAt || fileMtimeMs || nowMs;
		const errSource = isTerminalEntry(effectiveLast, "ERROR") ? effectiveLast : lastEntry;
		error = (errSource.content ?? "").trim().slice(0, 300) || "子代理执行异常";
	} else if (
		lastPlanner &&
		lastPlanner.status === "DONE" &&
		pendingCalls.length === 0 &&
		(!lastPlannerHasRealTools || lastPlannerHasSendMessage)
	) {
		status = "completed";
		endedAt = lastAt || lastPlannerAt || fileMtimeMs || nowMs;
	} else if (sendMessageSettled && pendingCalls.length === 0) {
		status = "completed";
		endedAt = lastAt || lastPlannerAt || fileMtimeMs || nowMs;
	} else if (fileMtimeMs > 0 && nowMs - fileMtimeMs > STALE_RUNNING_MS) {
		if (sentMessageText !== "" || (pendingCalls.length === 0 && lastPlannerText !== "")) {
			status = "completed";
			endedAt = lastAt || lastPlannerAt || fileMtimeMs;
		} else {
			status = "aborted";
			endedAt = lastAt || fileMtimeMs;
			error = "会话已结束";
		}
	}

	const activeCandidate = status === "running" ? pendingCalls[0] : undefined;

	return {
		startedAt: startedAt || fileMtimeMs || nowMs,
		...(endedAt ? { endedAt } : {}),
		status,
		...(model ? { model } : {}),
		...(totalTokens > 0 ? { tokens: { input: inputTokens, output: outputTokens, total: totalTokens } } : {}),
		...(totalCost > 0 ? { cost: totalCost } : {}),
		...(toolCalls > 0 ? { toolCalls } : {}),
		...(activeCandidate
			? {
					activeTool: {
						name: activeCandidate.name,
						argsSummary: summarizeToolInput(activeCandidate.name, activeCandidate.args).slice(0, ACTIVE_TOOL_CHARS),
						startedAt: activeCandidate.startedAt,
					},
				}
			: {}),
		...(result ? { result } : {}),
		...(error ? { error } : {}),
	};
}

export type AgySubagentsTracker = SubagentEnginePort & {
	onToolStart(conversationId: string, facts: ToolFacts): void;
	onToolEnd(
		conversationId: string,
		toolCallId: string,
		status: "ok" | "failed",
		output: string,
		rawOutput?: unknown,
	): void;
	onTurnEnd(
		conversationId: string,
		reason: "done" | "interrupted" | "error",
		parentEntries?: AgyTranscriptEntry[],
	): void;
	restoreFromTranscript(conversationId: string, entries: AgyTranscriptEntry[]): void;
	concurrency(): number;
	enabled(): boolean;
};

export function createAgySubagents(options: {
	dataRoot: string;
	cancelSession: (engineSessionId: string) => void;
	profileLabel?: (id: string) => string | null;
	/** 读取父会话实时 transcript.jsonl：当 ACP tool_call_update 未透传 conversationId 时，在回合进行中也能 900ms 内补绑 childSessionId */
	resolveParentTranscript?: (conversationId: string) => AgyTranscriptEntry[];
	now?: () => number;
}): AgySubagentsTracker {
	const now = options.now ?? Date.now;
	const runs = new Map<string, TrackedRun>();
	const order: string[] = [];
	const byToolCall = new Map<string, string>();
	const byChildSession = new Map<string, string>();
	const customLabels = new Map<string, string>();
	const listeners = new Set<(run: SubagentRunView) => void>();
	let limit = 4;
	let enabled = true;
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	const resolveLabel = (typeName: string, role?: string): string => {
		const trimmed = typeName.trim();
		if (trimmed) {
			const pinned = options.profileLabel?.(trimmed);
			if (pinned) return pinned;
		}
		const roleLabel = extractRoleLabel(role);
		if (roleLabel) return roleLabel;
		if (!trimmed) return "Subagent";
		return customLabels.get(trimmed) ?? BUILTIN_LABELS[trimmed.toLowerCase()] ?? trimmed;
	};

	const emit = (view: SubagentRunView): void => {
		const snapshot: SubagentRunView = {
			...view,
			...(view.tokens ? { tokens: { ...view.tokens } } : {}),
			...(view.activeTool ? { activeTool: { ...view.activeTool } } : {}),
		};
		for (const listener of listeners) {
			try {
				listener(snapshot);
			} catch {
				// 宿主异常不影响引擎流
			}
		}
	};

	const trim = (): void => {
		while (order.length > MAX_RUNS) {
			const oldest = order.shift();
			if (!oldest) break;
			const item = runs.get(oldest);
			if (item && item.view.status === "running") {
				order.push(oldest);
				break;
			}
			if (item?.toolCallId) byToolCall.delete(item.toolCallId);
			if (item?.childSessionId) byChildSession.delete(item.childSessionId.toLowerCase());
			runs.delete(oldest);
		}
	};

	const applyReceipt = (tracked: TrackedRun, receipt: ParentSubagentReceipt): void => {
		tracked.receipt = receipt;
		if (tracked.killRequested) return;
		const hadCompleted = tracked.view.status === "completed" && tracked.settled;
		const receiptText = receipt.content ? unescapeTruncatedJsonString(receipt.content).slice(0, RESULT_CHARS) : undefined;
		const nextResult = receiptText || tracked.view.result;
		const nextEndedAt = tracked.view.endedAt ?? (receipt.receivedAt || now());
		const nextView: SubagentRunView = {
			...tracked.view,
			status: "completed",
			endedAt: nextEndedAt,
			...(nextResult ? { result: nextResult } : {}),
		};
		delete nextView.activeTool;
		delete nextView.error;
		const changed =
			!hadCompleted ||
			nextView.result !== tracked.view.result ||
			nextView.endedAt !== tracked.view.endedAt ||
			tracked.view.activeTool !== undefined ||
			tracked.view.error !== undefined;
		tracked.view = nextView;
		tracked.settled = true;
		if (changed) emit(tracked.view);
	};

	const syncChildRun = (tracked: TrackedRun, force = false): void => {
		if (!tracked.childSessionId) return;
		const path = agyTranscriptPath(options.dataRoot, tracked.childSessionId, false);
		let mtimeMs = 0;
		let size = 0;
		try {
			const st = statSync(path);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			// 子转录文件缺失或已被清理：若有权威回执直接收敛为 completed，若已超时则收敛为 aborted 避免僵尸转圈
			if (!tracked.settled) {
				if (tracked.receipt) {
					applyReceipt(tracked, tracked.receipt);
				} else if (now() - tracked.view.startedAt > STALE_RUNNING_MS) {
					const nextView: SubagentRunView = {
						...tracked.view,
						status: "aborted",
						endedAt: tracked.view.endedAt ?? tracked.view.startedAt,
						error: "会话已结束",
					};
					delete nextView.activeTool;
					tracked.view = nextView;
					tracked.settled = true;
					emit(tracked.view);
				}
			}
			return;
		}
		const unchanged = mtimeMs === tracked.lastMtimeMs && size === tracked.lastSize;
		if (!force && unchanged && tracked.settled) return;
		if (!force && unchanged && now() - mtimeMs <= STALE_RUNNING_MS) return;
		tracked.lastMtimeMs = mtimeMs;
		tracked.lastSize = size;

		const snap = inspectAgyChildTranscript(
			readAgyTranscript(options.dataRoot, tracked.childSessionId),
			mtimeMs,
			now(),
		);
		if (!snap) {
			if (tracked.receipt) applyReceipt(tracked, tracked.receipt);
			return;
		}

		// 用户已在面板里手动点过「停止」或主回合打断：保持 aborted，但仍允许回填已产生的用量与结果
		const isLockedTerminal = Boolean(tracked.settled || tracked.terminalByParent || tracked.killRequested);
		let finalStatus: SubagentStatus;
		if (tracked.killRequested) {
			finalStatus = "aborted";
		} else if (tracked.receipt) {
			// 已收到父会话 SYSTEM_MESSAGE 权威回执（且未被手动停止）：强制收敛为 completed
			finalStatus = "completed";
		} else if (isLockedTerminal && snap.status === "running") {
			// 终态锁死守卫：绝不允许从已结案/父回合收敛的终态倒退回 running（即便 force=true）
			finalStatus = tracked.view.status !== "running" ? tracked.view.status : "aborted";
		} else if (tracked.terminalByParent && tracked.view.status !== "running") {
			// 父回合已明确收敛终态且无权威回执时，维持原终态
			finalStatus = tracked.view.status;
		} else {
			finalStatus = snap.status;
		}

		const receiptText = tracked.receipt?.content
			? unescapeTruncatedJsonString(tracked.receipt.content).slice(0, RESULT_CHARS)
			: undefined;
		const resultText = receiptText || snap.result || tracked.view.result;

		const endedAt =
			finalStatus !== "running"
				? (tracked.view.endedAt ?? snap.endedAt ?? tracked.receipt?.receivedAt ?? now())
				: undefined;

		const nextView: SubagentRunView = {
			...tracked.view,
			sessionPath: path,
			status: finalStatus,
			...(snap.model ? { model: snap.model } : {}),
			...(snap.tokens ? { tokens: snap.tokens } : {}),
			...(snap.cost !== undefined ? { cost: snap.cost } : {}),
			...(snap.toolCalls !== undefined ? { toolCalls: snap.toolCalls } : {}),
			...(resultText ? { result: resultText } : {}),
			...(endedAt !== undefined ? { endedAt } : {}),
		};
		if (finalStatus === "running" && snap.activeTool) {
			nextView.activeTool = snap.activeTool;
		} else {
			delete nextView.activeTool;
		}
		if (finalStatus === "completed") {
			delete nextView.error;
		} else if (snap.error && !tracked.killRequested && !tracked.terminalByParent) {
			nextView.error = snap.error;
		}

		tracked.view = nextView;
		if (finalStatus !== "running") tracked.settled = true;
		emit(tracked.view);
	};

	const ensurePolling = (): void => {
		const hasActive = [...runs.values()].some(
			(item) => !item.settled && (Boolean(item.childSessionId) || Boolean(options.resolveParentTranscript)),
		);
		if (!hasActive) {
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			return;
		}
		if (pollTimer) return;
		pollTimer = setInterval(() => {
			if (options.resolveParentTranscript) {
				const unboundConvs = new Set<string>();
				for (const item of runs.values()) {
					if (!item.settled && !item.childSessionId) {
						unboundConvs.add(item.view.conversationId);
					}
				}
				for (const convId of unboundConvs) {
					try {
						const entries = options.resolveParentTranscript(convId);
						if (entries.length > 0) reconcileParentTranscript(convId, entries, true);
					} catch {
						// 忽略父转录临时读取异常，下个 tick 继续
					}
				}
			}
			for (const item of runs.values()) {
				if (!item.settled && item.childSessionId) syncChildRun(item);
			}
			ensurePolling();
		}, POLL_INTERVAL_MS);
		pollTimer.unref?.();
	};

	const record = (item: TrackedRun): void => {
		if (!runs.has(item.view.id)) order.push(item.view.id);
		runs.set(item.view.id, item);
		if (item.toolCallId) byToolCall.set(item.toolCallId, item.view.id);
		if (item.childSessionId) byChildSession.set(item.childSessionId.toLowerCase(), item.view.id);
		trim();
	};

	const findUnboundCallRun = (
		conversationId: string,
		item: { typeName: string; role: string; prompt: string; startedAt?: number },
		excludeIds: Set<string>,
		liveBindOnly = false,
		allowFailed = false,
	): TrackedRun | null => {
		const candidates: TrackedRun[] = [];
		for (const id of order) {
			if (excludeIds.has(id) || !id.startsWith("agy-call:")) continue;
			const tracked = runs.get(id);
			if (!tracked) continue;
			if (tracked.view.conversationId !== conversationId) continue;
			if (tracked.childSessionId) continue;
			if (!allowFailed && tracked.view.status === "failed") continue;
			// 实时补绑时跳过明显早于当前卡片启动时间的历史轮次 invoke_subagent，防止跨轮误绑
			if (liveBindOnly && item.startedAt && item.startedAt < tracked.view.startedAt - 60_000) continue;
			candidates.push(tracked);
		}
		if (candidates.length === 0) return null;
		const wantedLabel = resolveLabel(item.typeName, item.role);
		if (item.prompt) {
			const byPrompt = candidates.find((c) => c.view.task === item.prompt);
			if (byPrompt) return byPrompt;
		}
		if (item.role) {
			const byRoleAndType = candidates.find(
				(c) => c.view.description === item.role && c.view.profile === item.typeName,
			);
			if (byRoleAndType) return byRoleAndType;
			const byRole = candidates.find((c) => c.view.description === item.role);
			if (byRole) return byRole;
		}
		const byTypeOrLabel = candidates.find(
			(c) => c.view.profile === item.typeName || c.view.label === wantedLabel,
		);
		if (byTypeOrLabel) return byTypeOrLabel;
		return candidates[0] ?? null;
	};

	const isNewReceipt = (
		tracked: TrackedRun,
		receipt: ParentSubagentReceipt | undefined,
	): receipt is ParentSubagentReceipt => {
		if (!receipt) return false;
		if (!tracked.receipt) return true;
		return (
			receipt.receivedAt > tracked.receipt.receivedAt ||
			(receipt.content !== "" && receipt.content !== tracked.receipt.content)
		);
	};

	const reconcileTrackedRun = (
		tracked: TrackedRun,
		receipt: ParentSubagentReceipt | undefined,
		liveBindOnly: boolean,
	): void => {
		const hasNewReceipt = isNewReceipt(tracked, receipt);
		if (tracked.settled) {
			if (!hasNewReceipt || tracked.killRequested) return;
			tracked.receipt = receipt;
			if (!liveBindOnly && !tracked.terminalByParent) {
				syncChildRun(tracked, true);
			}
			applyReceipt(tracked, receipt);
			return;
		}
		if (receipt) tracked.receipt = receipt;
		syncChildRun(tracked, true);
		if (receipt) applyReceipt(tracked, receipt);
	};

	const reconcileParentTranscript = (
		conversationId: string,
		entries: AgyTranscriptEntry[],
		liveBindOnly = false,
	): void => {
		const receipts = extractParentSubagentReceipts(entries, now());
		const matchedRunIds = new Set<string>();

		type PendingInvoke = {
			stepIndex: number;
			callIndex: number;
			typeName: string;
			role: string;
			prompt: string;
			model: string;
			startedAt: number;
		};
		let queue: PendingInvoke[] = [];

		for (let index = 0; index < entries.length; index += 1) {
			const entry = entries[index]!;
			const at = parseTime(entry.created_at) || now();
			if ((entry.type ?? "").trim().toUpperCase() === "PLANNER_RESPONSE") {
				queue = [];
				const calls = entry.tool_calls ?? [];
				for (let callIdx = 0; callIdx < calls.length; callIdx += 1) {
					const call = calls[callIdx]!;
					const name = (call.name ?? "").trim().toLowerCase();
					const decoded = decodeToolArgs(call.args);
					if (name === "define_subagent") {
						const defName = pickString(decoded, "Name", "name");
						if (defName) customLabels.set(defName, defName);
						queue.push({ stepIndex: -1, callIndex: callIdx, typeName: "", role: "", prompt: "", model: "", startedAt: at });
					} else if (name === "invoke_subagent") {
						queue.push({
							stepIndex: entry.step_index ?? index,
							callIndex: callIdx,
							typeName: pickString(decoded, "TypeName", "typeName") || "research",
							role: pickString(decoded, "Role", "role", "description"),
							prompt: pickString(decoded, "Prompt", "prompt"),
							model: pickString(decoded, "Model", "model"),
							startedAt: at,
						});
					} else {
						queue.push({ stepIndex: -1, callIndex: callIdx, typeName: "", role: "", prompt: "", model: "", startedAt: at });
					}
				}
				continue;
			}

			if (isToolResultEntry(entry) && queue.length > 0) {
				const childId = extractChildSessionId(entry.content ?? "");
				// 若队首是非 invoke_subagent 的占位项（例如未落盘结果行的元工具），但当前行明确带回 childId，跳到下一条 invoke_subagent 防止错位
				if (queue[0]!.stepIndex < 0 && childId) {
					const invokePos = queue.findIndex((q) => q.stepIndex >= 0);
					if (invokePos > 0) queue.splice(0, invokePos);
				}
				const item = queue.shift()!;
				if (item.stepIndex < 0) continue;

				if (childId) {
					const childKey = childId.toLowerCase();
					const receipt = receipts.get(childKey);
					const existingId = byChildSession.get(childKey);
					if (existingId) {
						const existing = runs.get(existingId);
						if (existing) {
							matchedRunIds.add(existing.view.id);
							reconcileTrackedRun(existing, receipt, liveBindOnly);
						}
						continue;
					}

					// 消除 agy-call:* 与 agy:<childId> 双 ID 脑裂：优先原地补绑同会话尚未绑定 childSessionId 的 agy-call:* 卡片
					const orphan = findUnboundCallRun(conversationId, item, matchedRunIds, liveBindOnly);
					if (orphan) {
						matchedRunIds.add(orphan.view.id);
						orphan.childSessionId = childId;
						orphan.toolEndedAt = orphan.toolEndedAt ?? at;
						orphan.view = {
							...orphan.view,
							sessionPath: agyTranscriptPath(options.dataRoot, childId, false),
							...(item.typeName && !orphan.view.profile ? { profile: item.typeName } : {}),
							...(item.role && !orphan.view.description ? { description: item.role } : {}),
							...(item.prompt && !orphan.view.task ? { task: item.prompt } : {}),
							...(item.model && item.model !== "inherit" && !orphan.view.model ? { model: item.model } : {}),
						};
						byChildSession.set(childKey, orphan.view.id);
						reconcileTrackedRun(orphan, receipt, liveBindOnly);
						continue;
					}

					if (liveBindOnly) continue;

					const id = `agy:${childId}`;
					if (runs.has(id)) {
						const existing = runs.get(id)!;
						matchedRunIds.add(id);
						reconcileTrackedRun(existing, receipt, liveBindOnly);
						continue;
					}
					const label = resolveLabel(item.typeName, item.role);
					const tracked: TrackedRun = {
						view: {
							id,
							conversationId,
							profile: item.typeName,
							label,
							description: item.role || label,
							status: "running",
							task: item.prompt,
							startedAt: item.startedAt,
							sessionPath: agyTranscriptPath(options.dataRoot, childId, false),
							...(item.model && item.model !== "inherit" ? { model: item.model } : {}),
						},
						childSessionId: childId,
						...(receipt ? { receipt } : {}),
						lastMtimeMs: 0,
						lastSize: -1,
						settled: false,
					};
					matchedRunIds.add(id);
					record(tracked);
					syncChildRun(tracked, true);
					if (receipt) applyReceipt(tracked, receipt);
					else if (tracked.lastSize === -1 && !tracked.settled) emit(tracked.view);
					continue;
				}

				// 未提取到 childId：若存在未绑定的同会话 agy-call:*（含已失败的调用），标记 toolEndedAt 避免额外派生 agy-hist:* 重复卡
				const orphan = findUnboundCallRun(conversationId, item, matchedRunIds, liveBindOnly, true);
				if (orphan) {
					matchedRunIds.add(orphan.view.id);
					orphan.toolEndedAt = orphan.toolEndedAt ?? at;
					continue;
				}

				if (liveBindOnly) continue;

				const id = `agy-hist:${conversationId}:${item.stepIndex}:${item.callIndex}`;
				if (runs.has(id)) continue;
				const label = resolveLabel(item.typeName, item.role);
				const entryStatus = (entry.status ?? "").trim().toUpperCase();
				const rawErrorField = typeof entry.error === "string" ? entry.error.trim() : "";
				const rawContent = entry.content ?? "";
				const contentErrorMatch = /Encountered error in step execution:\s*(.+)$/is.exec(rawContent);
				const isErrorEntry = entryStatus === "ERROR" || rawErrorField !== "" || contentErrorMatch !== null;
				const errorMessage = (rawErrorField || contentErrorMatch?.[1]?.trim() || rawContent.trim()).slice(0, 300);
				const tracked: TrackedRun = {
					view: {
						id,
						conversationId,
						profile: item.typeName,
						label,
						description: item.role || label,
						status: isErrorEntry ? "failed" : "completed",
						task: item.prompt,
						startedAt: item.startedAt,
						endedAt: at,
						...(isErrorEntry ? { error: errorMessage || "启动子代理失败" } : {}),
						...(item.model && item.model !== "inherit" ? { model: item.model } : {}),
					},
					lastMtimeMs: 0,
					lastSize: -1,
					settled: true,
				};
				record(tracked);
				emit(tracked.view);
			}
		}

		// 兜底把本会话已绑定 childSessionId 的所有卡片按权威回执结算
		for (const tracked of runs.values()) {
			if (tracked.view.conversationId !== conversationId || !tracked.childSessionId) continue;
			if (matchedRunIds.has(tracked.view.id)) continue;
			const receipt = receipts.get(tracked.childSessionId.toLowerCase());
			reconcileTrackedRun(tracked, receipt, liveBindOnly);
		}
	};

	return {
		concurrency: () => limit,
		enabled: () => enabled,
		setConcurrency(next) {
			limit = Math.max(1, Math.min(12, Math.round(next)));
		},
		setEnabled(value) {
			enabled = value;
		},

		onToolStart(conversationId, facts) {
			const name = (facts.toolName ?? "").trim().toLowerCase();
			const input =
				facts.rawInput !== null && typeof facts.rawInput === "object"
					? (facts.rawInput as Record<string, unknown>)
					: {};
			if (name === "define_subagent") {
				const defName = pickString(input, "Name", "name");
				const defDesc = pickString(input, "Description", "description");
				if (defName) customLabels.set(defName, defDesc ? defName : defName);
				return;
			}
			if (name === "manage_subagents") {
				const action = pickString(input, "Action", "action").toLowerCase();
				if (action === "kill" || action === "kill_all") {
					const rawIds = input.ConversationIds ?? input.conversationIds;
					const targets = Array.isArray(rawIds)
						? rawIds.filter((v): v is string => typeof v === "string")
						: [];
					const key = `${conversationId}:${facts.toolCallId}`;
					byToolCall.set(key, `__kill__:${action}:${targets.join(",")}`);
				}
				return;
			}
			if (name !== "invoke_subagent") return;

			const callKey = `${conversationId}:${facts.toolCallId}`;
			const typeName = pickString(input, "TypeName", "typeName", "subagent_type") || "research";
			const role = pickString(input, "Role", "role", "description");
			const prompt = pickString(input, "Prompt", "prompt");
			const model = pickString(input, "Model", "model");
			const label = resolveLabel(typeName, role);

			const existingId = byToolCall.get(callKey);
			const existing = existingId ? runs.get(existingId) : undefined;
			if (existing) {
				if (existing.settled) return;
				existing.view = {
					...existing.view,
					profile: typeName,
					label,
					...(role ? { description: role } : {}),
					...(prompt ? { task: prompt } : {}),
					...(model && model !== "inherit" ? { model } : {}),
				};
				emit(existing.view);
				return;
			}

			const id = `agy-call:${facts.toolCallId}`;
			const tracked: TrackedRun = {
				view: {
					id,
					conversationId,
					profile: typeName,
					label,
					description: role || label,
					status: "running",
					task: prompt,
					startedAt: now(),
					...(model && model !== "inherit" ? { model } : {}),
				},
				toolCallId: callKey,
				lastMtimeMs: 0,
				lastSize: -1,
				settled: false,
			};
			record(tracked);
			emit(tracked.view);
		},

		onToolEnd(conversationId, toolCallId, status, output, rawOutput) {
			const callKey = `${conversationId}:${toolCallId}`;
			const mapped = byToolCall.get(callKey);
			if (!mapped) return;

			if (mapped.startsWith("__kill__:")) {
				byToolCall.delete(callKey);
				const [, action, csv] = mapped.split(":");
				const targets = new Set((csv ?? "").split(",").filter(Boolean).map((v) => v.toLowerCase()));
				for (const item of runs.values()) {
					if (item.view.conversationId !== conversationId || item.settled) continue;
					if (action === "kill_all" || (item.childSessionId && targets.has(item.childSessionId.toLowerCase()))) {
						item.settled = true;
						item.killRequested = true;
						const nextView: SubagentRunView = {
							...item.view,
							status: "aborted",
							endedAt: now(),
							error: "已停止",
						};
						delete nextView.activeTool;
						item.view = nextView;
						emit(item.view);
					}
				}
				ensurePolling();
				return;
			}

			const tracked = runs.get(mapped);
			if (!tracked) return;
			tracked.toolEndedAt = tracked.toolEndedAt ?? now();

			const childId = extractChildSessionId(output, rawOutput);
			if (childId) {
				tracked.childSessionId = childId;
				tracked.view = {
					...tracked.view,
					sessionPath: agyTranscriptPath(options.dataRoot, childId, false),
				};
				byChildSession.set(childId.toLowerCase(), tracked.view.id);
				syncChildRun(tracked, true);
				ensurePolling();
				return;
			}
			if (status === "failed" && !tracked.settled) {
				tracked.settled = true;
				const nextView: SubagentRunView = {
					...tracked.view,
					status: "failed",
					endedAt: now(),
					error: output.trim().slice(0, 300) || "启动子代理失败",
				};
				delete nextView.activeTool;
				tracked.view = nextView;
				emit(tracked.view);
				ensurePolling();
				return;
			}
			// ACP tool_call_update 未透传 conversationId 时，尝试立即从父 transcript.jsonl 实时补绑并开启 900ms 轮询
			if (status === "ok" && !tracked.settled && options.resolveParentTranscript) {
				try {
					const entries = options.resolveParentTranscript(conversationId);
					if (entries.length > 0) reconcileParentTranscript(conversationId, entries, true);
				} catch {
					// 留给下一次 pollTick 补绑
				}
				ensurePolling();
			}
		},

		onTurnEnd(conversationId, reason, parentEntries) {
			if (parentEntries && parentEntries.length > 0) {
				reconcileParentTranscript(conversationId, parentEntries);
			}
			for (const item of runs.values()) {
				if (item.view.conversationId !== conversationId) continue;
				if (!item.settled && item.childSessionId) {
					syncChildRun(item, true);
				}
				if (item.settled || item.view.status !== "running") continue;

				let finalStatus: SubagentStatus;
				let error: string | undefined;
				if (reason === "interrupted") {
					finalStatus = "aborted";
					error = "已停止";
					item.killRequested = true;
				} else if (reason === "error") {
					finalStatus = "failed";
					error = item.view.error || "主会话异常中断";
				} else if (!item.childSessionId && item.toolEndedAt === undefined) {
					finalStatus = "aborted";
					error = "会话已结束";
				} else {
					finalStatus = "completed";
				}

				const nextView: SubagentRunView = {
					...item.view,
					status: finalStatus,
					endedAt: item.view.endedAt ?? now(),
				};
				delete nextView.activeTool;
				if (error) {
					nextView.error = error;
				} else {
					delete nextView.error;
				}
				item.view = nextView;
				item.settled = true;
				item.terminalByParent = true;
				emit(item.view);
			}
			ensurePolling();
		},

		restoreFromTranscript(conversationId, entries) {
			reconcileParentTranscript(conversationId, entries);
			ensurePolling();
		},

		async start(_request: SubagentRequest) {
			throw new Error("Antigravity 子代理由模型通过 invoke_subagent 发起；可在对话中直接要求并行委派");
		},

		async interrupt(runId) {
			const tracked = runs.get(runId);
			if (!tracked || tracked.settled) return;
			tracked.settled = true;
			tracked.killRequested = true;
			if (tracked.childSessionId) {
				options.cancelSession(tracked.childSessionId);
			}
			const nextView: SubagentRunView = {
				...tracked.view,
				status: "aborted",
				endedAt: now(),
				error: "已停止",
			};
			delete nextView.activeTool;
			tracked.view = nextView;
			emit(tracked.view);
			ensurePolling();
		},

		get(runId) {
			const item = runs.get(runId);
			return item ? { ...item.view } : null;
		},

		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		dispose() {
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			listeners.clear();
			runs.clear();
			order.length = 0;
			byToolCall.clear();
			byChildSession.clear();
		},
	};
}
