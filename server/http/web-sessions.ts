/**
 * 远程浏览器会话存储（`<dataDir>/web-sessions.json`，权限 0600）。
 *
 * 安全设计（防 Cookie 盗用 & 支持像手机设备一样单端踢下线）：
 *   1. **高熵独立会话令牌**：每次浏览器登录签发 256-bit 随机 `s.<token>`，磁盘只存 `sha256` 哈希，
 *      踢下线时直接删掉该记录并秒断其活跃 WebSocket，不影响其他已登录设备；
 *   2. **设备特征绑定**：登录时固化当时的 IP、通道（是否经公网中继）以及客户端特征指纹
 *      （归一化 OS + 浏览器内核 + Sec-CH-UA 平台/移动标识）。后续每次校验 Cookie 都必须匹配
 *      特征指纹与通道——即便 Cookie 被盗，在 curl / 脚本 / 其他系统或浏览器里重放也会立即被拒；
 *   3. **主密码联动**：同时校验 `passwordHash`，一旦修改主密码，旧密码签发的全部会话自动失效。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_FILE_MODE = 0o600;
const STORE_VERSION = 2;
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_WEB_SESSIONS = 64;
const LAST_USED_FLUSH_INTERVAL_MS = 60_000;

export type ClientTraits = {
	userAgent?: string;
	secChUaPlatform?: string;
	secChUaMobile?: string;
};

type StoredWebSessionRecord = {
	id: string;
	tokenHash: string;
	passwordHash: string;
	/** 登录时的客户端设备特征指纹（OS + 浏览器家族 + CH 平台特征哈希） */
	fingerprint: string;
	/** 登录当时的完整 IP */
	loginAddress: string;
	/** 最近活跃时的完整 IP */
	address: string;
	viaRelay: boolean;
	device: string;
	userAgent?: string;
	host?: string;
	createdAt: number;
	lastUsedAt: number;
	expiresAt: number;
};

type StoredWebSessionsFile = {
	version: number;
	sessions: StoredWebSessionRecord[];
};

export type WebSessionView = {
	id: string;
	loginAddress: string;
	address: string;
	viaRelay: boolean;
	device: string;
	host?: string;
	createdAt: number;
	lastUsedAt: number;
	expiresAt: number;
};

export type VerifyWebSessionResult =
	| { ok: true; session: WebSessionView }
	| { ok: false; reason: "missing" | "expired" | "password_changed" | "fingerprint_mismatch" | "channel_mismatch" };

export type WebSessionStore = {
	list(): WebSessionView[];
	count(): number;
	issueSession(input: {
		password: string;
		address: string;
		viaRelay: boolean;
		traits?: ClientTraits;
		host?: string;
	}): { token: string; session: WebSessionView };
	verifyToken(
		rawToken: string,
		input: {
			password: string | null;
			address?: string;
			viaRelay?: boolean;
			traits?: ClientTraits;
			host?: string;
		},
	): VerifyWebSessionResult;
	revoke(id: string): WebSessionView | null;
	revokeByToken(rawToken: string): WebSessionView | null;
	revokeAll(exceptId?: string): WebSessionView[];
};

/** 去掉 IPv4-mapped IPv6 前缀（`::ffff:1.2.3.4` → `1.2.3.4`），让日志和界面显示干净完整的 IP */
export function normalizeClientIp(raw: string | undefined): string {
	if (!raw) return "unknown";
	const trimmed = raw.trim();
	if (trimmed === "") return "unknown";
	if (trimmed.toLowerCase().startsWith("::ffff:")) {
		const ipv4 = trimmed.slice(7).trim();
		if (ipv4 !== "") return ipv4;
	}
	return trimmed;
}

function headerFirst(value: string | string[] | undefined): string | undefined {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value[0];
	return undefined;
}

/** 从 HTTP/WS 请求头提取用于绑定会话的客户端特征（不含会随子版本漂移的精确版本号） */
export function extractClientTraits(headers: Record<string, string | string[] | undefined>): ClientTraits {
	const userAgent = headerFirst(headers["user-agent"]);
	const secChUaPlatform = headerFirst(headers["sec-ch-ua-platform"]);
	const secChUaMobile = headerFirst(headers["sec-ch-ua-mobile"]);
	return {
		...(userAgent ? { userAgent } : {}),
		...(secChUaPlatform ? { secChUaPlatform } : {}),
		...(secChUaMobile ? { secChUaMobile } : {}),
	};
}

