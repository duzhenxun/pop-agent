/**
 * Codex 订阅账户额度查询（复用 `codex app-server` 的 `account/read` + `account/rateLimits/read`）。
 *
 * 纪律：
 *   1. 只有 `account.type === "chatgpt"`（ChatGPT 订阅账号）才返回额度，API Key / 自定义供应商 / 未登录
 *      一律返回 `null`（前端据此隐藏左栏「账户剩余额度」入口，避免对非订阅用户弹报错）；
 *   2. 复用 `engineWiring.codexClient`，不另开第二个 `codex app-server` 子进程；
 *   3. 进程内缓存 30 秒并合并并发请求；用户点「刷新额度」传 `force: true` 立即重拉。
 */
import type { CodexClient } from "./codex-transport.js";
import type { EngineQuotaBucket, EngineQuotaGroup, EngineQuotaView } from "./agy-usage.js";

const CACHE_TTL_MS = 30_000;
const EPOCH_FLOOR_MS = 86_400_000;

type CodexAccountResponse = {
	account?: {
		type?: string;
		email?: string | null;
		planType?: string | null;
		workspaceName?: string | null;
	} | null;
};

type CodexRateLimitWindow = {
	usedPercent?: number | null;
	windowDurationMins?: number | null;
	resetsAt?: number | null;
};

type CodexCreditsSnapshot = {
	hasCredits?: boolean;
	unlimited?: boolean;
	balance?: string | null;
};

type CodexRateLimitSnapshot = {
	limitId?: string | null;
	limitName?: string | null;
	primary?: CodexRateLimitWindow | null;
	secondary?: CodexRateLimitWindow | null;
	credits?: CodexCreditsSnapshot | null;
	planType?: string | null;
};

type CodexRateLimitsResponse = {
	rateLimits?: CodexRateLimitSnapshot | null;
	rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot | undefined> | null;
};

function parseResetEpoch(raw: unknown): string | null {
	const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
	if (!Number.isFinite(num) || num <= 0) return null;
	const ms = num > 1e12 ? num : num * 1000;
	if (ms <= EPOCH_FLOOR_MS) return null;
	return new Date(ms).toISOString();
}

function clampUsedPercent(raw: unknown): number | null {
	const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
	if (!Number.isFinite(num)) return null;
	return Math.max(0, Math.min(100, num));
}

function windowMeta(
	durationMins: number | null | undefined,
	slot: "primary" | "secondary",
): { window?: string; name: string } {
	if (typeof durationMins === "number" && Number.isFinite(durationMins) && durationMins > 0) {
		if (durationMins >= 240 && durationMins <= 360) {
			return { window: "5h", name: "5 小时限额剩余" };
		}
		if (durationMins >= 7200) {
			return { window: "weekly", name: "每周限额剩余" };
		}
		if (durationMins % 1440 === 0) {
			const days = durationMins / 1440;
			return { name: `${days} 天限额剩余` };
		}
		if (durationMins % 60 === 0) {
			const hours = durationMins / 60;
			return { name: `${hours} 小时限额剩余` };
		}
		return { name: `${Math.round(durationMins)} 分钟限额剩余` };
	}
	return slot === "secondary"
		? { window: "weekly", name: "每周限额剩余" }
		: { window: "5h", name: "5 小时限额剩余" };
}

function toBucket(
	win: CodexRateLimitWindow | null | undefined,
	slot: "primary" | "secondary",
	prefix: string,
): EngineQuotaBucket | null {
	if (!win || typeof win !== "object") return null;
	const used = clampUsedPercent(win.usedPercent);
	if (used === null) return null;
	const remainingFraction = Math.max(0, Math.min(1, (100 - used) / 100));
	const remainingPercent = Math.round(remainingFraction * 100);
	const meta = windowMeta(win.windowDurationMins, slot);
	return {
		id: `${prefix}:${slot}`,
		name: meta.name,
		...(meta.window ? { window: meta.window } : {}),
		remainingFraction,
		remainingPercent,
		resetAt: parseResetEpoch(win.resetsAt),
	};
}

function formatPlanLabel(planType: string | null | undefined): string | null {
	if (!planType) return null;
	const trimmed = planType.trim();
	if (!trimmed) return null;
	const lower = trimmed.toLowerCase();
	const known: Record<string, string> = {
		free: "ChatGPT Free",
		go: "ChatGPT Go",
		plus: "ChatGPT Plus",
		pro: "ChatGPT Pro",
		team: "ChatGPT Team",
		business: "ChatGPT Business",
		enterprise: "ChatGPT Enterprise",
		edu: "ChatGPT Edu",
	};
	return known[lower] ?? `ChatGPT ${trimmed}`;
}

