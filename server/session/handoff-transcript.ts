/**
 * 跨引擎分叉：把源会话的界面消息整理成**交接文本**（2026-12-09）。
 *
 * 规矩：
 *   - **全量保留**：所有用户 / 助手正文原样带上，不截断、不省略（用户拍板，超长也全带）；
 *   - 思考过程**不带**（各引擎的思考格式不通用，也不是对话本身）；菜单上已如实告知用户；
 *   - 工具调用压成**一行**摘要（名字 + 参数摘要 + 结果），输出正文不带：文件就在工作目录里，
 *     目标引擎需要时自己去读，比把几万字的工具输出塞进上下文更准；
 *   - 去掉「下一步建议」按钮那几行（`[[action:suggest:…]]`），那是界面用的，不是对话内容；
 *   - 按「一问一答」编号成轮次；插队消息单独标出来，不另起一轮。
 *
 * 纯函数、单独一个文件：方便单测，也不依赖任何引擎。
 */
import type { MessageBlock, UiMessage } from "../protocol.js";
import { stripHandoff } from "./handoff-store.js";

/** 工具参数摘要只保留一行；单行再长也收一下，避免一条巨型命令把整段记录撑爆可读性 */
const TOOL_ARGS_MAX = 500;
const SUGGEST_LINE_RE = /^\s*\[\[action:suggest:[^\]]*\]\]\s*$/gm;

export type HandoffSliceError =
	| { code: "fork.message_not_found"; message: string }
	| { code: "fork.source_running"; message: string }
	| { code: "fork.invalid_turns"; message: string };

/** 一轮「问 + 答」（最小选择单位：防止只删/只留单边导致角色交替或 tool_use/tool_result 错配） */
export type TurnGroup = {
	/** 0-based 轮次编号 */
	index: number;
	/** 这一轮包含的全部界面消息（保序：主提问 + 助手回复 + 紧跟的插队消息） */
	messages: UiMessage[];
	/** 本轮主提问（极少数无前置提问的孤立回复为 null） */
	userMessage: UiMessage | null;
	/** 本轮是否包含跨引擎/交接带入的历史消息 */
	hasCarried: boolean;
	/** 本轮是否正在流式生成中 */
	live: boolean;
};

/**
 * 把消息流按「一问一答」切成轮次数组（前后端同一口径）：
 *   - 每遇到一条非插队（`!steer`）的用户消息就开新的一轮；
 *   - 紧跟在后面的助手回复和 `steer: true` 插队消息都归入当前轮次；
 *   - `running` 为 true 时，包含最后一条助手消息的那一轮标为 `live: true`（正在生成，不能选）。
 */
export function groupMessagesIntoTurns(messages: readonly UiMessage[], running = false): TurnGroup[] {
	const liveId = running ? [...messages].reverse().find((message) => message.role === "assistant")?.id : undefined;
	const groups: TurnGroup[] = [];
	for (const message of messages) {
		if (message.blocks.length === 0) continue;
		const startsNewTurn = message.role === "user" && !message.steer;
		if (startsNewTurn || groups.length === 0) {
			groups.push({
				index: groups.length,
				messages: [message],
				userMessage: startsNewTurn ? message : null,
				hasCarried: Boolean(message.carriedFrom),
				live: liveId !== undefined && message.id === liveId,
			});
			continue;
		}
		const current = groups.at(-1)!;
		current.messages.push(message);
		if (message.carriedFrom) current.hasCarried = true;
		if (liveId !== undefined && message.id === liveId) current.live = true;
	}
	return groups;
}

/**
 * 按选中的轮次索引（0-based）抽出干净的消息列表（自动去重并按原对话顺序排列）。
 * 若选中的轮次越界、为空、或包含正在流式生成的轮次，明确拒绝。
 */
export function selectTurnsForHandoff(
	messages: readonly UiMessage[],
	selectedTurns: readonly number[],
	running: boolean,
): { ok: true; messages: UiMessage[]; turns: TurnGroup[] } | ({ ok: false } & HandoffSliceError) {
	const groups = groupMessagesIntoTurns(messages, running);
	if (groups.length === 0) {
		return { ok: false, code: "fork.invalid_turns", message: "这条会话还没有可挑选的问答轮次" };
	}
	const unique = [...new Set(selectedTurns)]
		.filter((n) => Number.isInteger(n))
		.sort((a, b) => a - b);
	if (unique.length === 0) {
		return { ok: false, code: "fork.invalid_turns", message: "请至少选择一轮问答再分叉" };
	}
	const picked: TurnGroup[] = [];
	for (const index of unique) {
		const group = groups[index];
		if (!group) {
			return {
				ok: false,
				code: "fork.invalid_turns",
				message: `找不到第 ${index + 1} 轮对话（会话可能已变化，刷新后再试）`,
			};
		}
		if (group.live) {
			return {
				ok: false,
				code: "fork.source_running",
				message: `第 ${index + 1} 轮还在生成回复，请等它结束或取消勾选这一轮后再分叉`,
			};
		}
		picked.push(group);
	}
	return {
		ok: true,
		turns: picked,
		messages: picked.flatMap((group) => group.messages),
	};
}

