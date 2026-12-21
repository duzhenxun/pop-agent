/**
 * Git Worktree 零风险冲突预检、安全合并回目标分支与统一作用域 GC 引擎（V2）。
 *
 * 设计要点：
 *   1. **零工作区副作用预检**：使用 `git merge-tree --write-tree --name-only <target> <source>`（Git >= 2.38）
 *      在不改动工作区、暂存区或分支引用的前提下计算冲突文件列表；旧版 Git 降级返回提示而不崩溃；
 *   2. **锁序一致且无重入死锁**：合并写操作严格遵循 `repo -> worktree` 锁序；合并成功后先释放锁，
 *      再调用 `removeWorktree`（其内部自行加锁）执行清理；
 *   3. **失败自动回滚**：意外合并冲突时立即执行 `git merge --abort`；
 *   4. **统一作用域 GC**：`scope === "bot"` 直接复用 `cleanupBotWorktrees`，
 *      `"auto"` / `"all"` 沿用完全一致的 fail-closed 守卫。
 */
import { existsSync } from "node:fs";
import { canonicalCwd } from "../util/canonical-cwd.js";
import {
	cleanupBotWorktrees,
	isWorktreeMutationInFlight,
	listWorktrees,
	removeWorktree,
	resolveMainRepoRoot,
	runWorktreeGit,
	withRepoLock,
	withWorktreeLock,
	type CleanupCandidate,
	type CleanupKeptReason,
	type CleanupWorktreesResult,
	type WorktreeInfo,
} from "./worktree.js";
import { defaultWorktreeStore, type WorktreeOwnerType, type WorktreeStore } from "./worktree-store.js";

/* --------------------------------- 常量与类型 --------------------------------- */

const DEFAULT_MERGED_GRACE_MS = 3_600_000; // 1 hour
const DEFAULT_UNMERGED_IDLE_MS = 7 * 86_400_000; // 7 days
const DEFAULT_AUTO_COMMIT_MESSAGE = "feat: auto-commit worktree changes before merge";
const HEAVY_GIT_TIMEOUT_MS = 120_000;

export type MergePreviewReason =
	"conflict" | "main_dirty" | "main_branch_mismatch" | "detached_head" | "worktree_locked" | "nothing_to_merge";

export type WorktreeMergePreviewOptions = {
	repoPath?: string;
	worktreePath: string;
	targetBranch?: string;
	store?: WorktreeStore;
};

export type WorktreeMergePreviewSuccess = {
	ok: true;
	repoRoot: string;
	worktreePath: string;
	sourceBranch: string | null;
	targetBranch: string;
	aheadCount: number;
	behindCount: number;
	dirtyCount: number;
	dirtySample: string[];
	mainBranch: string | null;
	mainDirtyCount: number;
	mainOnTarget: boolean;
	hasConflicts: boolean;
	conflictFiles: string[];
	canAutoMerge: boolean;
	reason?: MergePreviewReason;
	reasonMessage?: string;
	fallbackNote?: string;
};

export type WorktreeMergePreviewError = {
	ok: false;
	code: "invalid_path" | "not_a_repo" | "not_found" | "is_main_worktree" | "git_error";
	error: string;
};

export type WorktreeMergePreviewResult = WorktreeMergePreviewSuccess | WorktreeMergePreviewError;

export type MergeWorktreeOptions = {
	repoPath?: string;
	worktreePath: string;
	targetBranch?: string;
	autoCommit?: boolean;
	commitMessage?: string;
	cleanup?: boolean;
	deleteBranch?: boolean;
	activeWorkspaces?: ReadonlySet<string>;
	store?: WorktreeStore;
};

export type MergeWorktreeErrorCode =
	| "invalid_path"
	| "not_a_repo"
	| "not_found"
	| "is_main_worktree"
	| "worktree_locked"
	| "detached_head"
	| "worktree_dirty"
	| "auto_commit_failed"
	| "merge_conflict"
	| "main_branch_mismatch"
	| "main_dirty"
	| "git_error";

export type MergeWorktreeResult =
	| {
			ok: true;
			merged: true;
			repoRoot: string;
			sourceBranch: string;
			targetBranch: string;
			mergeCommit: string;
			autoCommitted: boolean;
			removed: boolean;
			removedPath?: string;
			branchDeleted: boolean;
			deletedBranch?: string;
			warnings: string[];
	  }
	| {
			ok: false;
			code: MergeWorktreeErrorCode;
			error: string;
			dirtyCount?: number;
			dirtySample?: string[];
			conflictFiles?: string[];
			sourceBranch?: string;
			targetBranch?: string;
			mainBranch?: string | null;
			mainDirtyCount?: number;
	  };

