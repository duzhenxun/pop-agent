/**
 * 后台定时 Git Worktree 自动 GC 调度器。
 *
 *   - 默认启动延迟 2 分钟、周期 1 小时；
 *   - 每次仅清理 `ownerType === "bot" | "session"` 的托管空闲 worktree（完全复用 fail-closed 守卫）；
 *   - 单仓异常隔离，永不崩溃进程；所有定时器均调用 `.unref()` 避免阻止退出。
 */
import { existsSync } from "node:fs";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { cleanupManagedWorktrees } from "./worktree-merge.js";
import { defaultWorktreeStore, type WorktreeStore } from "./worktree-store.js";

export const DEFAULT_GC_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_STARTUP_DELAY_MS = 2 * 60 * 1000;

export type WorktreeGcStatus = {
	enabled: boolean;
	running: boolean;
	intervalMs: number;
	lastRunAt: number | null;
	lastRemovedCount: number;
	lastKeptCount: number;
	lastError: string | null;
};

export type WorktreeGcSchedulerOptions = {
	isEnabled?: () => boolean;
	getActiveWorkspaces: () => ReadonlySet<string>;
	intervalMs?: number;
	startupDelayMs?: number;
	store?: WorktreeStore;
	log?: (message: string, meta?: Record<string, unknown>) => void;
};

export type WorktreeGcScheduler = {
	stop: () => void;
	runOnce: () => Promise<WorktreeGcStatus>;
	getStatus: () => WorktreeGcStatus;
};

export function startWorktreeGcScheduler(opts: WorktreeGcSchedulerOptions): WorktreeGcScheduler {
	const isEnabled = opts.isEnabled ?? (() => true);
	const intervalMs = opts.intervalMs ?? DEFAULT_GC_INTERVAL_MS;
	const startupDelayMs = opts.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
	const store = opts.store ?? defaultWorktreeStore();

	let stopped = false;
	let running = false;
	let lastRunAt: number | null = null;
	let lastRemovedCount = 0;
	let lastKeptCount = 0;
	let lastError: string | null = null;

	const getStatus = (): WorktreeGcStatus => ({
		enabled: Boolean(isEnabled()),
		running,
		intervalMs,
		lastRunAt,
		lastRemovedCount,
		lastKeptCount,
		lastError,
	});

	const logInfo = (message: string, meta?: Record<string, unknown>) => {
		if (opts.log) {
			opts.log(message, meta);
		} else {
			console.log(message, meta ?? {});
		}
	};

	const runOnce = async (): Promise<WorktreeGcStatus> => {
		if (stopped || running || !isEnabled()) {
			return getStatus();
		}
		running = true;
		let totalRemoved = 0;
		let totalKept = 0;
		let runError: string | null = null;

		try {
			const repoRoots = new Set<string>();
			for (const record of store.listRecords()) {
				const canon = canonicalCwd(record.repoRoot);
				if (canon !== "" && existsSync(canon)) {
					repoRoots.add(canon);
				}
			}

			const activeWorkspaces = opts.getActiveWorkspaces();
			for (const repoRoot of repoRoots) {
				if (stopped) break;
				try {
					const result = await cleanupManagedWorktrees({
						repoPath: repoRoot,
						scope: "all",
						dryRun: false,
						activeWorkspaces,
						store,
					});
					if (!result.ok) {
						runError = result.error ?? `清理仓库失败：${repoRoot}`;
					} else {
						totalRemoved += result.removedCount;
						totalKept += result.keptCount;
					}
				} catch (error) {
					runError = error instanceof Error ? error.message : String(error);
				}
			}

			lastRunAt = Date.now();
			lastRemovedCount = totalRemoved;
			lastKeptCount = totalKept;
			lastError = runError;

			if (runError !== null) {
				logInfo("worktree 自动 GC 完成（存在错误）", {
					removedCount: totalRemoved,
					keptCount: totalKept,
					error: runError,
				});
			} else if (totalRemoved > 0) {
				logInfo("worktree 自动 GC 已清理空闲目录", {
					removedCount: totalRemoved,
					keptCount: totalKept,
				});
			}
		} catch (error) {
			lastRunAt = Date.now();
			lastError = error instanceof Error ? error.message : String(error);
			logInfo("worktree 自动 GC 异常", { error: lastError });
		} finally {
			running = false;
		}

		return getStatus();
	};

	const startupTimer = setTimeout(() => {
		if (!stopped) void runOnce();
	}, startupDelayMs);
	startupTimer.unref?.();

	const intervalTimer = setInterval(() => {
		if (!stopped) void runOnce();
	}, intervalMs);
	intervalTimer.unref?.();

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		clearTimeout(startupTimer);
		clearInterval(intervalTimer);
	};

	return {
		stop,
		runOnce,
		getStatus,
	};
}
