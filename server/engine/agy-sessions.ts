/**
 * Antigravity 的「项目 / 会话清单」+ 历史转录只读解析 + 会话删除。
 *
 * 数据来源（与 Antigravity 桌面端完全同一份存储）：
 *   1. **会话清单**：走 ACP 的 `session/list {}`（实测 agy 1.5.22：单次调用返回**全局所有项目**
 *      的会话 `{sessionId, cwd, title, updatedAt}`，不需要像 opencode 那样按目录逐个点名）；
 *   2. **历史转录与统计**：直接读 `<dataRoot>/brain/<id>/.system_generated/logs/transcript.jsonl`
 *      （某行标了 `truncated_fields: ["content"]` 时，按 `step_index` 从同目录 `transcript_full.jsonl`
 *      补齐完整正文）。只读文件、不拉活会话句柄（`session/load` 会重放事件并占用会话）。
 *
 * `transcript.jsonl` 行格式（实测 Antigravity App & agy 1.5.22）：
 *   - `USER_EXPLICIT:USER_INPUT`：`content` 包着 `<USER_REQUEST>…</USER_REQUEST>` 与附加元数据块；
 *   - `MODEL:PLANNER_RESPONSE`：`thinking`、`tool_calls:[{name, args}]`、`content`、`model`、
 *     `input_tokens` / `cache_read_tokens` / `output_tokens`；args 里的字段值是 JSON 编码字符串；
 *   - `MODEL:GENERIC`：紧跟在 `PLANNER_RESPONSE` 后面的工具返回，开头带两行 `Created At` / `Completed At`。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { importNodeSqlite } from "../util/sqlite.js";
import {
	TOOL_EXCERPT_CHARS,
	type MessageBlock,
	type PiProject,
	type PiSessionSummary,
	type SessionStats,
	type ToolBlock,
	type UiMessage,
} from "../protocol.js";
import { killTree, resolveCli } from "../util/spawn-cli.js";
import { fallbackCost } from "../util/pricing-index.js";
import { isAgyMetaTool, normalizeTranscriptModel, summarizeToolInput } from "./agy-map.js";
import { backfillAgySessionProjects, patchRawSummaryTitle } from "./agy-project-sync.js";
import type { AgyClient, AgyDataLocation } from "./agy-transport.js";
import type { EngineMessage } from "./port.js";
import { isScratchCwd } from "./scratch.js";

type AgySessionRow = {
	sessionId?: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
};

type AgyToolCallEntry = {
	name?: string;
	args?: Record<string, unknown>;
};

export type AgyTranscriptEntry = {
	step_index?: number;
	source?: string;
	type?: string;
	status?: string;
	error?: string;
	created_at?: string;
	content?: string;
	thinking?: string;
	model?: string;
	input_tokens?: number;
	cache_read_tokens?: number;
	output_tokens?: number;
	tool_calls?: AgyToolCallEntry[];
	truncated_fields?: string[];
};

const LIST_TIMEOUT_MS = 15_000;

const parseTime = (value: string | undefined): number => {
	if (!value) return 0;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : 0;
};

export function agyTranscriptPath(dataRoot: string, sessionId: string, full = false): string {
	return join(
		dataRoot,
		"brain",
		sessionId,
		".system_generated",
		"logs",
		full ? "transcript_full.jsonl" : "transcript.jsonl",
	);
}

function parseJsonLines(text: string): AgyTranscriptEntry[] {
	const out: AgyTranscriptEntry[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (parsed !== null && typeof parsed === "object") out.push(parsed as AgyTranscriptEntry);
		} catch {
			continue;
		}
	}
	return out;
}

/** 读转录；紧凑版有 `truncated_fields: ["content"]` 时按 `step_index` 从 `transcript_full.jsonl` 补全 */
export function readAgyTranscript(dataRoot: string, sessionId: string): AgyTranscriptEntry[] {
	if (sessionId.trim() === "") return [];
	const compactPath = agyTranscriptPath(dataRoot, sessionId, false);
	if (!existsSync(compactPath)) return [];
	let entries: AgyTranscriptEntry[];
	try {
		entries = parseJsonLines(readFileSync(compactPath, "utf8"));
	} catch {
		return [];
	}
	const needsFull = entries.some((entry) => entry.truncated_fields?.includes("content"));
	if (!needsFull) return entries;
	const fullPath = agyTranscriptPath(dataRoot, sessionId, true);
	if (!existsSync(fullPath)) return entries;
	try {
		const fullByStep = new Map<number, AgyTranscriptEntry>();
		for (const item of parseJsonLines(readFileSync(fullPath, "utf8"))) {
			if (typeof item.step_index === "number") fullByStep.set(item.step_index, item);
		}
		return entries.map((entry) => {
			if (!entry.truncated_fields?.includes("content") || typeof entry.step_index !== "number") return entry;
			const full = fullByStep.get(entry.step_index);
			return full?.content !== undefined ? { ...entry, content: full.content } : entry;
		});
	} catch {
		return entries;
	}
}

