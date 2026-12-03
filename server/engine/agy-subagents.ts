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

type TrackedRun = {
	view: SubagentRunView;
	toolCallId?: string;
	childSessionId?: string;
	killRequested?: boolean;
	lastMtimeMs: number;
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

function extractChildSessionId(output: string): string | null {
	const match = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/i.exec(output);
	return match?.[1] ?? null;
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

	for (const entry of entries) {
		const at = parseTime(entry.created_at);
		if (startedAt === 0 && at > 0) startedAt = at;
		if (at > 0) lastAt = at;

		if (entry.type === "PLANNER_RESPONSE") {
			pendingCalls = [];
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
				const decoded = decodeToolArgs(call.args);
				if (name === "send_message") {
					const msg = pickString(decoded, "Message", "message");
					if (msg !== "") {
						sentMessageText = msg;
						sendMessageSettled = false;
					}
				} else if (!isAgyMetaTool(name)) {
					toolCalls += 1;
				}
				pendingCalls.push({ name, args: decoded, startedAt: at || nowMs });
			}
			continue;
		}

		if (entry.type === "GENERIC" && pendingCalls.length > 0) {
			const finished = pendingCalls.shift();
			if (finished?.name === "send_message") sendMessageSettled = true;
		}
	}

	const lastEntry = entries[entries.length - 1]!;
	const rawResult = sentMessageText || lastPlannerText;
	const result = rawResult ? rawResult.slice(0, RESULT_CHARS) : undefined;

	let status: SubagentStatus = "running";
	let endedAt: number | undefined;
	let error: string | undefined;

	if (lastEntry.status === "CANCELED") {
		status = "aborted";
		endedAt = lastAt || fileMtimeMs || nowMs;
		error = "已停止";
	} else if (lastEntry.status === "ERROR") {
		status = "failed";
		endedAt = lastAt || fileMtimeMs || nowMs;
		error = (lastEntry.content ?? "").trim().slice(0, 300) || "子代理执行异常";
	} else if (
		lastEntry.type === "PLANNER_RESPONSE" &&
		lastEntry.status === "DONE" &&
		(lastEntry.tool_calls?.length ?? 0) === 0
	) {
		status = "completed";
		endedAt = lastAt || fileMtimeMs || nowMs;
	} else if (sendMessageSettled && pendingCalls.length === 0) {
		status = "completed";
		endedAt = lastAt || fileMtimeMs || nowMs;
	} else if (fileMtimeMs > 0 && nowMs - fileMtimeMs > STALE_RUNNING_MS) {
		status = "aborted";
		endedAt = lastAt || fileMtimeMs;
		error = "会话已结束";
	}

	const activeCandidate =
		status === "running"
			? pendingCalls.find((call) => call.name !== "send_message" && !isAgyMetaTool(call.name))
			: undefined;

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
	onToolEnd(conversationId: string, toolCallId: string, status: "ok" | "failed", output: string): void;
	restoreFromTranscript(conversationId: string, entries: AgyTranscriptEntry[]): void;
	concurrency(): number;
	enabled(): boolean;
};

