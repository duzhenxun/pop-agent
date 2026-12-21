/**
 * Git Worktree 元数据与永久退役名注册表（持久化于 `<dataDir>/worktrees/registry.json`）。
 *
 * 职责：
 *   1. 记录由 pop-agent 管理的 worktree（归属 user / bot / session、baseRef、活跃时间、删除策略等）；
 *   2. 按仓库维护「永久退役名」集合（曾用过且已删除的 slug 不再复用，避免旧日志/旧会话/旧分支混淆）；
 *   3. 所有路径一律经 `canonicalCwd` 归一化；落盘走 `.tmp.<pid>.<rand>` + `renameSync` 原子替换；
 *   4. 缺失或损坏的 JSON 文件静默降级为空状态，永不阻断主流程。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { DEFAULT_DATA_DIR_NAME } from "../util/env.js";

export type WorktreeOwnerType = "user" | "bot" | "session";

export type WorktreeRecord = {
	instanceId: string;
	repoRoot: string;
	path: string;
	branch: string;
	baseRef: string;
	ownerType: WorktreeOwnerType;
	ownerBotId?: string;
	ownerConversationId?: string;
	preserveBranchOnDelete?: boolean;
	sparseDirs?: string[];
	createdAt: number;
	lastActivityAt: number;
};

export interface WorktreeStore {
	readonly filePath: string;
	getRecord(wtPath: string): WorktreeRecord | null;
	listRecords(repoRoot?: string): WorktreeRecord[];
	upsertRecord(record: WorktreeRecord): WorktreeRecord;
	removeRecord(wtPath: string): boolean;
	touchActivity(wtPath: string, at?: number): boolean;
	isNameRetired(repoRoot: string, name: string): boolean;
	retireName(repoRoot: string, name: string): void;
	getRetiredNames(repoRoot: string): string[];
}

type PersistedRegistry = {
	version: 1;
	records: Record<string, WorktreeRecord>;
	retiredNames: Record<string, string[]>;
};

const VALID_OWNER_TYPES = new Set<WorktreeOwnerType>(["user", "bot", "session"]);

/** 解析数据目录：显式传参 > `POP_AGENT_DATA_DIR` > `~/.pop-agent`（与 `server/util/env.ts` 一致） */
export function resolveDataDir(dataDir?: string): string {
	const explicit = dataDir?.trim();
	if (explicit) return resolve(explicit);
	const fromEnv = process.env.POP_AGENT_DATA_DIR?.trim();
	if (fromEnv) return resolve(fromEnv);
	return join(homedir(), DEFAULT_DATA_DIR_NAME);
}

function emptyRegistry(): PersistedRegistry {
	return { version: 1, records: {}, retiredNames: {} };
}

function normalizeRetiredName(name: string): string {
	return name.trim().toLowerCase();
}

function cloneRecord(record: WorktreeRecord): WorktreeRecord {
	return {
		...record,
		...(record.sparseDirs !== undefined ? { sparseDirs: [...record.sparseDirs] } : {}),
	};
}

function normalizeRecord(record: WorktreeRecord): WorktreeRecord {
	const normalizedPath = canonicalCwd(record.path);
	const normalizedRepo = canonicalCwd(record.repoRoot);
	return {
		instanceId: record.instanceId,
		repoRoot: normalizedRepo || record.repoRoot,
		path: normalizedPath || record.path,
		branch: record.branch,
		baseRef: record.baseRef,
		ownerType: record.ownerType,
		...(record.ownerBotId !== undefined ? { ownerBotId: record.ownerBotId } : {}),
		...(record.ownerConversationId !== undefined ? { ownerConversationId: record.ownerConversationId } : {}),
		...(record.preserveBranchOnDelete !== undefined ? { preserveBranchOnDelete: record.preserveBranchOnDelete } : {}),
		...(record.sparseDirs !== undefined ? { sparseDirs: [...record.sparseDirs] } : {}),
		createdAt: record.createdAt,
		lastActivityAt: record.lastActivityAt,
	};
}