/** 剥掉 Antigravity 注入的 `<USER_REQUEST>…</USER_REQUEST>` 与 `<ADDITIONAL_METADATA>` 包装 */
export function cleanUserContent(raw: string | undefined): string {
	if (!raw) return "";
	const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(raw);
	if (match) return (match[1] ?? "").trim();
	return raw
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

/** 剥掉 `GENERIC` 工具回显开头的 `Created At:` / `Completed At:` 时间戳行 */
function cleanToolOutput(raw: string | undefined): string {
	if (!raw) return "";
	return raw.replace(/^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)+/, "").trim();
}

/** `transcript.jsonl` 里 `tool_calls[].args` 的每个值都是 JSON 序列化过的字符串，还原回真值 */
export function decodeToolArgs(rawArgs: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!rawArgs || typeof rawArgs !== "object") return {};
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(rawArgs)) {
		if (typeof value !== "string") {
			decoded[key] = value;
			continue;
		}
		try {
			decoded[key] = JSON.parse(value);
		} catch {
			decoded[key] = value;
		}
	}
	return decoded;
}

/** 从转录里快读会话创建时间、最后使用的模型，以及是否为子代理内部会话（侧栏摘要用） */
function readQuickMeta(
	dataRoot: string,
	sessionId: string,
): { startedAt: number; model: string | null; subagent: boolean } {
	const file = agyTranscriptPath(dataRoot, sessionId, false);
	if (!existsSync(file)) return { startedAt: 0, model: null, subagent: false };
	let startedAt = 0;
	let model: string | null = null;
	let hasExplicitUser = false;
	let firstIsAgentMessage = false;
	try {
		const entries = parseJsonLines(readFileSync(file, "utf8"));
		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]!;
			if (startedAt === 0) startedAt = parseTime(entry.created_at);
			if (i === 0 && entry.source === "SYSTEM" && entry.type === "SYSTEM_MESSAGE") {
				if (/\[Message\][\s\S]*sender=[0-9a-f-]{36}/i.test(entry.content ?? "")) {
					firstIsAgentMessage = true;
				}
			}
			if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
				hasExplicitUser = true;
			}
			if (entry.type === "PLANNER_RESPONSE" && typeof entry.model === "string" && entry.model !== "") {
				const parsed = normalizeTranscriptModel(entry.model);
				model = parsed ? `${parsed.provider}/${parsed.model}` : entry.model;
			}
		}
	} catch {
		return { startedAt: 0, model: null, subagent: false };
	}
	return { startedAt, model, subagent: firstIsAgentMessage && !hasExplicitUser };
}

export function createAgySessionsProvider(options: {
	client: AgyClient;
	location: AgyDataLocation;
	log?: (text: string) => void;
	cacheMs?: number;
	now?: () => number;
}): () => Promise<PiProject[]> {
	const cacheMs = options.cacheMs ?? 0;
	const now = options.now ?? Date.now;
	let cached: { at: number; value: PiProject[] } | null = null;
	const metaCache = new Map<string, { mtimeMs: number; startedAt: number; model: string | null; subagent: boolean }>();

	const metaOf = (sessionId: string): { startedAt: number; model: string | null; subagent: boolean } => {
		const file = agyTranscriptPath(options.location.dataRoot, sessionId, false);
		let mtimeMs = 0;
		try {
			mtimeMs = statSync(file).mtimeMs;
		} catch {
			return { startedAt: 0, model: null, subagent: false };
		}
		const known = metaCache.get(sessionId);
		if (known && known.mtimeMs === mtimeMs) {
			return { startedAt: known.startedAt, model: known.model, subagent: known.subagent };
		}
		const fresh = readQuickMeta(options.location.dataRoot, sessionId);
		metaCache.set(sessionId, { mtimeMs, ...fresh });
		return fresh;
	};

	return async () => {
		if (cacheMs > 0 && cached && now() - cached.at < cacheMs) return cached.value;
		try {
			await backfillAgySessionProjects(options.location, { log: options.log });
			const result = await options.client.request<{ sessions?: AgySessionRow[] }>(
				"session/list",
				{},
				{ timeoutMs: LIST_TIMEOUT_MS },
			);
			const groups = new Map<string, { cwd: string; name: string; sessions: PiSessionSummary[] }>();
			for (const row of result?.sessions ?? []) {
				const id = row.sessionId;
				if (!id) continue;
				const cwd = row.cwd ?? "";
				if (isScratchCwd(cwd)) continue;
				const updatedAt = parseTime(row.updatedAt);
				const meta = metaOf(id);
				// 子代理内部会话只在对话消息下方的子代理卡片里展示，不混入左侧项目会话清单
				if (meta.subagent) continue;
				const group = groups.get(cwd) ?? {
					cwd,
					name: basename(cwd) || cwd || "未分项目",
					sessions: [],
				};
				group.sessions.push({
					id,
					engineSessionId: id,
					title: (row.title ?? "").trim() || "(未命名会话)",
					startedAt: meta.startedAt || updatedAt,
					updatedAt,
					cwd,
					model: meta.model,
				});
				groups.set(cwd, group);
			}
			const value = [...groups.values()]
				.map((group) => ({
					cwd: group.cwd,
					name: group.name,
					sessions: [...group.sessions].sort((left, right) => right.updatedAt - left.updatedAt),
				}))
				.sort((left, right) => (right.sessions[0]?.updatedAt ?? 0) - (left.sessions[0]?.updatedAt ?? 0));
			cached = { at: now(), value };
			return value;
		} catch (error) {
			options.log?.(`读取 agy 会话清单失败：${error instanceof Error ? error.message : String(error)}`);
			return cached?.value ?? [];
		}
	};
}

