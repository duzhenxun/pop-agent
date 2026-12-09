/**
 * 访问密码（「设置 → 远程」里那个输入框）：只在**本机**能读状态 / 改密码。
 *
 * 为什么要有它（用户 2026-10-30）：
 *   「需要远程访问时，那个密码不用系统变量；密码保存在 ~/.pop-agent 下面的配置里，
 *     在访问 127.0.0.1 时于 设置/远程 里增加密码输入框进行设置。」
 *
 * 服务端（`server/http/auth-routes.ts`）：
 *   - GET  谁都能问，只回 `{ set }` 与登录保护阀值，绝不回显密码；
 *   - POST 本机直接改（落盘到 `<dataDir>/password`，立即生效）；远程改必须带上 `currentPassword`，
 *     对不上就 401 并计入登录锁。远程还没设过密码时不许远程来设。
 */
import { tNow } from "./use-language.ts";

/** 「登录保护」的两个旋钮：连续输错几次 → 暂停多少分钟（服务端默认 3 / 30） */
export type LoginGuardSettings = { maxFailures: number; lockMinutes: number };

export const DEFAULT_LOGIN_GUARD_SETTINGS: LoginGuardSettings = { maxFailures: 3, lockMinutes: 30 };

/** 「读状态」带回登录保护阀值 + 二次验证开没开 + 是否经由公网中继进入；「改密码」只关心成没成 */
type PasswordResult =
	| { ok: true; set: boolean; guard: LoginGuardSettings; totp: boolean; viaRelay: boolean }
	| { ok: false; error: string };
type PasswordSaveResult = { ok: true } | { ok: false; error: string };

/** 把服务端回的两个数字读出来；旧版服务端没这两项时用默认值（不报错） */
function guardOf(body: Record<string, unknown> | null): LoginGuardSettings {
	const maxFailures =
		typeof body?.maxFailures === "number" ? body.maxFailures : DEFAULT_LOGIN_GUARD_SETTINGS.maxFailures;
	const lockMinutes =
		typeof body?.lockMinutes === "number" ? body.lockMinutes : DEFAULT_LOGIN_GUARD_SETTINGS.lockMinutes;
	return { maxFailures, lockMinutes };
}

