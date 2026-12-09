/**
 * 跨引擎分叉的「待注入上下文」（2026-12-09）。
 *
 * 跨引擎分叉不复制会话文件（两个引擎的格式互不相认），而是把源会话整理成一段**交接文本**，
 * 等用户在目标引擎的新会话里发**第一条消息**时，拼在这条消息前面一起交给模型：
 *   - 不额外空跑一轮（不浪费 token、不让模型先回一句「收到」）；
 *   - **全量保留**：交接文本不截断、不省略（用户 2026-12-09 拍板）；
 *   - **只注入一次**：模型确实收到后（见 turn-send 的送达判定）就删掉这条记录；
 *   - **落盘**：`<dataDir>/handoffs/<会话>.json`，服务重启后第一条消息照样能带上。
 *
 * 注入时用 `<pop-handoff>` 包起来：
 *   1. 告诉模型「这是历史，不是新指令」（防止它把之前做过的操作再做一遍）；
 *   2. 前端靠这个标签把历史里的这一大段折叠成一张卡片，AI 起名 / 搜索时也靠它剔除。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessageBlock, UiMessage } from "../protocol.js";

export type PendingHandoff = {
	/** 源引擎注册名（`claude` / `codex` …） */
	fromEngine: string;
	/** 源引擎显示名（给模型和界面看的：`Claude Code`） */
	fromLabel: string;
	/** 源会话 id（追溯用） */
	sourceConversationId: string;
	/** 源会话标题（给新会话命名 `分支 · 原标题`） */
	sourceTitle?: string;
	/** 交接文本里一共几轮（一问一答算一轮；界面提示「带入 N 轮」用） */
	turns: number;
	/** 交接正文（已整理好的对话记录，**不含** `<pop-handoff>` 外壳；送达后可清空省空间） */
	transcript: string;
	/**
	 * 源对话的完整界面消息（用户问 + 助手答 + 工具卡 + 思考等）：
	 * 供目标引擎界面直接回放原对话流程，切会话 / 重启后仍拼在目标引擎自己的消息前面。
	 */
	messages?: UiMessage[];
	/** true = 第一条消息已成功把交接文本送达目标引擎（不再重复注入，但保留 `messages` 供展示） */
	injected?: boolean;
	/** true = 同引擎「挑选轮次分叉」新建的干净会话（前言不写“另一个 AI Agent”） */
	sameEngine?: boolean;
	createdAt: number;
};

export type HandoffStore = {
	/** 还没送达目标引擎的交接记录（已送达的返回 null：不再重复注入，也不再弹顶部待注入提示） */
	get(conversationId: string): PendingHandoff | null;
	/** 读整份记录（不论是否已送达）：用于回放带入的完整历史消息 */
	getRecord(conversationId: string): PendingHandoff | null;
	/** 带入的完整历史消息（无则空数组） */
	getCarriedMessages(conversationId: string): UiMessage[];
	set(conversationId: string, handoff: PendingHandoff): void;
	/** 第一条消息送达后调用：不再重复注入，但保留 `messages` 落盘供重开会话回放 */
	markInjected(conversationId: string): void;
	/** 彻底清除（用户点「不带了」或删除会话） */
	clear(conversationId: string): void;
};

export const HANDOFF_OPEN_TAG = "<pop-handoff";
export const HANDOFF_CLOSE_TAG = "</pop-handoff>";
/** 匹配一整段交接块（含紧随其后的空行）：剔除 / 折叠时用 */
export const HANDOFF_BLOCK_RE = /<pop-handoff\b[^>]*>[\s\S]*?<\/pop-handoff>\s*/g;

