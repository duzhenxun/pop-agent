/**
 * Git Worktree 管理 Hook：查询、新建、删除、锁定/解锁与清理空闲 Bot Worktree。
 *
 * 与 `use-git-branch.ts` 保持同一套「按 root 共享缓存 + 订阅广播」纪律：
 * 同一页面上多个入口（输入框工具行 + 顶栏 Bot 身份条）共用一份缓存，不重复发 GET；
 * 切换 root 时用单调请求序号拦截过期响应，打开菜单或写操作完成后自动刷新。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { normalizeCwd } from "./path-utils.ts";
import { tNow } from "./use-language.ts";

export interface WorktreeInfo {
	path: string;
	head: string;
	branch: string;
	detached: boolean;
	bare: boolean;
	locked: boolean;
	lockReason?: string;
	prunable: boolean;
	prunableReason?: string;
	isMain: boolean;
	dirtyCount: number;
	ahead?: number;
	behind?: number;
	managed: boolean;
	instanceId?: string;
	ownerType?: "user" | "bot" | "session";
	ownerBotId?: string;
	ownerConversationId?: string;
	baseRef?: string;
	createdAt?: number;
	lastActivityAt?: number;
}

export interface CreateWorktreeInput {
	name?: string;
	branch?: string;
	baseRef?: string;
	existingBranch?: boolean;
	ownerType?: "user" | "bot" | "session";
}

export type CreateWorktreeResult =
	| { ok: true; worktree: WorktreeInfo; warnings?: string[] }
	| { ok: false; code: string; error: string };

export interface RemoveWorktreeInput {
	worktreePath: string;
	force?: boolean;
	deleteBranch?: boolean;
}

export type RemoveWorktreeResult =
	| {
			ok: true;
			removedPath: string;
			branchDeleted?: boolean;
			deletedBranch?: string;
			preservedBranch?: string;
	  }
	| {
			ok: false;
			code: string;
			error: string;
			dirtyCount?: number;
			dirtySample?: string[];
	  };

export type LockWorktreeResult = { ok: true; locked: boolean } | { ok: false; code: string; error: string };

export interface CleanupCandidate {
	path: string;
	branch: string;
	eligible: boolean;
	keptReason?: string;
}

export type CleanupScope = "bot" | "auto" | "all";

export type CleanupWorktreesResult =
	| {
			ok: true;
			scope?: CleanupScope;
			dryRun: boolean;
			candidates: CleanupCandidate[];
			removed: string[];
			removedCount?: number;
			keptCount?: number;
	  }
	| { ok: false; code: string; error: string };

export type WorktreeMergePreviewReason =
	| "detached_head"
	| "worktree_locked"
	| "conflict"
	| "main_branch_mismatch"
	| "main_dirty"
	| "nothing_to_merge";

export interface WorktreeMergePreviewSuccess {
	ok: true;
	worktreePath: string;
	repoRoot: string;
	sourceBranch: string | null;
	targetBranch: string;
	aheadCount: number;
	behindCount: number;
	dirtyCount: number;
	dirtySample: string[];
	canAutoMerge: boolean;
	hasConflicts: boolean;
	conflictFiles: string[];
	mainDirtyCount: number;
	mainBranch: string | null;
	mainOnTarget: boolean;
	reason?: WorktreeMergePreviewReason;
	reasonMessage?: string;
	fallbackNote?: string;
}

export type WorktreeMergePreviewResult =
	| WorktreeMergePreviewSuccess
	| { ok: false; code: string; error: string };

export interface MergeWorktreeInput {
	worktreePath: string;
	targetBranch?: string;
	autoCommit?: boolean;
	commitMessage?: string;
	cleanup?: boolean;
	deleteBranch?: boolean;
}

export type WorktreeMergeResult =
	| {
			ok: true;
			merged: true;
			sourceBranch: string;
			targetBranch: string;
			mergeCommit: string;
			autoCommitted: boolean;
			removed: boolean;
			removedPath?: string;
			branchDeleted?: boolean;
			deletedBranch?: string;
			warnings?: string[];
	  }
	| {
			ok: false;
			code: string;
			error: string;
			conflictFiles?: string[];
			dirtyCount?: number;
			dirtySample?: string[];
			mainDirtyCount?: number;
			mainBranch?: string | null;
			targetBranch?: string;
	  };

interface WorktreesState {
	isGitRepo: boolean;
	loading: boolean;
	repoRoot: string | null;
	currentPath: string | null;
	worktrees: WorktreeInfo[];
	error: string | null;
}

const EMPTY_STATE: WorktreesState = {
	isGitRepo: false,
	loading: false,
	repoRoot: null,
	currentPath: null,
	worktrees: [],
	error: null,
};

/** 缓存有效期：避免同 root 多组件挂载重复请求，打开菜单时会显式 refresh() */
const CACHE_TTL_MS = 15_000;

