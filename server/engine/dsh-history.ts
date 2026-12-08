/**
 * DSH 会话日志 → 工作台的对话区消息 / 转录 / 统计（纯函数）。
 *
 * 与 `dsh-log.ts` 分工：那边只管**怎么把文件读出来**（多帧 zstd、定位、标题素材），
 * 这里只管**怎么映射成我们的形状**（消息块 / 工具状态 / 四桶用量）。
 *
 * 两条纪律：
 *   1. `source.kind !== "user"` 的 user/message 是系统注入（runtime-context / skill-catalog / goal…），
 *      不进对话区、不参与计数；
 *   2. 工具块先立成 running，由 `tool/result` 收口；没有结果的（被中断）最后标 failed，
 *      不能一直转圈骗人。
 */
import { TOOL_EXCERPT_CHARS, type SessionStats, type UiMessage } from "../protocol.js";
import type { EngineMessage } from "./port.js";
import { isInternalUserMessage, type DshSessionLog } from "./dsh-log.js";
import { fallbackCost } from "../util/pricing-index.js";

/** 取 content[] 里的文本（user 消息与工具结果共用） */
function textOf(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => {
			const item = block as { type?: string; text?: string };
			return item?.type === "text" && typeof item.text === "string" ? item.text : "";
		})
		.join("");
}

/** 一个 assistant/message 的 message 里可能出现的块 */
type AssistantBlock = { type?: string; text?: string; id?: string; name?: string; arguments?: string };

type AssistantMessageRecord = {
	id?: string;
	content?: AssistantBlock[];
	model?: string;
	source?: {
		provider?: unknown;
		model?: unknown;
		replayState?: { response?: { model?: unknown } };
	};
};

/** 从 DSH v4 `assistant/message.data.message` 还原 `provider/model`（原生放在 `source.{provider,model}`） */
function assistantModelOf(message: AssistantMessageRecord | undefined): string | undefined {
	if (!message) return undefined;
	if (typeof message.model === "string" && message.model.trim() !== "") return message.model.trim();
	const rawModel =
		typeof message.source?.model === "string" && message.source.model.trim() !== ""
			? message.source.model.trim()
			: typeof message.source?.replayState?.response?.model === "string"
				? message.source.replayState.response.model.trim()
				: "";
	if (!rawModel) return undefined;
	const provider =
		typeof message.source?.provider === "string" && message.source.provider.trim() !== ""
			? message.source.provider.trim()
			: "";
	return provider ? `${provider}/${rawModel}` : rawModel;
}

/** 日志 → 对话区消息（历史回放）。工具块先立成 running，由 tool/result 收口 */
export function logToUiMessages(log: DshSessionLog): UiMessage[] {
	const messages: UiMessage[] = [];
	const toolBlocks = new Map<
		string,
		{ message: UiMessage; block: Extract<UiMessage["blocks"][number], { kind: "tool" }> }
	>();

	for (const event of log.events) {
		const ts = typeof event.time === "number" ? event.time : 0;
		if (event.type === "user/message") {
			if (isInternalUserMessage(event.data)) continue;
			const text = textOf(event.data?.content);
			if (text.trim() === "") continue;
			const id = typeof event.data?.id === "string" ? event.data.id : `u-${event.seq ?? messages.length}`;
			messages.push({ id: `u-${id}`, role: "user", ts, blocks: [{ kind: "text", text }] });
			continue;
		}
		if (event.type === "assistant/message") {
			const message = event.data?.message as AssistantMessageRecord | undefined;
			if (!message) continue;
			const id = message.id ?? `a-${event.seq ?? messages.length}`;
			const blocks: UiMessage["blocks"] = [];
			for (const block of message.content ?? []) {
				if (block.type === "reasoning" && typeof block.text === "string" && block.text !== "") {
					blocks.push({ kind: "thinking", text: block.text });
					continue;
				}
				if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
					blocks.push({ kind: "text", text: block.text });
					continue;
				}
				if (block.type === "tool-call") {
					const toolCallId = block.id ?? `tool-${event.seq ?? 0}`;
					const args = block.arguments ?? "";
					const toolBlock = {
						kind: "tool" as const,
						toolCallId,
						name: block.name ?? "tool",
						argsSummary: args.length > 300 ? `${args.slice(0, 300)}…` : args,
						argsFull: args,
						status: "running" as const,
						outputExcerpt: "",
						truncated: false,
						startedAt: ts,
					};
					blocks.push(toolBlock);
					continue;
				}
			}
			if (blocks.length === 0) continue;
			const model = assistantModelOf(message);
			const rawUsage = event.data?.usage as Usage | undefined;
			const input = number(rawUsage?.inputTokens);
			const output = number(rawUsage?.outputTokens);
			const cacheRead = number(rawUsage?.cacheReadTokens);
			const cacheWrite = number(rawUsage?.cacheWriteTokens);
			const hasUsage = input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0;
			const cost = hasUsage
				? fallbackCost(model, { input, output, cacheRead, cacheWrite }, ts || Date.now())
				: undefined;
			const ui: UiMessage = {
				id: `a-${id}`,
				role: "assistant",
				ts,
				endedAt: ts,
				blocks,
				...(model ? { model } : {}),
				...(hasUsage
					? {
							usage: {
								input,
								output,
								cacheRead,
								cacheWrite,
								...(cost === undefined ? {} : { cost }),
							},
						}
					: {}),
			};
			messages.push(ui);
			for (const block of blocks) if (block.kind === "tool") toolBlocks.set(block.toolCallId, { message: ui, block });
			continue;
		}
		if (event.type === "tool/result") {
			const result = event.data?.message as { toolCallId?: string; content?: unknown; isError?: boolean } | undefined;
			const toolCallId = result?.toolCallId;
			if (!toolCallId) continue;
			const found = toolBlocks.get(toolCallId);
			if (!found) continue;
			const raw = textOf(result?.content);
			const clipped = raw.length > TOOL_EXCERPT_CHARS ? `${raw.slice(0, TOOL_EXCERPT_CHARS)}…` : raw;
			found.block.status = result?.isError === true ? "failed" : "ok";
			found.block.outputExcerpt = clipped;
			found.block.truncated = raw.length > TOOL_EXCERPT_CHARS;
			found.block.endedAt = ts;
		}
	}

	// 没有结果的工具调用（被中断/崩溃）：不能留在 running 上骗人
	for (const { block } of toolBlocks.values()) {
		if (block.status === "running") block.status = "failed";
	}
	return messages;
}

