/**
 * Orca-inspired Git Worktree 引擎（P0 + P1）。
 *
 * 设计要点：
 *   1. **安全执行**：全部走 `execFile("git", ["-C", cwd, ...args])`，不经 shell、强制禁交互、
 *      只读命令自动挂 `GIT_OPTIONAL_LOCKS=0`，遇到 `.lock': File exists` / `could not lock config file`
 *      做 `[50, 150, 400]` ms 短退避重试；
 *   2. **并发与变更守卫**：每仓库 / 每 worktree FIFO Promise 互斥锁（锁序恒为 repo → worktree），
 *      并跟踪进行中的写操作 `isWorktreeMutationInFlight(wtPath)` 直至子进程退出；
 *   3. **路径与命名边界**：严格禁止空路径、文件系统根、`$HOME`、主仓根或其祖先目录；
 *      创建时禁止逃出 `<baseDir>`；自动 slug 永不复用已退役名称；
 *   4. **无损删除与 fail-closed GC**：锁定 worktree 即使 `force: true` 也拒绝删除；
 *      detached HEAD 删除前保底记录 OID，孤立提交自动保存为 `detached-<slug>-<sha7>`；
 *      从不调用全局 `git worktree prune`；分支删除前做主干保护 + 合并检查 + CAS `update-ref`。
 */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { cp, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { checkWindowsPath, isPathInside } from "../util/paths.js";
import {
	defaultWorktreeStore,
	resolveDataDir,
	type WorktreeOwnerType,
	type WorktreeRecord,
	type WorktreeStore,
} from "./worktree-store.js";

/* --------------------------------- 常量与词表 --------------------------------- */

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const HEAVY_GIT_TIMEOUT_MS = 120_000;
const DEFAULT_GIT_MAX_BUFFER = 16 * 1024 * 1024;
const LOCK_RETRY_DELAYS_MS = [50, 150, 400] as const;
const LIST_ENRICH_CONCURRENCY = 4;

const WORKTREE_INCLUDE_MAX_BYTES = 256 * 1024;
const WORKTREE_INCLUDE_MAX_LINES = 200;
const WORKTREE_INCLUDE_COPY_BUDGET_BYTES = 512 * 1024 * 1024;

const DEFAULT_MERGED_GRACE_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_UNMERGED_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const ZERO_OID = "0000000000000000000000000000000000000000";
const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);

const SLUG_ADJECTIVES = [
	"amber",
	"brisk",
	"calm",
	"clear",
	"cobalt",
	"coral",
	"crisp",
	"dawn",
	"ember",
	"fresh",
	"gold",
	"jade",
	"keen",
	"lunar",
	"mint",
	"mist",
	"noble",
	"olive",
	"pearl",
	"pine",
	"quiet",
	"rapid",
	"sage",
	"swift",
] as const;

const SLUG_NOUNS = [
	"badger",
	"birch",
	"brook",
	"cedar",
	"cliff",
	"crane",
	"creek",
	"falcon",
	"fern",
	"finch",
	"fjord",
	"fox",
	"grove",
	"harbor",
	"hawk",
	"heron",
	"lynx",
	"maple",
	"otter",
	"peak",
	"reef",
	"ridge",
	"robin",
	"spruce",
] as const;

/* ---------------------------------- 公共类型 ---------------------------------- */

export type WorktreeGitOptions = {
	cwd: string;
	args: readonly string[];
	readOnly?: boolean;
	timeoutMs?: number;
	maxBuffer?: number;
	stdin?: string;
	retryOnLock?: boolean;
};

export type WorktreeGitResult = {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
};

export type WorktreeInfo = {
	path: string;
	head: string;
	branch: string | null;
	detached: boolean;
	bare: boolean;
	locked: boolean;
	lockReason?: string;
	prunable: boolean;
	prunableReason?: string;
	isMain: boolean;
	dirtyCount: number | null;
	ahead: number | null;
	behind: number | null;
	managed: boolean;
	instanceId?: string;
	ownerType?: WorktreeOwnerType;
	ownerBotId?: string;
	ownerConversationId?: string;
	baseRef?: string;
	preserveBranchOnDelete?: boolean;
	sparseDirs?: string[];
	createdAt?: number;
	lastActivityAt?: number;
};

export type WorktreeListResult = {
	isRepo: boolean;
	repoRoot: string | null;
	worktrees: WorktreeInfo[];
	error?: string;
};

export type CreateWorktreeOptions = {
	repoPath: string;
	branch?: string;
	slug?: string;
	baseRef?: string;
	existingBranch?: boolean;
	baseDir?: string;
	path?: string;
	sparseDirs?: string[];
	ownerType?: WorktreeOwnerType;
	ownerBotId?: string;
	ownerConversationId?: string;
	preserveBranchOnDelete?: boolean;
	store?: WorktreeStore;
	dataDir?: string;
};

export type CreateWorktreeErrorCode =
	| "not_a_repo"
	| "invalid_path"
	| "invalid_branch"
	| "invalid_base_ref"
	| "branch_already_checked_out"
	| "branch_already_exists"
	| "branch_not_found"
	| "path_already_exists"
	| "sparse_checkout_failed"
	| "git_error";

export type CreateWorktreeResult =
	| {
			ok: true;
			worktree: WorktreeInfo;
			record: WorktreeRecord;
			copiedIncludes: string[];
			skippedIncludes: string[];
	  }
	| {
			ok: false;
			code: CreateWorktreeErrorCode;
			message: string;
	  };

export type RemoveWorktreeOptions = {
	worktreePath: string;
	repoPath?: string;
	force?: boolean;
	deleteBranch?: boolean;
	activeWorkspaces?: ReadonlySet<string>;
	store?: WorktreeStore;
};

export type RemoveWorktreeErrorCode =
	| "not_a_repo"
	| "invalid_path"
	| "not_found"
	| "is_main_worktree"
	| "worktree_locked"
	| "worktree_active"
	| "worktree_dirty"
	| "has_nested_worktree"
	| "git_error";

export type RemoveWorktreeResult =
	| {
			ok: true;
			removedPath: string;
			branchDeleted: boolean;
			branchDeleteSkippedReason?: string;
			preservedBranch?: string;
	  }
	| {
			ok: false;
			code: RemoveWorktreeErrorCode;
			message: string;
			dirtyCount?: number;
			dirtySample?: string[];
			lockReason?: string;
	  };

export type LockWorktreeOptions = {
	worktreePath: string;
	repoPath?: string;
	locked: boolean;
	reason?: string;
};

export type LockWorktreeErrorCode = "not_a_repo" | "invalid_path" | "not_found" | "is_main_worktree" | "git_error";

export type LockWorktreeResult =
	| {
			ok: true;
			path: string;
			locked: boolean;
			lockReason?: string;
	  }
	| {
			ok: false;
			code: LockWorktreeErrorCode;
			message: string;
	  };

export type CleanupWorktreesOptions = {
	repoPath: string;
	dryRun?: boolean;
	mergedGraceMs?: number;
	unmergedIdleMs?: number;
	activeWorkspaces?: ReadonlySet<string>;
	now?: number;
	store?: WorktreeStore;
};

export type CleanupKeptReason =
	| "locked"
	| "dirty"
	| "active_session"
	| "mutation_in_flight"
	| "unverified_status"
	| "unverified_merge_status"
	| "within_merged_grace"
	| "within_unmerged_idle"
	| "remove_failed";

export type CleanupCandidate = {
	path: string;
	branch: string | null;
	baseRef?: string;
	idleMs: number;
	merged: boolean | null;
	action: "remove" | "removed" | "kept";
	deleteBranch?: boolean;
	branchDeleted?: boolean;
	preservedBranch?: string;
	keptReason?: CleanupKeptReason;
	detail?: string;
};

export type CleanupWorktreesResult = {
	ok: boolean;
	repoRoot: string | null;
	dryRun: boolean;
	candidates: CleanupCandidate[];
	removedCount: number;
	keptCount: number;
	error?: string;
};

/* ----------------------------- 安全 Git 执行器 ----------------------------- */

