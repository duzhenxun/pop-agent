/**
 * 登录活动记录（设置 → 远程 里那一列）：谁从哪个完整 IP 试过登录、成没成、错了几次、何时被锁/被踢。
 *
 * 几条刻意的取舍：
 *   1. **只记登录与鉴权结果**（成功 / 失败 / 被锁 / 被踢下线），不记普通页面/接口访问日志，避免刷屏；
 *   2. 落盘（`<dataDir>/login-activity.json`，保留最近 200 条）：重启后还能回溯完整 IP 与来源通道；
 *   3. 写盘是同步的：这些事件的数量被登录锁天然限制，不会出现洪水式写盘。
 */
import { existsSync } from "node:fs";
import { readJsonObject, writeJsonObject } from "../util/json-file.js";
import { normalizeClientIp } from "./web-sessions.js";

export type LoginActivityKind = "success" | "failure" | "locked" | "revoked";
export type LoginActivityChannel = "relay_web" | "direct_web" | "mobile_app" | "basic";

export type LoginActivityEntry = {
	/** 毫秒时间戳 */
	at: number;
	/** 完整来源 IP（已剥离 `::ffff:` 前缀） */
	address: string;
	kind: LoginActivityKind;
	/** 失败时：这是连续第几次错 */
	attempts?: number;
	/** 被锁时：暂停多少分钟 */
	lockMinutes?: number;
	/** 是否经由公网中继进入 */
	viaRelay?: boolean;
	/** 来源通道（公网中继 / 网页直连 / 手机 App / Basic） */
	channel?: LoginActivityChannel;
	/** 设备或浏览器摘要（如 `iPhone · Safari`、`iPhone 16 Pro`） */
	device?: string;
	/** 补充说明（如踢下线原因） */
	detail?: string;
};

const STORE_VERSION = 2;
/** 最多留多少条：一屏能看十几条，200 条够回溯好几天了 */
export const MAX_LOGIN_ACTIVITY = 200;

export type LoginActivity = {
	/** 记一条（时间默认取当下；测试里可以给） */
	record(entry: Omit<LoginActivityEntry, "at"> & { at?: number }): void;
	/** **最新的在最前面**（界面直接照着画） */
	list(): LoginActivityEntry[];
};

const VALID_KINDS = new Set<LoginActivityKind>(["success", "failure", "locked", "revoked"]);
const VALID_CHANNELS = new Set<LoginActivityChannel>(["relay_web", "direct_web", "mobile_app", "basic"]);

function sanitizeText(raw: unknown, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxChars);
	return cleaned === "" ? undefined : cleaned;
}

function readEntries(raw: unknown, limit: number): LoginActivityEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: LoginActivityEntry[] = [];
	for (const item of raw) {
		if (item === null || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0;
		const address = typeof record.address === "string" ? normalizeClientIp(record.address) : "";
		const kind = record.kind;
		if (at <= 0 || address === "") continue;
		if (typeof kind !== "string" || !VALID_KINDS.has(kind as LoginActivityKind)) continue;
		const channel =
			typeof record.channel === "string" && VALID_CHANNELS.has(record.channel as LoginActivityChannel)
				? (record.channel as LoginActivityChannel)
				: undefined;
		const device = sanitizeText(record.device, 80);
		const detail = sanitizeText(record.detail, 120);
		out.push({
			at,
			address,
			kind: kind as LoginActivityKind,
			...(typeof record.attempts === "number" ? { attempts: record.attempts } : {}),
			...(typeof record.lockMinutes === "number" ? { lockMinutes: record.lockMinutes } : {}),
			...(record.viaRelay === true ? { viaRelay: true } : {}),
			...(channel ? { channel } : {}),
			...(device ? { device } : {}),
			...(detail ? { detail } : {}),
		});
	}
	// 文件里是「新 → 旧」存的，读回来也按时间倒序，别信写入顺序
	return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

export function createLoginActivity(
	options: { file?: string; now?: () => number; limit?: number } = {},
): LoginActivity {
	const clock = options.now ?? (() => Date.now());
	const limit = options.limit ?? MAX_LOGIN_ACTIVITY;
	/** 内存里始终是「新 → 旧」 */
	let entries: LoginActivityEntry[] = [];

	if (options.file && existsSync(options.file)) {
		const loaded = readJsonObject(options.file);
		if ("json" in loaded) entries = readEntries(loaded.json.entries, limit);
		// 坏文件不硬修（`json-file` 的规矩）：这次当空表用，下次记录时才覆盖
	}

	return {
		record(entry) {
			const device = sanitizeText(entry.device, 80);
			const detail = sanitizeText(entry.detail, 120);
			const next: LoginActivityEntry = {
				at: entry.at ?? clock(),
				address: normalizeClientIp(entry.address),
				kind: entry.kind,
				...(entry.attempts !== undefined ? { attempts: entry.attempts } : {}),
				...(entry.lockMinutes !== undefined ? { lockMinutes: entry.lockMinutes } : {}),
				...(entry.viaRelay === true ? { viaRelay: true } : {}),
				...(entry.channel ? { channel: entry.channel } : {}),
				...(device ? { device } : {}),
				...(detail ? { detail } : {}),
			};
			entries = [next, ...entries].slice(0, limit);
			if (!options.file) return;
			try {
				writeJsonObject(options.file, { version: STORE_VERSION, entries });
			} catch {
				// 写不进去不该影响登录本身：内存里这份照样能在界面上看到
			}
		},
		list: () => entries.map((entry) => ({ ...entry })),
	};
}
