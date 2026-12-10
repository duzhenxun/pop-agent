/**
 * 会话只读分享快照存储（`<dataDir>/shares/<token>.json`）。
 *
 * 设计原则：
 *   1. **静态只读隔离**：分享创建那一刻把会话拍成静态快照（含脱敏/过滤后的消息、可选画布、
 *      内联后的上传图片），访问 `/s/<token>` 绝不触碰任何 Runtime、引擎句柄、文件系统或其它会话；
 *   2. **高熵不可猜测**：token 用 18 字节 CSPRNG `base64url`（24 字符 / 144 bit 熵），严格校验字符集防路径穿越；
 *   3. **可过期、可撤销**：支持设置有效期（小时数或永不过期），撤销直接 `unlink` 立刻失效；
 *   4. **原子落盘**：`tmp + rename` 写入，单文件坏掉不影响其它分享条目。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CanvasDoc, MessageBlock, UiMessage } from "../protocol.js";

/** 允许的 token 字符集：只认 base64url（16~64 字符），从源头杜绝路径穿越 */
export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** 单张内联上传图片上限（5 MB），避免一张超大原图把单个分享 HTML/JSON 撑爆 */
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const SUGGEST_LINE_RE = /^\s*\[\[action:suggest:[^\]]*\]\]\s*$/gm;
const UPLOAD_IMG_RE = /!\[([^\]]*)\]\(\/api\/uploads\/([A-Za-z0-9_-]+)\)/g;

export type ShareOptions = {
	includeThinking: boolean;
	includeTools: boolean;
	includeCanvas: boolean;
	/** 自动脱敏 API 密钥、Token、密码、私钥与本机路径（默认 true） */
	redactSecrets?: boolean;
	/** 同时脱敏邮箱、手机号与证件号（默认 false） */
	redactPii?: boolean;
	/** 用户自定义的额外脱敏词 */
	customRedactTerms?: string[];
};

export type ShareSnapshot = {
	title: string;
	sessionTitle?: string;
	engine: string;
	engineLabel: string;
	workspace?: string;
	workspaceName?: string;
	createdAt: number;
	expiresAt: number | null;
	options: ShareOptions;
	messages: UiMessage[];
	canvas: CanvasDoc | null;
};

export type ShareRecord = ShareSnapshot & {
	token: string;
	conversationId: string;
	viewCount: number;
	lastViewedAt: number | null;
};

/** 列表接口给前端用的轻量元信息（不含完整 messages / canvas 正文） */
export type ShareMeta = {
	token: string;
	conversationId: string;
	title: string;
	sessionTitle?: string;
	engine: string;
	engineLabel: string;
	workspace?: string;
	workspaceName?: string;
	createdAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	messageCount: number;
	hasCanvas: boolean;
	options: ShareOptions;
};

export type UploadReader = {
	read: (id: string) => Promise<{ bytes: Buffer; mime: string } | null>;
};

export type ShareStore = {
	create(input: {
		conversationId: string;
		snapshot: ShareSnapshot;
	}): ShareRecord;
	/** 按 token 读取分享；不存在返回 `{ status: "not_found" }`，已过期返回 `{ status: "expired" }` */
	get(token: string, now?: number): { status: "ok"; record: ShareRecord } | { status: "not_found" } | { status: "expired" };
	/** 记录一次公开访问（递增 viewCount 并写回） */
	recordView(token: string, now?: number): void;
	/** 列出分享（可按 conversationId 过滤；按创建时间倒序） */
	list(conversationId?: string, now?: number): ShareMeta[];
	/** 撤销分享（立刻删除落盘文件） */
	revoke(token: string): boolean;
};

export function isValidShareToken(token: string): boolean {
	return SHARE_TOKEN_RE.test(token);
}

export function toShareMeta(record: ShareRecord, now = Date.now()): ShareMeta {
	return {
		token: record.token,
		conversationId: record.conversationId,
		title: record.title,
		...(record.sessionTitle ? { sessionTitle: record.sessionTitle } : {}),
		engine: record.engine,
		engineLabel: record.engineLabel,
		...(record.workspace ? { workspace: record.workspace } : {}),
		...(record.workspaceName ? { workspaceName: record.workspaceName } : {}),
		createdAt: record.createdAt,
		expiresAt: record.expiresAt,
		expired: record.expiresAt !== null && now >= record.expiresAt,
		viewCount: record.viewCount,
		lastViewedAt: record.lastViewedAt,
		messageCount: record.messages.length,
		hasCanvas: Boolean(record.canvas && record.canvas.nodes.length > 0),
		options: { ...record.options },
	};
}

/**
 * 清洗并静态化消息列表：
 *   - 按勾选项过滤 thinking / tool 块；
 *   - 去掉助手末尾的 `[[action:suggest:...]]` 建议按钮标记；
 *   - 将本机上传图片 `![alt](/api/uploads/<id>)` 转为 base64 data URI，使分享页离线与免密均可看图。
 */