function isTransientLockError(stderr: string): boolean {
	return /\.lock['"]?:\s*File exists/i.test(stderr) || /could not lock config file/i.test(stderr);
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

function firstGitErrorLine(stderr: string): string {
	const lines = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const picked = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines[0] ?? "";
	return picked.length > 260 ? `${picked.slice(0, 260)}…` : picked;
}

function runWorktreeGitOnce(opts: WorktreeGitOptions): Promise<WorktreeGitResult> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxBuffer = opts.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		LC_ALL: "C",
		LANGUAGE: "en",
		...(opts.readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
	};

	return new Promise((done) => {
		const child = execFile(
			"git",
			["-C", opts.cwd, ...opts.args],
			{
				env,
				timeout: timeoutMs,
				maxBuffer,
				encoding: "utf8",
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
				const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
				if (!error) {
					done({ ok: true, code: 0, stdout: out, stderr: err, timedOut: false });
					return;
				}
				const errObj = error as NodeJS.ErrnoException & {
					code?: number | string;
					killed?: boolean;
					signal?: NodeJS.Signals | null;
				};
				const timedOut = Boolean(errObj.killed && errObj.signal === "SIGTERM");
				const numericCode = typeof errObj.code === "number" ? errObj.code : null;
				const finalStderr = err !== "" ? err : error.message;
				done({
					ok: false,
					code: numericCode,
					stdout: out,
					stderr: finalStderr,
					timedOut,
				});
			},
		);

		if (opts.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => {
				// 忽略子进程提前退出导致的 EPIPE
			});
			child.stdin.end(opts.stdin, "utf8");
		}
	});
}

/**
 * 安全的 Worktree Git 执行器：
 *   - 强制禁用交互提示与区域化；
 *   - `readOnly: true` 时附加 `GIT_OPTIONAL_LOCKS=0`；
 *   - 遇到短暂锁竞争（`.lock': File exists` / `could not lock config file`）按 `[50, 150, 400]` ms 重试。
 */
export async function runWorktreeGit(opts: WorktreeGitOptions): Promise<WorktreeGitResult> {
	const shouldRetry = opts.retryOnLock !== false;
	let attempt = 0;
	while (true) {
		const result = await runWorktreeGitOnce(opts);
		if (result.ok || result.timedOut || !shouldRetry) return result;
		if (attempt >= LOCK_RETRY_DELAYS_MS.length || !isTransientLockError(result.stderr)) {
			return result;
		}
		await sleep(LOCK_RETRY_DELAYS_MS[attempt] ?? 400);
		attempt += 1;
	}
}

/* ----------------------------- 并发锁与变更守卫 ----------------------------- */

function createKeyedMutex(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
	const tails = new Map<string, Promise<void>>();
	return async <T>(rawKey: string, fn: () => Promise<T>): Promise<T> => {
		const key = canonicalCwd(rawKey) || rawKey;
		const previous = tails.get(key) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolveLock) => {
			release = resolveLock;
		});
		const nextTail = previous.then(() => current);
		tails.set(key, nextTail);

		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (tails.get(key) === nextTail) {
				tails.delete(key);
			}
		}
	};
}

const repoMutex = createKeyedMutex();
const worktreeMutex = createKeyedMutex();
const inFlightMutations = new Map<string, number>();

/** 按仓库串行化（FIFO） */
export function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
	return repoMutex(repoRoot, fn);
}

/** 按 worktree 串行化（FIFO） */
export function withWorktreeLock<T>(wtPath: string, fn: () => Promise<T>): Promise<T> {
	return worktreeMutex(wtPath, fn);
}

/** 检查指定 worktree 当前是否有写操作正在执行 */
export function isWorktreeMutationInFlight(wtPath: string): boolean {
	const key = canonicalCwd(wtPath);
	if (key === "") return false;
	return (inFlightMutations.get(key) ?? 0) > 0;
}

async function trackWorktreeMutation<T>(wtPath: string, fn: () => Promise<T>): Promise<T> {
	const key = canonicalCwd(wtPath) || wtPath;
	inFlightMutations.set(key, (inFlightMutations.get(key) ?? 0) + 1);
	try {
		return await fn();
	} finally {
		const remaining = (inFlightMutations.get(key) ?? 1) - 1;
		if (remaining <= 0) inFlightMutations.delete(key);
		else inFlightMutations.set(key, remaining);
	}
}

/* ----------------------------- 路径与命名安全 ----------------------------- */

/** 解析默认 worktree 根目录：`baseDir` > `POP_AGENT_WORKTREE_DIR` > `<dataDir>/worktrees` */
export function resolveWorktreeBaseDir(opts?: { baseDir?: string; dataDir?: string }): string {
	const explicit = opts?.baseDir?.trim();
	if (explicit) return canonicalCwd(resolve(explicit));
	const fromEnv = process.env.POP_AGENT_WORKTREE_DIR?.trim();
	if (fromEnv) return canonicalCwd(resolve(fromEnv));
	return canonicalCwd(join(resolveDataDir(opts?.dataDir), "worktrees"));
}

/**
 * 清洗 worktree 目录 slug：
 *   - 仅保留 `[a-z0-9._-]`，空格/斜杠及非法字符折叠为 `-`；
 *   - 屏蔽 `..`、尾部 `.lock`、首尾点号与短横线；
 *   - 结果为空时返回 `""`。
 */
export function sanitizeWorktreeSlug(input: string): string {
	let slug = input.trim().toLowerCase();
	if (slug === "") return "";
	slug = slug
		.replace(/[\\/\s]+/g, "-")
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/\.{2,}/g, "-")
		.replace(/-{2,}/g, "-");

	let prev = "";
	while (slug !== prev) {
		prev = slug;
		slug = slug.replace(/\.lock$/i, "").replace(/^[.-]+|[.-]+$/g, "");
	}

	if (slug.length > 64) {
		slug = slug.slice(0, 64).replace(/[.-]+$/g, "");
		while (slug.endsWith(".lock")) {
			slug = slug.slice(0, -5).replace(/[.-]+$/g, "");
		}
	}

	if (slug === "" || slug === "." || slug === "..") return "";
	return slug;
}

/**
 * 清洗 Git 分支名（兼容分级路径如 `feat/login-flow`）：
 *   - 剔除控制字符、空白、`~ ^ : ? * [ \ @{` 与 `..`；
 *   - 每段禁止以 `.` 开头/结尾或以 `.lock` 结尾；
 *   - 整体禁止以 `-` 开头、禁止 `@` / `HEAD` / 空串。
 */
export function sanitizeBranchName(input: string): string {
	const raw = input.trim();
	if (raw === "") return "";

	// 去掉 ASCII 控制字符与 DEL
	let cleaned = "";
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code >= 32 && code !== 127) cleaned += raw[i];
	}

	cleaned = cleaned
		.replace(/\\/g, "/")
		.replace(/@\{/g, "-")
		.replace(/[\s~^:?*[\]]+/g, "-")
		.replace(/\.{2,}/g, "-")
		.replace(/\/{2,}/g, "/")
		.replace(/^\/+|\/+$/g, "");

	const segments: string[] = [];
	for (const rawSeg of cleaned.split("/")) {
		let seg = rawSeg.replace(/-{2,}/g, "-");
		let prev = "";
		while (seg !== prev) {
			prev = seg;
			seg = seg.replace(/\.lock$/i, "").replace(/^\.+|\.+$/g, "");
		}
		seg = seg.replace(/^-+|-+$/g, "");
		if (seg !== "" && seg !== "." && seg !== "..") {
			segments.push(seg);
		}
	}

	let branch = segments.join("/");
	branch = branch.replace(/^-+/, "");
	if (branch === "" || branch === "@" || branch.toUpperCase() === "HEAD") return "";
	if (branch.length > 180) {
		branch = branch.slice(0, 180).replace(/[/.-]+$/g, "");
		while (branch.endsWith(".lock")) {
			branch = branch.slice(0, -5).replace(/[/.-]+$/g, "");
		}
	}
	return branch;
}

function randomFriendlySlug(): string {
	const bytes = randomBytes(2);
	const adj = SLUG_ADJECTIVES[(bytes[0] ?? 0) % SLUG_ADJECTIVES.length] ?? "swift";
	const noun = SLUG_NOUNS[(bytes[1] ?? 0) % SLUG_NOUNS.length] ?? "otter";
	return `${adj}-${noun}`;
}

