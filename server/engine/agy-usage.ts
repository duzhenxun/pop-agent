/**
 * Antigravity 账户额度查询（官方 `agy usage --json` 子命令）。
 *
 * 实测输出（agy 1.5.x）：
 *   `command.data.groups[]` → `{ name, description, buckets: [{ id, name, description, window, remaining_fraction, reset_time }] }`
 *   当某个窗口 100% 未用时，`reset_time` 为 `"1970-01-01T00:00:00Z"`，这里归一化成 `resetAt: null`。
 *
 * 秒出策略（避免每次点开都要等 `agy usage --json` 冷启动 3–4 秒）：
 *   1. **本地磁盘缓存**：上次成功拉到的结果落到 `<dataDir>/agy-usage-cache.json`，重启后首屏也能立刻展示；
 *   2. **后台预热（`.warm()`）**：服务启动、切到 `agy` 引擎、每轮 `agy` 对话结束后静默拉新（带节流与并发去重）；
 *   3. **SWR（Stale-While-Revalidate）**：30 秒内直接秒返；超过 30 秒但非强制刷新时，先立刻秒返旧缓存
 *      （带 `stale: true, refreshing: true`），同时后台异步更新，前端无缝刷新到最新数据；
 *      用户手动点「刷新」传 `force: true` 时等待最新结果（若后台已在拉则复用同一个进程，不重复冷启）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readJsonObject, writeJsonObject } from "../util/json-file.js";
import { killTree, resolveCli } from "../util/spawn-cli.js";
import { friendlyAgyError } from "./agy-map.js";

export type EngineQuotaBucket = {
	id: string;
	name: string;
	window?: string;
	description?: string;
	/** 0..1 */
	remainingFraction: number;
	/** 0..100 整数 */
	remainingPercent: number;
	/** ISO 时间戳；1970 零点或无效时间归一化为 null */
	resetAt: string | null;
};

export type EngineQuotaGroup = {
	name: string;
	description?: string;
	buckets: EngineQuotaBucket[];
};

export type EngineQuotaView = {
	engine: string;
	fetchedAt: number;
	description?: string;
	groups: EngineQuotaGroup[];
	/** 本次返回的是过保鲜期的旧缓存（SWR 秒出） */
	stale?: boolean;
	/** 服务端后台正在拉取最新额度 */
	refreshing?: boolean;
};

const USAGE_TIMEOUT_MS = 20_000;
const FRESH_TTL_MS = 30_000;
/** 磁盘缓存有效期（24 小时）：过期则丢弃，避免展示太久以前的旧数 */
const DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
/** 后台预热默认最小间隔（15 秒）：连续快速多轮对话不反复冷启 CLI */
const DEFAULT_WARM_MIN_INTERVAL_MS = 15_000;
/** 1970-01-01/02 视为「尚未开始计时的空置窗口」 */
const EPOCH_FLOOR_MS = 86_400_000;

function parseResetAt(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms) || ms <= EPOCH_FLOOR_MS) return null;
	return new Date(ms).toISOString();
}

function clampFraction(raw: unknown): number | null {
	const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
	if (!Number.isFinite(num)) return null;
	return Math.max(0, Math.min(1, num));
}

function extractJsonObject(stdout: string): Record<string, unknown> | null {
	const trimmed = stdout.trim();
	if (trimmed === "") return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {
		// 若前面夹了终端 spinner / 控制字符，从第一个 `{` 起尝试解析
	}
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** 纯函数：解析 `agy usage --json` 的 stdout */
export function parseAgyUsageOutput(stdout: string, fetchedAt = Date.now()): EngineQuotaView | null {
	const root = extractJsonObject(stdout);
	if (!root) return null;
	const command = root.command as { data?: Record<string, unknown> } | undefined;
	const data = (command?.data ?? root.data ?? root) as Record<string, unknown>;
	const rawGroups = Array.isArray(data.groups) ? data.groups : [];
	if (rawGroups.length === 0) return null;

	const groups: EngineQuotaGroup[] = [];
	for (const item of rawGroups) {
		if (!item || typeof item !== "object") continue;
		const group = item as Record<string, unknown>;
		const name = typeof group.name === "string" ? group.name.trim() : "";
		if (!name) continue;
		const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
		const buckets: EngineQuotaBucket[] = [];
		for (const rawBucket of rawBuckets) {
			if (!rawBucket || typeof rawBucket !== "object") continue;
			const bucket = rawBucket as Record<string, unknown>;
			const fraction = clampFraction(bucket.remaining_fraction ?? bucket.remainingFraction);
			if (fraction === null) continue;
			const bucketName = typeof bucket.name === "string" && bucket.name.trim() !== "" ? bucket.name.trim() : "Quota";
			const id =
				typeof bucket.id === "string" && bucket.id.trim() !== ""
					? bucket.id.trim()
					: `${name}:${bucketName}`.toLowerCase();
			buckets.push({
				id,
				name: bucketName,
				...(typeof bucket.window === "string" && bucket.window.trim() !== "" ? { window: bucket.window.trim() } : {}),
				...(typeof bucket.description === "string" && bucket.description.trim() !== ""
					? { description: bucket.description.trim() }
					: {}),
				remainingFraction: fraction,
				remainingPercent: Math.round(fraction * 100),
				resetAt: parseResetAt(bucket.reset_time ?? bucket.resetTime),
			});
		}
		if (buckets.length === 0) continue;
		groups.push({
			name,
			...(typeof group.description === "string" && group.description.trim() !== ""
				? { description: group.description.trim() }
				: {}),
			buckets,
		});
	}
	if (groups.length === 0) return null;
	return {
		engine: "agy",
		fetchedAt,
		...(typeof data.description === "string" && data.description.trim() !== ""
			? { description: data.description.trim() }
			: {}),
		groups,
	};
}

function runAgyUsageCli(bin: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const command = resolveCli(bin, ["usage", "--json"], process.env);
		const child = spawn(command.file, command.args, {
			...command.options,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			killTree(child);
			reject(new Error("查询 Antigravity 额度超时（agy usage --json）"));
		}, timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code !== 0) {
				reject(new Error((stderr || stdout).trim() || `agy usage 退出码 ${code}`));
				return;
			}
			resolve(stdout);
		});
	});
}