const attr = (value: string): string => value.replace(/[&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * 正文里如果本来就出现了闭合标签（比如源会话里讨论过这个功能本身），要先改写掉，
 * 否则交接块会被提前「闭合」，折叠与剔除都会切错位置。
 */
const escapeBody = (text: string): string => text.replace(/<\/pop-handoff>/gi, "<\\/pop-handoff>");

/** 包成注入给模型的那一段（带前言，告诉它这是什么、该怎么用） */
export function wrapHandoff(handoff: PendingHandoff): string {
	const head = `${HANDOFF_OPEN_TAG} from="${attr(handoff.fromEngine)}" label="${attr(handoff.fromLabel)}" turns="${handoff.turns}">`;
	const preface = handoff.sameEngine
		? [
				"以下是用户从此前对话中挑选保留的上下文记录，现在在一个全新的干净会话里继续。",
				"这些内容只作为上下文背景，未选中的旧对话已移除；不要重做里面已经完成的操作。",
				"工作目录里的文件就是当前的真实状态，有疑问以文件为准。用户的新消息在这段记录之后。",
			].join("\n")
		: [
				`以下是用户此前在另一个 AI Agent（${handoff.fromLabel}）中的完整对话记录，现在转到你这里继续。`,
				"这些内容只作为上下文：其中「助手」的回答来自另一个 Agent；不要重做里面已经完成的操作。",
				"工作目录里的文件就是当前的真实状态，有疑问以文件为准。用户的新消息在这段记录之后。",
			].join("\n");
	return `${head}\n${preface}\n\n${escapeBody(handoff.transcript)}\n${HANDOFF_CLOSE_TAG}`;
}

/** 把交接块拼在用户这一句前面（发给引擎的真实文本；界面上的用户气泡仍只显示用户自己写的） */
export function prependHandoff(handoff: PendingHandoff, promptText: string): string {
	return `${wrapHandoff(handoff)}\n\n${promptText}`;
}

/** 剔除文本里的交接块（AI 起名、搜索、标题等只该看用户自己写的那部分） */
export function stripHandoff(text: string): string {
	return text.includes(HANDOFF_OPEN_TAG) ? text.replace(HANDOFF_BLOCK_RE, "").trim() : text;
}

const decodeAttr = (value: string): string =>
	value.replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));

/**
 * 会话标题里的交接块：引擎自己给会话起名时（Claude / Codex 拿首条消息前几十个字），
 * 标题会变成 `<pop-handoff from=…` 开头的一串。能剥出用户原话就用原话；标题被截断、只剩开头时，
 * 退回「分支 · 来自 X」（X 从标签的 label 属性里取）。侧栏搜索按标题匹配，清干净了搜索也就干净了。
 */
export function cleanHandoffTitle(title: string): string {
	if (!title.includes(HANDOFF_OPEN_TAG)) return title;
	const stripped = stripHandoff(title);
	if (stripped !== "" && !stripped.includes(HANDOFF_OPEN_TAG)) return stripped;
	const label = /label="([^"]*)"/.exec(title)?.[1];
	return label ? `分支 · 来自 ${decodeAttr(label)}` : "分支会话";
}

function stripHandoffFromBlocks(role: UiMessage["role"], blocks: readonly MessageBlock[]): MessageBlock[] {
	return blocks.map((block) => {
		if (role === "user" && block.kind === "text" && block.text.includes(HANDOFF_OPEN_TAG)) {
			return { ...block, text: stripHandoff(block.text) };
		}
		return { ...block };
	});
}

/**
 * 把源会话的界面消息整理成「带入目标引擎展示的前置历史」：
 *   - 深拷贝，避免和源 Runtime 内存共享引用；
 *   - `id` 加 `carried:` 前缀，彻底避免与目标引擎自己的消息 id 碰撞；
 *   - 保留更早分叉的 `carriedFrom`（A → B → C 连续分叉时仍能溯源每条回复来自哪个 Agent）；
 *   - 剥掉用户消息里可能残留的旧 `<pop-handoff>` 块（避免二次分叉时套娃）。
 */
export function prepareCarriedMessages(
	messages: readonly UiMessage[],
	fromEngine: string,
	fromLabel: string,
): UiMessage[] {
	return messages.map((message, index) => {
		const baseId = message.id.startsWith("carried:") ? message.id.replace(/^carried:\d+:/, "") : message.id;
		return {
			...message,
			id: `carried:${index}:${baseId}`,
			blocks: stripHandoffFromBlocks(message.role, message.blocks),
			...(message.usage ? { usage: { ...message.usage } } : {}),
			carriedFrom: message.carriedFrom ? { ...message.carriedFrom } : { engine: fromEngine, label: fromLabel },
		};
	});
}