/** 校验目标 worktree 路径是否安全（禁止空、`/`、`$HOME`、主仓根、主仓祖先，以及创建时越出 `baseDir`） */
export function validateWorktreePath(
	targetPath: string,
	opts: {
		repoRoot?: string;
		baseDir?: string;
		requireInsideBaseDir?: boolean;
	} = {},
): { ok: true; path: string } | { ok: false; reason: string } {
	if (targetPath.trim() === "") {
		return { ok: false, reason: "worktree 路径不能为空" };
	}
	if (targetPath.includes("\0")) {
		return { ok: false, reason: "worktree 路径包含非法空字节" };
	}
	const winProblem = checkWindowsPath(targetPath);
	if (winProblem !== null) {
		return { ok: false, reason: winProblem };
	}

	const normalized = canonicalCwd(targetPath);
	if (normalized === "") {
		return { ok: false, reason: "worktree 路径无法解析" };
	}

	const fsRoot = canonicalCwd(parse(normalized).root) || parse(normalized).root;
	if (normalized === fsRoot || normalized === sep || normalized === "/") {
		return { ok: false, reason: `禁止使用文件系统根目录作为 worktree：${normalized}` };
	}

	const home = canonicalCwd(homedir());
	if (home !== "" && normalized === home) {
		return { ok: false, reason: `禁止使用家目录作为 worktree：${normalized}` };
	}

	if (opts.repoRoot) {
		const canonicalRepo = canonicalCwd(opts.repoRoot);
		if (canonicalRepo !== "") {
			if (normalized === canonicalRepo) {
				return { ok: false, reason: `禁止对主仓库根目录执行此操作：${normalized}` };
			}
			// 若 repoRoot 在 targetPath 之下，说明 targetPath 是 repoRoot 的祖先目录
			if (isPathInside(normalized, canonicalRepo)) {
				return { ok: false, reason: `禁止使用主仓库的祖先目录作为 worktree：${normalized}` };
			}
		}
	}

	if (opts.requireInsideBaseDir) {
		const canonicalBase = opts.baseDir ? canonicalCwd(opts.baseDir) : "";
		if (canonicalBase === "") {
			return { ok: false, reason: "worktree 根目录无效" };
		}
		if (normalized === canonicalBase || !isPathInside(canonicalBase, normalized)) {
			return { ok: false, reason: `worktree 路径越界（必须位于 ${canonicalBase} 之内）：${normalized}` };
		}
	}

	return { ok: true, path: normalized };
}

/* ----------------------------- 内部 Git 解析辅助 ----------------------------- */

type RawWorktreeEntry = {
	path: string;
	head: string;
	branch: string | null;
	detached: boolean;
	bare: boolean;
	locked: boolean;
	lockReason?: string;
	prunable: boolean;
	prunableReason?: string;
	isMain: boolean;
};

function parsePorcelainTokens(tokens: readonly string[]): RawWorktreeEntry[] {
	const entries: RawWorktreeEntry[] = [];
	let current: RawWorktreeEntry | null = null;

	const flush = () => {
		if (!current || current.path === "") return;
		entries.push({
			...current,
			isMain: entries.length === 0,
		});
		current = null;
	};

	for (const rawLine of tokens) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			flush();
			const rawPath = line.slice("worktree ".length);
			current = {
				path: canonicalCwd(rawPath) || rawPath,
				head: "",
				branch: null,
				detached: false,
				bare: false,
				locked: false,
				prunable: false,
				isMain: false,
			};
			continue;
		}
		if (!current) continue;
		if (line.startsWith("HEAD ")) {
			current.head = line.slice("HEAD ".length).trim();
		} else if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		} else if (line === "detached") {
			current.detached = true;
			current.branch = null;
		} else if (line === "bare") {
			current.bare = true;
		} else if (line === "locked") {
			current.locked = true;
		} else if (line.startsWith("locked ")) {
			current.locked = true;
			const reason = line.slice("locked ".length).trim();
			if (reason !== "") current.lockReason = reason;
		} else if (line === "prunable") {
			current.prunable = true;
		} else if (line.startsWith("prunable ")) {
			current.prunable = true;
			const reason = line.slice("prunable ".length).trim();
			if (reason !== "") current.prunableReason = reason;
		}
	}
	flush();
	return entries;
}

async function readRawWorktrees(
	repoRoot: string,
): Promise<{ ok: true; entries: RawWorktreeEntry[] } | { ok: false; error: string }> {
	const zResult = await runWorktreeGit({
		cwd: repoRoot,
		args: ["worktree", "list", "--porcelain", "-z"],
		readOnly: true,
	});
	if (zResult.ok) {
		return { ok: true, entries: parsePorcelainTokens(zResult.stdout.split("\0")) };
	}

	// 兼容旧版 git（不支持 `-z`）
	const plainResult = await runWorktreeGit({
		cwd: repoRoot,
		args: ["worktree", "list", "--porcelain"],
		readOnly: true,
	});
	if (!plainResult.ok) {
		return { ok: false, error: firstGitErrorLine(plainResult.stderr) || "读取 worktree 列表失败" };
	}
	return { ok: true, entries: parsePorcelainTokens(plainResult.stdout.split("\n")) };
}

async function readBranchBaseConfigMap(repoRoot: string): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["config", "--local", "--get-regexp", "^branch\\..*\\.base$"],
		readOnly: true,
	});
	if (!res.ok) return map;
	for (const line of res.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const spaceIdx = trimmed.indexOf(" ");
		if (spaceIdx <= 0) continue;
		const key = trimmed.slice(0, spaceIdx);
		const value = trimmed.slice(spaceIdx + 1).trim();
		if (key.startsWith("branch.") && key.endsWith(".base") && value !== "") {
			const branch = key.slice("branch.".length, -".base".length);
			if (branch !== "") map.set(branch, value);
		}
	}
	return map;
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

async function resolveOriginDefaultBranch(repoRoot: string): Promise<string | null> {
	const res = await runWorktreeGit({
		cwd: repoRoot,
		args: ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
		readOnly: true,
	});
	if (!res.ok) return null;
	const ref = res.stdout.trim();
	if (ref.startsWith("refs/remotes/")) {
		return ref.slice("refs/remotes/".length);
	}
	return ref || null;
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
	if (explicitBaseRef !== undefined && explicitBaseRef.trim() !== "") {
		const ref = explicitBaseRef.trim();
		const oid = await resolveCommitOid(repoRoot, ref);
		return oid ? { baseRef: ref, oid } : null;
	}

	const candidates: string[] = [];
	const originHead = await resolveOriginDefaultBranch(repoRoot);
	if (originHead) candidates.push(originHead);
	candidates.push("origin/main", "origin/master", "main", "master", "HEAD");

	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		const oid = await resolveCommitOid(repoRoot, candidate);
		if (oid) return { baseRef: candidate, oid };
	}
	return null;
}

async function resolveProtectedBranchNames(
	repoRoot: string,
	entries: readonly RawWorktreeEntry[],
): Promise<Set<string>> {
	const protectedSet = new Set<string>(PROTECTED_BRANCH_NAMES);
	const originHead = await resolveOriginDefaultBranch(repoRoot);
	if (originHead) {
		const short = originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead;
		if (short !== "") protectedSet.add(short);
	}
	const mainEntry = entries.find((item) => item.isMain && !item.bare);
	if (mainEntry?.branch) {
		protectedSet.add(mainEntry.branch);
	}
	return protectedSet;
}

async function readDirtyCount(wtPath: string): Promise<number | null> {
	if (!existsSync(wtPath)) return null;
	const res = await runWorktreeGit({
		cwd: wtPath,
		args: ["-c", "core.quotepath=false", "status", "--porcelain", "-z", "--untracked-files=normal"],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (!res.ok) return null;
	const tokens = res.stdout.split("\0");
	let count = 0;
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token || token.length < 3) continue;
		count += 1;
		const code = token.slice(0, 2);
		if (code.includes("R") || code.includes("C")) {
			i += 1;
		}
	}
	return count;
}