// ---------------------------------------------------------------------------
// 转录 → UiMessage / EngineMessage / SessionStats
// ---------------------------------------------------------------------------

export function sessionModelOf(entries: AgyTranscriptEntry[]): { provider: string; model: string } | null {
	let last: { provider: string; model: string } | null = null;
	for (const entry of entries) {
		if (entry.type === "PLANNER_RESPONSE" && entry.model) {
			const parsed = normalizeTranscriptModel(entry.model);
			if (parsed) last = parsed;
		}
	}
	return last;
}

export function transcriptToUiMessages(entries: AgyTranscriptEntry[]): UiMessage[] {
	const messages: UiMessage[] = [];
	let currentAssistant: UiMessage | null = null;
	let pendingTools: Array<{ block: ToolBlock | null }> = [];

	const flushAssistant = (): void => {
		if (currentAssistant && currentAssistant.blocks.length > 0) messages.push(currentAssistant);
		currentAssistant = null;
		pendingTools = [];
	};

	for (const entry of entries) {
		const ts = parseTime(entry.created_at);
		if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
			flushAssistant();
			const text = cleanUserContent(entry.content);
			if (text !== "") {
				messages.push({
					id: `agy-u-${entry.step_index ?? messages.length}`,
					role: "user",
					ts,
					blocks: [{ kind: "text", text }],
				});
			}
			continue;
		}

		if (entry.source === "MODEL" && entry.type === "PLANNER_RESPONSE") {
			pendingTools = [];
			if (!currentAssistant) {
				currentAssistant = {
					id: `agy-a-${entry.step_index ?? messages.length}`,
					role: "assistant",
					ts,
					blocks: [],
				};
			}
			currentAssistant.endedAt = ts || currentAssistant.endedAt;
			if (entry.model) {
				const parsed = normalizeTranscriptModel(entry.model);
				currentAssistant.model = parsed ? `${parsed.provider}/${parsed.model}` : entry.model;
			}
			const input = Number(entry.input_tokens ?? 0);
			const output = Number(entry.output_tokens ?? 0);
			const cacheRead = Number(entry.cache_read_tokens ?? 0);
			if (input > 0 || output > 0 || cacheRead > 0) {
				const prev = currentAssistant.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				const stepCost = fallbackCost(
					currentAssistant.model,
					{ input, output, cacheRead, cacheWrite: 0 },
					ts || Date.now(),
				);
				const cost =
					prev.cost === undefined && stepCost === undefined ? undefined : (prev.cost ?? 0) + (stepCost ?? 0);
				currentAssistant.usage = {
					input: prev.input + input,
					output: prev.output + output,
					cacheRead: prev.cacheRead + cacheRead,
					cacheWrite: prev.cacheWrite,
					...(cost === undefined ? {} : { cost }),
				};
			}
			if (typeof entry.thinking === "string" && entry.thinking.trim() !== "") {
				currentAssistant.blocks.push({ kind: "thinking", text: entry.thinking.trim() });
			}
			for (const [idx, call] of (entry.tool_calls ?? []).entries()) {
				const name = (call.name ?? "").trim() || "tool";
				if (isAgyMetaTool(name)) {
					pendingTools.push({ block: null });
					continue;
				}
				const decoded = decodeToolArgs(call.args);
				const summary = summarizeToolInput(name, decoded);
				const full = JSON.stringify(decoded);
				const block: ToolBlock = {
					kind: "tool",
					toolCallId: `agy-call-${entry.step_index ?? 0}-${idx}`,
					name,
					argsSummary: summary.length > 300 ? `${summary.slice(0, 300)}…` : summary,
					...(Object.keys(decoded).length > 1 ? { argsFull: full } : {}),
					status: "ok",
					outputExcerpt: "",
					truncated: false,
					startedAt: ts,
					endedAt: ts,
				};
				currentAssistant.blocks.push(block);
				pendingTools.push({ block });
			}
			if (typeof entry.content === "string" && entry.content.trim() !== "") {
				currentAssistant.blocks.push({ kind: "text", text: entry.content });
			}
			continue;
		}

		if (entry.source === "MODEL" && entry.type === "GENERIC" && pendingTools.length > 0) {
			const slot = pendingTools.shift();
			if (slot?.block) {
				const output = cleanToolOutput(entry.content);
				slot.block.endedAt = ts || slot.block.endedAt;
				slot.block.truncated = output.length > TOOL_EXCERPT_CHARS;
				slot.block.outputExcerpt = slot.block.truncated ? output.slice(0, TOOL_EXCERPT_CHARS) : output;
				if (/Command exited with code [1-9]\d*/i.test(output)) slot.block.status = "failed";
			}
		}
	}
	flushAssistant();
	return messages;
}

