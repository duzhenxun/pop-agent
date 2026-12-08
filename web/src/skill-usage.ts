/**
 * 技能使用频次统计 + 定时任务异常提取（纯逻辑，零 React 依赖，可单测）。
 *
 * 用于新会话页的「① 动态快捷条」：
 *  1. 记录用户真实调用 `/skill:<name>` 的次数与时间，让常用技能自然排到前面；
 *  2. 找出启用中的定时任务里「最近一次执行失败」的那一条，在空白页最前面温和提示排查。
 */
import type { CronState } from "./cron.ts";

export const SKILL_USAGE_KEY = "pop-agent.skillUsage";

export type SkillUsageEntry = {
	count: number;
	lastUsedAt: number;
};

export type SkillUsageMap = Record<string, SkillUsageEntry>;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
	try {
		return typeof window !== "undefined" ? window.localStorage : null;
	} catch {
		return null;
	}
}

export function readSkillUsage(storage: StorageLike | null = defaultStorage()): SkillUsageMap {
	if (!storage) return {};
	try {
		const raw = storage.getItem(SKILL_USAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: SkillUsageMap = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			const entry = value as { count?: unknown; lastUsedAt?: unknown } | null;
			if (
				key.trim() !== "" &&
				entry &&
				typeof entry.count === "number" &&
				Number.isFinite(entry.count) &&
				entry.count > 0
			) {
				out[key] = {
					count: Math.floor(entry.count),
					lastUsedAt:
						typeof entry.lastUsedAt === "number" && Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : 0,
				};
			}
		}
		return out;
	} catch {
		return {};
	}
}

export function recordSkillUsage(
	name: string,
	storage: StorageLike | null = defaultStorage(),
	now = Date.now(),
): SkillUsageMap {
	const key = name.trim().toLowerCase();
	const current = readSkillUsage(storage);
	if (key === "") return current;
	const prev = current[key];
	const next: SkillUsageMap = {
		...current,
		[key]: { count: (prev?.count ?? 0) + 1, lastUsedAt: now },
	};
	if (storage) {
		try {
			storage.setItem(SKILL_USAGE_KEY, JSON.stringify(next));
		} catch {
			/* 配额满或无痕模式忽略 */
		}
	}
	return next;
}

/** 按使用次数降序 → 最近使用时间降序排序；未用过的保持原顺序 */
export function sortSkillsByUsage<T extends { name: string }>(
	skills: readonly T[],
	usage: SkillUsageMap = readSkillUsage(),
): T[] {
	return [...skills]
		.map((item, index) => {
			const stat = usage[item.name.trim().toLowerCase()];
			return { item, index, count: stat?.count ?? 0, lastUsedAt: stat?.lastUsedAt ?? 0 };
		})
		.sort((left, right) => {
			if (right.count !== left.count) return right.count - left.count;
			if (right.lastUsedAt !== left.lastUsedAt) return right.lastUsedAt - left.lastUsedAt;
			return left.index - right.index;
		})
		.map((entry) => entry.item);
}

export type FailedCronAlert = {
	jobId: string;
	jobName: string;
	error: string;
	finishedAt: number;
};

/**
 * 找出「启用中的定时任务」里最近一次执行失败的那条（若该任务之后又跑成功了则不再告警）。
 */
export function latestFailedCronRun(state: CronState | null | undefined): FailedCronAlert | null {
	if (!state || !Array.isArray(state.jobs) || !Array.isArray(state.runs)) return null;
	const enabledJobs = new Map<string, string>();
	for (const job of state.jobs) {
		if (job.enabled) enabledJobs.set(job.id, job.name.trim() || job.id);
	}
	if (enabledJobs.size === 0) return null;

	const latestByJob = new Map<string, { status: string; error: string; ts: number }>();
	for (const run of state.runs) {
		if (!enabledJobs.has(run.jobId)) continue;
		const ts = Date.parse(run.finishedAt ?? run.startedAt ?? run.scheduledAt ?? "") || 0;
		const prev = latestByJob.get(run.jobId);
		if (!prev || ts >= prev.ts) {
			latestByJob.set(run.jobId, {
				status: run.status,
				error: (run.error ?? "").trim(),
				ts,
			});
		}
	}

	let winner: FailedCronAlert | null = null;
	for (const [jobId, latest] of latestByJob.entries()) {
		if (latest.status !== "failed") continue;
		if (!winner || latest.ts > winner.finishedAt) {
			winner = {
				jobId,
				jobName: enabledJobs.get(jobId) ?? jobId,
				error: latest.error,
				finishedAt: latest.ts,
			};
		}
	}
	return winner;
}
