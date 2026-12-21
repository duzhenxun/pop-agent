/**
 * 多 Bot 群聊的独立共享时间线存储（`<dataDir>/bot-groups/<sessionId>.jsonl`）。
 *
 * 为什么单独存而不是塞进单条 pi JSONL：
 *   - 群聊里用户发 1 条消息可能由 2~N 个不同 Bot 依次回复，每条助手消息都有独立的 `senderBotId`、
 *     `model`、`usage`、`blocks`；pi 的单人转录会把同轮多条助手回复合并成一条气泡并丢掉发言者。
 *   - 独立 JSONL 以原生 `UiMessage` 为单位追加落盘，重启/刷新 100% 原样回放每个 Bot 的气泡与头像，
 *     且与顶栏主引擎彻底物理隔离。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeHistoricalActions } from "../markers/actions.js";
import type { GroupTurnQueueView, PiSessionSummary, UiMessage } from "../protocol.js";
import { canonicalCwd } from "../util/canonical-cwd.js";

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;

export type GroupSessionHeader = {
	id: string;
	groupId: string;
	title: string;
	workspace: string;
	createdAt: number;
	updatedAt: number;
};

type GroupLine =
	| { type: "header"; header: GroupSessionHeader }
	| { type: "message"; message: UiMessage }
	| { type: "meta"; title?: string; updatedAt: number }
	| { type: "control"; control: GroupTurnQueueView | null; updatedAt: number };

export type BotGroupStore = {
	create(input: { id: string; groupId: string; title: string; workspace: string; now: number }): GroupSessionHeader;
	appendMessage(sessionId: string, message: UiMessage, updatedAt?: number): void;
	setPendingControl(sessionId: string, control: GroupTurnQueueView | null, updatedAt?: number): void;
	getPendingControl(sessionId: string): GroupTurnQueueView | null;
	rename(sessionId: string, title: string, updatedAt?: number): boolean;
	delete(sessionId: string, purge?: boolean): boolean;
	has(sessionId: string): boolean;
	getHeader(sessionId: string): GroupSessionHeader | null;
	readMessages(sessionId: string): UiMessage[];
	listSessions(): PiSessionSummary[];
};

export function createBotGroupStore(dataDir: string): BotGroupStore {
	const root = join(dataDir, "bot-groups");

	const ensureDir = (): void => {
		if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
	};

	const fileOf = (sessionId: string): string | null => {
		const clean = sessionId.trim();
		if (!SAFE_ID_RE.test(clean)) return null;
		return join(root, `${clean}.jsonl`);
	};

	const parseFile = (
		path: string,
	): { header: GroupSessionHeader | null; messages: UiMessage[]; pendingControl: GroupTurnQueueView | null } => {
		if (!existsSync(path)) return { header: null, messages: [], pendingControl: null };
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			return { header: null, messages: [], pendingControl: null };
		}
		let header: GroupSessionHeader | null = null;
		let pendingControl: GroupTurnQueueView | null = null;
		const byId = new Map<string, UiMessage>();
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const entry = JSON.parse(trimmed) as GroupLine;
				if (entry.type === "header" && entry.header?.id) {
					header = { ...entry.header };
				} else if (entry.type === "meta" && header) {
					if (typeof entry.title === "string" && entry.title.trim() !== "") header.title = entry.title.trim();
					if (typeof entry.updatedAt === "number") header.updatedAt = Math.max(header.updatedAt, entry.updatedAt);
				} else if (entry.type === "control") {
					pendingControl = entry.control ?? null;
				} else if (entry.type === "message" && entry.message?.id) {
					byId.set(entry.message.id, entry.message);
					if (header) {
						const ts = entry.message.endedAt ?? entry.message.ts ?? 0;
						if (ts > header.updatedAt) header.updatedAt = ts;
					}
				}
			} catch {
				// 跳过损坏行（ADR-0005：坏行不致命）
			}
		}
		return { header, messages: [...byId.values()], pendingControl };
	};

	return {
		create(input) {
			ensureDir();
			const path = fileOf(input.id);
			if (!path) throw new Error(`非法群会话 ID：${input.id}`);
			const header: GroupSessionHeader = {
				id: input.id,
				groupId: input.groupId,
				title: input.title.trim() || "群聊",
				workspace: canonicalCwd(input.workspace),
				createdAt: input.now,
				updatedAt: input.now,
			};
			const line: GroupLine = { type: "header", header };
			writeFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
			return header;
		},

		appendMessage(sessionId, message, updatedAt) {
			const path = fileOf(sessionId);
			if (!path || !existsSync(path)) return;
			const line: GroupLine = { type: "message", message };
			appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
			if (updatedAt !== undefined) {
				const meta: GroupLine = { type: "meta", updatedAt };
				appendFileSync(path, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
			}
		},

		setPendingControl(sessionId, control, updatedAt = Date.now()) {
			const path = fileOf(sessionId);
			if (!path || !existsSync(path)) return;
			const line: GroupLine = { type: "control", control, updatedAt };
			appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
		},

		getPendingControl(sessionId) {
			const path = fileOf(sessionId);
			if (!path) return null;
			return parseFile(path).pendingControl;
		},

		rename(sessionId, title, updatedAt = Date.now()) {
			const path = fileOf(sessionId);
			if (!path || !existsSync(path)) return false;
			const clean = title.replace(/\s+/g, " ").trim().slice(0, 60);
			if (!clean) return false;
			const meta: GroupLine = { type: "meta", title: clean, updatedAt };
			appendFileSync(path, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
			return true;
		},

		delete(sessionId, purge = false) {
			const path = fileOf(sessionId);
			if (!path || !existsSync(path)) return false;
			try {
				if (purge) unlinkSync(path);
				else renameSync(path, `${path}.deleted-${Date.now()}`);
				return true;
			} catch {
				return false;
			}
		},

		has(sessionId) {
			const path = fileOf(sessionId);
			return path !== null && existsSync(path);
		},

		getHeader(sessionId) {
			const path = fileOf(sessionId);
			if (!path) return null;
			return parseFile(path).header;
		},

		readMessages(sessionId) {
			const path = fileOf(sessionId);
			if (!path) return [];
			return sanitizeHistoricalActions(parseFile(path).messages);
		},

		listSessions() {
			if (!existsSync(root)) return [];
			let files: string[];
			try {
				files = readdirSync(root).filter((name) => name.endsWith(".jsonl"));
			} catch {
				return [];
			}
			const out: PiSessionSummary[] = [];
			for (const name of files) {
				const parsed = parseFile(join(root, name));
				if (!parsed.header) continue;
				const lastModel =
					[...parsed.messages].reverse().find((msg) => msg.role === "assistant" && msg.model)?.model ?? null;
				out.push({
					id: parsed.header.id,
					title: parsed.header.title,
					startedAt: parsed.header.createdAt,
					updatedAt: parsed.header.updatedAt,
					cwd: parsed.header.workspace,
					model: lastModel,
					sessionPath: join(root, name),
				});
			}
			return out.sort((a, b) => b.updatedAt - a.updatedAt);
		},
	};
}