async function readStrictDirtyPreflight(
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

async function readAheadBehind(wtPath: string, baseRef: string): Promise<{ ahead: number; behind: number } | null> {
	if (!existsSync(wtPath) || baseRef.trim() === "" || baseRef.trim().startsWith("-")) return null;
	const res = await runWorktreeGit({
		cwd: wtPath,
		args: ["rev-list", "--left-right", "--count", `${baseRef.trim()}...HEAD`],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (!res.ok) return null;
	const match = /^(\d+)\s+(\d+)$/.exec(res.stdout.trim());
	if (!match) return null;
	// `<baseRef>...HEAD` 中左测是 baseRef 独有（HEAD 落后），右侧是 HEAD 独有（HEAD 领先）
	return {
		behind: Number.parseInt(match[1] ?? "0", 10),
		ahead: Number.parseInt(match[2] ?? "0", 10),
	};
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = Array.from<R>({ length: items.length });
	let cursor = 0;
	const runnerCount = Math.max(1, Math.min(concurrency, items.length));
	const runners = Array.from({ length: runnerCount }, async () => {
		while (true) {
			const idx = cursor;
			cursor += 1;
			if (idx >= items.length) break;
			results[idx] = await worker(items[idx] as T, idx);
		}
	});
	await Promise.all(runners);
	return results;
}

function hasActiveWorkspace(activeWorkspaces: ReadonlySet<string> | undefined, canonicalPath: string): boolean {
	if (!activeWorkspaces || activeWorkspaces.size === 0) return false;
	if (activeWorkspaces.has(canonicalPath)) return true;
	for (const candidate of activeWorkspaces) {
		if (canonicalCwd(candidate) === canonicalPath) return true;
	}
	return false;
}

function buildWorktreeInfo(
	raw: RawWorktreeEntry,
	record: WorktreeRecord | null,
	enrichment: {
		dirtyCount: number | null;
		ahead: number | null;
		behind: number | null;
		baseRef?: string;
	},
): WorktreeInfo {
	const effectiveBaseRef = record?.baseRef ?? enrichment.baseRef;
	return {
		path: raw.path,
		head: raw.head,
		branch: raw.branch,
		detached: raw.detached,
		bare: raw.bare,
		locked: raw.locked,
		...(raw.lockReason !== undefined ? { lockReason: raw.lockReason } : {}),
		prunable: raw.prunable,
		...(raw.prunableReason !== undefined ? { prunableReason: raw.prunableReason } : {}),
		isMain: raw.isMain,
		dirtyCount: enrichment.dirtyCount,
		ahead: enrichment.ahead,
		behind: enrichment.behind,
		managed: record !== null,
		...(record !== null
			? {
					instanceId: record.instanceId,
					ownerType: record.ownerType,
					...(record.ownerBotId !== undefined ? { ownerBotId: record.ownerBotId } : {}),
					...(record.ownerConversationId !== undefined ? { ownerConversationId: record.ownerConversationId } : {}),
					...(record.preserveBranchOnDelete !== undefined
						? { preserveBranchOnDelete: record.preserveBranchOnDelete }
						: {}),
					...(record.sparseDirs !== undefined ? { sparseDirs: [...record.sparseDirs] } : {}),
					createdAt: record.createdAt,
					lastActivityAt: record.lastActivityAt,
				}
			: {}),
		...(effectiveBaseRef !== undefined ? { baseRef: effectiveBaseRef } : {}),
	};
}

/* ----------------------------- .worktreeinclude ----------------------------- */

function isSafeRelativeIncludeEntry(rawLine: string): string | null {
	const trimmed = rawLine.trim();
	if (trimmed === "" || trimmed.startsWith("#")) return null;
	if (trimmed.includes("\0")) return null;
	// 拒绝绝对路径、Windows 盘符、通配符
	if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed) || isAbsolute(trimmed)) {
		return null;
	}
	if (/[*?[\]{}]/.test(trimmed)) return null;

	const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
	if (normalized === "" || normalized === ".") return null;
	const segments = normalized.split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === ".." || seg === ".git") {
			return null;
		}
	}
	return segments.join("/");
}

async function measureEntrySizeWithBudget(targetPath: string, remainingBudget: number): Promise<number | null> {
	let total = 0;
	const walk = async (current: string): Promise<boolean> => {
		const info = await lstat(current);
		if (info.isSymbolicLink() || info.isFile()) {
			total += info.size;
			return total <= remainingBudget;
		}
		if (info.isDirectory()) {
			const children = await readdir(current);
			for (const name of children) {
				const ok = await walk(join(current, name));
				if (!ok) return false;
			}
		}
		return total <= remainingBudget;
	};

	const withinBudget = await walk(targetPath);
	return withinBudget ? total : null;
}

async function copyIncludeEntry(src: string, dst: string): Promise<void> {
	mkdirSync(dirname(dst), { recursive: true });
	if (process.platform === "darwin" && !existsSync(dst)) {
		const cloneOk = await new Promise<boolean>((done) => {
			execFile("cp", ["-c", "-R", src, dst], { timeout: 60_000 }, (error) => {
				done(!error);
			});
		});
		if (cloneOk) return;
	}
	await cp(src, dst, { recursive: true, force: true, errorOnExist: false });
}

async function materializeWorktreeIncludes(
	repoRoot: string,
	worktreePath: string,
): Promise<{ copied: string[]; skipped: string[] }> {
	const copied: string[] = [];
	const skipped: string[] = [];
	const includeFile = join(repoRoot, ".worktreeinclude");
	if (!existsSync(includeFile)) return { copied, skipped };

	let content: string;
	try {
		const info = await lstat(includeFile);
		if (!info.isFile() || info.size > WORKTREE_INCLUDE_MAX_BYTES) {
			skipped.push(".worktreeinclude (exceeds 256KB limit)");
			return { copied, skipped };
		}
		content = await readFile(includeFile, "utf8");
	} catch {
		return { copied, skipped };
	}

	const rawLines = content.split(/\r?\n/);
	if (rawLines.length > WORKTREE_INCLUDE_MAX_LINES) {
		skipped.push(".worktreeinclude (exceeds 200 lines limit)");
		return { copied, skipped };
	}

	const validEntries: string[] = [];
	const seen = new Set<string>();
	for (const line of rawLines) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const safe = isSafeRelativeIncludeEntry(trimmed);
		if (!safe) {
			skipped.push(`${trimmed} (unsafe path)`);
			continue;
		}
		if (!seen.has(safe)) {
			seen.add(safe);
			validEntries.push(safe);
		}
	}
	if (validEntries.length === 0) return { copied, skipped };

	// 只复制被 git 忽略的本地文件/目录（绝不覆盖受版本控制的文件）
	const checkIgnore = await runWorktreeGit({
		cwd: repoRoot,
		args: ["check-ignore", "-z", "--stdin"],
		stdin: `${validEntries.join("\0")}\0`,
		readOnly: true,
		timeoutMs: 15_000,
	});
	// git check-ignore 退出码 0 = 有命中，1 = 无命中；其余退出码视为校验失败
	if (!checkIgnore.ok && checkIgnore.code !== 1) {
		for (const entry of validEntries) skipped.push(`${entry} (check-ignore failed)`);
		return { copied, skipped };
	}

	const ignoredSet = new Set(
		checkIgnore.stdout
			.split("\0")
			.map((item) => item.replace(/\\/g, "/").replace(/\/+$/, ""))
			.filter((item) => item !== ""),
	);

	let remainingBudget = WORKTREE_INCLUDE_COPY_BUDGET_BYTES;
	const realRepoRoot = canonicalCwd(repoRoot);

	for (const entry of validEntries) {
		if (!ignoredSet.has(entry)) {
			skipped.push(`${entry} (not gitignored)`);
			continue;
		}
		const srcPath = join(repoRoot, entry);
		if (!existsSync(srcPath)) {
			skipped.push(`${entry} (missing)`);
			continue;
		}
		// 防止软链接逃逸主仓
		try {
			const realSrc = canonicalCwd(await realpath(srcPath));
			if (!isPathInside(realRepoRoot, realSrc)) {
				skipped.push(`${entry} (escapes repo)`);
				continue;
			}
		} catch {
			skipped.push(`${entry} (unreadable)`);
			continue;
		}

		try {
			const entryBytes = await measureEntrySizeWithBudget(srcPath, remainingBudget);
			if (entryBytes === null) {
				skipped.push(`${entry} (exceeds 512MiB budget)`);
				continue;
			}
			const dstPath = join(worktreePath, entry);
			if (!isPathInside(worktreePath, dstPath)) {
				skipped.push(`${entry} (unsafe destination)`);
				continue;
			}
			if (existsSync(dstPath)) {
				skipped.push(`${entry} (destination exists)`);
				continue;
			}
			await copyIncludeEntry(srcPath, dstPath);
			remainingBudget = Math.max(0, remainingBudget - entryBytes);
			copied.push(entry);
		} catch {
			skipped.push(`${entry} (copy failed)`);
		}
	}

	return { copied, skipped };
}

/* ------------------------------ 导出核心 API ------------------------------ */

/**
 * 1. 解析主仓库规范根路径：
 *    无论传入主仓目录、主仓子目录、linked worktree 目录或其子目录/文件，
 *    均返回规范化的主仓库根目录；非 Git 仓库返回 `null`。
 */