function formatGroupName(snapshot: CodexRateLimitSnapshot, fallbackKey?: string): string {
	const name = snapshot.limitName?.trim();
	if (name) return name;
	const id = (snapshot.limitId ?? fallbackKey ?? "").trim();
	if (!id || id.toLowerCase() === "codex") return "Codex";
	return id;
}

function buildDescription(account: NonNullable<CodexAccountResponse["account"]>, primarySnap?: CodexRateLimitSnapshot): string | undefined {
	const parts: string[] = [];
	const plan = formatPlanLabel(account.planType ?? primarySnap?.planType);
	if (plan) parts.push(plan);
	if (account.workspaceName?.trim()) parts.push(account.workspaceName.trim());
	if (account.email?.trim()) parts.push(account.email.trim());
	const credits = primarySnap?.credits;
	if (credits?.unlimited) {
		parts.push("Credits: Unlimited");
	} else if (credits?.hasCredits && credits.balance?.trim()) {
		parts.push(`Credits: ${credits.balance.trim()}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** 纯函数：把 `account/read` 与 `account/rateLimits/read` 归一化为统一的 `EngineQuotaView` */
export function parseCodexQuota(
	accountRes: CodexAccountResponse | null | undefined,
	rateLimitsRes: CodexRateLimitsResponse | null | undefined,
	fetchedAt = Date.now(),
): EngineQuotaView | null {
	const account = accountRes?.account;
	if (!account || account.type !== "chatgpt") return null;

	const snapshots: Array<{ key: string; snapshot: CodexRateLimitSnapshot }> = [];
	const byId = rateLimitsRes?.rateLimitsByLimitId;
	if (byId && typeof byId === "object") {
		for (const [key, snapshot] of Object.entries(byId)) {
			if (snapshot && typeof snapshot === "object") {
				snapshots.push({ key, snapshot });
			}
		}
	}
	if (snapshots.length === 0 && rateLimitsRes?.rateLimits && typeof rateLimitsRes.rateLimits === "object") {
		snapshots.push({ key: rateLimitsRes.rateLimits.limitId ?? "codex", snapshot: rateLimitsRes.rateLimits });
	}

	const groups: EngineQuotaGroup[] = [];
	for (const { key, snapshot } of snapshots) {
		const prefix = (snapshot.limitId ?? key ?? "codex").trim().toLowerCase() || "codex";
		const buckets: EngineQuotaBucket[] = [];
		const primary = toBucket(snapshot.primary, "primary", prefix);
		const secondary = toBucket(snapshot.secondary, "secondary", prefix);
		if (primary) buckets.push(primary);
		if (secondary) buckets.push(secondary);
		if (buckets.length === 0) continue;
		groups.push({
			name: formatGroupName(snapshot, key),
			buckets,
		});
	}

	if (groups.length === 0) return null;
	const description = buildDescription(account, snapshots[0]?.snapshot);
	return {
		engine: "codex",
		fetchedAt,
		...(description ? { description } : {}),
		groups,
	};
}

export type CodexUsageFetcher = (options?: { force?: boolean }) => Promise<EngineQuotaView | null>;

/** 创建带 30 秒缓存与并发去重的 Codex 订阅额度查询器（非订阅账号返回 null） */
export function createCodexUsageFetcher(options: { client: CodexClient }): CodexUsageFetcher {
	let cached: { fetchedAt: number; value: EngineQuotaView | null } | null = null;
	let inflight: Promise<EngineQuotaView | null> | null = null;

	return async (callOptions) => {
		const force = callOptions?.force === true;
		if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
			return cached.value;
		}
		if (inflight) return inflight;
		inflight = (async () => {
			try {
				const accountRes = (await options.client.request("account/read", {
					refreshToken: false,
				})) as CodexAccountResponse | null;
				if (accountRes?.account?.type !== "chatgpt") {
					cached = { fetchedAt: Date.now(), value: null };
					return null;
				}
				const rateLimitsRes = (await options.client.request(
					"account/rateLimits/read",
					{},
				)) as CodexRateLimitsResponse | null;
				const parsed = parseCodexQuota(accountRes, rateLimitsRes, Date.now());
				cached = { fetchedAt: Date.now(), value: parsed };
				return parsed;
			} finally {
				inflight = null;
			}
		})();
		return inflight;
	};
}
