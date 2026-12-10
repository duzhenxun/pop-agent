/**
 * Antigravity 桌面端（App 2.0）项目归属同步。
 *
 * 根因：
 *   - `agy acp` 的 `session/new` 只收 `cwd`，不会按工作目录绑定 Antigravity App 的 `projectId`
 *     （`conversations/<id>.db` 的 `trajectory_metadata_blob` 缺少 field 18，`conversation_summaries.db`
 *     里的 `project_id` 为空串 `""`）；
 *   - Antigravity App 侧栏按 `project_id`（对应 `~/.gemini/config/projects/<uuid>.json`）归类会话，
 *     因此 `pop-agent` 新建的会话在桌面端对应项目下看不到；
 *   - 同一个 `agy acp` 进程在内存里缓存了空的 `project_id`，每轮对话落盘时会把磁盘上的 `project_id`
 *     重新覆写回空串，需要在建会话、每轮结束（含延迟复检）和挂起/关闭会话后幂等补回。
 *
 * 边界：
 *   - 只补写未归属的会话（`project_id` 为空或 `default-cli-project`），绝不覆盖已有项目 UUID，
 *     也不强行改写无工作区的 `outside-of-project` 会话；
 *   - 跳过探测/临时目录（`isScratchCwd`）；所有 I/O 失败降级为日志，不打断正常对话。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { importNodeSqlite } from "../util/sqlite.js";
import type { AgyDataLocation } from "./agy-transport.js";
import { isScratchCwd } from "./scratch.js";

/** `trajectory_metadata_blob`（以及 `raw_summary` 字段 17 嵌套体）里 `project_id` 的 protobuf 字段号 */
const PROTO_FIELD_PROJECT_ID = 18;
/** `conversation_summaries.raw_summary` 里嵌套 `ConversationAnnotations` 的 protobuf 字段号 */
const PROTO_FIELD_RAW_SUMMARY_ANNOTATIONS = 15;
/** `ConversationAnnotations` 里 `title` 的 protobuf 字段号 */
const PROTO_FIELD_ANNOTATION_TITLE = 1;
/** `conversation_summaries.raw_summary` 里嵌套 `TrajectoryMetadata` 的 protobuf 字段号 */
const PROTO_FIELD_RAW_SUMMARY_METADATA = 17;

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;

type ProjectEntry = {
	id: string;
	paths: string[];
};

export type AgyProjectSyncOptions = {
	log?: (text: string) => void;
};

// ---------------------------------------------------------------------------
// 轻量级 Protobuf wire 读写（只改目标 string/bytes 字段，原样保留其余未知字段）
// ---------------------------------------------------------------------------

function encodeVarint(value: number | bigint): Buffer {
	let v = typeof value === "bigint" ? value : BigInt(value);
	if (v < 0n) throw new Error(`varint 不能为负：${v}`);
	const bytes: number[] = [];
	while (v > 0x7fn) {
		bytes.push(Number((v & 0x7fn) | 0x80n));
		v >>= 7n;
	}
	bytes.push(Number(v));
	return Buffer.from(bytes);
}

function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } | null {
	let result = 0n;
	let shift = 0n;
	let i = offset;
	while (i < buf.length && shift <= 63n) {
		const byte = buf[i]!;
		result |= BigInt(byte & 0x7f) << shift;
		i += 1;
		if ((byte & 0x80) === 0) return { value: result, next: i };
		shift += 7n;
	}
	return null;
}

function encodeLengthDelimited(fieldNum: number, payload: Buffer): Buffer {
	const tag = (BigInt(fieldNum) << 3n) | 2n;
	return Buffer.concat([encodeVarint(tag), encodeVarint(payload.length), payload]);
}

type WireField = {
	fieldNum: number;
	wireType: number;
	start: number;
	end: number;
	payloadStart: number;
	payloadEnd: number;
};