function parseRecord(raw: unknown): WorktreeRecord | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	if (
		typeof obj.instanceId !== "string" ||
		obj.instanceId.trim() === "" ||
		typeof obj.repoRoot !== "string" ||
		obj.repoRoot.trim() === "" ||
		typeof obj.path !== "string" ||
		obj.path.trim() === "" ||
		typeof obj.branch !== "string" ||
		typeof obj.baseRef !== "string" ||
		typeof obj.ownerType !== "string" ||
		!VALID_OWNER_TYPES.has(obj.ownerType as WorktreeOwnerType) ||
		typeof obj.createdAt !== "number" ||
		!Number.isFinite(obj.createdAt) ||
		typeof obj.lastActivityAt !== "number" ||
		!Number.isFinite(obj.lastActivityAt)
	) {
		return null;
	}
	const sparseDirs = Array.isArray(obj.sparseDirs)
		? obj.sparseDirs.filter((item): item is string => typeof item === "string" && item.trim() !== "")
		: undefined;
	return normalizeRecord({
		instanceId: obj.instanceId,
		repoRoot: obj.repoRoot,
		path: obj.path,
		branch: obj.branch,
		baseRef: obj.baseRef,
		ownerType: obj.ownerType as WorktreeOwnerType,
		...(typeof obj.ownerBotId === "string" ? { ownerBotId: obj.ownerBotId } : {}),
		...(typeof obj.ownerConversationId === "string" ? { ownerConversationId: obj.ownerConversationId } : {}),
		...(typeof obj.preserveBranchOnDelete === "boolean" ? { preserveBranchOnDelete: obj.preserveBranchOnDelete } : {}),
		...(sparseDirs !== undefined ? { sparseDirs } : {}),
		createdAt: obj.createdAt,
		lastActivityAt: obj.lastActivityAt,
	});
}

function parseRegistry(raw: string): PersistedRegistry {
	const trimmed = raw.trim();
	if (trimmed === "") return emptyRegistry();
	const parsed = JSON.parse(trimmed) as unknown;
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return emptyRegistry();
	const obj = parsed as Record<string, unknown>;

	const records: Record<string, WorktreeRecord> = {};
	if (obj.records !== null && typeof obj.records === "object" && !Array.isArray(obj.records)) {
		for (const value of Object.values(obj.records as Record<string, unknown>)) {
			const record = parseRecord(value);
			if (record && record.path !== "") {
				records[record.path] = record;
			}
		}
	}

	const retiredNames: Record<string, string[]> = {};
	if (obj.retiredNames !== null && typeof obj.retiredNames === "object" && !Array.isArray(obj.retiredNames)) {
		for (const [rawRepo, rawList] of Object.entries(obj.retiredNames as Record<string, unknown>)) {
			if (!Array.isArray(rawList)) continue;
			const repoKey = canonicalCwd(rawRepo);
			if (repoKey === "") continue;
			const existing = new Set<string>(retiredNames[repoKey] ?? []);
			for (const entry of rawList) {
				if (typeof entry !== "string") continue;
				const normalized = normalizeRetiredName(entry);
				if (normalized !== "") existing.add(normalized);
			}
			if (existing.size > 0) {
				retiredNames[repoKey] = [...existing].sort();
			}
		}
	}

	return { version: 1, records, retiredNames };
}

function writeAtomicJson(filePath: string, data: PersistedRegistry): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const rand = randomBytes(6).toString("hex");
	const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// 清理临时文件失败时保留原错误抛出
		}
		throw error;
	}
}