export type CleanupScope = "bot" | "auto" | "all";

export type CleanupManagedWorktreesOptions = {
	repoPath: string;
	scope?: CleanupScope;
	dryRun?: boolean;
	mergedGraceMs?: number;
	unmergedIdleMs?: number;
	activeWorkspaces?: ReadonlySet<string>;
	now?: number;
	store?: WorktreeStore;
};

/* ---------------------------------- 内部辅助 ---------------------------------- */

function firstGitErrorLine(stderr: string): string {
	const lines = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const picked = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines[0] ?? "";
	return picked.length > 260 ? `${picked.slice(0, 260)}…` : picked;
}

function stripBranchPrefix(ref: string): string {
	const trimmed = ref.trim();
	if (trimmed.startsWith("refs/heads/")) return trimmed.slice("refs/heads/".length);
	if (trimmed.startsWith("refs/remotes/origin/")) return trimmed.slice("refs/remotes/origin/".length);
	if (trimmed.startsWith("origin/")) return trimmed.slice("origin/".length);
	return trimmed;
}

function hasActiveWorkspace(activeWorkspaces: ReadonlySet<string> | undefined, canonicalPath: string): boolean {
	if (!activeWorkspaces || activeWorkspaces.size === 0) return false;
	if (activeWorkspaces.has(canonicalPath)) return true;
	for (const candidate of activeWorkspaces) {
		if (canonicalCwd(candidate) === canonicalPath) return true;
	}
	return false;
}

async function listLocalBranches(repoRoot: string): Promise<Set<string>> {
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
		readOnly: true,
	});
	const set = new Set<string>();
	if (!res.ok) return set;
	for (const line of res.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed !== "") set.add(trimmed);
	}
	return set;
}

async function resolveTargetBranch(
	repoRoot: string,
	wt: WorktreeInfo,
	mainWt: WorktreeInfo | undefined,
	explicitTarget?: string,
): Promise<string> {
	const explicit = explicitTarget?.trim();
	if (explicit) return stripBranchPrefix(explicit);

	if (wt.baseRef && wt.baseRef.trim() !== "") {
		const candidate = stripBranchPrefix(wt.baseRef);
		if (candidate !== "") {
			const localBranches = await listLocalBranches(repoRoot);
			if (localBranches.has(candidate)) {
				return candidate;
			}
		}
	}

	return mainWt?.branch ?? "main";
}

async function readStrictDirty(
	wtPath: string,
): Promise<{ ok: true; dirtyCount: number; dirtySample: string[] } | { ok: false; error: string }> {
	if (!existsSync(wtPath)) {
		return { ok: false, error: `worktree 目录不存在：${wtPath}` };
	}
	const res = await runWorktreeGit({
		cwd: wtPath,
		args: ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
		readOnly: true,
		timeoutMs: 15_000,
	});
	if (!res.ok) {
		return { ok: false, error: firstGitErrorLine(res.stderr) || "无法校验工作区干净状态" };
	}
	const lines = res.stdout
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line !== "");
	return {
		ok: true,
		dirtyCount: lines.length,
		dirtySample: lines.slice(0, 20),
	};
}

async function readAheadBehindBranches(
	repoRoot: string,
	targetBranch: string,
	sourceBranch: string,
): Promise<{ aheadCount: number; behindCount: number }> {
	if (targetBranch === "" || sourceBranch === "") {
		return { aheadCount: 0, behindCount: 0 };
	}
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["rev-list", "--left-right", "--count", `${targetBranch}...${sourceBranch}`],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (!res.ok) return { aheadCount: 0, behindCount: 0 };
	const match = /^(\d+)\s+(\d+)$/.exec(res.stdout.trim());
	if (!match) return { aheadCount: 0, behindCount: 0 };
	// `<target>...<source>` 左侧是 target 独有（source 落后），右侧是 source 独有（source 领先）
	return {
		behindCount: Number.parseInt(match[1] ?? "0", 10),
		aheadCount: Number.parseInt(match[2] ?? "0", 10),
	};
}

async function readMainBranch(repoRoot: string, mainWt: WorktreeInfo | undefined): Promise<string | null> {
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["rev-parse", "--abbrev-ref", "HEAD"],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (res.ok) {
		const trimmed = res.stdout.trim();
		if (trimmed !== "" && trimmed !== "HEAD") return trimmed;
		if (trimmed === "HEAD") return null;
	}
	return mainWt?.branch ?? null;
}