export function transcriptToTranscript(entries: AgyTranscriptEntry[]): EngineMessage[] {
	return transcriptToUiMessages(entries)
		.map((msg) => ({
			role: msg.role,
			ts: msg.ts,
			text: msg.blocks
				.filter((block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text")
				.map((block) => block.text)
				.join("\n\n"),
		}))
		.filter((msg) => msg.text.trim() !== "");
}

export function transcriptStats(entries: AgyTranscriptEntry[]): SessionStats {
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheRead = 0;
	let contextTokens = 0;
	let totalCost = 0;
	let inAssistantTurn = false;

	for (const entry of entries) {
		if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
			userMessages += 1;
			inAssistantTurn = false;
			continue;
		}
		if (entry.source === "MODEL" && entry.type === "PLANNER_RESPONSE") {
			if (!inAssistantTurn) {
				assistantMessages += 1;
				inAssistantTurn = true;
			}
			const inTok = Number(entry.input_tokens ?? 0);
			const outTok = Number(entry.output_tokens ?? 0);
			const cached = Number(entry.cache_read_tokens ?? 0);
			inputTokens += inTok;
			outputTokens += outTok;
			cacheRead += cached;
			if (inTok + cached > 0) contextTokens = inTok + cached;
			if (inTok > 0 || outTok > 0 || cached > 0) {
				const parsed = entry.model ? normalizeTranscriptModel(entry.model) : null;
				const modelRef = parsed ? `${parsed.provider}/${parsed.model}` : entry.model;
				const stepCost = fallbackCost(
					modelRef,
					{ input: inTok, output: outTok, cacheRead: cached, cacheWrite: 0 },
					parseTime(entry.created_at) || Date.now(),
				);
				if (stepCost) totalCost += stepCost;
			}
			const realCalls = (entry.tool_calls ?? []).filter((call) => !isAgyMetaTool(call.name));
			toolCalls += realCalls.length;
			continue;
		}
		if (entry.source === "MODEL" && entry.type === "GENERIC") {
			toolResults += 1;
		}
	}
	return {
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults: Math.min(toolResults, toolCalls),
		totalMessages: userMessages + assistantMessages,
		inputTokens,
		outputTokens,
		cacheRead,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens + cacheRead,
		contextTokens,
		...(totalCost > 0 ? { cost: totalCost } : {}),
	};
}

// ---------------------------------------------------------------------------
// 重命名会话（同步写 annotations/<id>.pbtxt 与 conversation_summaries.db，两端即刻生效）
// ---------------------------------------------------------------------------

/** 更新 protobuf text format（`.pbtxt`）里的 `title:"..."`，保留 `last_user_view_time` 等其余字段 */
export function upsertPbtxtTitle(content: string, title: string): string {
	const encoded = JSON.stringify(title);
	const pattern = /(^|\s)title\s*:\s*"(?:\\.|[^"\\])*"/;
	if (pattern.test(content)) {
		return content.replace(pattern, (_match, prefix: string) => `${prefix}title:${encoded}`);
	}
	const trimmed = content.trim();
	return trimmed === "" ? `title:${encoded}\n` : `title:${encoded}  ${trimmed}\n`;
}

