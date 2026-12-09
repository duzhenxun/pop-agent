/**
 * 「挑选轮次分叉」前端纯函数（2026-12-09）：
 *   - 与服务端 `server/session/handoff-transcript.ts` 的 `groupMessagesIntoTurns` 保持完全一致的轮次切分口径，
 *     确保弹窗里勾选的 0-based 轮次索引与服务端精确 1:1 对应；
 *   - 同步估算本次分叉会走「原生会话分叉」还是「干净上下文交接」，在确认按钮前如实告知用户。
 */
import type { UiMessage } from "./types.ts";
import { splitHandoff } from "./handoff-block.ts";

const SUGGEST_LINE_RE = /^\s*\[\[action:suggest:[^\]]*\]\]\s*$/gm;
const UPLOAD_IMG_RE = /!\[[^\]]*\]\(\/api\/uploads\/[^)]+\)/g;

export type UiTurnSummary = {
	/** 0-based 轮次索引（传给服务端 `selectedTurns`） */
	index: number;
	/** 本轮包含的全部消息 id（用于定位从哪条气泡点进来的） */
	messageIds: string[];
	/** 用户提问预览（已剥离旧 `<pop-handoff>` 交接块） */
	userPreview: string;
	/** 用户提问全文（展开详情用） */
	userFull: string;
	/** 助手回复预览（保留换行结构，已剥离 `[[action:suggest:...]]`） */
	assistantPreview: string;
	/** 助手回复全文（展开详情用） */
	assistantFull: string;
	/** 本轮工具调用摘要行（展开详情用） */
	toolSummaries: string[];
	/** 本轮是否有助手回复 */
	hasAssistant: boolean;
	/** 本轮工具调用次数 */
	toolCount: number;
	/** 本轮是否包含错误块或失败的工具调用（方便一眼认出跑偏/出错的轮次） */
	hasError: boolean;
	/** 本轮助手是否被用户中途停止 */
	stopped: boolean;
	/** 本轮包含的插队消息条数 */
	steerCount: number;
	/** 本轮是否包含先前交接带入的历史消息 */
	hasCarried: boolean;
	/** 本轮是否正在流式生成中（生成中的轮次不可勾选） */
	live: boolean;
	/** 本轮正文估算字数（用于底部提示预计带入规模） */
	estimatedChars: number;
};

const collapseOneLine = (raw: string): string => raw.replace(/\s+/g, " ").trim();
const normalizeMultiline = (raw: string): string =>
	raw
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

/** 清洗折叠预览里的 Markdown 噪音符号并折叠空行，让 3~4 行预览干净好读 */
export function stripMarkdownForPreview(raw: string): string {
	return raw
		.replace(/\r\n/g, "\n")
		.replace(UPLOAD_IMG_RE, "[图片]")
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => (alt.trim() ? `[图片: ${alt.trim()}]` : "[图片]"))
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
		.replace(/`([^`\n]+)`/g, "$1")
		.replace(/\*\*([^*\n]+)\*\*/g, "$1")
		.replace(/__([^_\n]+)__/g, "$1")
		.replace(/~~([^~\n]+)~~/g, "$1")
		.replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
		.replace(/^[ \t]*>[ \t]?/gm, "")
		.replace(/^[ \t]*[-*+][ \t]+/gm, "• ")
		.replace(/^[ \t]*\|[-:| ]+\|[ \t]*$/gm, "")
		.split("\n")
		.map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
		.filter((line) => line !== "")
		.join("\n");
}

function excerptOneLine(raw: string, maxChars: number): string {
	const cleaned = collapseOneLine(raw);
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1)}…`;
}