function isMergeTreeUnsupported(stderr: string): boolean {
	return (
		/unknown option.*write-tree/i.test(stderr) ||
		/invalid option.*write-tree/i.test(stderr) ||
		/usage:\s*git merge-tree/i.test(stderr) ||
		/not a git command/i.test(stderr)
	);
}

function parseMergeTreeConflictFiles(stdout: string): string[] {
	const rawLines = stdout.split(/\r?\n/);
	const files = new Set<string>();
	let skippedTreeOid = false;

	for (const rawLine of rawLines) {
		const line = rawLine.trim();
		if (line === "") continue;
		if (!skippedTreeOid && /^[0-9a-f]{40,64}$/i.test(line)) {
			skippedTreeOid = true;
			continue;
		}
		skippedTreeOid = true;
		if (line.startsWith("Auto-merging ") || line.startsWith("CONFLICT ")) {
			continue;
		}
		files.add(line);
	}
	return [...files];
}

async function runConflictPreview(
	repoRoot: string,
	targetBranch: string,
	sourceBranch: string,
): Promise<{ hasConflicts: boolean; conflictFiles: string[]; fallbackNote?: string }> {
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["merge-tree", "--write-tree", "--name-only", targetBranch, sourceBranch],
		readOnly: true,
		timeoutMs: 30_000,
	});
	if (res.ok) {
		return { hasConflicts: false, conflictFiles: [] };
	}
	if (res.code === 1) {
		const firstNonEmpty = res.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line !== "");
		if (firstNonEmpty && /^[0-9a-f]{40,64}$/i.test(firstNonEmpty)) {
			const conflictFiles = parseMergeTreeConflictFiles(res.stdout);
			return { hasConflicts: true, conflictFiles };
		}
		return {
			hasConflicts: false,
			conflictFiles: [],
			fallbackNote: firstGitErrorLine(res.stderr) || "merge-tree 无法解析合并目标引用",
		};
	}
	if (isMergeTreeUnsupported(res.stderr)) {
		return {
			hasConflicts: false,
			conflictFiles: [],
			fallbackNote: "当前 Git 版本不支持 merge-tree --write-tree（需 Git >= 2.38），已跳过零副作用冲突预检",
		};
	}
	return {
		hasConflicts: false,
		conflictFiles: [],
		fallbackNote: firstGitErrorLine(res.stderr) || "merge-tree 预检未完成，将在实际合并时校验",
	};
}

function reasonMessageOf(
	reason: MergePreviewReason,
	ctx: {
		conflictCount: number;
		mainDirtyCount: number;
		mainBranch: string | null;
		targetBranch: string;
	},
): string {
	switch (reason) {
		case "detached_head":
			return "当前 worktree 处于游离 HEAD 状态，无法自动合并";
		case "worktree_locked":
			return "当前 worktree 已锁定，请先解锁后再合并";
		case "conflict":
			return ctx.conflictCount > 0 ? `检测到 ${ctx.conflictCount} 个文件存在合并冲突` : "检测到合并冲突，需要手动处理";
		case "main_branch_mismatch":
			return `主仓库当前在「${ctx.mainBranch ?? "游离 HEAD"}」，与目标分支「${ctx.targetBranch}」不一致`;
		case "main_dirty":
			return `主仓库存在 ${ctx.mainDirtyCount} 处未提交改动，请先清理主仓库`;
		case "nothing_to_merge":
			return "当前分支没有可合并的新提交或未提交改动";
	}
}