function scanWireFields(buf: Buffer): WireField[] | null {
	const fields: WireField[] = [];
	let i = 0;
	while (i < buf.length) {
		const start = i;
		const tag = readVarint(buf, i);
		if (!tag || tag.value === 0n) return null;
		i = tag.next;
		const fieldNum = Number(tag.value >> 3n);
		const wireType = Number(tag.value & 7n);
		if (fieldNum <= 0) return null;

		if (wireType === 0) {
			const val = readVarint(buf, i);
			if (!val) return null;
			i = val.next;
			fields.push({ fieldNum, wireType, start, end: i, payloadStart: tag.next, payloadEnd: i });
		} else if (wireType === 1) {
			if (i + 8 > buf.length) return null;
			const payloadStart = i;
			i += 8;
			fields.push({ fieldNum, wireType, start, end: i, payloadStart, payloadEnd: i });
		} else if (wireType === 2) {
			const len = readVarint(buf, i);
			if (!len) return null;
			const payloadLen = Number(len.value);
			if (!Number.isSafeInteger(payloadLen) || payloadLen < 0 || len.next + payloadLen > buf.length) {
				return null;
			}
			const payloadStart = len.next;
			i = payloadStart + payloadLen;
			fields.push({ fieldNum, wireType, start, end: i, payloadStart, payloadEnd: i });
		} else if (wireType === 5) {
			if (i + 4 > buf.length) return null;
			const payloadStart = i;
			i += 4;
			fields.push({ fieldNum, wireType, start, end: i, payloadStart, payloadEnd: i });
		} else {
			return null;
		}
	}
	return fields;
}

export function readProtoStringField(buf: Buffer, targetField: number): string | null {
	const fields = scanWireFields(buf);
	if (!fields) return null;
	let value: string | null = null;
	for (const field of fields) {
		if (field.fieldNum === targetField && field.wireType === 2) {
			value = buf.subarray(field.payloadStart, field.payloadEnd).toString("utf8");
		}
	}
	return value;
}

export function setProtoStringField(
	buf: Buffer,
	targetField: number,
	value: string,
): { buffer: Buffer; changed: boolean; previous: string | null } {
	const fields = scanWireFields(buf);
	if (!fields) return { buffer: buf, changed: false, previous: null };

	let previous: string | null = null;
	for (const field of fields) {
		if (field.fieldNum === targetField && field.wireType === 2) {
			previous = buf.subarray(field.payloadStart, field.payloadEnd).toString("utf8");
		}
	}
	if (previous === value) return { buffer: buf, changed: false, previous };

	const encoded = encodeLengthDelimited(targetField, Buffer.from(value, "utf8"));
	const parts: Buffer[] = [];
	let inserted = false;
	for (const field of fields) {
		if (field.fieldNum === targetField) {
			if (!inserted) {
				parts.push(encoded);
				inserted = true;
			}
			continue;
		}
		parts.push(buf.subarray(field.start, field.end));
	}
	if (!inserted) parts.push(encoded);
	return { buffer: Buffer.concat(parts), changed: true, previous };
}

export function isUnboundProjectId(projectId: string | null | undefined): boolean {
	if (!projectId) return true;
	const trimmed = projectId.trim();
	return trimmed === "" || trimmed === "default-cli-project";
}

export function patchRawSummaryProjectId(buf: Buffer, projectId: string): { buffer: Buffer; changed: boolean } {
	const fields = scanWireFields(buf);
	if (!fields) return { buffer: buf, changed: false };

	let changed = false;
	const parts: Buffer[] = [];
	for (const field of fields) {
		if (field.fieldNum === PROTO_FIELD_RAW_SUMMARY_METADATA && field.wireType === 2) {
			const nested = buf.subarray(field.payloadStart, field.payloadEnd);
			const existing = readProtoStringField(nested, PROTO_FIELD_PROJECT_ID);
			if (isUnboundProjectId(existing)) {
				const patched = setProtoStringField(nested, PROTO_FIELD_PROJECT_ID, projectId);
				if (patched.changed) {
					parts.push(encodeLengthDelimited(PROTO_FIELD_RAW_SUMMARY_METADATA, patched.buffer));
					changed = true;
					continue;
				}
			}
		}
		parts.push(buf.subarray(field.start, field.end));
	}
	return changed ? { buffer: Buffer.concat(parts), changed: true } : { buffer: buf, changed: false };
}

