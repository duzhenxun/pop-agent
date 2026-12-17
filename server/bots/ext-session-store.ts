/**
 * 非 Pi 外部引擎（Antigravity / Codex / Claude / OpenCode / DSH …）单 Bot 会话的轻量元数据索引：
 *   - 落盘 `<dataDir>/bot-ext-sessions.json`；
 *   - 解决重启后外部引擎单 Bot 会话依然出现在左侧「Bots」栏、且能通过 `engineSessionId` 直接重开上下文；
 *   - 与主项目历史会话隔离：这些 sessionId 记在 `botPrefs.sessionBotMap` 中，前端侧栏会自动从「项目」区块排除。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PiSessionSummary } from "../protocol.js";
import { canonicalCwd } from "../util/canonical-cwd.js";

export type ExtBotSessionEntry = {
	id: string;
	botId: string;
	engine: string;
	title: string;
	workspace: string;
	engineSessionId?: string;
	model?: string | null;
	createdAt: number;
	updatedAt: number;
};

export type ExternalBotSessionStore = {
	upsert(entry: ExtBotSessionEntry): void;
	touch(id: string, patch?: { title?: string; model?: string | null; updatedAt?: number }): void;
	delete(id: string): boolean;
	get(id: string): ExtBotSessionEntry | null;
	list(): PiSessionSummary[];
};

export function createExternalBotSessionStore(dataDir: string): ExternalBotSessionStore {
	const filePath = join(dataDir, "bot-ext-sessions.json");
	const entries = new Map<string, ExtBotSessionEntry>();

	const load = (): void => {
		if (!existsSync(filePath)) return;
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
			if (!Array.isArray(parsed)) return;
			for (const item of parsed) {
				if (!item || typeof item !== "object") continue;
				const rec = item as Partial<ExtBotSessionEntry>;
				if (typeof rec.id !== "string" || !rec.id.trim()) continue;
				if (typeof rec.botId !== "string" || !rec.botId.trim()) continue;
				if (typeof rec.engine !== "string" || !rec.engine.trim()) continue;
				entries.set(rec.id, {
					id: rec.id,
					botId: rec.botId,
					engine: rec.engine.trim().toLowerCase(),
					title: typeof rec.title === "string" && rec.title.trim() ? rec.title : rec.botId,
					workspace: typeof rec.workspace === "string" && rec.workspace.trim() ? canonicalCwd(rec.workspace) : "",
					...(typeof rec.engineSessionId === "string" && rec.engineSessionId ? { engineSessionId: rec.engineSessionId } : {}),
					...(rec.model !== undefined ? { model: rec.model } : {}),
					createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
					updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
				});
			}
		} catch {
			// 损坏索引不阻塞启动
		}
	};

	const save = (): void => {
		try {
			const dir = dirname(filePath);
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
			writeFileSync(tmp, JSON.stringify([...entries.values()], null, 2), { mode: 0o600 });
			renameSync(tmp, filePath);
		} catch {
			// 落盘失败不阻塞内存态
		}
	};

	load();

	return {
		upsert(entry) {
			entries.set(entry.id, {
				...entry,
				engine: entry.engine.trim().toLowerCase() || "pi",
				workspace: entry.workspace ? canonicalCwd(entry.workspace) : "",
			});
			save();
		},

		touch(id, patch = {}) {
			const cur = entries.get(id);
			if (!cur) return;
			entries.set(id, {
				...cur,
				...(patch.title !== undefined && patch.title.trim() !== "" ? { title: patch.title.trim() } : {}),
				...(patch.model !== undefined ? { model: patch.model } : {}),
				updatedAt: patch.updatedAt ?? Date.now(),
			});
			save();
		},

		delete(id) {
			if (!entries.delete(id)) return false;
			save();
			return true;
		},

		get(id) {
			return entries.get(id) ?? null;
		},

		list() {
			return [...entries.values()]
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map((entry) => ({
					id: entry.id,
					title: entry.title,
					startedAt: entry.createdAt,
					updatedAt: entry.updatedAt,
					cwd: entry.workspace,
					model: entry.model ?? null,
					...(entry.engineSessionId ? { engineSessionId: entry.engineSessionId } : {}),
				}));
		},
	};
}