async function resolveCommitOid(repoRoot: string, ref: string): Promise<string | null> {
	const trimmed = ref.trim();
	if (trimmed === "" || trimmed.startsWith("-")) return null;
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`],
		readOnly: true,
	});
	if (!res.ok) return null;
	const oid = res.stdout.trim();
	return /^[0-9a-f]{40}$/i.test(oid) ? oid : null;
}

async function resolveBaseRefAndOid(
	repoRoot: string,
	explicitBaseRef?: string,
): Promise<{ baseRef: string; oid: string } | null> {
	if (explicitBaseRef && explicitBaseRef.trim() !== "") {
		const ref = explicitBaseRef.trim();
		const oid = await resolveCommitOid(repoRoot, ref);
		return oid ? { baseRef: ref, oid } : null;
	}
	const candidates = ["origin/main", "origin/master", "main", "master", "HEAD"];
	for (const candidate of candidates) {
		const oid = await resolveCommitOid(repoRoot, candidate);
		if (oid) return { baseRef: candidate, oid };
	}
	return null;
}

async function resolveRepoAndWorktree(opts: {
	repoPath?: string;
	worktreePath: string;
	store?: WorktreeStore;
}): Promise<
	| {
			ok: true;
			repoRoot: string;
			canonicalWtPath: string;
			wt: WorktreeInfo;
			mainWt: WorktreeInfo | undefined;
			store: WorktreeStore;
	  }
	| { ok: false; code: "invalid_path" | "not_a_repo" | "not_found" | "is_main_worktree" | "git_error"; error: string }
> {
	const canonicalWtPath = canonicalCwd(opts.worktreePath);
	if (canonicalWtPath === "") {
		return { ok: false, code: "invalid_path", error: "worktreePath 参数无效或为空" };
	}
	const store = opts.store ?? defaultWorktreeStore();
	let repoRoot = await resolveMainRepoRoot(opts.repoPath ?? canonicalWtPath);
	if (!repoRoot) {
		const stored = store.getRecord(canonicalWtPath);
		if (stored?.repoRoot) {
			repoRoot = await resolveMainRepoRoot(stored.repoRoot);
		}
	}
	if (!repoRoot) {
		return { ok: false, code: "not_a_repo", error: `无法定位对应的 Git 主仓库：${canonicalWtPath}` };
	}

	const listed = await listWorktrees(repoRoot, { store });
	if (!listed.isRepo || !listed.repoRoot) {
		return { ok: false, code: "not_a_repo", error: listed.error ?? "当前目录不是 Git 仓库" };
	}
	if (listed.error) {
		return { ok: false, code: "git_error", error: listed.error };
	}

	const mainWt = listed.worktrees.find((item) => item.isMain && !item.bare);
	const wt = listed.worktrees.find((item) => canonicalCwd(item.path) === canonicalWtPath);
	if (!wt) {
		return { ok: false, code: "not_found", error: `未找到已注册的 worktree：${canonicalWtPath}` };
	}
	if (wt.isMain || wt.bare) {
		return { ok: false, code: "is_main_worktree", error: "禁止对主仓库或裸仓库执行此操作" };
	}

	return {
		ok: true,
		repoRoot: listed.repoRoot,
		canonicalWtPath,
		wt,
		mainWt,
		store,
	};
}

async function computePreviewUnlocked(params: {
	repoRoot: string;
	canonicalWtPath: string;
	wt: WorktreeInfo;
	mainWt: WorktreeInfo | undefined;
	targetBranch?: string;
}): Promise<WorktreeMergePreviewSuccess> {
	const { repoRoot, canonicalWtPath, wt, mainWt } = params;
	const targetBranch = await resolveTargetBranch(repoRoot, wt, mainWt, params.targetBranch);
	const [dirtyRes, mainDirtyRes, mainBranch] = await Promise.all([
		readStrictDirty(canonicalWtPath),
		readStrictDirty(repoRoot),
		readMainBranch(repoRoot, mainWt),
	]);
	const dirtyCount = dirtyRes.ok ? dirtyRes.dirtyCount : (wt.dirtyCount ?? 0);
	const dirtySample = dirtyRes.ok ? dirtyRes.dirtySample : [];
	const mainDirtyCount = mainDirtyRes.ok ? mainDirtyRes.dirtyCount : (mainWt?.dirtyCount ?? 0);
	const mainOnTarget = mainBranch === targetBranch;

	if (wt.detached || !wt.branch) {
		return {
			ok: true,
			repoRoot,
			worktreePath: canonicalWtPath,
			sourceBranch: null,
			targetBranch,
			aheadCount: 0,
			behindCount: 0,
			dirtyCount,
			dirtySample,
			mainBranch,
			mainDirtyCount,
			mainOnTarget,
			hasConflicts: false,
			conflictFiles: [],
			canAutoMerge: false,
			reason: "detached_head",
			reasonMessage: reasonMessageOf("detached_head", {
				conflictCount: 0,
				mainDirtyCount,
				mainBranch,
				targetBranch,
			}),
		};
	}

	const sourceBranch = wt.branch;
	const [{ aheadCount, behindCount }, conflictPreview] = await Promise.all([
		readAheadBehindBranches(repoRoot, targetBranch, sourceBranch),
		runConflictPreview(repoRoot, targetBranch, sourceBranch),
	]);

	const { hasConflicts, conflictFiles, fallbackNote } = conflictPreview;
	const canAutoMerge =
		!wt.detached &&
		!wt.locked &&
		!hasConflicts &&
		mainOnTarget &&
		mainDirtyCount === 0 &&
		(aheadCount > 0 || dirtyCount > 0);

	let reason: MergePreviewReason | undefined;
	if (!canAutoMerge) {
		if (wt.locked) reason = "worktree_locked";
		else if (hasConflicts) reason = "conflict";
		else if (!mainOnTarget) reason = "main_branch_mismatch";
		else if (mainDirtyCount > 0) reason = "main_dirty";
		else if (aheadCount === 0 && dirtyCount === 0) reason = "nothing_to_merge";
	}

	return {
		ok: true,
		repoRoot,
		worktreePath: canonicalWtPath,
		sourceBranch,
		targetBranch,
		aheadCount,
		behindCount,
		dirtyCount,
		dirtySample,
		mainBranch,
		mainDirtyCount,
		mainOnTarget,
		hasConflicts,
		conflictFiles,
		canAutoMerge,
		...(reason !== undefined
			? {
					reason,
					reasonMessage: reasonMessageOf(reason, {
						conflictCount: conflictFiles.length,
						mainDirtyCount,
						mainBranch,
						targetBranch,
					}),
				}
			: {}),
		...(fallbackNote !== undefined ? { fallbackNote } : {}),
	};
}

/* --------------------------------- 导出核心 API --------------------------------- */

/**
 * 1. 零风险合并冲突预检（不修改任何工作区文件、暂存区或引用）。
 */
export async function previewWorktreeMerge(opts: WorktreeMergePreviewOptions): Promise<WorktreeMergePreviewResult> {
	const resolved = await resolveRepoAndWorktree(opts);
	if (!resolved.ok) return resolved;

	return computePreviewUnlocked({
		repoRoot: resolved.repoRoot,
		canonicalWtPath: resolved.canonicalWtPath,
		wt: resolved.wt,
		mainWt: resolved.mainWt,
		...(opts.targetBranch !== undefined ? { targetBranch: opts.targetBranch } : {}),
	});
}

/**
 * 2. 安全合并 worktree 分支回目标分支，并可选自动提交与清理 worktree。
 */
export async function mergeWorktreeIntoTarget(opts: MergeWorktreeOptions): Promise<MergeWorktreeResult> {
	const canonicalWtPath = canonicalCwd(opts.worktreePath);
	if (canonicalWtPath === "") {
		return { ok: false, code: "invalid_path", error: "worktreePath 参数无效或为空" };
	}
	const store = opts.store ?? defaultWorktreeStore();
	let repoRoot = await resolveMainRepoRoot(opts.repoPath ?? canonicalWtPath);
	if (!repoRoot) {
		const stored = store.getRecord(canonicalWtPath);
		if (stored?.repoRoot) {
			repoRoot = await resolveMainRepoRoot(stored.repoRoot);
		}
	}
	if (!repoRoot) {
		return { ok: false, code: "not_a_repo", error: `无法定位对应的 Git 主仓库：${canonicalWtPath}` };
	}

	const mergePhase = await withRepoLock(repoRoot, () =>
		withWorktreeLock(canonicalWtPath, async () => {
			const listed = await listWorktrees(repoRoot, { store });
			if (!listed.isRepo || !listed.repoRoot) {
				return { ok: false as const, code: "not_a_repo" as const, error: listed.error ?? "当前目录不是 Git 仓库" };
			}
			if (listed.error) {
				return { ok: false as const, code: "git_error" as const, error: listed.error };
			}

			const mainWt = listed.worktrees.find((item) => item.isMain && !item.bare);
			const wt = listed.worktrees.find((item) => canonicalCwd(item.path) === canonicalWtPath);
			if (!wt) {
				return { ok: false as const, code: "not_found" as const, error: `未找到已注册的 worktree：${canonicalWtPath}` };
			}
			if (wt.isMain || wt.bare) {
				return { ok: false as const, code: "is_main_worktree" as const, error: "禁止合并主仓库或裸仓库" };
			}
			if (wt.locked) {
				return {
					ok: false as const,
					code: "worktree_locked" as const,
					error: wt.lockReason
						? `worktree 已锁定（${wt.lockReason}），请先解锁再合并`
						: "worktree 已锁定，请先解锁再合并",
				};
			}
			if (wt.detached || !wt.branch) {
				return {
					ok: false as const,
					code: "detached_head" as const,
					error: "当前 worktree 处于游离 HEAD 状态，无法自动合并",
				};
			}

			const sourceBranch = wt.branch;
			const targetBranch = await resolveTargetBranch(repoRoot, wt, mainWt, opts.targetBranch);
			if (sourceBranch === targetBranch) {
				return {
					ok: false as const,
					code: "git_error" as const,
					error: `源分支与目标分支相同（${sourceBranch}），无需合并`,
				};
			}

			const dirtyRes = await readStrictDirty(canonicalWtPath);
			if (!dirtyRes.ok) {
				return { ok: false as const, code: "git_error" as const, error: dirtyRes.error };
			}

			let autoCommitted = false;
			if (dirtyRes.dirtyCount > 0) {
				if (opts.autoCommit !== true) {
					return {
						ok: false as const,
						code: "worktree_dirty" as const,
						error: `worktree 存在 ${dirtyRes.dirtyCount} 处未提交改动，请先提交或启用自动提交`,
						dirtyCount: dirtyRes.dirtyCount,
						dirtySample: dirtyRes.dirtySample,
					};
				}

				const addRes = await runWorktreeGit({
					cwd: canonicalWtPath,
					args: ["add", "-A"],
					timeoutMs: HEAVY_GIT_TIMEOUT_MS,
				});
				if (!addRes.ok) {
					return {
						ok: false as const,
						code: "auto_commit_failed" as const,
						error: firstGitErrorLine(addRes.stderr) || "自动暂存 worktree 改动失败",
					};
				}

				const stagedCheck = await runWorktreeGit({
					cwd: canonicalWtPath,
					args: ["diff", "--cached", "--quiet"],
					readOnly: true,
				});
				if (!stagedCheck.ok) {
					if (stagedCheck.code !== 1) {
						return {
							ok: false as const,
							code: "auto_commit_failed" as const,
							error: firstGitErrorLine(stagedCheck.stderr) || "校验暂存区改动失败",
						};
					}
					const commitMessage = opts.commitMessage?.trim() || DEFAULT_AUTO_COMMIT_MESSAGE;
					const commitRes = await runWorktreeGit({
						cwd: canonicalWtPath,
						args: ["commit", "-m", commitMessage],
						timeoutMs: HEAVY_GIT_TIMEOUT_MS,
					});
					if (!commitRes.ok) {
						return {
							ok: false as const,
							code: "auto_commit_failed" as const,
							error: firstGitErrorLine(commitRes.stderr) || "自动提交 worktree 改动失败（请检查 Git 用户信息配置）",
						};
					}
					autoCommitted = true;
				}
			}

			// 合并前重新运行零副作用冲突预检与主仓状态校验
			const [mainBranch, mainDirtyRes, conflictPreview, aheadBehind] = await Promise.all([
				readMainBranch(repoRoot, mainWt),
				readStrictDirty(repoRoot),
				runConflictPreview(repoRoot, targetBranch, sourceBranch),
				readAheadBehindBranches(repoRoot, targetBranch, sourceBranch),
			]);

			if (conflictPreview.hasConflicts) {
				return {
					ok: false as const,
					code: "merge_conflict" as const,
					error:
						conflictPreview.conflictFiles.length > 0
							? `检测到 ${conflictPreview.conflictFiles.length} 个文件存在合并冲突，已中止合并（主仓库未改动）`
							: "检测到合并冲突，已中止合并（主仓库未改动）",
					conflictFiles: conflictPreview.conflictFiles,
					sourceBranch,
					targetBranch,
				};
			}

			if (mainBranch !== targetBranch) {
				return {
					ok: false as const,
					code: "main_branch_mismatch" as const,
					error: `主仓库当前在「${mainBranch ?? "游离 HEAD"}」，与目标分支「${targetBranch}」不一致`,
					mainBranch,
					targetBranch,
				};
			}

			if (!mainDirtyRes.ok) {
				return { ok: false as const, code: "git_error" as const, error: mainDirtyRes.error };
			}
			if (mainDirtyRes.dirtyCount > 0) {
				return {
					ok: false as const,
					code: "main_dirty" as const,
					error: `主仓库存在 ${mainDirtyRes.dirtyCount} 处未提交改动，拒绝自动合并`,
					mainDirtyCount: mainDirtyRes.dirtyCount,
				};
			}

			if (aheadBehind.aheadCount > 0) {
				const mergeRes = await runWorktreeGit({
					cwd: repoRoot,
					args: ["merge", "--no-edit", sourceBranch],
					timeoutMs: HEAVY_GIT_TIMEOUT_MS,
				});
				if (!mergeRes.ok) {
					const diffU = await runWorktreeGit({
						cwd: repoRoot,
						args: ["diff", "--name-only", "--diff-filter=U"],
						readOnly: true,
					});
					const conflictFiles = diffU.ok
						? diffU.stdout
								.split("\n")
								.map((line) => line.trim())
								.filter((line) => line !== "")
						: [];
					await runWorktreeGit({
						cwd: repoRoot,
						args: ["merge", "--abort"],
						timeoutMs: 30_000,
					});
					return {
						ok: false as const,
						code: "merge_conflict" as const,
						error: firstGitErrorLine(mergeRes.stderr) || "合并时发生冲突，已自动回滚（git merge --abort）",
						conflictFiles,
						sourceBranch,
						targetBranch,
					};
				}
			}

			const headRes = await runWorktreeGit({
				cwd: repoRoot,
				args: ["rev-parse", "--short", "HEAD"],
				readOnly: true,
			});
			const mergeCommit = headRes.ok ? headRes.stdout.trim() : "";

			return {
				ok: true as const,
				sourceBranch,
				targetBranch,
				mergeCommit,
				autoCommitted,
			};
		}),
	);

	if (!mergePhase.ok) {
		return mergePhase;
	}

	const warnings: string[] = [];
	let removed = false;
	let removedPath: string | undefined;
	let branchDeleted = false;
	let deletedBranch: string | undefined;

	// 已释放 repo/worktree 锁，避免 removeWorktree 内部加锁造成非重入死锁
	if (opts.cleanup !== false) {
		const wantDeleteBranch = opts.deleteBranch ?? true;
		const removeRes = await removeWorktree({
			repoPath: repoRoot,
			worktreePath: canonicalWtPath,
			force: false,
			deleteBranch: wantDeleteBranch,
			...(opts.activeWorkspaces !== undefined ? { activeWorkspaces: opts.activeWorkspaces } : {}),
			store,
		});
		if (removeRes.ok) {
			removed = true;
			removedPath = removeRes.removedPath;
			branchDeleted = removeRes.branchDeleted;
			if (removeRes.branchDeleted) {
				deletedBranch = mergePhase.sourceBranch;
			} else if (wantDeleteBranch && removeRes.branchDeleteSkippedReason) {
				warnings.push(`合并已完成，但分支未删除：${removeRes.branchDeleteSkippedReason}`);
			}
			if (removeRes.preservedBranch) {
				warnings.push(`已保留游离提交引用：${removeRes.preservedBranch}`);
			}
		} else {
			warnings.push(`合并已完成，但清理 worktree 被跳过：${removeRes.message}`);
		}
	}

	return {
		ok: true,
		merged: true,
		repoRoot,
		sourceBranch: mergePhase.sourceBranch,
		targetBranch: mergePhase.targetBranch,
		mergeCommit: mergePhase.mergeCommit,
		autoCommitted: mergePhase.autoCommitted,
		removed,
		...(removedPath !== undefined ? { removedPath } : {}),
		branchDeleted,
		...(deletedBranch !== undefined ? { deletedBranch } : {}),
		warnings,
	};
}

/**
 * 3. 统一作用域的 fail-closed Worktree 清理器：
 *    - `scope === "bot"`（默认）：直接委托 `cleanupBotWorktrees`（100% 向后兼容 V1）；
 *    - `scope === "auto"`：仅扫描 `ownerType === "session"` 的托管 linked worktree；
 *    - `scope === "all"`：扫描 `ownerType === "bot" | "session"` 的托管 linked worktree。
 */
export async function cleanupManagedWorktrees(opts: CleanupManagedWorktreesOptions): Promise<CleanupWorktreesResult> {
	const scope: CleanupScope = opts.scope ?? "bot";
	if (scope === "bot") {
		return cleanupBotWorktrees({
			repoPath: opts.repoPath,
			...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
			...(opts.mergedGraceMs !== undefined ? { mergedGraceMs: opts.mergedGraceMs } : {}),
			...(opts.unmergedIdleMs !== undefined ? { unmergedIdleMs: opts.unmergedIdleMs } : {}),
			...(opts.activeWorkspaces !== undefined ? { activeWorkspaces: opts.activeWorkspaces } : {}),
			...(opts.now !== undefined ? { now: opts.now } : {}),
			...(opts.store !== undefined ? { store: opts.store } : {}),
		});
	}

	const allowedOwners = new Set<WorktreeOwnerType>(scope === "auto" ? ["session"] : ["bot", "session"]);
	const dryRun = opts.dryRun === true;
	const mergedGraceMs = opts.mergedGraceMs ?? DEFAULT_MERGED_GRACE_MS;
	const unmergedIdleMs = opts.unmergedIdleMs ?? DEFAULT_UNMERGED_IDLE_MS;
	const now = opts.now ?? Date.now();
	const store = opts.store ?? defaultWorktreeStore();

	const mainRepoRoot = await resolveMainRepoRoot(opts.repoPath);
	if (!mainRepoRoot) {
		return {
			ok: false,
			repoRoot: null,
			dryRun,
			candidates: [],
			removedCount: 0,
			keptCount: 0,
			error: `路径不在 Git 仓库内：${opts.repoPath}`,
		};
	}

	const listed = await listWorktrees(mainRepoRoot, { store });
	if (!listed.isRepo || !listed.repoRoot || listed.error) {
		return {
			ok: false,
			repoRoot: mainRepoRoot,
			dryRun,
			candidates: [],
			removedCount: 0,
			keptCount: 0,
			error: listed.error ?? `无法读取仓库 worktree 列表：${mainRepoRoot}`,
		};
	}

	const candidates: CleanupCandidate[] = [];
	let removedCount = 0;
	let keptCount = 0;

	for (const entry of listed.worktrees) {
		if (entry.isMain || entry.bare) continue;
		const record = store.getRecord(entry.path);
		if (!record || !allowedOwners.has(record.ownerType)) continue;

		const canonPath = canonicalCwd(entry.path) || entry.path;
		const baseRef = record.baseRef || entry.baseRef;
		const lastActive = record.lastActivityAt || record.createdAt;
		const idleMs = Number.isFinite(lastActive) ? Math.max(0, now - lastActive) : 0;

		const keep = (keptReason: CleanupKeptReason, merged: boolean | null, detail?: string) => {
			keptCount += 1;
			candidates.push({
				path: canonPath,
				branch: entry.branch,
				...(baseRef !== undefined ? { baseRef } : {}),
				idleMs,
				merged,
				action: "kept",
				keptReason,
				...(detail !== undefined ? { detail } : {}),
			});
		};

		if (isWorktreeMutationInFlight(canonPath)) {
			keep("mutation_in_flight", null);
			continue;
		}
		if (entry.locked) {
			keep("locked", null, entry.lockReason);
			continue;
		}
		if (hasActiveWorkspace(opts.activeWorkspaces, canonPath)) {
			keep("active_session", null);
			continue;
		}
		if (!Number.isFinite(lastActive)) {
			keep("unverified_status", null, "missing activity timestamp");
			continue;
		}

		// Fail-closed 脏工作区校验
		const dirtyCheck = await readStrictDirty(canonPath);
		if (!dirtyCheck.ok) {
			keep("unverified_status", null, dirtyCheck.error);
			continue;
		}
		if (dirtyCheck.dirtyCount > 0) {
			keep("dirty", null, `${dirtyCheck.dirtyCount} uncommitted changes`);
			continue;
		}

		// Fail-closed 合并状态校验
		const headOid = await resolveCommitOid(canonPath, "HEAD");
		const baseResolved =
			(baseRef ? await resolveBaseRefAndOid(mainRepoRoot, baseRef) : null) ??
			(await resolveBaseRefAndOid(mainRepoRoot));
		if (!headOid || !baseResolved) {
			keep("unverified_merge_status", null, "unable to resolve HEAD or base ref");
			continue;
		}

		const mergeCheck = await runWorktreeGit({
			cwd: mainRepoRoot,
			args: ["merge-base", "--is-ancestor", headOid, baseResolved.oid],
			readOnly: true,
		});
		if (!mergeCheck.ok && mergeCheck.code !== 1) {
			keep("unverified_merge_status", null, firstGitErrorLine(mergeCheck.stderr) || "merge-base check failed");
			continue;
		}
		const isMerged = mergeCheck.ok;

		if (isMerged) {
			if (idleMs < mergedGraceMs) {
				keep("within_merged_grace", true);
				continue;
			}
		} else if (idleMs < unmergedIdleMs) {
			keep("within_unmerged_idle", false);
			continue;
		}

		// 已合并 → 允许安全删除分支；未合并 → 强制保留分支引用
		const deleteBranch = isMerged;
		if (dryRun) {
			candidates.push({
				path: canonPath,
				branch: entry.branch,
				...(baseRef !== undefined ? { baseRef } : {}),
				idleMs,
				merged: isMerged,
				action: "remove",
				deleteBranch,
			});
			continue;
		}

		const removed = await removeWorktree({
			worktreePath: canonPath,
			repoPath: mainRepoRoot,
			force: false,
			deleteBranch,
			...(opts.activeWorkspaces !== undefined ? { activeWorkspaces: opts.activeWorkspaces } : {}),
			store,
		});

		if (removed.ok) {
			removedCount += 1;
			candidates.push({
				path: canonPath,
				branch: entry.branch,
				...(baseRef !== undefined ? { baseRef } : {}),
				idleMs,
				merged: isMerged,
				action: "removed",
				deleteBranch,
				branchDeleted: removed.branchDeleted,
				...(removed.preservedBranch !== undefined ? { preservedBranch: removed.preservedBranch } : {}),
			});
		} else {
			keep("remove_failed", isMerged, removed.message);
		}
	}

	return {
		ok: true,
		repoRoot: mainRepoRoot,
		dryRun,
		candidates,
		removedCount,
		keptCount,
	};
}