/**
 * 更新 `conversation_summaries.raw_summary` 里的用户标题（嵌套 field 15 → field 1），
 * 保留 `last_user_view_time` 等其余 annotation 字段；原消息缺少 field 15 时自动追加。
 */
export function patchRawSummaryTitle(buf: Buffer, title: string): { buffer: Buffer; changed: boolean } {
	const fields = scanWireFields(buf);
	if (!fields) return { buffer: buf, changed: false };

	let found = false;
	let changed = false;
	const parts: Buffer[] = [];
	for (const field of fields) {
		if (field.fieldNum === PROTO_FIELD_RAW_SUMMARY_ANNOTATIONS && field.wireType === 2) {
			found = true;
			const nested = buf.subarray(field.payloadStart, field.payloadEnd);
			const patched = setProtoStringField(nested, PROTO_FIELD_ANNOTATION_TITLE, title);
			if (patched.changed) {
				parts.push(encodeLengthDelimited(PROTO_FIELD_RAW_SUMMARY_ANNOTATIONS, patched.buffer));
				changed = true;
				continue;
			}
		}
		parts.push(buf.subarray(field.start, field.end));
	}
	if (!found) {
		const nested = setProtoStringField(Buffer.alloc(0), PROTO_FIELD_ANNOTATION_TITLE, title).buffer;
		parts.push(encodeLengthDelimited(PROTO_FIELD_RAW_SUMMARY_ANNOTATIONS, nested));
		changed = true;
	}
	return changed ? { buffer: Buffer.concat(parts), changed: true } : { buffer: buf, changed: false };
}

// ---------------------------------------------------------------------------
// 项目目录解析：`~/.gemini/config/projects/*.json` → cwd 匹配
// ---------------------------------------------------------------------------

function uriToCanonicalPath(uri: string): string | null {
	const trimmed = uri.trim();
	if (trimmed === "") return null;
	try {
		if (/^file:\/\//i.test(trimmed)) {
			return canonicalCwd(fileURLToPath(trimmed));
		}
		return canonicalCwd(trimmed);
	} catch {
		return null;
	}
}

function extractResourcePaths(resources: unknown): string[] {
	if (!Array.isArray(resources)) return [];
	const paths: string[] = [];
	const seen = new Set<string>();
	const pushUri = (candidate: unknown): void => {
		if (typeof candidate !== "string") return;
		const resolved = uriToCanonicalPath(candidate);
		if (!resolved || seen.has(resolved)) return;
		seen.add(resolved);
		paths.push(resolved);
	};

	for (const item of resources) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		pushUri(record.folderUri);
		pushUri(record.uri);
		for (const value of Object.values(record)) {
			if (!value || typeof value !== "object") continue;
			const nested = value as Record<string, unknown>;
			pushUri(nested.folderUri);
			pushUri(nested.uri);
		}
	}
	return paths;
}