function readDiskQuotaCache(file: string | undefined, now: number): EngineQuotaView | null {
	if (!file || !existsSync(file)) return null;
	const loaded = readJsonObject(file);
	if (!("json" in loaded)) return null;
	const root = loaded.json;
	const fetchedAt = typeof root.fetchedAt === "number" && Number.isFinite(root.fetchedAt) ? root.fetchedAt : 0;
	if (fetchedAt <= 0 || now - fetchedAt > DISK_CACHE_MAX_AGE_MS) return null;
	if (root.engine !== "agy" || !Array.isArray(root.groups) || root.groups.length === 0) return null;
	const parsed = parseAgyUsageOutput(JSON.stringify({ data: root }), fetchedAt);
	return parsed;
}

function writeDiskQuotaCache(file: string | undefined, view: EngineQuotaView): void {
	if (!file) return;
	try {
		writeJsonObject(file, {
			engine: view.engine,
			fetchedAt: view.fetchedAt,
			...(view.description ? { description: view.description } : {}),
			groups: view.groups,
		});
	} catch {
		// 磁盘缓存写失败不影响主流程
	}
}

export type AgyUsageFetcher = ((options?: { force?: boolean }) => Promise<EngineQuotaView>) & {
	/** 非阻塞后台预热（启动 / 切引擎 / 回合结束后调用），失败静默吞掉 */
	warm: (options?: { minIntervalMs?: number }) => void;
	/** 同步读取当前缓存（无缓存返回 null） */
	peek: () => EngineQuotaView | null;
};

/** 创建带磁盘缓存、后台预热与 SWR 秒出策略的 Antigravity 额度查询器 */
export function createAgyUsageFetcher(
	options: {
		bin?: string;
		timeoutMs?: number;
		/** 可选磁盘缓存文件（重启后首屏秒出旧缓存，同时后台刷新） */
		cacheFile?: string;
		/** 覆盖保鲜时长（毫秒，默认 30 秒，便于测试） */
		freshTtlMs?: number;
		/** 注入时钟（便于测试） */
		now?: () => number;
		/** 注入 CLI 执行器（便于测试） */
		runCli?: (bin: string, timeoutMs: number) => Promise<string>;
	} = {},
): AgyUsageFetcher {
	const bin = options.bin ?? "agy";
	const timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
	const freshTtlMs = options.freshTtlMs ?? FRESH_TTL_MS;
	const clock = options.now ?? (() => Date.now());
	const runCli = options.runCli ?? runAgyUsageCli;

	let cached: EngineQuotaView | null = readDiskQuotaCache(options.cacheFile, clock());
	let inflight: Promise<EngineQuotaView> | null = null;
	let lastRefreshStartedAt = 0;

	const startRefresh = (): Promise<EngineQuotaView> => {
		if (inflight) return inflight;
		lastRefreshStartedAt = clock();
		inflight = (async () => {
			try {
				const stdout = await runCli(bin, timeoutMs);
				const parsed = parseAgyUsageOutput(stdout, clock());
				if (!parsed) throw new Error("agy usage 返回格式无法解析");
				cached = parsed;
				writeDiskQuotaCache(options.cacheFile, parsed);
				return { ...parsed, stale: false, refreshing: false };
			} catch (error) {
				throw new Error(friendlyAgyError(error));
			} finally {
				inflight = null;
			}
		})();
		return inflight;
	};

	const triggerBackgroundRefresh = (): void => {
		void startRefresh().catch(() => undefined);
	};

	const fetchQuota = (async (callOptions?: { force?: boolean }): Promise<EngineQuotaView> => {
		const force = callOptions?.force === true;
		const now = clock();

		// 1. 强制刷新：若后台已在拉直接复用同一个进程，否则立刻重拉
		if (force) {
			return startRefresh();
		}

		// 2. 保鲜期内（默认 30 秒）：直接秒返
		if (cached && now - cached.fetchedAt < freshTtlMs) {
			return { ...cached, stale: false, refreshing: inflight !== null };
		}

		// 3. SWR 秒出：有旧缓存先立刻返回，同时后台静默拉取最新数据
		if (cached) {
			triggerBackgroundRefresh();
			return { ...cached, stale: true, refreshing: true };
		}

		// 4. 首次冷启动（内存和磁盘都没有缓存）：等待本次拉取结果
		return startRefresh();
	}) as AgyUsageFetcher;

	fetchQuota.warm = (warmOptions) => {
		const minIntervalMs = warmOptions?.minIntervalMs ?? DEFAULT_WARM_MIN_INTERVAL_MS;
		const now = clock();
		if (inflight) return;
		if (lastRefreshStartedAt > 0 && now - lastRefreshStartedAt < minIntervalMs) return;
		if (cached && now - cached.fetchedAt < minIntervalMs) return;
		triggerBackgroundRefresh();
	};

	fetchQuota.peek = () => (cached ? { ...cached } : null);

	return fetchQuota;
}