function detectOsFamily(ua: string): string {
	if (/iPhone/i.test(ua)) return "iPhone";
	if (/iPad/i.test(ua)) return "iPad";
	if (/Android/i.test(ua)) return "Android";
	if (/Macintosh|Mac OS X/i.test(ua)) return "macOS";
	if (/Windows/i.test(ua)) return "Windows";
	if (/Linux/i.test(ua)) return "Linux";
	return "";
}

function detectBrowserFamily(ua: string): string {
	if (/MicroMessenger/i.test(ua)) return "微信";
	if (/DingTalk/i.test(ua)) return "钉钉";
	if (/Edg\//i.test(ua)) return "Edge";
	if (/OPR\/|Opera/i.test(ua)) return "Opera";
	if (/Firefox\/|FxiOS\//i.test(ua)) return "Firefox";
	if (/CriOS\/|Chrome\//i.test(ua)) return "Chrome";
	if (/Safari\//i.test(ua)) return "Safari";
	if (/curl\//i.test(ua)) return "curl";
	if (/python-requests|httpx|urllib/i.test(ua)) return "Python";
	if (/node|undici/i.test(ua)) return "Node";
	return "";
}

/** 把 User-Agent 浓缩成易读的「系统 · 浏览器」设备摘要 */
export function parseUserAgentSummary(raw: string | undefined): string {
	if (!raw || raw.trim() === "") return "未知设备";
	const ua = raw.trim();
	const os = detectOsFamily(ua);
	const browser = detectBrowserFamily(ua);
	if (os && browser) return `${os} · ${browser}`;
	if (browser) return browser;
	if (os) return os;
	return ua.slice(0, 32);
}

/**
 * 计算稳定的客户端设备特征指纹：
 *   - 同一台设备正常浏览器小版本升级不会变（不把 `134.0.6998.89` 这种补丁号算进去）；
 *   - 但换设备、换系统、换浏览器或拿去 curl / Python 脚本重放 Cookie 会立刻失配被拒。
 */
export function buildClientFingerprint(traits: ClientTraits | undefined): string {
	const ua = (traits?.userAgent ?? "").trim();
	const os = detectOsFamily(ua) || "unknown-os";
	const browser = detectBrowserFamily(ua) || (ua === "" ? "empty-ua" : ua.slice(0, 40).toLowerCase());
	// 注：WebSocket 握手可能不发 sec-ch-ua-*，所以只用 UA 归一化家族 + 关键平台特征（两者均在 HTTP 与 WS 稳定一致）
	// 若请求显式携带 sec-ch-ua-platform 且与 UA 声明的系统家族冲突，会在指纹里体现为异常值
	const chPlatform = (traits?.secChUaPlatform ?? "").replace(/^"|"$/g, "").trim().toLowerCase();
	const platformConflict =
		chPlatform !== "" &&
		((os === "macOS" && !chPlatform.includes("mac")) ||
			(os === "Windows" && !chPlatform.includes("win")) ||
			(os === "Android" && !chPlatform.includes("android")) ||
			((os === "iPhone" || os === "iPad") && !chPlatform.includes("ios") && !chPlatform.includes("ipados")));
	const material = `${os}|${browser}|${platformConflict ? `conflict:${chPlatform}` : "ok"}`;
	return sha256Hex("pop-agent-fp", material);
}

function sha256Hex(domain: string, value: string): string {
	return createHash("sha256").update(`${domain}:${value}`).digest("hex");
}

function hashSessionToken(rawToken: string): string {
	return sha256Hex("pop-agent-web-session", rawToken);
}

function hashPassword(password: string): string {
	return sha256Hex("pop-agent-web-pass", password);
}

function constantTimeHexEqual(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function sanitizeShort(raw: string | undefined, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxChars);
	return cleaned === "" ? undefined : cleaned;
}

function toView(record: StoredWebSessionRecord): WebSessionView {
	return {
		id: record.id,
		loginAddress: record.loginAddress,
		address: record.address,
		viaRelay: record.viaRelay,
		device: record.device,
		...(record.host ? { host: record.host } : {}),
		createdAt: record.createdAt,
		lastUsedAt: record.lastUsedAt,
		expiresAt: record.expiresAt,
	};
}

function readSessionsFile(file: string, now: number): StoredWebSessionRecord[] {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (raw === null || typeof raw !== "object") return [];
		const list = (raw as Partial<StoredWebSessionsFile>).sessions;
		if (!Array.isArray(list)) return [];
		const out: StoredWebSessionRecord[] = [];
		for (const item of list) {
			if (item === null || typeof item !== "object") continue;
			const rec = item as Partial<StoredWebSessionRecord>;
			if (
				typeof rec.id !== "string" ||
				rec.id === "" ||
				typeof rec.tokenHash !== "string" ||
				rec.tokenHash === "" ||
				typeof rec.passwordHash !== "string" ||
				rec.passwordHash === "" ||
				typeof rec.address !== "string" ||
				typeof rec.createdAt !== "number" ||
				!Number.isFinite(rec.createdAt) ||
				typeof rec.lastUsedAt !== "number" ||
				!Number.isFinite(rec.lastUsedAt) ||
				typeof rec.expiresAt !== "number" ||
				!Number.isFinite(rec.expiresAt) ||
				rec.expiresAt <= now
			) {
				continue;
			}
			const cleanAddress = normalizeClientIp(rec.address);
			const loginAddress =
				typeof rec.loginAddress === "string" && rec.loginAddress !== ""
					? normalizeClientIp(rec.loginAddress)
					: cleanAddress;
			const userAgent = typeof rec.userAgent === "string" && rec.userAgent !== "" ? rec.userAgent : undefined;
			const fingerprint =
				typeof rec.fingerprint === "string" && rec.fingerprint !== ""
					? rec.fingerprint
					: buildClientFingerprint(userAgent ? { userAgent } : undefined);
			out.push({
				id: rec.id,
				tokenHash: rec.tokenHash,
				passwordHash: rec.passwordHash,
				fingerprint,
				loginAddress,
				address: cleanAddress,
				viaRelay: rec.viaRelay === true,
				device: typeof rec.device === "string" && rec.device !== "" ? rec.device : parseUserAgentSummary(userAgent),
				...(userAgent ? { userAgent } : {}),
				...(typeof rec.host === "string" && rec.host !== "" ? { host: rec.host } : {}),
				createdAt: rec.createdAt,
				lastUsedAt: rec.lastUsedAt,
				expiresAt: rec.expiresAt,
			});
		}
		return out;
	} catch {
		return [];
	}
}

export function createWebSessionStore(
	options: {
		file?: string;
		now?: () => number;
		ttlMs?: number;
		onRevoke?: (sessionId: string) => void;
	} = {},
): WebSessionStore {
	const clock = options.now ?? (() => Date.now());
	const ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
	let sessions: StoredWebSessionRecord[] = options.file ? readSessionsFile(options.file, clock()) : [];
	const lastFlushedAt = new Map<string, number>();

	function persist(): void {
		if (!options.file) return;
		try {
			mkdirSync(dirname(options.file), { recursive: true });
			const tmp = `${options.file}.tmp`;
			const shape: StoredWebSessionsFile = { version: STORE_VERSION, sessions };
			writeFileSync(tmp, JSON.stringify(shape, null, 2), { encoding: "utf8", mode: SECRET_FILE_MODE });
			if (process.platform !== "win32") chmodSync(tmp, SECRET_FILE_MODE);
			renameSync(tmp, options.file);
		} catch {
			// 写盘失败不阻断当前会话运行
		}
	}

	function pruneExpired(now: number): boolean {
		const before = sessions.length;
		const expired: string[] = [];
		sessions = sessions.filter((item) => {
			if (item.expiresAt <= now) {
				expired.push(item.id);
				return false;
			}
			return true;
		});
		if (expired.length > 0) {
			for (const id of expired) lastFlushedAt.delete(id);
			persist();
		}
		return sessions.length !== before;
	}

	return {
		list() {
			pruneExpired(clock());
			return [...sessions].sort((a, b) => b.lastUsedAt - a.lastUsedAt).map(toView);
		},

		count() {
			pruneExpired(clock());
			return sessions.length;
		},

		issueSession(input) {
			const now = clock();
			pruneExpired(now);
			const token = randomBytes(32).toString("base64url");
			const id = `ws_${randomBytes(6).toString("hex")}`;
			const address = normalizeClientIp(input.address);
			const userAgent = sanitizeShort(input.traits?.userAgent, 180);
			const host = sanitizeShort(input.host, 120);
			const fingerprint = buildClientFingerprint(input.traits);
			const record: StoredWebSessionRecord = {
				id,
				tokenHash: hashSessionToken(token),
				passwordHash: hashPassword(input.password),
				fingerprint,
				loginAddress: address,
				address,
				viaRelay: input.viaRelay === true,
				device: parseUserAgentSummary(userAgent),
				...(userAgent ? { userAgent } : {}),
				...(host ? { host } : {}),
				createdAt: now,
				lastUsedAt: now,
				expiresAt: now + ttlMs,
			};
			sessions.push(record);
			if (sessions.length > MAX_WEB_SESSIONS) {
				sessions.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
				const dropped = sessions.splice(MAX_WEB_SESSIONS);
				for (const item of dropped) {
					lastFlushedAt.delete(item.id);
					options.onRevoke?.(item.id);
				}
			}
			lastFlushedAt.set(id, now);
			persist();
			return { token, session: toView(record) };
		},

		verifyToken(rawToken, input) {
			if (!input.password) return { ok: false, reason: "password_changed" };
			const trimmed = rawToken.trim();
			if (trimmed === "") return { ok: false, reason: "missing" };
			const now = clock();
			pruneExpired(now);
			const candidateHash = hashSessionToken(trimmed);
			const expectedPassHash = hashPassword(input.password);
			let matched: StoredWebSessionRecord | null = null;
			for (const record of sessions) {
				if (constantTimeHexEqual(record.tokenHash, candidateHash) && matched === null) {
					matched = record;
				}
			}
			if (matched === null) return { ok: false, reason: "missing" };
			if (matched.expiresAt <= now) return { ok: false, reason: "expired" };
			if (!constantTimeHexEqual(matched.passwordHash, expectedPassHash)) {
				return { ok: false, reason: "password_changed" };
			}
			// 通道绑定：通过公网中继签发的 Cookie 不能被盗用到直连通道重放，反之亦然
			if (typeof input.viaRelay === "boolean" && input.viaRelay !== matched.viaRelay) {
				return { ok: false, reason: "channel_mismatch" };
			}
			// 设备特征指纹绑定：盗用 Cookie 到 curl / 脚本 / 其他系统或浏览器重放时直接拒绝
			if (input.traits !== undefined) {
				const candidateFp = buildClientFingerprint(input.traits);
				if (!constantTimeHexEqual(matched.fingerprint, candidateFp)) {
					return { ok: false, reason: "fingerprint_mismatch" };
				}
			}

			const cleanAddress = input.address ? normalizeClientIp(input.address) : undefined;
			const addressChanged = cleanAddress !== undefined && cleanAddress !== "unknown" && cleanAddress !== matched.address;
			matched.lastUsedAt = now;
			matched.expiresAt = now + ttlMs;
			if (cleanAddress !== undefined && cleanAddress !== "unknown") matched.address = cleanAddress;
			if (input.host) {
				const cleanHost = sanitizeShort(input.host, 120);
				if (cleanHost) matched.host = cleanHost;
			}
			const prevFlush = lastFlushedAt.get(matched.id) ?? 0;
			if (addressChanged || now - prevFlush >= LAST_USED_FLUSH_INTERVAL_MS) {
				lastFlushedAt.set(matched.id, now);
				persist();
			}
			return { ok: true, session: toView(matched) };
		},

		revoke(id) {
			const idx = sessions.findIndex((item) => item.id === id);
			if (idx < 0) return null;
			const [removed] = sessions.splice(idx, 1);
			lastFlushedAt.delete(removed.id);
			persist();
			options.onRevoke?.(removed.id);
			return toView(removed);
		},

		revokeByToken(rawToken) {
			const trimmed = rawToken.trim();
			if (trimmed === "") return null;
			const candidateHash = hashSessionToken(trimmed);
			let matched: StoredWebSessionRecord | null = null;
			for (const record of sessions) {
				if (constantTimeHexEqual(record.tokenHash, candidateHash) && matched === null) {
					matched = record;
				}
			}
			if (!matched) return null;
			return this.revoke(matched.id);
		},

		revokeAll(exceptId) {
			const removed: StoredWebSessionRecord[] = [];
			sessions = sessions.filter((item) => {
				if (exceptId && item.id === exceptId) return true;
				removed.push(item);
				return false;
			});
			if (removed.length === 0) return [];
			for (const item of removed) lastFlushedAt.delete(item.id);
			persist();
			for (const item of removed) options.onRevoke?.(item.id);
			return removed.map(toView);
		},
	};
}