export function loadAgyProjects(geminiDir: string): ProjectEntry[] {
	const projectsDir = join(geminiDir, "config", "projects");
	if (!existsSync(projectsDir)) return [];

	const entries: ProjectEntry[] = [];
	let files: string[];
	try {
		files = readdirSync(projectsDir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}

	for (const file of files) {
		try {
			const raw = JSON.parse(readFileSync(join(projectsDir, file), "utf8")) as Record<string, unknown>;
			if (raw.sidecar) continue;
			const id = typeof raw.id === "string" ? raw.id.trim() : "";
			if (id === "" || isUnboundProjectId(id) || id === "outside-of-project") continue;
			const resources = (raw.projectResources as Record<string, unknown> | undefined)?.resources;
			const paths = extractResourcePaths(resources);
			if (paths.length === 0) continue;
			entries.push({ id, paths });
		} catch {
			continue;
		}
	}
	return entries;
}

function isSubpathOf(child: string, parent: string): boolean {
	if (child === parent) return true;
	const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return child.startsWith(prefix);
}

/**
 * 为指定工作目录挑选最匹配的 Antigravity 项目 id：
 *   1. 单目录项目精确匹配 > 2. 多目录项目主目录（paths[0]）精确匹配
 *   > 3. 多目录项目任意目录精确匹配 > 4. 最长祖先目录前缀匹配。
 */
export function matchAgyProjectId(projects: ProjectEntry[], rawCwd: string): string | null {
	const target = canonicalCwd(rawCwd);
	if (target === "" || isScratchCwd(target)) return null;

	let bestId: string | null = null;
	let bestScore = -1;

	for (const project of projects) {
		for (let idx = 0; idx < project.paths.length; idx += 1) {
			const folder = project.paths[idx]!;
			let score = -1;
			if (folder === target) {
				if (idx === 0 && project.paths.length === 1) score = 4_000_000;
				else if (idx === 0) score = 3_000_000;
				else score = 2_000_000;
			} else if (isSubpathOf(target, folder)) {
				// 祖先目录前缀匹配：越具体（路径越长）越优先，同长度优先主目录/单目录项目
				const tieBreak = idx === 0 && project.paths.length === 1 ? 2 : idx === 0 ? 1 : 0;
				score = 1_000_000 + folder.length * 10 + tieBreak;
			}
			if (score > bestScore) {
				bestScore = score;
				bestId = project.id;
			}
		}
	}
	return bestId;
}

function parseWorkspaceUris(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed
			.map((item) => (typeof item === "string" ? uriToCanonicalPath(item) : null))
			.filter((item): item is string => Boolean(item));
	} catch {
		return [];
	}
}

async function resolveProjectIdFromSummaries(dataRoot: string, cwd: string): Promise<string | null> {
	const summaryDb = join(dataRoot, "conversation_summaries.db");
	if (!existsSync(summaryDb)) return null;
	try {
		const { DatabaseSync } = await importNodeSqlite();
		const db = new DatabaseSync(summaryDb);
		try {
			db.exec("PRAGMA busy_timeout = 1000");
			const rows = db
				.prepare(
					"SELECT DISTINCT project_id, workspace_uris FROM conversation_summaries WHERE project_id NOT IN ('', 'outside-of-project', 'default-cli-project') AND workspace_uris != ''",
				)
				.all() as Array<{ project_id?: string; workspace_uris?: string }>;
			const projects: ProjectEntry[] = [];
			for (const row of rows) {
				const id = (row.project_id ?? "").trim();
				if (id === "") continue;
				const paths = parseWorkspaceUris(row.workspace_uris);
				if (paths.length > 0) projects.push({ id, paths });
			}
			return matchAgyProjectId(projects, cwd);
		} finally {
			db.close();
		}
	} catch {
		return null;
	}
}

export async function resolveAgyProjectId(location: AgyDataLocation, cwd: string): Promise<string | null> {
	const target = canonicalCwd(cwd);
	if (target === "" || isScratchCwd(target)) return null;
	const fromConfig = matchAgyProjectId(loadAgyProjects(location.geminiDir), target);
	if (fromConfig) return fromConfig;
	return resolveProjectIdFromSummaries(location.dataRoot, target);
}

// ---------------------------------------------------------------------------
// 补写单条会话的 project_id（conversations/<id>.db + conversation_summaries.db）
// ---------------------------------------------------------------------------