/**
 * 截到分叉点：`messageId` 不给 = 带到当前末尾。
 * 点的是助手消息时，紧跟其后的**插队**用户消息也算这一轮（内存里插队排在那条助手消息后面，
 * 它的回答已经合进了那条助手消息）。
 *
 * `running`：源会话这一轮还在生成。此时不能带「正在长的那条回复」（拿到的是半截），
 * 要么从已完成的回复上分叉，要么等它结束。
 */
export function sliceForHandoff(
	messages: readonly UiMessage[],
	messageId: string | undefined,
	running: boolean,
): { ok: true; messages: UiMessage[] } | ({ ok: false } & HandoffSliceError) {
	const liveId = running ? [...messages].reverse().find((message) => message.role === "assistant")?.id : undefined;
	if (messageId === undefined) {
		if (liveId) {
			return {
				ok: false,
				code: "fork.source_running",
				message: "这条会话还在生成回复，等它结束后再分叉，或从已经完成的那条回复上分叉",
			};
		}
		return { ok: true, messages: [...messages] };
	}
	const index = messages.findIndex((message) => message.id === messageId);
	if (index < 0) {
		return {
			ok: false,
			code: "fork.message_not_found",
			message: "找不到要分叉的那条消息（会话可能已经变了，刷新后再试）",
		};
	}
	if (messageId === liveId) {
		return { ok: false, code: "fork.source_running", message: "这条回复还在生成，等它结束后再分叉" };
	}
	let end = index;
	if (messages[index]?.role === "assistant") {
		while (messages[end + 1]?.role === "user" && messages[end + 1]?.steer) end += 1;
	}
	return { ok: true, messages: messages.slice(0, end + 1) };
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function toolLine(block: Extract<MessageBlock, { kind: "tool" }>): string {
	const args = oneLine(block.argsSummary);
	const shownArgs = args.length > TOOL_ARGS_MAX ? `${args.slice(0, TOOL_ARGS_MAX)}…` : args;
	const result =
		block.status === "ok"
			? "成功"
			: block.status === "failed"
				? "失败"
				: block.status === "interrupted"
					? "被中断"
					: "未完成";
	const exit = block.exitCode !== undefined ? `，exit ${block.exitCode}` : "";
	return `[工具] ${block.name}${shownArgs ? ` ${shownArgs}` : ""} → ${result}${exit}`;
}

function renderBlocks(message: UiMessage): string {
	const parts: string[] = [];
	for (const block of message.blocks) {
		if (block.kind === "text") {
			const text =
				message.role === "assistant" ? block.text.replace(SUGGEST_LINE_RE, "") : stripHandoff(block.text);
			const trimmed = text.replace(/\n{3,}/g, "\n\n").trim();
			if (trimmed) parts.push(trimmed);
		} else if (block.kind === "tool") {
			parts.push(toolLine(block));
		} else if (block.kind === "error") {
			parts.push(`[出错] ${oneLine(block.message)}`);
		}
		// thinking：不带
	}
	return parts.join("\n");
}

/**
 * 整理成交接正文（不含 `<pop-handoff>` 外壳，外壳在注入时由 handoff-store 加）。
 * `turns` = 非插队的用户消息条数（一问一答算一轮）。
 */
export function buildHandoffTranscript(messages: readonly UiMessage[]): { transcript: string; turns: number } {
	const sections: string[] = [];
	let turns = 0;
	for (const message of messages) {
		const body = renderBlocks(message);
		if (!body) continue;
		if (message.role === "user") {
			if (message.steer) {
				sections.push(`【用户（插话）】\n${body}`);
			} else {
				turns += 1;
				sections.push(`━━ 第 ${turns} 轮 ━━\n【用户】\n${body}`);
			}
		} else {
			sections.push(`【助手】${message.stopped ? "（这一轮被用户停止）" : ""}\n${body}`);
		}
	}
	return { transcript: sections.join("\n\n"), turns };
}