/** 幂等地把带入的历史消息拼在目标引擎自己的消息前面 */
export function prependCarriedMessages(carried: readonly UiMessage[], own: readonly UiMessage[]): UiMessage[] {
	if (carried.length === 0) return [...own];
	const carriedIds = new Set(carried.map((message) => message.id));
	return [...carried, ...own.filter((message) => !carriedIds.has(message.id))];
}

/** 会话 id → 安全文件名：只留常见字符，再补一截哈希防止不同 id 洗成同一个名字 */
function fileNameOf(conversationId: string): string {
	const safe = conversationId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
	const hash = createHash("sha1").update(conversationId).digest("hex").slice(0, 8);
	return `${safe}-${hash}.json`;
}

function isPendingHandoff(value: unknown): value is PendingHandoff {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.fromEngine === "string" &&
		typeof record.fromLabel === "string" &&
		typeof record.sourceConversationId === "string" &&
		typeof record.turns === "number" &&
		typeof record.transcript === "string" &&
		typeof record.createdAt === "number"
	);
}

/**
 * `dataDir` 为 null = 只存内存（单测 / 最小启动）。
 * 读过一次就缓存（含「没有」这个结果）：每次发消息都会问一遍，不能每次都碰磁盘。
 */
export function createHandoffStore(
	dataDir: string | null,
	log?: (message: string, ctx?: Record<string, unknown>) => void,
): HandoffStore {
	const dir = dataDir ? join(dataDir, "handoffs") : null;
	const cache = new Map<string, PendingHandoff | null>();

	const read = (conversationId: string): PendingHandoff | null => {
		if (!dir) return null;
		const file = join(dir, fileNameOf(conversationId));
		if (!existsSync(file)) return null;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
			if (isPendingHandoff(parsed)) return parsed;
			log?.("交接上下文文件结构不对，已忽略", { conversationId, file });
		} catch (error) {
			// 坏文件不硬修、不删除（留给人看），只是这次不注入
			log?.("交接上下文文件读取失败，已忽略", { conversationId, error: String(error) });
		}
		return null;
	};

	const write = (conversationId: string, handoff: PendingHandoff): void => {
		if (!dir) return;
		mkdirSync(dir, { recursive: true });
		const file = join(dir, fileNameOf(conversationId));
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(handoff), "utf8");
		renameSync(tmp, file);
	};

	const getRecord = (conversationId: string): PendingHandoff | null => {
		if (cache.has(conversationId)) return cache.get(conversationId) ?? null;
		const found = read(conversationId);
		cache.set(conversationId, found);
		return found;
	};

	return {
		get(conversationId) {
			const record = getRecord(conversationId);
			return record && record.injected !== true ? record : null;
		},
		getRecord,
		getCarriedMessages(conversationId) {
			return getRecord(conversationId)?.messages ?? [];
		},
		set(conversationId, handoff) {
			cache.set(conversationId, handoff);
			write(conversationId, handoff);
		},
		markInjected(conversationId) {
			const record = getRecord(conversationId);
			if (!record) return;
			// 如果没有需要长期回放的 messages，退回老行为直接删文件；有则保留 messages、清空冗余 transcript
			if (!record.messages || record.messages.length === 0) {
				cache.set(conversationId, null);
				if (dir) rmSync(join(dir, fileNameOf(conversationId)), { force: true });
				return;
			}
			const next: PendingHandoff = { ...record, transcript: "", injected: true };
			cache.set(conversationId, next);
			write(conversationId, next);
		},
		clear(conversationId) {
			cache.set(conversationId, null);
			if (!dir) return;
			rmSync(join(dir, fileNameOf(conversationId)), { force: true });
		},
	};
}