async function applyProjectIdToSessionFiles(dataRoot: string, sessionId: string, projectId: string): Promise<boolean> {
	const { DatabaseSync } = await importNodeSqlite();
	let updated = false;

	const convDbPath = join(dataRoot, "conversations", `${sessionId}.db`);
	if (existsSync(convDbPath)) {
		const db = new DatabaseSync(convDbPath);
		try {
			db.exec("PRAGMA busy_timeout = 2000");
			const rows = db.prepare("SELECT id, data FROM trajectory_metadata_blob").all() as Array<{
				id?: string;
				data?: Uint8Array | null;
			}>;
			const stmt = db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?");
			for (const row of rows) {
				if (!row.id || !row.data) continue;
				const buf = Buffer.from(row.data);
				const existing = readProtoStringField(buf, PROTO_FIELD_PROJECT_ID);
				if (!isUnboundProjectId(existing)) continue;
				const patched = setProtoStringField(buf, PROTO_FIELD_PROJECT_ID, projectId);
				if (patched.changed) {
					stmt.run(patched.buffer, row.id);
					updated = true;
				}
			}
		} finally {
			db.close();
		}
	}

	const summaryDbPath = join(dataRoot, "conversation_summaries.db");
	if (existsSync(summaryDbPath)) {
		const db = new DatabaseSync(summaryDbPath);
		try {
			db.exec("PRAGMA busy_timeout = 2000");
			const row = db
				.prepare("SELECT project_id, raw_summary FROM conversation_summaries WHERE conversation_id = ?")
				.get(sessionId) as { project_id?: string; raw_summary?: Uint8Array | null } | undefined;
			if (row && isUnboundProjectId(row.project_id)) {
				const raw = row.raw_summary ? Buffer.from(row.raw_summary) : null;
				const patchedRaw = raw ? patchRawSummaryProjectId(raw, projectId).buffer : row.raw_summary;
				db.prepare("UPDATE conversation_summaries SET project_id = ?, raw_summary = ? WHERE conversation_id = ?").run(
					projectId,
					patchedRaw ?? null,
					sessionId,
				);
				updated = true;
			}
		} finally {
			db.close();
		}
	}

	return updated;
}

/**
 * 把一条 Antigravity 会话绑定到其 `cwd` 对应的桌面端项目 `project_id`。
 * 若未找到匹配项目，或会话已经绑定了明确的项目，则幂等跳过。
 */
export async function syncAgySessionProject(
	location: AgyDataLocation,
	sessionId: string,
	cwd: string,
	options: AgyProjectSyncOptions = {},
): Promise<boolean> {
	if (!SAFE_SESSION_ID.test(sessionId)) return false;
	const target = canonicalCwd(cwd);
	if (target === "" || isScratchCwd(target)) return false;

	try {
		const projectId = await resolveAgyProjectId(location, target);
		if (!projectId) return false;
		return await applyProjectIdToSessionFiles(location.dataRoot, sessionId, projectId);
	} catch (error) {
		options.log?.(
			`agy：同步会话项目归属失败（${sessionId}）：${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * 扫描 `conversation_summaries.db` 中尚未归属项目（`project_id` 为空或 `default-cli-project`）
 * 且带有有效 `workspace_uris` 的历史会话，按当前桌面端项目配置批量补齐 `project_id`。
 *
 * 不会触碰无工作区的 `outside-of-project` 会话，也不会触碰临时探测目录会话。
 */
export async function backfillAgySessionProjects(
	location: AgyDataLocation,
	options: AgyProjectSyncOptions = {},
): Promise<number> {
	const summaryDbPath = join(location.dataRoot, "conversation_summaries.db");
	if (!existsSync(summaryDbPath)) return 0;

	const projects = loadAgyProjects(location.geminiDir);
	if (projects.length === 0) return 0;

	try {
		const { DatabaseSync } = await importNodeSqlite();
		const candidates: Array<{ sessionId: string; projectId: string }> = [];
		const db = new DatabaseSync(summaryDbPath);
		try {
			db.exec("PRAGMA busy_timeout = 1000");
			const rows = db
				.prepare(
					"SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE project_id IN ('', 'default-cli-project') AND workspace_uris != ''",
				)
				.all() as Array<{ conversation_id?: string; workspace_uris?: string }>;
			for (const row of rows) {
				const sessionId = (row.conversation_id ?? "").trim();
				if (!SAFE_SESSION_ID.test(sessionId)) continue;
				const paths = parseWorkspaceUris(row.workspace_uris);
				const primary = paths[0];
				if (!primary || isScratchCwd(primary)) continue;
				const projectId = matchAgyProjectId(projects, primary);
				if (projectId) candidates.push({ sessionId, projectId });
			}
		} finally {
			db.close();
		}

		let patched = 0;
		for (const item of candidates) {
			if (await applyProjectIdToSessionFiles(location.dataRoot, item.sessionId, item.projectId)) {
				patched += 1;
			}
		}
		return patched;
	} catch (error) {
		options.log?.(`agy：补齐历史会话项目归属失败：${error instanceof Error ? error.message : String(error)}`);
		return 0;
	}
}