export async function sanitizeMessagesForShare(
	messages: readonly UiMessage[],
	options: ShareOptions,
	uploadStore?: UploadReader,
): Promise<UiMessage[]> {
	const imageCache = new Map<string, string | null>();
	const inlineUploads = async (text: string): Promise<string> => {
		if (!uploadStore || !text.includes("/api/uploads/")) return text;
		const matches = [...text.matchAll(UPLOAD_IMG_RE)];
		if (matches.length === 0) return text;
		for (const match of matches) {
			const id = match[2];
			if (!id || imageCache.has(id)) continue;
			try {
				const file = await uploadStore.read(id);
				if (file && file.mime.startsWith("image/") && file.bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
					imageCache.set(id, `data:${file.mime};base64,${file.bytes.toString("base64")}`);
				} else {
					imageCache.set(id, null);
				}
			} catch {
				imageCache.set(id, null);
			}
		}
		return text.replace(UPLOAD_IMG_RE, (full, alt: string, id: string) => {
			const dataUri = imageCache.get(id);
			return dataUri ? `![${alt}](${dataUri})` : full;
		});
	};

	const result: UiMessage[] = [];
	for (const message of messages) {
		const blocks: MessageBlock[] = [];
		for (const block of message.blocks) {
			if (block.kind === "thinking") {
				if (options.includeThinking && block.text.trim() !== "") blocks.push({ ...block });
			} else if (block.kind === "tool") {
				if (options.includeTools) blocks.push({ ...block });
			} else if (block.kind === "text") {
				const cleaned = message.role === "assistant" ? block.text.replace(SUGGEST_LINE_RE, "").trimEnd() : block.text;
				const withImages = await inlineUploads(cleaned);
				if (withImages.trim() !== "") blocks.push({ kind: "text", text: withImages });
			} else if (block.kind === "error") {
				blocks.push({ ...block });
			}
		}
		if (blocks.length === 0) continue;
		result.push({
			id: message.id,
			role: message.role,
			ts: message.ts,
			...(message.endedAt !== undefined ? { endedAt: message.endedAt } : {}),
			...(message.stopped ? { stopped: true } : {}),
			...(message.steer ? { steer: true } : {}),
			...(message.model ? { model: message.model } : {}),
			...(message.thinkingMs !== undefined ? { thinkingMs: message.thinkingMs } : {}),
			...(message.usage ? { usage: { ...message.usage } } : {}),
			...(message.carriedFrom ? { carriedFrom: { ...message.carriedFrom } } : {}),
			blocks,
		});
	}
	return result;
}

function isShareRecord(value: unknown): value is ShareRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.token === "string" &&
		isValidShareToken(r.token) &&
		typeof r.conversationId === "string" &&
		typeof r.title === "string" &&
		typeof r.engine === "string" &&
		typeof r.engineLabel === "string" &&
		typeof r.createdAt === "number" &&
		(r.expiresAt === null || typeof r.expiresAt === "number") &&
		Array.isArray(r.messages) &&
		typeof r.viewCount === "number"
	);
}

export function createShareStore(
	dataDir: string | null,
	log?: (message: string, ctx?: Record<string, unknown>) => void,
): ShareStore {
	const dir = dataDir ? join(dataDir, "shares") : null;
	const memory = new Map<string, ShareRecord>();

	const fileOf = (token: string): string => join(dir as string, `${token}.json`);

	const writeRecord = (record: ShareRecord): void => {
		memory.set(record.token, record);
		if (!dir) return;
		mkdirSync(dir, { recursive: true });
		const file = fileOf(record.token);
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(record), "utf8");
		renameSync(tmp, file);
	};

	const readRecord = (token: string): ShareRecord | null => {
		if (!isValidShareToken(token)) return null;
		const cached = memory.get(token);
		if (cached) return cached;
		if (!dir) return null;
		const file = fileOf(token);
		if (!existsSync(file)) return null;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
			if (isShareRecord(parsed)) {
				memory.set(token, parsed);
				return parsed;
			}
			log?.("分享快照文件格式异常，已忽略", { token });
		} catch (error) {
			log?.("分享快照读取失败，已忽略", { token, error: String(error) });
		}
		return null;
	};

	const loadAll = (): ShareRecord[] => {
		if (!dir) return [...memory.values()];
		if (!existsSync(dir)) return [];
		const records: ShareRecord[] = [];
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".json")) continue;
			const token = entry.slice(0, -5);
			const record = readRecord(token);
			if (record) records.push(record);
		}
		return records;
	};

	return {
		create({ conversationId, snapshot }) {
			let token = randomBytes(18).toString("base64url");
			while (readRecord(token) !== null) {
				token = randomBytes(18).toString("base64url");
			}
			const record: ShareRecord = {
				...snapshot,
				token,
				conversationId,
				viewCount: 0,
				lastViewedAt: null,
			};
			writeRecord(record);
			return record;
		},

		get(token, now = Date.now()) {
			const record = readRecord(token);
			if (!record) return { status: "not_found" };
			if (record.expiresAt !== null && now >= record.expiresAt) return { status: "expired" };
			return { status: "ok", record };
		},

		recordView(token, now = Date.now()) {
			const record = readRecord(token);
			if (!record) return;
			const next: ShareRecord = { ...record, viewCount: record.viewCount + 1, lastViewedAt: now };
			writeRecord(next);
		},

		list(conversationId, now = Date.now()) {
			return loadAll()
				.filter((record) => (!conversationId ? true : record.conversationId === conversationId))
				.sort((a, b) => b.createdAt - a.createdAt)
				.map((record) => toShareMeta(record, now));
		},

		revoke(token) {
			if (!isValidShareToken(token)) return false;
			const existed = memory.delete(token);
			if (!dir) return existed;
			const file = fileOf(token);
			if (!existsSync(file)) return existed;
			rmSync(file, { force: true });
			return true;
		},
	};
}