/** 从响应里取 body；取不到（HTML / 网络层问题）时给 null，不抛错 */
async function readBody(response: Response): Promise<Record<string, unknown> | null> {
	try {
		const body: unknown = await response.json();
		return body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function errorOf(body: Record<string, unknown> | null, status: number): string {
	return typeof body?.error === "string" && body.error !== ""
		? body.error
		: tNow(`请求失败（HTTP ${status}）`, `Request failed (HTTP ${status})`);
}

/** 现在有没有设访问密码（只回布尔值）+ 「登录保护」当前的阀值 */
export async function fetchAccessPasswordStatus(): Promise<PasswordResult> {
	try {
		const response = await fetch("/api/auth/password", { cache: "no-store", credentials: "same-origin" });
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		// 旧版服务端没有 totp / viaRelay 时安全回落为 false
		return {
			ok: true,
			set: body.set === true,
			guard: guardOf(body),
			totp: body.totp === true,
			viaRelay: body.viaRelay === true,
		};
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

/**
 * 设置 / 修改访问密码：保存后立即生效（服务端写 `<dataDir>/password` 并换掉内存里的那份）。
 * 远程改密码要带上 `currentPassword`（当前密码），本机不用。
 * 长度校验服务端也有一份（4–200）；这里先挡一下，省一次往返。
 */
export async function saveAccessPassword(
	password: string,
	currentPassword?: string,
	code?: string,
): Promise<PasswordSaveResult> {
	try {
		const payload: { password: string; currentPassword?: string; code?: string } = { password };
		if (currentPassword !== undefined) payload.currentPassword = currentPassword;
		if (code !== undefined && code.trim() !== "") payload.code = code.trim();
		const response = await fetch("/api/auth/password", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

/** 登录活动中的一条（设置 → 远程 的那一列） */
export type LoginActivityChannel = "relay_web" | "direct_web" | "mobile_app" | "basic";

export type LoginActivityEntry = {
	at: number;
	address: string;
	kind: "success" | "failure" | "locked" | "revoked";
	attempts?: number;
	lockMinutes?: number;
	viaRelay?: boolean;
	channel?: LoginActivityChannel;
	device?: string;
	detail?: string;
};

type LoginActivityResult = { ok: true; entries: LoginActivityEntry[] } | { ok: false; error: string };

/** 读登录活动（服务端已经按**最新在最前面**排好，这里不再排） */
export async function fetchLoginActivity(): Promise<LoginActivityResult> {
	try {
		const response = await fetch("/api/auth/activity", { cache: "no-store", credentials: "same-origin" });
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		const raw = Array.isArray(body.entries) ? body.entries : [];
		const entries: LoginActivityEntry[] = [];
		for (const item of raw) {
			if (item === null || typeof item !== "object") continue;
			const record = item as Record<string, unknown>;
			const kind = record.kind;
			if (kind !== "success" && kind !== "failure" && kind !== "locked" && kind !== "revoked") continue;
			if (typeof record.at !== "number" || typeof record.address !== "string") continue;
			const channel =
				record.channel === "relay_web" ||
				record.channel === "direct_web" ||
				record.channel === "mobile_app" ||
				record.channel === "basic"
					? record.channel
					: undefined;
			entries.push({
				at: record.at,
				address: record.address,
				kind,
				...(typeof record.attempts === "number" ? { attempts: record.attempts } : {}),
				...(typeof record.lockMinutes === "number" ? { lockMinutes: record.lockMinutes } : {}),
				...(record.viaRelay === true ? { viaRelay: true } : {}),
				...(channel ? { channel } : {}),
				...(typeof record.device === "string" && record.device !== "" ? { device: record.device } : {}),
				...(typeof record.detail === "string" && record.detail !== "" ? { detail: record.detail } : {}),
			});
		}
		return { ok: true, entries };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

/**
 * 保存「登录保护」（连续错几次 / 暂停多久）。
 *
 * 只在本机能改（服务端 `POST /api/auth/guard` 也只认本机），改完落盘、立即生效：
 * 已经在锁里的来源不会因为改了数字而解开（改密码才会 `clearAll`）。
 * 范围校验客户端先挡一道，省一次往返（服务端 `login-guard.ts` 里还有一份）。
 */
export async function saveLoginGuard(
	settings: LoginGuardSettings,
): Promise<{ ok: true; guard: LoginGuardSettings } | { ok: false; error: string }> {
	try {
		const response = await fetch("/api/auth/guard", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(settings),
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true, guard: guardOf(body) };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

// ---------------------------------------------------------------------------
// 身份验证器（TOTP）：设置 → 远程 → 密码下面那一块
// ---------------------------------------------------------------------------

export type TotpSetup = { secret: string; secretFormatted: string; otpauthUrl: string };
type TotpResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * 开始绑定：服务端生成一把待验证的密钥，回二维码里要用的 otpauth 地址。
 *
 * 只在本机能调（服务端 `POST /api/auth/totp/setup` 对远程是 403）——
 * 验证器是用来防「密码被别人知道了」的，能远程绑定就等于能远程把它关掉。
 */
export async function startTotpSetup(): Promise<TotpResult<{ setup: TotpSetup }>> {
	try {
		const response = await fetch("/api/auth/totp/setup", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		const secret = typeof body.secret === "string" ? body.secret : "";
		const otpauthUrl = typeof body.otpauthUrl === "string" ? body.otpauthUrl : "";
		if (secret === "" || otpauthUrl === "") {
			return { ok: false, error: tNow("服务端没给密钥，请重试", "The server didn't return a secret — try again") };
		}
		return {
			ok: true,
			setup: {
				secret,
				secretFormatted: typeof body.secretFormatted === "string" ? body.secretFormatted : secret,
				otpauthUrl,
			},
		};
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

/** 用验证器里的一串码确认绑定（对不上就 400，服务端不会丢掉待绑定的密钥） */
export async function enableTotp(code: string): Promise<TotpResult> {
	try {
		const response = await fetch("/api/auth/totp/enable", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

/** 关掉二次验证（本机操作；服务端不需要再验一次码） */
export async function disableTotp(): Promise<TotpResult> {
	try {
		const response = await fetch("/api/auth/totp/disable", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

// ---------------------------------------------------------------------------
// 手机 App 扫码配对与已配对设备管理（Bearer Token，单端踢下线）
// ---------------------------------------------------------------------------

export type PairedDevice = {
	id: string;
	name: string;
	platform?: string;
	createdAt: number;
	lastUsedAt: number;
	lastAddress?: string;
};

export type PairingTicket = {
	id: string;
	code: string;
	createdAt: number;
	expiresAt: number;
	expiresInSeconds: number;
	payload: string;
	serverUrl?: string;
};

export async function fetchPairedDevices(): Promise<
	{ ok: true; devices: PairedDevice[]; defaultServerUrl?: string } | { ok: false; error: string }
> {
	try {
		const response = await fetch("/api/auth/devices", { cache: "no-store", credentials: "same-origin" });
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		const raw = Array.isArray(body.devices) ? body.devices : [];
		const devices: PairedDevice[] = [];
		for (const item of raw) {
			if (item === null || typeof item !== "object") continue;
			const record = item as Record<string, unknown>;
			if (
				typeof record.id !== "string" ||
				typeof record.name !== "string" ||
				typeof record.createdAt !== "number" ||
				typeof record.lastUsedAt !== "number"
			) {
				continue;
			}
			devices.push({
				id: record.id,
				name: record.name,
				createdAt: record.createdAt,
				lastUsedAt: record.lastUsedAt,
				...(typeof record.platform === "string" && record.platform !== "" ? { platform: record.platform } : {}),
				...(typeof record.lastAddress === "string" && record.lastAddress !== ""
					? { lastAddress: record.lastAddress }
					: {}),
			});
		}
		const defaultServerUrl =
			typeof body.defaultServerUrl === "string" && body.defaultServerUrl !== "" ? body.defaultServerUrl : undefined;
		return { ok: true, devices, ...(defaultServerUrl ? { defaultServerUrl } : {}) };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function createPairingTicket(
	serverUrl?: string,
): Promise<{ ok: true; ticket: PairingTicket } | { ok: false; error: string }> {
	try {
		const payload: { serverUrl?: string } = {};
		if (typeof serverUrl === "string" && serverUrl.trim() !== "") payload.serverUrl = serverUrl.trim();
		const response = await fetch("/api/auth/pair/create", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		if (
			typeof body.id !== "string" ||
			typeof body.code !== "string" ||
			typeof body.payload !== "string" ||
			typeof body.expiresAt !== "number"
		) {
			return { ok: false, error: tNow("服务端没返回配对码，请重试", "Server did not return a pairing code") };
		}
		return {
			ok: true,
			ticket: {
				id: body.id,
				code: body.code,
				createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
				expiresAt: body.expiresAt,
				expiresInSeconds: typeof body.expiresInSeconds === "number" ? body.expiresInSeconds : 120,
				payload: body.payload,
				...(typeof body.serverUrl === "string" && body.serverUrl !== "" ? { serverUrl: body.serverUrl } : {}),
			},
		};
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function revokePairedDevice(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const response = await fetch(`/api/auth/devices/${encodeURIComponent(id)}`, {
			method: "DELETE",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function revokeAllPairedDevices(): Promise<
	{ ok: true; revoked: number } | { ok: false; error: string }
> {
	try {
		const response = await fetch("/api/auth/devices/revoke-all", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true, revoked: typeof body.revoked === "number" ? body.revoked : 0 };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

// ---------------------------------------------------------------------------
// 远程浏览器登录会话管理（公网中继网址 / 网页直连，支持像设备一样单端踢下线）
// ---------------------------------------------------------------------------

export type WebSession = {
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

export async function fetchWebSessions(): Promise<
	{ ok: true; sessions: WebSession[]; currentSessionId?: string } | { ok: false; error: string }
> {
	try {
		const response = await fetch("/api/auth/web-sessions", { cache: "no-store", credentials: "same-origin" });
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		const raw = Array.isArray(body.sessions) ? body.sessions : [];
		const sessions: WebSession[] = [];
		for (const item of raw) {
			if (item === null || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (
				typeof rec.id !== "string" ||
				typeof rec.address !== "string" ||
				typeof rec.device !== "string" ||
				typeof rec.createdAt !== "number" ||
				typeof rec.lastUsedAt !== "number" ||
				typeof rec.expiresAt !== "number"
			) {
				continue;
			}
			sessions.push({
				id: rec.id,
				loginAddress: typeof rec.loginAddress === "string" && rec.loginAddress !== "" ? rec.loginAddress : rec.address,
				address: rec.address,
				viaRelay: rec.viaRelay === true,
				device: rec.device,
				...(typeof rec.host === "string" && rec.host !== "" ? { host: rec.host } : {}),
				createdAt: rec.createdAt,
				lastUsedAt: rec.lastUsedAt,
				expiresAt: rec.expiresAt,
			});
		}
		const currentSessionId =
			typeof body.currentSessionId === "string" && body.currentSessionId !== "" ? body.currentSessionId : undefined;
		return { ok: true, sessions, ...(currentSessionId ? { currentSessionId } : {}) };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function revokeWebSession(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const response = await fetch(`/api/auth/web-sessions/${encodeURIComponent(id)}`, {
			method: "DELETE",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function revokeAllWebSessions(): Promise<
	{ ok: true; revoked: number } | { ok: false; error: string }
> {
	try {
		const response = await fetch("/api/auth/web-sessions/revoke-all", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true, revoked: typeof body.revoked === "number" ? body.revoked : 0 };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

// ---------------------------------------------------------------------------
// 官方公网 Relay 中继连接状态与开关
// ---------------------------------------------------------------------------

export type RelayStatus = {
	state: "disabled" | "connecting" | "connected" | "reconnecting" | "error";
	enabled: boolean;
	relayUrl: string | null;
	defaultRelayUrl: string;
	hostId: string;
	publicUrl: string | null;
	lastError: string | null;
	country: string | null;
	colo: string | null;
	rttMs: number | null;
	rttUpdatedAt: number | null;
};

export type RelayLatencyResult = {
	ok: true;
	reconnected: boolean;
	rttMs: number | null;
	minRttMs: number | null;
	maxRttMs: number | null;
	jitterMs: number | null;
	samples: number[];
	edgeRttMs: number | null;
	status: RelayStatus;
};

function parseRelayStatus(body: Record<string, unknown>, fallbackDefault = "https://relay.xs25.cn"): RelayStatus {
	const rawState = body.state;
	const state: RelayStatus["state"] =
		rawState === "connecting" || rawState === "connected" || rawState === "reconnecting" || rawState === "error"
			? rawState
			: "disabled";
	return {
		state,
		enabled: body.enabled === true,
		relayUrl: typeof body.relayUrl === "string" ? body.relayUrl : null,
		defaultRelayUrl: typeof body.defaultRelayUrl === "string" ? body.defaultRelayUrl : fallbackDefault,
		hostId: typeof body.hostId === "string" ? body.hostId : "",
		publicUrl: typeof body.publicUrl === "string" ? body.publicUrl : null,
		lastError: typeof body.lastError === "string" ? body.lastError : null,
		country: typeof body.country === "string" && body.country !== "" ? body.country : null,
		colo: typeof body.colo === "string" && body.colo !== "" ? body.colo : null,
		rttMs: typeof body.rttMs === "number" && Number.isFinite(body.rttMs) ? body.rttMs : null,
		rttUpdatedAt: typeof body.rttUpdatedAt === "number" && Number.isFinite(body.rttUpdatedAt) ? body.rttUpdatedAt : null,
	};
}

export async function fetchRelayStatus(): Promise<{ ok: true; status: RelayStatus } | { ok: false; error: string }> {
	try {
		const response = await fetch("/api/relay/status", { cache: "no-store", credentials: "same-origin" });
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		return { ok: true, status: parseRelayStatus(body) };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function testRelayLatency(): Promise<RelayLatencyResult | { ok: false; error: string; status?: RelayStatus }> {
	try {
		const response = await fetch("/api/relay/ping", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		const statusObj =
			body?.status && typeof body.status === "object" ? (body.status as Record<string, unknown>) : null;
		const parsedStatus = statusObj
			? parseRelayStatus({
					...statusObj,
					...(typeof body?.defaultRelayUrl === "string" ? { defaultRelayUrl: body.defaultRelayUrl } : {}),
				})
			: undefined;
		if (!response.ok || body?.ok !== true || !parsedStatus) {
			return {
				ok: false,
				error: errorOf(body, response.status),
				...(parsedStatus ? { status: parsedStatus } : {}),
			};
		}
		const samples = Array.isArray(body.samples)
			? body.samples.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
			: [];
		return {
			ok: true,
			reconnected: body.reconnected === true,
			rttMs: typeof body.rttMs === "number" && Number.isFinite(body.rttMs) ? body.rttMs : parsedStatus.rttMs,
			minRttMs: typeof body.minRttMs === "number" && Number.isFinite(body.minRttMs) ? body.minRttMs : null,
			maxRttMs: typeof body.maxRttMs === "number" && Number.isFinite(body.maxRttMs) ? body.maxRttMs : null,
			jitterMs: typeof body.jitterMs === "number" && Number.isFinite(body.jitterMs) ? body.jitterMs : null,
			samples,
			edgeRttMs: typeof body.edgeRttMs === "number" && Number.isFinite(body.edgeRttMs) ? body.edgeRttMs : null,
			status: parsedStatus,
		};
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}

export async function saveRelayConfig(patch: {
	enabled?: boolean;
	relayUrl?: string | null;
	wait?: boolean;
}): Promise<{ ok: true; connected: boolean; status: RelayStatus } | { ok: false; error: string }> {
	try {
		const response = await fetch("/api/relay/config", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(patch),
			cache: "no-store",
			credentials: "same-origin",
		});
		const body = await readBody(response);
		if (!response.ok || body?.ok !== true) return { ok: false, error: errorOf(body, response.status) };
		const statusObj =
			body.status && typeof body.status === "object"
				? (body.status as Record<string, unknown>)
				: body;
		const status = parseRelayStatus({
			...statusObj,
			...(typeof body.defaultRelayUrl === "string" ? { defaultRelayUrl: body.defaultRelayUrl } : {}),
		});
		return { ok: true, connected: body.connected === true || status.state === "connected", status };
	} catch {
		return { ok: false, error: tNow("网络异常，请重试", "Network error — try again") };
	}
}