export async function resolveMainRepoRoot(anyPath: string): Promise<string | null> {
	const trimmed = anyPath.trim();
	if (trimmed === "") return null;

	let dir = resolve(trimmed);
	try {
		const info = statSync(dir);
		if (!info.isDirectory()) dir = dirname(dir);
	} catch {
		return null;
	}

	const revParse = await runWorktreeGit({
		cwd: dir,
		args: ["rev-parse", "--git-common-dir", "--is-bare-repository"],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (!revParse.ok) return null;

	const lines = revParse.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const rawCommonDir = lines[0];
	const isBare = lines[1] === "true";
	if (!rawCommonDir) return null;

	const commonDir = canonicalCwd(isAbsolute(rawCommonDir) ? rawCommonDir : resolve(dir, rawCommonDir));
	if (commonDir === "") return null;
	if (isBare) return commonDir;

	if (basename(commonDir) === ".git") {
		return canonicalCwd(dirname(commonDir)) || dirname(commonDir);
	}

	// 兼容 separate-git-dir 等特殊布局：查 worktree 列表第一项或 --show-toplevel
	const listed = await readRawWorktrees(dir);
	if (listed.ok && listed.entries.length > 0) {
		const first = listed.entries.find((item) => !item.bare) ?? listed.entries[0];
		if (first?.path) return canonicalCwd(first.path) || first.path;
	}

	const top = await runWorktreeGit({
		cwd: dir,
		args: ["rev-parse", "--show-toplevel"],
		readOnly: true,
		timeoutMs: 10_000,
	});
	if (top.ok && top.stdout.trim() !== "") {
		return canonicalCwd(top.stdout.trim()) || top.stdout.trim();
	}
	return null;
}

/**
 * 2. 列出仓库下所有 Git worktree，并并发补齐脏文件计数、相对 baseRef 的 ahead/behind
 *    以及 `WorktreeStore` 元数据。
 */
export async function listWorktrees(root: string, opts?: { store?: WorktreeStore }): Promise<WorktreeListResult> {
	const repoRoot = await resolveMainRepoRoot(root);
	if (!repoRoot) {
		return { isRepo: false, repoRoot: null, worktrees: [] };
	}

	const raw = await readRawWorktrees(repoRoot);
	if (!raw.ok) {
		return { isRepo: true, repoRoot, worktrees: [], error: raw.error };
	}

	const store = opts?.store ?? defaultWorktreeStore();
	const branchBaseMap = await readBranchBaseConfigMap(repoRoot);

	const worktrees = await mapWithConcurrency(raw.entries, LIST_ENRICH_CONCURRENCY, async (entry) => {
		const record = store.getRecord(entry.path);
		const configuredBase = entry.branch ? branchBaseMap.get(entry.branch) : undefined;
		const effectiveBase = record?.baseRef ?? configuredBase;

		if (entry.bare || entry.prunable || !existsSync(entry.path)) {
			return buildWorktreeInfo(entry, record, {
				dirtyCount: null,
				ahead: null,
				behind: null,
				...(effectiveBase !== undefined ? { baseRef: effectiveBase } : {}),
			});
		}

		const [dirtyCount, divergence] = await Promise.all([
			readDirtyCount(entry.path),
			effectiveBase ? readAheadBehind(entry.path, effectiveBase) : Promise.resolve(null),
		]);

		return buildWorktreeInfo(entry, record, {
			dirtyCount,
			ahead: divergence?.ahead ?? null,
			behind: divergence?.behind ?? null,
			...(effectiveBase !== undefined ? { baseRef: effectiveBase } : {}),
		});
	});

	return {
		isRepo: true,
		repoRoot,
		worktrees,
	};
}

function validateSparseDirs(
	sparseDirs: readonly string[] | undefined,
): { ok: true; dirs: string[] } | { ok: false; message: string } {
	if (!sparseDirs || sparseDirs.length === 0) return { ok: true, dirs: [] };
	const cleaned: string[] = [];
	const seen = new Set<string>();
	for (const rawDir of sparseDirs) {
		const safe = isSafeRelativeIncludeEntry(rawDir);
		if (!safe) {
			return { ok: false, message: `非法的 sparse-checkout 目录：${rawDir}` };
		}
		if (!seen.has(safe)) {
			seen.add(safe);
			cleaned.push(safe);
		}
	}
	return { ok: true, dirs: cleaned };
}

function allocateUniqueSlug(params: {
	preferredSlug?: string;
	repoRoot: string;
	repoBucketDir: string;
	store: WorktreeStore;
	existingWorktreePaths: ReadonlySet<string>;
	reservedBranches?: ReadonlySet<string>;
}): string | null {
	const isAvailable = (candidate: string): boolean => {
		if (candidate === "") return false;
		if (params.store.isNameRetired(params.repoRoot, candidate)) return false;
		if (params.reservedBranches?.has(candidate)) return false;
		const candidatePath = canonicalCwd(join(params.repoBucketDir, candidate));
		if (params.existingWorktreePaths.has(candidatePath)) return false;
		if (existsSync(candidatePath)) return false;
		return true;
	};

	const tryWithNumericSuffix = (base: string): string | null => {
		if (isAvailable(base)) return base;
		for (let n = 2; n <= 100; n += 1) {
			const candidate = `${base}-${n}`;
			if (isAvailable(candidate)) return candidate;
		}
		return null;
	};

	if (params.preferredSlug !== undefined) {
		const base = sanitizeWorktreeSlug(params.preferredSlug);
		if (base === "") return null;
		return tryWithNumericSuffix(base);
	}

	// 自动生成简洁友好的 slug，永久跳过已退役名称
	const tried = new Set<string>();
	for (let attempt = 0; attempt < 64; attempt += 1) {
		const base = randomFriendlySlug();
		if (tried.has(base)) continue;
		tried.add(base);
		if (isAvailable(base)) return base;
	}

	// 兜底：选一个随机词并尝试 `-2`..`-100`
	const fallbackBase = randomFriendlySlug();
	const numbered = tryWithNumericSuffix(fallbackBase);
	if (numbered) return numbered;

	for (let attempt = 0; attempt < 16; attempt += 1) {
		const candidate = `${fallbackBase}-${randomBytes(2).toString("hex")}`;
		if (isAvailable(candidate)) return candidate;
	}
	return null;
}

/**
 * 3. 创建新的 Git worktree：
 *    - 支持新建分支、检出已有分支、可选 cone sparse-checkout（失败自动回滚）；
 *    - 固定基线 commit OID（`<oid>^{commit}`），写入 `branch.<branch>.base` 与 `push.autoSetupRemote`；
 *    - 若存在 `.worktreeinclude`，按白名单 + gitignore + 512MiB 预算安全物化（macOS 优先 APFS `cp -c -R`）；
 *    - 持久化 `WorktreeRecord` 到 `WorktreeStore`。
 */
export async function createWorktree(opts: CreateWorktreeOptions): Promise<CreateWorktreeResult> {
	const mainRepoRoot = await resolveMainRepoRoot(opts.repoPath);
	if (!mainRepoRoot) {
		return { ok: false, code: "not_a_repo", message: `路径不在 Git 仓库内：${opts.repoPath}` };
	}

	const sparseCheck = validateSparseDirs(opts.sparseDirs);
	if (!sparseCheck.ok) {
		return { ok: false, code: "invalid_path", message: sparseCheck.message };
	}

	const store = opts.store ?? defaultWorktreeStore();
	const baseDir = resolveWorktreeBaseDir({ baseDir: opts.baseDir, dataDir: opts.dataDir });

	return withRepoLock(mainRepoRoot, async () => {
		const rawListed = await readRawWorktrees(mainRepoRoot);
		if (!rawListed.ok) {
			return { ok: false, code: "git_error", message: rawListed.error };
		}
		const existingPaths = new Set(rawListed.entries.map((item) => item.path));
		const checkedOutBranches = new Set(
			rawListed.entries.map((item) => item.branch).filter((b): b is string => b !== null),
		);
		const localBranches = await listLocalBranches(mainRepoRoot);

		const repoBucketName = sanitizeWorktreeSlug(basename(mainRepoRoot)) || "repo";
		const repoBucketDir = join(baseDir, repoBucketName);

		let branch = "";
		let effectiveBase = "";
		let baseOid: string | null = null;
		let slug = "";

		if (opts.existingBranch) {
			if (!opts.branch || opts.branch.trim() === "") {
				return { ok: false, code: "invalid_branch", message: "检出已有分支时必须提供 branch 参数" };
			}
			branch = sanitizeBranchName(opts.branch);
			if (branch === "") {
				return { ok: false, code: "invalid_branch", message: `非法分支名：${opts.branch}` };
			}
			if (!localBranches.has(branch)) {
				return { ok: false, code: "branch_not_found", message: `本地分支不存在：${branch}` };
			}
			if (checkedOutBranches.has(branch)) {
				return {
					ok: false,
					code: "branch_already_checked_out",
					message: `分支「${branch}」已在其他 worktree 中检出`,
				};
			}

			const resolvedBase = await resolveBaseRefAndOid(mainRepoRoot, opts.baseRef);
			if (opts.baseRef && !resolvedBase) {
				return { ok: false, code: "invalid_base_ref", message: `无效的基准引用：${opts.baseRef}` };
			}
			effectiveBase = resolvedBase?.baseRef ?? branch;

			const allocated = allocateUniqueSlug({
				preferredSlug: opts.slug ?? branch.replace(/\//g, "-"),
				repoRoot: mainRepoRoot,
				repoBucketDir,
				store,
				existingWorktreePaths: existingPaths,
			});
			if (!allocated) {
				return { ok: false, code: "path_already_exists", message: "无法分配可用的 worktree 目录名" };
			}
			slug = allocated;
		} else {
			const resolvedBase = await resolveBaseRefAndOid(mainRepoRoot, opts.baseRef);
			if (!resolvedBase) {
				return {
					ok: false,
					code: "invalid_base_ref",
					message: opts.baseRef
						? `无效的基准引用：${opts.baseRef}`
						: "无法解析仓库基线提交（请确认仓库至少有一次提交）",
				};
			}
			effectiveBase = resolvedBase.baseRef;
			baseOid = resolvedBase.oid;

			if (opts.branch !== undefined && opts.branch.trim() !== "") {
				branch = sanitizeBranchName(opts.branch);
				if (branch === "") {
					return { ok: false, code: "invalid_branch", message: `非法分支名：${opts.branch}` };
				}
				if (localBranches.has(branch)) {
					return { ok: false, code: "branch_already_exists", message: `分支已存在：${branch}` };
				}
				const allocated = allocateUniqueSlug({
					preferredSlug: opts.slug ?? branch.replace(/\//g, "-"),
					repoRoot: mainRepoRoot,
					repoBucketDir,
					store,
					existingWorktreePaths: existingPaths,
				});
				if (!allocated) {
					return { ok: false, code: "path_already_exists", message: "无法分配可用的 worktree 目录名" };
				}
				slug = allocated;
			} else {
				const allocated = allocateUniqueSlug({
					...(opts.slug !== undefined && opts.slug.trim() !== "" ? { preferredSlug: opts.slug } : {}),
					repoRoot: mainRepoRoot,
					repoBucketDir,
					store,
					existingWorktreePaths: existingPaths,
					reservedBranches: localBranches,
				});
				if (!allocated) {
					return { ok: false, code: "path_already_exists", message: "无法分配可用的 worktree 名称与分支" };
				}
				slug = allocated;
				branch = sanitizeBranchName(slug);
				if (branch === "") {
					return { ok: false, code: "invalid_branch", message: `无法生成合法分支名：${slug}` };
				}
			}
		}

		const desiredPath = opts.path ? resolve(opts.path) : join(repoBucketDir, slug);
		const pathCheck = validateWorktreePath(desiredPath, {
			repoRoot: mainRepoRoot,
			baseDir,
			requireInsideBaseDir: true,
		});
		if (!pathCheck.ok) {
			return { ok: false, code: "invalid_path", message: pathCheck.reason };
		}
		const targetPath = pathCheck.path;

		if (existingPaths.has(targetPath) || existsSync(targetPath)) {
			return { ok: false, code: "path_already_exists", message: `目标路径已存在：${targetPath}` };
		}

		mkdirSync(dirname(targetPath), { recursive: true });

		return withWorktreeLock(targetPath, () =>
			trackWorktreeMutation(targetPath, async () => {
				const sparseDirs = sparseCheck.dirs;
				const useSparse = sparseDirs.length > 0;

				const rollbackSparseFailure = async (): Promise<void> => {
					await runWorktreeGit({
						cwd: mainRepoRoot,
						args: ["worktree", "remove", "--force", "--", targetPath],
						timeoutMs: HEAVY_GIT_TIMEOUT_MS,
					});
					if (!opts.existingBranch) {
						await runWorktreeGit({
							cwd: mainRepoRoot,
							args: ["update-ref", "--no-deref", "-d", `refs/heads/${branch}`],
						});
					}
					if (existsSync(targetPath) && isPathInside(baseDir, targetPath)) {
						try {
							rmSync(targetPath, { recursive: true, force: true });
						} catch {
							// 清理失败不覆盖原始错误
						}
					}
				};

				if (useSparse) {
					const addArgs = opts.existingBranch
						? ["worktree", "add", "--no-checkout", "--", targetPath, branch]
						: ["worktree", "add", "--no-checkout", "--no-track", "-b", branch, "--", targetPath, `${baseOid}^{commit}`];
					const addRes = await runWorktreeGit({
						cwd: mainRepoRoot,
						args: addArgs,
						timeoutMs: HEAVY_GIT_TIMEOUT_MS,
					});
					if (!addRes.ok) {
						return {
							ok: false,
							code: "git_error",
							message: firstGitErrorLine(addRes.stderr) || "创建 worktree 失败",
						};
					}

					const initRes = await runWorktreeGit({
						cwd: targetPath,
						args: ["sparse-checkout", "init", "--cone"],
						timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
					});
					if (!initRes.ok) {
						await rollbackSparseFailure();
						return {
							ok: false,
							code: "sparse_checkout_failed",
							message: firstGitErrorLine(initRes.stderr) || "初始化 sparse-checkout 失败",
						};
					}

					const setRes = await runWorktreeGit({
						cwd: targetPath,
						args: ["sparse-checkout", "set", "--", ...sparseDirs],
						timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
					});
					if (!setRes.ok) {
						await rollbackSparseFailure();
						return {
							ok: false,
							code: "sparse_checkout_failed",
							message: firstGitErrorLine(setRes.stderr) || "设置 sparse-checkout 目录失败",
						};
					}

					const checkoutRes = await runWorktreeGit({
						cwd: targetPath,
						args: ["-c", "checkout.workers=4", "checkout", branch],
						timeoutMs: HEAVY_GIT_TIMEOUT_MS,
					});
					if (!checkoutRes.ok) {
						await rollbackSparseFailure();
						return {
							ok: false,
							code: "sparse_checkout_failed",
							message: firstGitErrorLine(checkoutRes.stderr) || "sparse-checkout 检出失败",
						};
					}
				} else {
					const addArgs = opts.existingBranch
						? ["-c", "checkout.workers=4", "worktree", "add", "--", targetPath, branch]
						: [
								"-c",
								"checkout.workers=4",
								"worktree",
								"add",
								"--no-track",
								"-b",
								branch,
								"--",
								targetPath,
								`${baseOid}^{commit}`,
							];
					const addRes = await runWorktreeGit({
						cwd: mainRepoRoot,
						args: addArgs,
						timeoutMs: HEAVY_GIT_TIMEOUT_MS,
					});
					if (!addRes.ok) {
						return {
							ok: false,
							code: "git_error",
							message: firstGitErrorLine(addRes.stderr) || "创建 worktree 失败",
						};
					}
				}

				// 写入分支基线配置与 push.autoSetupRemote（仅未设置时写入）
				await runWorktreeGit({
					cwd: mainRepoRoot,
					args: ["config", "--local", "--replace-all", `branch.${branch}.base`, effectiveBase],
				});
				const pushConfig = await runWorktreeGit({
					cwd: mainRepoRoot,
					args: ["config", "--local", "--get", "push.autoSetupRemote"],
					readOnly: true,
				});
				if (!pushConfig.ok || pushConfig.stdout.trim() === "") {
					await runWorktreeGit({
						cwd: mainRepoRoot,
						args: ["config", "--local", "push.autoSetupRemote", "true"],
					});
				}

				// 物化 .worktreeinclude（只复制 gitignored 且合法预算内的本地文件）
				const includes = await materializeWorktreeIncludes(mainRepoRoot, targetPath);

				const now = Date.now();
				const record = store.upsertRecord({
					instanceId: randomUUID(),
					repoRoot: mainRepoRoot,
					path: targetPath,
					branch,
					baseRef: effectiveBase,
					ownerType: opts.ownerType ?? "user",
					...(opts.ownerBotId !== undefined ? { ownerBotId: opts.ownerBotId } : {}),
					...(opts.ownerConversationId !== undefined ? { ownerConversationId: opts.ownerConversationId } : {}),
					...(opts.preserveBranchOnDelete !== undefined ? { preserveBranchOnDelete: opts.preserveBranchOnDelete } : {}),
					...(useSparse ? { sparseDirs } : {}),
					createdAt: now,
					lastActivityAt: now,
				});

				const headOid = (await resolveCommitOid(targetPath, "HEAD")) ?? baseOid ?? "";
				const [dirtyCount, divergence] = await Promise.all([
					readDirtyCount(targetPath),
					readAheadBehind(targetPath, effectiveBase),
				]);

				const worktree = buildWorktreeInfo(
					{
						path: targetPath,
						head: headOid,
						branch,
						detached: false,
						bare: false,
						locked: false,
						prunable: false,
						isMain: false,
					},
					record,
					{
						dirtyCount,
						ahead: divergence?.ahead ?? 0,
						behind: divergence?.behind ?? 0,
						baseRef: effectiveBase,
					},
				);

				return {
					ok: true,
					worktree,
					record,
					copiedIncludes: includes.copied,
					skippedIncludes: includes.skipped,
				};
			}),
		);
	});
}

async function preserveDetachedCommitIfUnreachable(
	mainRepoRoot: string,
	targetPath: string,
	headOid: string,
): Promise<string | undefined> {
	if (!/^[0-9a-f]{40}$/i.test(headOid)) return undefined;
	const unreachable = await runWorktreeGit({
		cwd: mainRepoRoot,
		args: ["rev-list", "--max-count=1", headOid, "--not", "--all"],
		readOnly: true,
	});
	if (!unreachable.ok || unreachable.stdout.trim() === "") return undefined;

	const slug = sanitizeWorktreeSlug(basename(targetPath)) || "worktree";
	const shortSha = headOid.slice(0, 7);
	const baseName = sanitizeBranchName(`detached-${slug}-${shortSha}`) || `detached-${shortSha}`;

	for (let attempt = 0; attempt <= 100; attempt += 1) {
		const candidate = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
		const createRef = await runWorktreeGit({
			cwd: mainRepoRoot,
			args: ["update-ref", `refs/heads/${candidate}`, headOid, ZERO_OID],
		});
		if (createRef.ok) return candidate;
	}
	return undefined;
}

/**
 * 4. 安全删除 Git worktree：
 *    - 拒绝删除主仓、危险路径、嵌套已注册 worktree，以及**锁定**的 worktree（即使 `force: true` 也拒绝）；
 *    - 非 force 时拒绝存在活跃会话或有未提交改动（含未跟踪文件与子模块）的 worktree；
 *    - detached HEAD 孤立提交自动保留为 `detached-<slug>-<sha7>`；
 *    - 绝不调用全局 `git worktree prune`；
 *    - 可选原子删除已合并且非受保护分支，并在 `WorktreeStore` 中永久退役该 slug。
 */
export async function removeWorktree(opts: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
	const basicCheck = validateWorktreePath(opts.worktreePath);
	if (!basicCheck.ok) {
		return { ok: false, code: "invalid_path", message: basicCheck.reason };
	}
	const targetPath = basicCheck.path;
	const store = opts.store ?? defaultWorktreeStore();

	let mainRepoRoot = await resolveMainRepoRoot(opts.repoPath ?? targetPath);
	if (!mainRepoRoot) {
		const stored = store.getRecord(targetPath);
		if (stored?.repoRoot) {
			mainRepoRoot = await resolveMainRepoRoot(stored.repoRoot);
		}
	}
	if (!mainRepoRoot) {
		return { ok: false, code: "not_a_repo", message: `无法定位对应的 Git 主仓库：${targetPath}` };
	}

	return withRepoLock(mainRepoRoot, () =>
		withWorktreeLock(targetPath, () =>
			trackWorktreeMutation(targetPath, async () => {
				if (targetPath === mainRepoRoot) {
					return { ok: false, code: "is_main_worktree", message: "禁止删除主仓库工作区" };
				}
				const repoPathCheck = validateWorktreePath(targetPath, { repoRoot: mainRepoRoot });
				if (!repoPathCheck.ok) {
					return { ok: false, code: "invalid_path", message: repoPathCheck.reason };
				}

				const listed = await readRawWorktrees(mainRepoRoot);
				if (!listed.ok) {
					return { ok: false, code: "git_error", message: listed.error };
				}

				const entry = listed.entries.find((item) => item.path === targetPath);
				if (!entry) {
					return { ok: false, code: "not_found", message: `未找到已注册的 worktree：${targetPath}` };
				}
				if (entry.isMain || entry.bare) {
					return { ok: false, code: "is_main_worktree", message: "禁止删除主仓库或裸仓库" };
				}

				// 拒绝包含嵌套已注册 worktree 的目录
				const nested = listed.entries.find(
					(other) => other.path !== targetPath && isPathInside(targetPath, other.path),
				);
				if (nested) {
					return {
						ok: false,
						code: "has_nested_worktree",
						message: `该目录下存在嵌套的已注册 worktree（${nested.path}），拒绝删除`,
					};
				}

				// 锁定的 worktree 绝对禁止删除（即便 force: true 也不放行）
				if (entry.locked) {
					return {
						ok: false,
						code: "worktree_locked",
						message: entry.lockReason
							? `worktree 已锁定（${entry.lockReason}），请先解锁再删除`
							: "worktree 已锁定，请先解锁再删除",
						...(entry.lockReason !== undefined ? { lockReason: entry.lockReason } : {}),
					};
				}

				const force = opts.force === true;

				// 活跃会话保护
				if (!force && hasActiveWorkspace(opts.activeWorkspaces, targetPath)) {
					return {
						ok: false,
						code: "worktree_active",
						message: `worktree 仍有活跃会话，拒绝删除：${targetPath}`,
					};
				}

				// 脏工作区预检（非 force 时 fail-closed）
				if (!force && existsSync(targetPath)) {
					const dirty = await readStrictDirtyPreflight(targetPath);
					if (!dirty.ok) {
						return { ok: false, code: "git_error", message: dirty.error };
					}
					if (dirty.dirtyCount > 0) {
						return {
							ok: false,
							code: "worktree_dirty",
							message: `worktree 存在 ${dirty.dirtyCount} 处未提交改动，拒绝删除`,
							dirtyCount: dirty.dirtyCount,
							dirtySample: dirty.dirtySample,
						};
					}
				}

				// 删除前记录 detached HEAD 的 OID，防止孤立提交丢失
				let detachedHeadOid: string | null = null;
				if (entry.detached) {
					if (existsSync(targetPath)) {
						detachedHeadOid = await resolveCommitOid(targetPath, "HEAD");
					}
					if (!detachedHeadOid && /^[0-9a-f]{40}$/i.test(entry.head)) {
						detachedHeadOid = entry.head;
					}
				}

				const record = store.getRecord(targetPath);
				const branchBaseMap = opts.deleteBranch
					? await readBranchBaseConfigMap(mainRepoRoot)
					: new Map<string, string>();

				// 执行 `git worktree remove`（永不调用全局 `git worktree prune`）
				const removeArgs = force
					? ["worktree", "remove", "--force", "--", targetPath]
					: ["worktree", "remove", "--", targetPath];
				const removeRes = await runWorktreeGit({
					cwd: mainRepoRoot,
					args: removeArgs,
					timeoutMs: HEAVY_GIT_TIMEOUT_MS,
				});
				if (!removeRes.ok) {
					return {
						ok: false,
						code: "git_error",
						message: firstGitErrorLine(removeRes.stderr) || "删除 worktree 失败",
					};
				}

				// 若 detached HEAD 变成不可达提交，保存为安全分支引用
				let preservedBranch: string | undefined;
				if (entry.detached && detachedHeadOid) {
					preservedBranch = await preserveDetachedCommitIfUnreachable(mainRepoRoot, targetPath, detachedHeadOid);
				}

				// 可选安全删除分支
				let branchDeleted = false;
				let branchDeleteSkippedReason: string | undefined;
				if (opts.deleteBranch && entry.branch) {
					const branchName = entry.branch;
					if (record?.preserveBranchOnDelete) {
						branchDeleteSkippedReason = "preserve_branch_on_delete";
					} else {
						const afterList = await readRawWorktrees(mainRepoRoot);
						const remainingEntries = afterList.ok
							? afterList.entries
							: listed.entries.filter((e) => e.path !== targetPath);
						const protectedBranches = await resolveProtectedBranchNames(mainRepoRoot, remainingEntries);

						if (protectedBranches.has(branchName)) {
							branchDeleteSkippedReason = "protected_branch";
						} else if (remainingEntries.some((other) => other.branch === branchName)) {
							branchDeleteSkippedReason = "checked_out_elsewhere";
						} else {
							const tipRes = await runWorktreeGit({
								cwd: mainRepoRoot,
								args: ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`],
								readOnly: true,
							});
							const tipOid = tipRes.ok ? tipRes.stdout.trim() : "";
							if (!/^[0-9a-f]{40}$/i.test(tipOid)) {
								branchDeleteSkippedReason = "branch_not_found";
							} else {
								let canDelete = force;
								if (!canDelete) {
									const mergeTargetCandidate = record?.baseRef ?? branchBaseMap.get(branchName) ?? undefined;
									const targetResolved =
										(mergeTargetCandidate ? await resolveBaseRefAndOid(mainRepoRoot, mergeTargetCandidate) : null) ??
										(await resolveBaseRefAndOid(mainRepoRoot));

									if (!targetResolved) {
										branchDeleteSkippedReason = "unverified_merge_base";
									} else {
										const mergedCheck = await runWorktreeGit({
											cwd: mainRepoRoot,
											args: ["merge-base", "--is-ancestor", tipOid, targetResolved.oid],
											readOnly: true,
										});
										if (mergedCheck.ok) {
											canDelete = true;
										} else {
											branchDeleteSkippedReason = "branch_not_merged";
										}
									}
								}

								if (canDelete) {
									const deleteRef = await runWorktreeGit({
										cwd: mainRepoRoot,
										args: ["update-ref", "--no-deref", "-d", `refs/heads/${branchName}`, tipOid],
									});
									if (deleteRef.ok) {
										branchDeleted = true;
									} else {
										branchDeleteSkippedReason = firstGitErrorLine(deleteRef.stderr) || "branch_delete_failed";
									}
								}
							}
						}
					}
				}

				// 永久退役 slug 并移除元数据记录
				const slug = sanitizeWorktreeSlug(basename(targetPath));
				if (slug !== "") {
					store.retireName(mainRepoRoot, slug);
				}
				store.removeRecord(targetPath);

				return {
					ok: true,
					removedPath: targetPath,
					branchDeleted,
					...(branchDeleteSkippedReason !== undefined ? { branchDeleteSkippedReason } : {}),
					...(preservedBranch !== undefined ? { preservedBranch } : {}),
				};
			}),
		),
	);
}

/**
 * 5. 锁定或解锁指定 linked worktree（封装 `git worktree lock [--reason ...]` / `unlock`）。
 */
export async function setWorktreeLock(opts: LockWorktreeOptions): Promise<LockWorktreeResult> {
	const basicCheck = validateWorktreePath(opts.worktreePath);
	if (!basicCheck.ok) {
		return { ok: false, code: "invalid_path", message: basicCheck.reason };
	}
	const targetPath = basicCheck.path;

	const mainRepoRoot = await resolveMainRepoRoot(opts.repoPath ?? targetPath);
	if (!mainRepoRoot) {
		return { ok: false, code: "not_a_repo", message: `无法定位对应的 Git 主仓库：${targetPath}` };
	}

	return withRepoLock(mainRepoRoot, () =>
		withWorktreeLock(targetPath, () =>
			trackWorktreeMutation(targetPath, async () => {
				const listed = await readRawWorktrees(mainRepoRoot);
				if (!listed.ok) {
					return { ok: false, code: "git_error", message: listed.error };
				}
				const entry = listed.entries.find((item) => item.path === targetPath);
				if (!entry) {
					return { ok: false, code: "not_found", message: `未找到已注册的 worktree：${targetPath}` };
				}
				if (entry.isMain || entry.bare) {
					return { ok: false, code: "is_main_worktree", message: "主仓库不支持 worktree lock/unlock" };
				}

				const reason = opts.reason?.trim();
				if (opts.locked) {
					if (entry.locked) {
						if (reason === undefined || reason === "" || entry.lockReason === reason) {
							return {
								ok: true,
								path: targetPath,
								locked: true,
								...(entry.lockReason !== undefined ? { lockReason: entry.lockReason } : {}),
							};
						}
						// 更新锁定原因：先解锁再重新加锁
						const unlockFirst = await runWorktreeGit({
							cwd: mainRepoRoot,
							args: ["worktree", "unlock", "--", targetPath],
						});
						if (!unlockFirst.ok) {
							return {
								ok: false,
								code: "git_error",
								message: firstGitErrorLine(unlockFirst.stderr) || "更新 worktree 锁状态失败",
							};
						}
					}

					const lockArgs = reason
						? ["worktree", "lock", "--reason", reason, "--", targetPath]
						: ["worktree", "lock", "--", targetPath];
					const lockRes = await runWorktreeGit({
						cwd: mainRepoRoot,
						args: lockArgs,
					});
					if (!lockRes.ok) {
						return {
							ok: false,
							code: "git_error",
							message: firstGitErrorLine(lockRes.stderr) || "锁定 worktree 失败",
						};
					}
					return {
						ok: true,
						path: targetPath,
						locked: true,
						...(reason ? { lockReason: reason } : {}),
					};
				}

				if (!entry.locked) {
					return { ok: true, path: targetPath, locked: false };
				}
				const unlockRes = await runWorktreeGit({
					cwd: mainRepoRoot,
					args: ["worktree", "unlock", "--", targetPath],
				});
				if (!unlockRes.ok) {
					return {
						ok: false,
						code: "git_error",
						message: firstGitErrorLine(unlockRes.stderr) || "解锁 worktree 失败",
					};
				}
				return { ok: true, path: targetPath, locked: false };
			}),
		),
	);
}

/**
 * 6. Fail-closed Bot Worktree 清理器（支持 `dryRun: true` 预览或实际执行）：
 *    - 仅扫描 `ownerType === "bot"` 的 linked worktree；
 *    - 锁定、脏工作区、有活跃会话、正在变更中、或无法验证状态的 worktree 一律跳过并返回明确 `keptReason`；
 *    - 已合并且空闲 >= `mergedGraceMs`（默认 1 小时）：清理 worktree 并安全删除分支（尊重 `preserveBranchOnDelete`）；
 *    - 未合并且空闲 >= `unmergedIdleMs`（默认 7 天）：清理 worktree 但保留未合并分支引用。
 */
export async function cleanupBotWorktrees(opts: CleanupWorktreesOptions): Promise<CleanupWorktreesResult> {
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

	const rawListed = await readRawWorktrees(mainRepoRoot);
	if (!rawListed.ok) {
		return {
			ok: false,
			repoRoot: mainRepoRoot,
			dryRun,
			candidates: [],
			removedCount: 0,
			keptCount: 0,
			error: rawListed.error,
		};
	}

	const branchBaseMap = await readBranchBaseConfigMap(mainRepoRoot);
	const candidates: CleanupCandidate[] = [];
	let removedCount = 0;
	let keptCount = 0;

	for (const entry of rawListed.entries) {
		if (entry.isMain || entry.bare) continue;
		const record = store.getRecord(entry.path);
		if (!record || record.ownerType !== "bot") continue;

		const baseRef = record.baseRef || (entry.branch ? branchBaseMap.get(entry.branch) : undefined);
		const lastActive = record.lastActivityAt || record.createdAt;
		const idleMs = Number.isFinite(lastActive) ? Math.max(0, now - lastActive) : 0;

		const keep = (keptReason: CleanupKeptReason, merged: boolean | null, detail?: string) => {
			keptCount += 1;
			candidates.push({
				path: entry.path,
				branch: entry.branch,
				...(baseRef !== undefined ? { baseRef } : {}),
				idleMs,
				merged,
				action: "kept",
				keptReason,
				...(detail !== undefined ? { detail } : {}),
			});
		};

		if (isWorktreeMutationInFlight(entry.path)) {
			keep("mutation_in_flight", null);
			continue;
		}
		if (entry.locked) {
			keep("locked", null, entry.lockReason);
			continue;
		}
		if (hasActiveWorkspace(opts.activeWorkspaces, entry.path)) {
			keep("active_session", null);
			continue;
		}
		if (!Number.isFinite(lastActive)) {
			keep("unverified_status", null, "missing activity timestamp");
			continue;
		}

		// Fail-closed 脏工作区校验
		const dirtyCheck = await readStrictDirtyPreflight(entry.path);
		if (!dirtyCheck.ok) {
			keep("unverified_status", null, dirtyCheck.error);
			continue;
		}
		if (dirtyCheck.dirtyCount > 0) {
			keep("dirty", null, `${dirtyCheck.dirtyCount} uncommitted changes`);
			continue;
		}

		// Fail-closed 合并状态校验
		const headOid = await resolveCommitOid(entry.path, "HEAD");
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

		// 已合并 → 允许删除分支；未合并 → 强制保留分支引用
		const deleteBranch = isMerged;
		if (dryRun) {
			candidates.push({
				path: entry.path,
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
			worktreePath: entry.path,
			repoPath: mainRepoRoot,
			force: false,
			deleteBranch,
			...(opts.activeWorkspaces !== undefined ? { activeWorkspaces: opts.activeWorkspaces } : {}),
			store,
		});

		if (removed.ok) {
			removedCount += 1;
			candidates.push({
				path: entry.path,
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