/** 日志 → 引擎转录（只留正文，给需要纯文本的地方用） */
export function logToTranscript(log: DshSessionLog): EngineMessage[] {
	const out: EngineMessage[] = [];
	const source = log.events;
	for (const event of source) {
		if (event.type === "user/message") {
			if (isInternalUserMessage(event.data)) continue;
			const text = textOf(event.data?.content).trim();
			if (text !== "") out.push({ role: "user", text, ts: typeof event.time === "number" ? event.time : 0 });
			continue;
		}
		if (event.type === "assistant/message") {
			const message = event.data?.message as { content?: AssistantBlock[] } | undefined;
			const text = (message?.content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("");
			if (text.trim() !== "")
				out.push({ role: "assistant", text, ts: typeof event.time === "number" ? event.time : 0 });
		}
	}
	return out;
}

type Usage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };

/** 日志 → 会话统计（用量来自 assistant/message.data.usage，四桶互斥，并按模型目录估算花费） */
export function statsFromLog(log: DshSessionLog): SessionStats | null {
	const stats: SessionStats = {
		userMessages: 0,
		assistantMessages: 0,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		contextTokens: 0,
	};
	let seen = false;
	let totalCost = 0;
	let hasCost = false;
	for (const event of log.events) {
		if (event.type === "user/message") {
			if (isInternalUserMessage(event.data)) continue;
			stats.userMessages += 1;
			seen = true;
			continue;
		}
		if (event.type === "assistant/message") {
			stats.assistantMessages += 1;
			seen = true;
			const msgRecord = event.data?.message as AssistantMessageRecord | undefined;
			const content = msgRecord?.content ?? [];
			stats.toolCalls += content.filter((block) => block.type === "tool-call").length;
			const usage = event.data?.usage as Usage | undefined;
			if (usage) {
				const input = number(usage.inputTokens);
				const output = number(usage.outputTokens);
				const cacheRead = number(usage.cacheReadTokens);
				const cacheWrite = number(usage.cacheWriteTokens);
				stats.inputTokens += input;
				stats.outputTokens += output;
				stats.cacheRead += cacheRead;
				stats.cacheWrite += cacheWrite;
				stats.contextTokens = input + cacheRead + cacheWrite;
				const model = assistantModelOf(msgRecord);
				const ts = typeof event.time === "number" ? event.time : Date.now();
				const stepCost = fallbackCost(model, { input, output, cacheRead, cacheWrite }, ts);
				if (stepCost !== undefined) {
					totalCost += stepCost;
					hasCost = true;
				}
			}
			continue;
		}
		if (event.type === "tool/result") {
			stats.toolResults += 1;
			seen = true;
		}
	}
	if (!seen) return null;
	stats.totalMessages = stats.userMessages + stats.assistantMessages;
	stats.totalTokens = stats.inputTokens + stats.outputTokens + stats.cacheRead + stats.cacheWrite;
	if (hasCost && totalCost > 0) stats.cost = totalCost;
	return stats;
}

/**
 * 提取最后一轮（最后一条真实 `user/message` 之后的所有 `assistant/message`）的四桶用量与实际模型，
 * 供 `dsh.ts` 在 `session/prompt` 返回后向宿主补报 `usage` 与 `model` 事件（ACP 本身不返回分桶 usage）。
 */
export function lastTurnUsageFromLog(log: DshSessionLog): {
	model?: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
} | null {
	let start = -1;
	for (let index = log.events.length - 1; index >= 0; index -= 1) {
		const event = log.events[index];
		if (event?.type !== "user/message" || isInternalUserMessage(event.data)) continue;
		if (textOf(event.data?.content).trim() === "") continue;
		start = index;
		break;
	}
	if (start < 0) return null;
	const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let model: string | undefined;
	for (const event of log.events.slice(start + 1)) {
		if (event.type !== "assistant/message") continue;
		const msgModel = assistantModelOf(event.data?.message as AssistantMessageRecord | undefined);
		if (msgModel) model = msgModel;
		const usage = event.data?.usage as Usage | undefined;
		if (!usage) continue;
		total.input += number(usage.inputTokens);
		total.output += number(usage.outputTokens);
		total.cacheRead += number(usage.cacheReadTokens);
		total.cacheWrite += number(usage.cacheWriteTokens);
	}
	if (total.input === 0 && total.output === 0 && total.cacheRead === 0 && total.cacheWrite === 0) {
		return model ? { model, usage: total } : null;
	}
	return { ...(model ? { model } : {}), usage: total };
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