export function createAgySubagents(options: {
	dataRoot: string;
	cancelSession: (engineSessionId: string) => void;
	profileLabel?: (id: string) => string | null;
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

	const resolveLabel = (typeName: string): string => {
		const trimmed = typeName.trim();
		if (!trimmed) return "Subagent";
		return (
			options.profileLabel?.(trimmed) ??
			customLabels.get(trimmed) ??
			BUILTIN_LABELS[trimmed] ??
			trimmed
		);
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
			if (item?.childSessionId) byChildSession.delete(item.childSessionId);
			runs.delete(oldest);
		}
	};

	const syncChildRun = (tracked: TrackedRun, force = false): void => {
		if (!tracked.childSessionId) return;
		const path = agyTranscriptPath(options.dataRoot, tracked.childSessionId, false);
		let mtimeMs = 0;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			return;
		}
		if (!force && mtimeMs === tracked.lastMtimeMs && tracked.settled) return;
		if (!force && mtimeMs === tracked.lastMtimeMs && now() - mtimeMs <= STALE_RUNNING_MS) return;
		tracked.lastMtimeMs = mtimeMs;

		const snap = inspectAgyChildTranscript(
			readAgyTranscript(options.dataRoot, tracked.childSessionId),
			mtimeMs,
			now(),
		);
		if (!snap) return;

		// 用户已在面板里手动点过「停止」：保持 aborted，但仍允许回填已产生的用量与结果
		const finalStatus: SubagentStatus =
			tracked.settled && tracked.view.status === "aborted" ? "aborted" : snap.status;

		tracked.view = {
			...tracked.view,
			sessionPath: path,
			status: finalStatus,
			...(snap.model ? { model: snap.model } : {}),
			...(snap.tokens ? { tokens: snap.tokens } : {}),
			...(snap.cost !== undefined ? { cost: snap.cost } : {}),
			...(snap.toolCalls !== undefined ? { toolCalls: snap.toolCalls } : {}),
			activeTool: finalStatus === "running" ? snap.activeTool : undefined,
			...(snap.result ? { result: snap.result } : {}),
			...(finalStatus !== "running" ? { endedAt: tracked.view.endedAt ?? snap.endedAt ?? now() } : {}),
			...(snap.error && finalStatus !== "completed" ? { error: snap.error } : {}),
		};
		if (finalStatus !== "running") tracked.settled = true;
		emit(tracked.view);
	};

	const ensurePolling = (): void => {
		const hasActive = [...runs.values()].some((item) => !item.settled && Boolean(item.childSessionId));
		if (!hasActive) {
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			return;
		}
		if (pollTimer) return;
		pollTimer = setInterval(() => {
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
		if (item.childSessionId) byChildSession.set(item.childSessionId, item.view.id);
		trim();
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
			const label = resolveLabel(typeName);

			const existingId = byToolCall.get(callKey);
			const existing = existingId ? runs.get(existingId) : undefined;
			if (existing) {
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
				settled: false,
			};
			record(tracked);
			emit(tracked.view);
		},

		onToolEnd(conversationId, toolCallId, status, output) {
			const callKey = `${conversationId}:${toolCallId}`;
			const mapped = byToolCall.get(callKey);
			if (!mapped) return;

			if (mapped.startsWith("__kill__:")) {
				byToolCall.delete(callKey);
				const [, action, csv] = mapped.split(":");
				const targets = new Set((csv ?? "").split(",").filter(Boolean));
				for (const item of runs.values()) {
					if (item.view.conversationId !== conversationId || item.settled) continue;
					if (action === "kill_all" || (item.childSessionId && targets.has(item.childSessionId))) {
						item.settled = true;
						item.view = {
							...item.view,
							status: "aborted",
							endedAt: now(),
							activeTool: undefined,
							error: "已停止",
						};
						emit(item.view);
					}
				}
				ensurePolling();
				return;
			}

			const tracked = runs.get(mapped);
			if (!tracked) return;
			const childId = extractChildSessionId(output);
			if (childId) {
				tracked.childSessionId = childId;
				tracked.view = {
					...tracked.view,
					sessionPath: agyTranscriptPath(options.dataRoot, childId, false),
				};
				byChildSession.set(childId, tracked.view.id);
				syncChildRun(tracked, true);
				ensurePolling();
				return;
			}
			if (status === "failed" && !tracked.settled) {
				tracked.settled = true;
				tracked.view = {
					...tracked.view,
					status: "failed",
					endedAt: now(),
					activeTool: undefined,
					error: output.trim().slice(0, 300) || "启动子代理失败",
				};
				emit(tracked.view);
			}
		},

		restoreFromTranscript(conversationId, entries) {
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
				if (entry.type === "PLANNER_RESPONSE") {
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
				if (entry.type === "GENERIC" && queue.length > 0) {
					const item = queue.shift()!;
					if (item.stepIndex < 0) continue;
					const childId = extractChildSessionId(entry.content ?? "");
					if (childId && byChildSession.has(childId)) {
						const existing = runs.get(byChildSession.get(childId)!);
						if (existing) syncChildRun(existing);
						continue;
					}
					const id = childId ? `agy:${childId}` : `agy-hist:${conversationId}:${item.stepIndex}:${item.callIndex}`;
					if (runs.has(id)) continue;
					const label = resolveLabel(item.typeName);
					const tracked: TrackedRun = {
						view: {
							id,
							conversationId,
							profile: item.typeName,
							label,
							description: item.role || label,
							status: childId ? "running" : "completed",
							task: item.prompt,
							startedAt: item.startedAt,
							...(item.model && item.model !== "inherit" ? { model: item.model } : {}),
							...(childId ? {} : { endedAt: at }),
						},
						...(childId ? { childSessionId: childId } : {}),
						lastMtimeMs: 0,
						settled: !childId,
					};
					record(tracked);
					if (childId) syncChildRun(tracked, true);
					else emit(tracked.view);
				}
			}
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
			tracked.view = {
				...tracked.view,
				status: "aborted",
				endedAt: now(),
				activeTool: undefined,
				error: "已停止",
			};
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