interface CacheEntry {
	state: WorktreesState;
	fetchedAt: number;
	seq: number;
	inFlight: Promise<void> | null;
	listeners: Set<() => void>;
}

const cache = new Map<string, CacheEntry>();

function cacheKeyOf(root: string): string {
	return normalizeCwd(root) || root.trim();
}

function getEntry(root: string): CacheEntry {
	const key = cacheKeyOf(root);
	let entry = cache.get(key);
	if (!entry) {
		entry = {
			state: EMPTY_STATE,
			fetchedAt: 0,
			seq: 0,
			inFlight: null,
			listeners: new Set(),
		};
		cache.set(key, entry);
	}
	return entry;
}

function emit(entry: CacheEntry): void {
	for (const listener of entry.listeners) listener();
}

function normalizeWorktree(raw: Record<string, unknown>): WorktreeInfo {
	const ownerType =
		raw.ownerType === "user" || raw.ownerType === "bot" || raw.ownerType === "session"
			? raw.ownerType
			: undefined;
	return {
		path: typeof raw.path === "string" ? raw.path : "",
		head: typeof raw.head === "string" ? raw.head : "",
		branch: typeof raw.branch === "string" ? raw.branch : "",
		detached: raw.detached === true,
		bare: raw.bare === true,
		locked: raw.locked === true,
		lockReason: typeof raw.lockReason === "string" ? raw.lockReason : undefined,
		prunable: raw.prunable === true,
		prunableReason: typeof raw.prunableReason === "string" ? raw.prunableReason : undefined,
		isMain: raw.isMain === true,
		dirtyCount: typeof raw.dirtyCount === "number" && Number.isFinite(raw.dirtyCount) ? raw.dirtyCount : 0,
		ahead: typeof raw.ahead === "number" && Number.isFinite(raw.ahead) ? raw.ahead : undefined,
		behind: typeof raw.behind === "number" && Number.isFinite(raw.behind) ? raw.behind : undefined,
		managed: raw.managed === true,
		instanceId: typeof raw.instanceId === "string" ? raw.instanceId : undefined,
		ownerType,
		ownerBotId: typeof raw.ownerBotId === "string" ? raw.ownerBotId : undefined,
		ownerConversationId: typeof raw.ownerConversationId === "string" ? raw.ownerConversationId : undefined,
		baseRef: typeof raw.baseRef === "string" ? raw.baseRef : undefined,
		createdAt: typeof raw.createdAt === "number" ? raw.createdAt : undefined,
		lastActivityAt: typeof raw.lastActivityAt === "number" ? raw.lastActivityAt : undefined,
	};
}

async function fetchWorktreesForRoot(root: string, force: boolean): Promise<void> {
	const entry = getEntry(root);
	const now = Date.now();
	if (!force && entry.fetchedAt > 0 && now - entry.fetchedAt < CACHE_TTL_MS && !entry.inFlight) {
		return;
	}
	if (!force && entry.inFlight) {
		return entry.inFlight;
	}
	const reqSeq = ++entry.seq;
	entry.state = { ...entry.state, loading: true };
	emit(entry);

	const run = (async () => {
		try {
			const response = await fetch(`/api/worktrees?root=${encodeURIComponent(root)}`);
			let body: Record<string, unknown> = {};
			try {
				body = (await response.json()) as Record<string, unknown>;
			} catch {
				body = {};
			}
			// 已有更新的请求发出：丢弃过期响应
			if (entry.seq !== reqSeq) return;

			if (response.ok && body.ok === true) {
				const rawList = Array.isArray(body.worktrees) ? body.worktrees : [];
				const worktrees = rawList
					.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
					.map(normalizeWorktree);
				entry.state = {
					isGitRepo: true,
					loading: false,
					repoRoot: typeof body.repoRoot === "string" ? body.repoRoot : root,
					currentPath: typeof body.currentPath === "string" ? body.currentPath : root,
					worktrees,
					error: null,
				};
				entry.fetchedAt = Date.now();
				emit(entry);
				return;
			}

			// 非 git 仓库返回 `{ ok: false, code, error }`：静默收起芯片，不报错误噪音
			if (response.ok && body.ok === false) {
				entry.state = {
					isGitRepo: false,
					loading: false,
					repoRoot: null,
					currentPath: null,
					worktrees: [],
					error: null,
				};
				entry.fetchedAt = Date.now();
				emit(entry);
				return;
			}

			// HTTP 错误（如 500）：若之前已确认是 git 仓库则保留旧列表并显示错误
			const message =
				typeof body.error === "string" && body.error
					? body.error
					: tNow("获取 Worktree 列表失败", "Failed to load worktrees");
			entry.state = {
				...entry.state,
				loading: false,
				error: message,
			};
			emit(entry);
		} catch {
			if (entry.seq !== reqSeq) return;
			entry.state = {
				...entry.state,
				loading: false,
				error: entry.state.isGitRepo ? tNow("无法连接服务端", "Could not reach server") : null,
			};
			emit(entry);
		} finally {
			if (entry.seq === reqSeq) {
				entry.inFlight = null;
			}
		}
	})();

	entry.inFlight = run;
	return run;
}