function excerptPreviewMultiline(raw: string, maxChars: number): string {
	const cleaned = stripMarkdownForPreview(raw);
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1)}…`;
}

function userTextOf(message: UiMessage): string {
	const texts: string[] = [];
	for (const block of message.blocks) {
		if (block.kind === "text") {
			const stripped = splitHandoff(block.text).rest.replace(UPLOAD_IMG_RE, "[图片]").trim();
			if (stripped) texts.push(stripped);
		}
	}
	return texts.join("\n").trim();
}

function assistantTextOf(message: UiMessage): string {
	const texts: string[] = [];
	for (const block of message.blocks) {
		if (block.kind === "text") {
			const cleaned = block.text.replace(SUGGEST_LINE_RE, "").trim();
			if (cleaned) texts.push(cleaned);
		} else if (block.kind === "error") {
			texts.push(`[出错] ${block.message.trim()}`);
		}
	}
	return texts.join("\n\n").trim();
}

/**
 * 按与服务端 `groupMessagesIntoTurns` 完全相同的规则把 `UiMessage[]` 切成轮次摘要列表。
 */
export function groupUiTurns(messages: readonly UiMessage[], running = false): UiTurnSummary[] {
	const liveId = running ? [...messages].reverse().find((message) => message.role === "assistant")?.id : undefined;
	type Bucket = {
		index: number;
		messages: UiMessage[];
		hasCarried: boolean;
		live: boolean;
	};
	const buckets: Bucket[] = [];
	for (const message of messages) {
		if (message.blocks.length === 0) continue;
		const startsNewTurn = message.role === "user" && !message.steer;
		if (startsNewTurn || buckets.length === 0) {
			buckets.push({
				index: buckets.length,
				messages: [message],
				hasCarried: Boolean(message.carriedFrom),
				live: liveId !== undefined && message.id === liveId,
			});
			continue;
		}
		const current = buckets.at(-1)!;
		current.messages.push(message);
		if (message.carriedFrom) current.hasCarried = true;
		if (liveId !== undefined && message.id === liveId) current.live = true;
	}

	return buckets.map((bucket) => {
		const userParts: string[] = [];
		const assistantParts: string[] = [];
		const toolSummaries: string[] = [];
		let hasAssistant = false;
		let toolCount = 0;
		let hasError = false;
		let stopped = false;
		let steerCount = 0;
		let estimatedChars = 0;

		for (const message of bucket.messages) {
			if (message.role === "user") {
				const body = userTextOf(message);
				estimatedChars += body.length;
				if (message.steer) {
					steerCount += 1;
					if (body) userParts.push(`[插话] ${body}`);
				} else if (body) {
					userParts.push(body);
				}
			} else {
				hasAssistant = true;
				if (message.stopped) stopped = true;
				const body = assistantTextOf(message);
				estimatedChars += body.length;
				if (body) assistantParts.push(body);
				for (const block of message.blocks) {
					if (block.kind === "tool") {
						toolCount += 1;
						if (block.status === "failed") hasError = true;
						const args = excerptOneLine(block.argsSummary, 100);
						const statusText =
							block.status === "ok"
								? "✓"
								: block.status === "failed"
									? "✕"
									: block.status === "interrupted"
										? "⏹"
										: "…";
						toolSummaries.push(`${statusText} ${block.name}${args ? ` · ${args}` : ""}`);
						estimatedChars += Math.min(block.argsSummary.length, 160) + 24;
					} else if (block.kind === "error") {
						hasError = true;
						estimatedChars += block.message.length;
					}
				}
			}
		}

		const userFull = normalizeMultiline(userParts.join("\n"));
		const assistantFull = normalizeMultiline(assistantParts.join("\n\n"));

		return {
			index: bucket.index,
			messageIds: bucket.messages.map((message) => message.id),
			userPreview: excerptOneLine(stripMarkdownForPreview(userFull), 260),
			userFull,
			assistantPreview: excerptPreviewMultiline(assistantFull, 560),
			assistantFull,
			toolSummaries,
			hasAssistant,
			toolCount,
			hasError,
			stopped,
			steerCount,
			hasCarried: bucket.hasCarried,
			live: bucket.live,
			estimatedChars,
		};
	});
}

/**
 * 与服务端 `handle-message.ts` 保持一致的路由判定：预判本次挑轮次分叉会走「原生」还是「交接」。
 */
export function estimateSelectiveForkMode(input: {
	selectedIndices: readonly number[];
	turns: readonly UiTurnSummary[];
	sourceEngine: string;
	targetEngine: string;
	ephemeral: boolean;
	canNativeFork: boolean;
}): "native" | "handoff" {
	const { selectedIndices, turns, sourceEngine, targetEngine, ephemeral, canNativeFork } = input;
	if (targetEngine !== sourceEngine) return "handoff";
	if (ephemeral || !canNativeFork) return "handoff";
	const sorted = [...new Set(selectedIndices)].sort((a, b) => a - b);
	if (sorted.length === 0) return "handoff";
	const picked = sorted.map((idx) => turns[idx]).filter((turn): turn is UiTurnSummary => Boolean(turn));
	if (picked.length === 0 || picked.some((turn) => turn.hasCarried)) return "handoff";
	const isPrefix = sorted[0] === 0 && sorted.every((turnIndex, pos) => turnIndex === pos);
	const lastPicked = picked.at(-1);
	if (
		isPrefix &&
		lastPicked?.hasAssistant &&
		(sourceEngine !== "agy" || sorted.length === turns.length)
	) {
		return "native";
	}
	if (sourceEngine === "pi") return "native";
	return "handoff";
}

export function formatApproxChars(chars: number): string {
	if (chars < 1000) return `${chars}`;
	return `${(chars / 1000).toFixed(1)}k`;
}

export const SELECTIVE_FORK_SIZE_KEY = "pop-agent:selective-fork-dialog-size";
export const SELECTIVE_FORK_MIN_WIDTH = 440;
export const SELECTIVE_FORK_MIN_HEIGHT = 360;

export type DialogSize = { width: number; height: number };

/** 按当前视口尺寸裁剪宽高，避免从大屏切回小屏时弹窗超出窗口 */
export function clampDialogSize(
	size: DialogSize,
	viewportWidth: number,
	viewportHeight: number,
): DialogSize {
	const maxW = Math.max(SELECTIVE_FORK_MIN_WIDTH, viewportWidth - 24);
	const maxH = Math.max(SELECTIVE_FORK_MIN_HEIGHT, viewportHeight - 24);
	return {
		width: Math.round(Math.min(maxW, Math.max(SELECTIVE_FORK_MIN_WIDTH, size.width))),
		height: Math.round(Math.min(maxH, Math.max(SELECTIVE_FORK_MIN_HEIGHT, size.height))),
	};
}

export function readSavedDialogSize(viewportWidth: number, viewportHeight: number): DialogSize | null {
	try {
		const raw = globalThis.localStorage?.getItem(SELECTIVE_FORK_SIZE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return null;
		const record = parsed as Record<string, unknown>;
		if (
			typeof record.width !== "number" ||
			typeof record.height !== "number" ||
			!Number.isFinite(record.width) ||
			!Number.isFinite(record.height)
		) {
			return null;
		}
		return clampDialogSize({ width: record.width, height: record.height }, viewportWidth, viewportHeight);
	} catch {
		return null;
	}
}

export function saveDialogSize(size: DialogSize): void {
	try {
		globalThis.localStorage?.setItem(
			SELECTIVE_FORK_SIZE_KEY,
			JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }),
		);
	} catch {
		// 隐私模式或存储受限时静默忽略
	}
}

export function clearSavedDialogSize(): void {
	try {
		globalThis.localStorage?.removeItem(SELECTIVE_FORK_SIZE_KEY);
	} catch {
		// 忽略
	}
}