export function createWorktreeStore(dataDir?: string): WorktreeStore {
	const filePath = join(resolveDataDir(dataDir), "worktrees", "registry.json");
	let cache: PersistedRegistry = emptyRegistry();
	let loadedMtimeMs: number | null = null;
	let loadedSize: number | null = null;

	const syncFromDisk = (): PersistedRegistry => {
		if (!existsSync(filePath)) {
			cache = emptyRegistry();
			loadedMtimeMs = null;
			loadedSize = null;
			return cache;
		}
		try {
			const info = statSync(filePath);
			if (loadedMtimeMs === info.mtimeMs && loadedSize === info.size) {
				return cache;
			}
			const raw = readFileSync(filePath, "utf8");
			cache = parseRegistry(raw);
			loadedMtimeMs = info.mtimeMs;
			loadedSize = info.size;
		} catch {
			// 文件损坏或并发读取失败时降级为空状态，避免崩溃
			cache = emptyRegistry();
			loadedMtimeMs = null;
			loadedSize = null;
		}
		return cache;
	};

	const saveToDisk = (state: PersistedRegistry): void => {
		writeAtomicJson(filePath, state);
		cache = state;
		try {
			const info = statSync(filePath);
			loadedMtimeMs = info.mtimeMs;
			loadedSize = info.size;
		} catch {
			loadedMtimeMs = null;
			loadedSize = null;
		}
	};

	return {
		filePath,

		getRecord(wtPath: string): WorktreeRecord | null {
			const key = canonicalCwd(wtPath);
			if (key === "") return null;
			const state = syncFromDisk();
			const record = state.records[key];
			return record ? cloneRecord(record) : null;
		},

		listRecords(repoRoot?: string): WorktreeRecord[] {
			const state = syncFromDisk();
			const filterRepo = repoRoot !== undefined ? canonicalCwd(repoRoot) : "";
			const records = Object.values(state.records);
			const filtered = filterRepo !== "" ? records.filter((item) => item.repoRoot === filterRepo) : records;
			return filtered.map(cloneRecord).sort((a, b) => a.createdAt - b.createdAt);
		},

		upsertRecord(record: WorktreeRecord): WorktreeRecord {
			const normalized = normalizeRecord(record);
			if (normalized.path === "") {
				throw new Error("WorktreeRecord.path 不能为空");
			}
			const state = syncFromDisk();
			state.records[normalized.path] = normalized;
			saveToDisk(state);
			return cloneRecord(normalized);
		},

		removeRecord(wtPath: string): boolean {
			const key = canonicalCwd(wtPath);
			if (key === "") return false;
			const state = syncFromDisk();
			if (!(key in state.records)) return false;
			delete state.records[key];
			saveToDisk(state);
			return true;
		},

		touchActivity(wtPath: string, at = Date.now()): boolean {
			const key = canonicalCwd(wtPath);
			if (key === "") return false;
			const state = syncFromDisk();
			const record = state.records[key];
			if (!record) return false;
			const nextAt = Number.isFinite(at) ? at : Date.now();
			record.lastActivityAt = nextAt;
			saveToDisk(state);
			return true;
		},

		isNameRetired(repoRoot: string, name: string): boolean {
			const repoKey = canonicalCwd(repoRoot);
			const normalizedName = normalizeRetiredName(name);
			if (repoKey === "" || normalizedName === "") return false;
			const state = syncFromDisk();
			const list = state.retiredNames[repoKey];
			return list ? list.includes(normalizedName) : false;
		},

		retireName(repoRoot: string, name: string): void {
			const repoKey = canonicalCwd(repoRoot);
			const normalizedName = normalizeRetiredName(name);
			if (repoKey === "" || normalizedName === "") return;
			const state = syncFromDisk();
			const current = new Set<string>(state.retiredNames[repoKey] ?? []);
			if (current.has(normalizedName)) return;
			current.add(normalizedName);
			state.retiredNames[repoKey] = [...current].sort();
			saveToDisk(state);
		},

		getRetiredNames(repoRoot: string): string[] {
			const repoKey = canonicalCwd(repoRoot);
			if (repoKey === "") return [];
			const state = syncFromDisk();
			return [...(state.retiredNames[repoKey] ?? [])];
		},
	};
}

let cachedDefaultStore: WorktreeStore | null = null;
let cachedDefaultDataDir: string | null = null;

export function defaultWorktreeStore(): WorktreeStore {
	const currentDataDir = resolveDataDir();
	if (cachedDefaultStore !== null && cachedDefaultDataDir === currentDataDir) {
		return cachedDefaultStore;
	}
	cachedDefaultStore = createWorktreeStore(currentDataDir);
	cachedDefaultDataDir = currentDataDir;
	return cachedDefaultStore;
}