/** 写操作后使同仓库其它 worktree 路径的缓存失效，切过去时立刻拿到最新清单 */
function invalidateSameRepo(repoRoot: string | null, excludeKey: string): void {
	if (!repoRoot) return;
	const targetRepo = normalizeCwd(repoRoot);
	for (const [key, entry] of cache) {
		if (key === excludeKey) continue;
		if (entry.state.repoRoot && normalizeCwd(entry.state.repoRoot) === targetRepo) {
			entry.fetchedAt = 0;
		}
	}
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown>> {
	try {
		const data = (await response.json()) as unknown;
		return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

export function useWorktrees(root: string | null | undefined) {
	const trimmedRoot = root?.trim() || undefined;
	const activeRootRef = useRef<string | undefined>(trimmedRoot);
	activeRootRef.current = trimmedRoot;

	const [state, setState] = useState<WorktreesState>(() => {
		if (!trimmedRoot) return EMPTY_STATE;
		return getEntry(trimmedRoot).state;
	});

	useEffect(() => {
		if (!trimmedRoot) {
			setState(EMPTY_STATE);
			return;
		}
		const entry = getEntry(trimmedRoot);
		const listener = () => {
			if (activeRootRef.current !== trimmedRoot) return;
			setState(entry.state);
		};
		entry.listeners.add(listener);
		listener();
		void fetchWorktreesForRoot(trimmedRoot, false);
		return () => {
			entry.listeners.delete(listener);
		};
	}, [trimmedRoot]);

	const refresh = useCallback(async (): Promise<void> => {
		if (!trimmedRoot) return;
		await fetchWorktreesForRoot(trimmedRoot, true);
	}, [trimmedRoot]);

	const createWorktree = useCallback(
		async (input: CreateWorktreeInput = {}): Promise<CreateWorktreeResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						root: trimmedRoot,
						...(input.name ? { name: input.name } : {}),
						...(input.branch ? { branch: input.branch } : {}),
						...(input.baseRef ? { baseRef: input.baseRef } : {}),
						...(input.existingBranch !== undefined ? { existingBranch: input.existingBranch } : {}),
						...(input.ownerType ? { ownerType: input.ownerType } : {}),
					}),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true && body.worktree && typeof body.worktree === "object") {
					const worktree = normalizeWorktree(body.worktree as Record<string, unknown>);
					const warnings = Array.isArray(body.warnings)
						? body.warnings.filter((w): w is string => typeof w === "string")
						: undefined;
					invalidateSameRepo(getEntry(trimmedRoot).state.repoRoot, cacheKeyOf(trimmedRoot));
					await fetchWorktreesForRoot(trimmedRoot, true);
					return { ok: true, worktree, warnings };
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "create_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow("创建 Worktree 失败", "Failed to create worktree"),
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("创建请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const removeWorktree = useCallback(
		async (input: RemoveWorktreeInput): Promise<RemoveWorktreeResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees", {
					method: "DELETE",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						root: trimmedRoot,
						worktreePath: input.worktreePath,
						...(input.force !== undefined ? { force: input.force } : {}),
						...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
					}),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true) {
					invalidateSameRepo(getEntry(trimmedRoot).state.repoRoot, cacheKeyOf(trimmedRoot));
					await fetchWorktreesForRoot(trimmedRoot, true);
					return {
						ok: true,
						removedPath: typeof body.removedPath === "string" ? body.removedPath : input.worktreePath,
						branchDeleted: typeof body.branchDeleted === "boolean" ? body.branchDeleted : undefined,
						deletedBranch: typeof body.deletedBranch === "string" ? body.deletedBranch : undefined,
						preservedBranch: typeof body.preservedBranch === "string" ? body.preservedBranch : undefined,
					};
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "remove_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow("删除 Worktree 失败", "Failed to remove worktree"),
					dirtyCount: typeof body.dirtyCount === "number" ? body.dirtyCount : undefined,
					dirtySample: Array.isArray(body.dirtySample)
						? body.dirtySample.filter((item): item is string => typeof item === "string")
						: undefined,
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("删除请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const toggleLock = useCallback(
		async (worktreePath: string, lock: boolean, reason?: string): Promise<LockWorktreeResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees/lock", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						root: trimmedRoot,
						worktreePath,
						lock,
						...(reason ? { reason } : {}),
					}),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true) {
					invalidateSameRepo(getEntry(trimmedRoot).state.repoRoot, cacheKeyOf(trimmedRoot));
					await fetchWorktreesForRoot(trimmedRoot, true);
					return { ok: true, locked: body.locked === true };
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "lock_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow(lock ? "锁定 Worktree 失败" : "解锁 Worktree 失败", lock ? "Failed to lock worktree" : "Failed to unlock worktree"),
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("锁定请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const cleanupBotWorktrees = useCallback(
		async (dryRun = true, scope: CleanupScope = "bot"): Promise<CleanupWorktreesResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees/cleanup", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ root: trimmedRoot, dryRun, scope }),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true) {
					const rawCandidates = Array.isArray(body.candidates) ? body.candidates : [];
					const candidates: CleanupCandidate[] = rawCandidates
						.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
						.map((item) => ({
							path: typeof item.path === "string" ? item.path : "",
							branch: typeof item.branch === "string" ? item.branch : "",
							eligible: item.eligible === true,
							keptReason: typeof item.keptReason === "string" ? item.keptReason : undefined,
						}));
					const removed = Array.isArray(body.removed)
						? body.removed.filter((item): item is string => typeof item === "string")
						: [];
					const responseScope =
						body.scope === "bot" || body.scope === "auto" || body.scope === "all" ? body.scope : scope;
					if (!dryRun && removed.length > 0) {
						invalidateSameRepo(getEntry(trimmedRoot).state.repoRoot, cacheKeyOf(trimmedRoot));
						await fetchWorktreesForRoot(trimmedRoot, true);
					}
					return {
						ok: true,
						scope: responseScope,
						dryRun: body.dryRun === true,
						candidates,
						removed,
						removedCount: typeof body.removedCount === "number" ? body.removedCount : undefined,
						keptCount: typeof body.keptCount === "number" ? body.keptCount : undefined,
					};
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "cleanup_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow("清理自动 Worktree 失败", "Failed to clean up auto worktrees"),
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("清理请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const previewMerge = useCallback(
		async (worktreePath: string, targetBranch?: string): Promise<WorktreeMergePreviewResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees/merge-preview", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						root: trimmedRoot,
						worktreePath,
						...(targetBranch ? { targetBranch } : {}),
					}),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true) {
					const reason =
						body.reason === "detached_head" ||
						body.reason === "worktree_locked" ||
						body.reason === "conflict" ||
						body.reason === "main_branch_mismatch" ||
						body.reason === "main_dirty" ||
						body.reason === "nothing_to_merge"
							? body.reason
							: undefined;
					return {
						ok: true,
						worktreePath: typeof body.worktreePath === "string" ? body.worktreePath : worktreePath,
						repoRoot: typeof body.repoRoot === "string" ? body.repoRoot : trimmedRoot,
						sourceBranch: typeof body.sourceBranch === "string" ? body.sourceBranch : null,
						targetBranch: typeof body.targetBranch === "string" ? body.targetBranch : "",
						aheadCount: typeof body.aheadCount === "number" && Number.isFinite(body.aheadCount) ? body.aheadCount : 0,
						behindCount:
							typeof body.behindCount === "number" && Number.isFinite(body.behindCount) ? body.behindCount : 0,
						dirtyCount: typeof body.dirtyCount === "number" && Number.isFinite(body.dirtyCount) ? body.dirtyCount : 0,
						dirtySample: Array.isArray(body.dirtySample)
							? body.dirtySample.filter((item): item is string => typeof item === "string")
							: [],
						canAutoMerge: body.canAutoMerge === true,
						hasConflicts: body.hasConflicts === true,
						conflictFiles: Array.isArray(body.conflictFiles)
							? body.conflictFiles.filter((item): item is string => typeof item === "string")
							: [],
						mainDirtyCount:
							typeof body.mainDirtyCount === "number" && Number.isFinite(body.mainDirtyCount)
								? body.mainDirtyCount
								: 0,
						mainBranch: typeof body.mainBranch === "string" ? body.mainBranch : null,
						mainOnTarget: body.mainOnTarget === true,
						reason,
						reasonMessage: typeof body.reasonMessage === "string" ? body.reasonMessage : undefined,
						fallbackNote: typeof body.fallbackNote === "string" ? body.fallbackNote : undefined,
					};
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "preview_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow("合并预检失败", "Failed to preview merge"),
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("预检请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const mergeWorktree = useCallback(
		async (input: MergeWorktreeInput): Promise<WorktreeMergeResult> => {
			if (!trimmedRoot) {
				return { ok: false, code: "no_root", error: tNow("还没有打开项目", "No project is open") };
			}
			try {
				const response = await fetch("/api/worktrees/merge", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						root: trimmedRoot,
						worktreePath: input.worktreePath,
						...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
						...(input.autoCommit !== undefined ? { autoCommit: input.autoCommit } : {}),
						...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
						...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
						...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
					}),
				});
				const body = await readJsonSafe(response);
				if (response.ok && body.ok === true && body.merged === true) {
					const repoRoot =
						typeof body.repoRoot === "string" ? body.repoRoot : getEntry(trimmedRoot).state.repoRoot;
					invalidateSameRepo(repoRoot, cacheKeyOf(trimmedRoot));
					await fetchWorktreesForRoot(trimmedRoot, true);
					return {
						ok: true,
						merged: true,
						sourceBranch: typeof body.sourceBranch === "string" ? body.sourceBranch : "",
						targetBranch: typeof body.targetBranch === "string" ? body.targetBranch : "",
						mergeCommit: typeof body.mergeCommit === "string" ? body.mergeCommit : "",
						autoCommitted: body.autoCommitted === true,
						removed: body.removed === true,
						removedPath: typeof body.removedPath === "string" ? body.removedPath : undefined,
						branchDeleted: typeof body.branchDeleted === "boolean" ? body.branchDeleted : undefined,
						deletedBranch: typeof body.deletedBranch === "string" ? body.deletedBranch : undefined,
						warnings: Array.isArray(body.warnings)
							? body.warnings.filter((item): item is string => typeof item === "string")
							: undefined,
					};
				}
				return {
					ok: false,
					code: typeof body.code === "string" ? body.code : "merge_failed",
					error:
						typeof body.error === "string" && body.error
							? body.error
							: tNow("合并 Worktree 失败", "Failed to merge worktree"),
					conflictFiles: Array.isArray(body.conflictFiles)
						? body.conflictFiles.filter((item): item is string => typeof item === "string")
						: undefined,
					dirtyCount: typeof body.dirtyCount === "number" ? body.dirtyCount : undefined,
					dirtySample: Array.isArray(body.dirtySample)
						? body.dirtySample.filter((item): item is string => typeof item === "string")
						: undefined,
					mainDirtyCount: typeof body.mainDirtyCount === "number" ? body.mainDirtyCount : undefined,
					mainBranch:
						typeof body.mainBranch === "string" ? body.mainBranch : body.mainBranch === null ? null : undefined,
					targetBranch: typeof body.targetBranch === "string" ? body.targetBranch : undefined,
				};
			} catch {
				return {
					ok: false,
					code: "network_error",
					error: tNow("合并请求未发出（服务端无响应）", "Request failed (no response from server)"),
				};
			}
		},
		[trimmedRoot],
	);

	const currentWorktree = useMemo(() => {
		const target = state.currentPath ?? trimmedRoot ?? null;
		if (!target || state.worktrees.length === 0) return null;
		const targetKey = normalizeCwd(target);
		return (
			state.worktrees.find((item) => normalizeCwd(item.path) === targetKey || item.path === target) ?? null
		);
	}, [state.currentPath, state.worktrees, trimmedRoot]);

	const isLinkedWorktree = currentWorktree !== null && !currentWorktree.isMain;

	return {
		isGitRepo: state.isGitRepo,
		loading: state.loading,
		repoRoot: state.repoRoot,
		currentPath: state.currentPath,
		worktrees: state.worktrees,
		currentWorktree,
		isLinkedWorktree,
		error: state.error,
		refresh,
		createWorktree,
		removeWorktree,
		toggleLock,
		cleanupBotWorktrees,
		previewMerge,
		mergeWorktree,
	};
}

export type WorktreesControl = ReturnType<typeof useWorktrees>;