export async function renameAgySession(
	location: AgyDataLocation,
	sessionId: string,
	name: string,
	options: { log?: (text: string) => void } = {},
): Promise<void> {
	if (!/^[A-Za-z0-9_-]{8,80}$/.test(sessionId)) {
		throw new Error(`非法的 Antigravity 会话 id：${sessionId}`);
	}
	const title = name.replace(/\s+/g, " ").trim();
	if (title === "") {
		throw new Error("会话名不能为空");
	}

	const annDir = join(location.dataRoot, "annotations");
	mkdirSync(annDir, { recursive: true });
	const annPath = join(annDir, `${sessionId}.pbtxt`);
	const existing = existsSync(annPath) ? readFileSync(annPath, "utf8") : "";
	const nextPbtxt = upsertPbtxtTitle(existing, title);
	const tmpPath = `${annPath}.${process.pid}.tmp`;
	writeFileSync(tmpPath, nextPbtxt, "utf8");
	renameSync(tmpPath, annPath);

	const summaryDb = join(location.dataRoot, "conversation_summaries.db");
	if (existsSync(summaryDb)) {
		try {
			const { DatabaseSync } = await importNodeSqlite();
			const db = new DatabaseSync(summaryDb);
			try {
				db.exec("PRAGMA busy_timeout = 2000");
				const row = db
					.prepare("SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?")
					.get(sessionId) as { raw_summary?: Uint8Array | null } | undefined;
				if (row) {
					const raw = row.raw_summary ? Buffer.from(row.raw_summary) : null;
					const patchedRaw = raw ? patchRawSummaryTitle(raw, title).buffer : row.raw_summary;
					db.prepare("UPDATE conversation_summaries SET title = ?, raw_summary = ? WHERE conversation_id = ?").run(
						title,
						patchedRaw ?? null,
						sessionId,
					);
				}
			} finally {
				db.close();
			}
		} catch (error) {
			options.log?.(
				`更新 agy 会话摘要标题失败（annotations 已写入）：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// 删除会话（CLI 目录走官方 `agy conversations clean`；App 目录清理文件与摘要索引）
// ---------------------------------------------------------------------------

function runAgyClean(bin: string, sessionId: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const command = resolveCli(bin, ["conversations", "clean", "--yes", sessionId], process.env);
		const child = spawn(command.file, command.args, { ...command.options, stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			killTree(child);
			reject(new Error("agy conversations clean 超时"));
		}, 15_000);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`agy conversations clean 退出（code ${code ?? "?"}）`));
		});
	});
}

export async function deleteAgySession(
	bin: string,
	location: AgyDataLocation,
	sessionId: string,
	options: { log?: (text: string) => void; probeOnly?: boolean } = {},
): Promise<void> {
	if (!/^[A-Za-z0-9_-]{8,80}$/.test(sessionId)) {
		throw new Error(`非法的 Antigravity 会话 id：${sessionId}`);
	}
	if (!options.probeOnly && location.appDataDirName === "antigravity-cli" && location.defaultGeminiDir) {
		await runAgyClean(bin, sessionId).catch((error: unknown) => {
			options.log?.(
				`agy conversations clean 失败，退回文件清理：${error instanceof Error ? error.message : String(error)}`,
			);
		});
	}
	const targets = [
		join(location.dataRoot, "brain", sessionId),
		join(location.dataRoot, "conversations", `${sessionId}.db`),
		join(location.dataRoot, "conversations", `${sessionId}.db-wal`),
		join(location.dataRoot, "conversations", `${sessionId}.db-shm`),
		join(location.dataRoot, "annotations", `${sessionId}.pbtxt`),
		join(location.dataRoot, "annotations", `${sessionId}.pb`),
		join(location.dataRoot, "annotations", `${sessionId}.json`),
	];
	for (const target of targets) {
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {
			/* 不存在则跳过 */
		}
	}
	// 空探针会话（0 step）不会进 conversation_summaries.db，跳过可避免启动时触发 node:sqlite 实验性告警
	if (options.probeOnly) return;
	const summaryDb = join(location.dataRoot, "conversation_summaries.db");
	if (existsSync(summaryDb)) {
		try {
			const { DatabaseSync } = await importNodeSqlite();
			const db = new DatabaseSync(summaryDb);
			try {
				db.exec("PRAGMA busy_timeout = 1000");
				db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(sessionId);
			} finally {
				db.close();
			}
		} catch (error) {
			options.log?.(
				`清理 agy 会话摘要索引失败（后台对账会自行回收）：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}
