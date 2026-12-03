/**
 * Antigravity 账户额度查询（官方 `agy usage --json` 子命令）。
 *
 * 实测输出（agy 1.5.x）：
 *   `command.data.groups[]` → `{ name, description, buckets: [{ id, name, description, window, remaining_fraction, reset_time }] }`
 *   当某个窗口 100% 未用时，`reset_time` 为 `"1970-01-01T00:00:00Z"`，这里归一化成 `resetAt: null`。
 *
 * 为避免切面板反复拉起子进程，结果在进程内缓存 30 秒并合并并发请求；
 * 用户点「刷新」传 `force: true` 可立即重拉。
 */
import { spawn } from "node:child_process";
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
};

const USAGE_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 30_000;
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

export type AgyUsageFetcher = (options?: { force?: boolean }) => Promise<EngineQuotaView>;

/** 创建带 30 秒缓存与并发去重的 Antigravity 额度查询器 */
export function createAgyUsageFetcher(options: { bin?: string; timeoutMs?: number } = {}): AgyUsageFetcher {
	const bin = options.bin ?? "agy";
	const timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
	let cached: EngineQuotaView | null = null;
	let inflight: Promise<EngineQuotaView> | null = null;

	return async (callOptions) => {
		const force = callOptions?.force === true;
		if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
			return cached;
		}
		if (inflight) return inflight;
		inflight = (async () => {
			try {
				const stdout = await runAgyUsageCli(bin, timeoutMs);
				const parsed = parseAgyUsageOutput(stdout, Date.now());
				if (!parsed) throw new Error("agy usage 返回格式无法解析");
				cached = parsed;
				return parsed;
			} catch (error) {
				throw new Error(friendlyAgyError(error));
			} finally {
				inflight = null;
			}
		})();
		return inflight;
	};
}
