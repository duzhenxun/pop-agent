/**
 * FreeHand 历史会话列表提供者 —— 直接只读扫描 `~/.freehand/sessions/<id>/`。
 *
 * 为什么单独读盘而不是走 `createGenericAcpSessionsProvider`：
 * FreeHand 当前的 `freehand acp` 协议只实现 `session/new` / `session/load` /
 * `session/prompt` / `session/cancel`，没有实现 `session/list`（返回 Method not found）。
 * 读 `~/.freehand/sessions/` 既不启动子进程，又能把终端、Web 端与 PopAgent 创建的
 * 历史会话全部按项目目录聚合出来；点开时仍通过标准 ACP `session/load` 回放与续聊。
 */
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { PiProject, PiSessionSummary } from "../protocol.js";
import { resolveFreehandHome } from "./freehand-config.js";
import { isScratchCwd } from "./scratch.js";

type FreehandSessionMeta = {
	id?: unknown;
	cwd?: unknown;
	project?: unknown;
	created?: unknown;
	title?: unknown;
};

type FreehandSessionConfig = {
	workdir?: unknown;
	provider?: unknown;
	model?: unknown;
	connection_id?: unknown;
};

type FreehandMessageEntry = {
	text?: unknown;
	time?: unknown;
};

function readJsonSafe(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function fileMtimeMs(file: string): number {
	try {
		return Math.floor(statSync(file).mtimeMs);
	} catch {
		return 0;
	}
}

function parseTimestamp(raw: unknown): number {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw);
	}
	if (typeof raw === "string" && raw.trim() !== "") {
		const parsed = Date.parse(raw.trim());
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function firstLine(text: string): string {
	const line = text.replace(/\r/g, "").split("\n").find((l) => l.trim() !== "") ?? "";
	return line.trim().slice(0, 120);
}

function hasTranscriptMessages(transcriptFile: string): boolean {
	const parsed = readJsonSafe(transcriptFile);
	if (Array.isArray(parsed)) return parsed.length > 0;
	if (parsed && typeof parsed === "object") {
		const items = (parsed as { items?: unknown; messages?: unknown }).items ?? (parsed as { messages?: unknown }).messages;
		if (Array.isArray(items)) return items.length > 0;
	}
	return false;
}

export function scanFreehandSessions(
	options: { home?: string; freehandHome?: string | null; env?: NodeJS.ProcessEnv; log?: (text: string) => void } = {},
): PiProject[] {
	const sessionsRoot = join(resolveFreehandHome(options), "sessions");
	let entries: string[];
	try {
		entries = readdirSync(sessionsRoot);
	} catch {
		return [];
	}

	const byCwd = new Map<string, PiSessionSummary[]>();
	for (const name of entries) {
		if (!name || name.startsWith(".")) continue;
		const dir = join(sessionsRoot, name);
		try {
			const st = lstatSync(dir);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
		} catch {
			continue;
		}

		const configFile = join(dir, "config.json");
		const cfg = readJsonSafe(configFile) as FreehandSessionConfig | null;
		if (!cfg || typeof cfg !== "object") continue;

		const metaFile = join(dir, "session.json");
		const meta = (readJsonSafe(metaFile) as FreehandSessionMeta | null) ?? {};
		const cwd =
			(typeof cfg.workdir === "string" && cfg.workdir.trim()) ||
			(typeof meta.cwd === "string" && meta.cwd.trim()) ||
			(typeof meta.project === "string" && meta.project.trim()) ||
			"";
		if (!cwd || isScratchCwd(cwd)) continue;

		const messagesFile = join(dir, "messages.json");
		const rawMessages = readJsonSafe(messagesFile);
		const messages: FreehandMessageEntry[] = Array.isArray(rawMessages)
			? rawMessages.filter((item): item is FreehandMessageEntry => Boolean(item && typeof item === "object"))
			: [];
		const transcriptFile = join(dir, "transcript.json");
		// 过滤未发出任何消息的空会话（与 `freehand sessions --all` 一致）
		if (messages.length === 0 && !hasTranscriptMessages(transcriptFile)) continue;

		const firstMsgText =
			messages.map((m) => (typeof m.text === "string" ? firstLine(m.text) : "")).find((s) => s !== "") ?? "";
		const title =
			(typeof meta.title === "string" && meta.title.trim()) || firstMsgText || name;
		const startedAt =
			parseTimestamp(meta.created) ||
			parseTimestamp(messages[0]?.time) ||
			fileMtimeMs(configFile);
		const lastMsgTime = messages.length > 0 ? parseTimestamp(messages[messages.length - 1]?.time) : 0;
		const updatedAt = Math.max(
			startedAt,
			lastMsgTime,
			fileMtimeMs(messagesFile),
			fileMtimeMs(transcriptFile),
			fileMtimeMs(metaFile),
		);
		const model = typeof cfg.model === "string" && cfg.model.trim() ? cfg.model.trim() : null;

		const summary: PiSessionSummary = {
			id: name,
			engineSessionId: name,
			cwd,
			title,
			startedAt,
			updatedAt,
			model,
		};
		const list = byCwd.get(cwd) ?? [];
		list.push(summary);
		byCwd.set(cwd, list);
	}

	const projects: PiProject[] = [];
	for (const [cwd, sessions] of byCwd.entries()) {
		sessions.sort((a, b) => b.updatedAt - a.updatedAt);
		projects.push({
			cwd,
			name: basename(cwd) || cwd,
			sessions,
		});
	}
	projects.sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
	return projects;
}

export function createFreehandSessionsProvider(
	options: { home?: string; freehandHome?: string | null; env?: NodeJS.ProcessEnv; log?: (text: string) => void } = {},
): () => Promise<PiProject[]> {
	return async () => {
		try {
			return scanFreehandSessions(options);
		} catch (error) {
			options.log?.(`扫描 FreeHand 历史会话失败：${error instanceof Error ? error.message : String(error)}`);
			return [];
		}
	};
}
