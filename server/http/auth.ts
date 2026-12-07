/**
 * 访问鉴权（ADR-0031，2026-10 修订）：本机直连放行，**其它来源必须输密码**。
 *
 * 登录界面是**自己渲染的页面**（`login-page.ts`），不再用浏览器原生 Basic 弹窗：
 * `POST /api/auth/login` 校验密码后种一张 **7 天**的 cookie（`auth-routes.ts`），
 * 页面 / 静态资源 / API / WS 握手全都认这张 cookie。
 * Basic 头仍然接受（curl、脚本、老客户端都还在用），只是不再拿它去触发弹窗。
 *
 * 判定顺序（先便宜后贵）：
 *   1. 来源是本机回环 → 放行（本地开发不该被打断输密码）
 *   2. 没设 `POP_AGENT_PASSWORD` → **远程一律不开放**；页面请求给「设置访问密码」页
 *      （不设完密码就没有远程访问，见下方的 forbid 分支）
 *   3. 带有效 cookie 或 Basic 凭据且密码正确 → 放行
 *   4. 其它 → 401
 *
 * 密码是**运行时可改的**（`PasswordStore`）：第一次通过页面设完就落盘并立即生效，不用重启。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { isViaRelayRequest } from "../relay/tunnel-client.js";
import { isAllowedOrigin, isLoopbackHostHeader, isSameOrigin, type OriginPolicy } from "../util/origin.js";
import type { DeviceTokenStore } from "./device-tokens.js";
import type { LoginActivity } from "./login-activity.js";
import { DEFAULT_LOGIN_GUARD, describeLockout, type LoginGuard } from "./login-guard.js";
import { renderLoginPage, renderSetupPage } from "./login-page.js";
import {
	extractClientTraits,
	normalizeClientIp,
	parseUserAgentSummary,
	type ClientTraits,
	type WebSessionStore,
} from "./web-sessions.js";

/** 登录状态的保存时长：**7 天**（每次访问顺延） */
export const AUTH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60;

/**
 * 登录成功后下发的 cookie 值：`sha256(密码)`，不含明文密码。
 *
 * 为什么需要它：**WebSocket 握手不一定带 Basic 凭据**（浏览器只在部分场景复用），
 * 但 cookie 一定会带 —— 有了它，WS 才能稳定通过鉴权。
 */
const AUTH_COOKIE = "pop-agent-auth";
const WEB_SESSION_COOKIE_PREFIX = "s.";
const DEVICE_COOKIE = "pop-agent-dev";
export const DEVICE_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
function cookieToken(password: string): string {
	return createHash("sha256").update(`pop-agent:${password}`).digest("hex");
}

/** 从 Cookie 头里提取独立可吊销浏览器会话令牌（`pop-agent-auth=s.<token>`） */
export function webSessionTokenFromCookie(cookieHeader: string | undefined): string | null {
	const raw = tokenFromCookie(cookieHeader);
	if (!raw || !raw.startsWith(WEB_SESSION_COOKIE_PREFIX)) return null;
	const token = raw.slice(WEB_SESSION_COOKIE_PREFIX.length).trim();
	return token === "" ? null : token;
}

/**
 * 这次请求带的 cookie 是不是「有效已登录态」：
 *   - 传了 `webSessions` 时只认未吊销的独立会话 `s.<token>`（踢下线后立即失效，绝不接受旧静态哈希重放）；
 *   - 未传 `webSessions` 时保留兼容旧版静态 `sha256(password)` 校验（供旧单测使用）。
 */
export function isAuthenticatedCookie(
	cookieHeader: string | undefined,
	password: string | null,
	options?: {
		webSessions?: WebSessionStore;
		address?: string;
		viaRelay?: boolean;
		traits?: ClientTraits;
		host?: string;
	},
): boolean {
	if (!password) return false;
	if (options?.webSessions) {
		const sessionToken = webSessionTokenFromCookie(cookieHeader);
		if (sessionToken === null) return false;
		const verified = options.webSessions.verifyToken(sessionToken, {
			password,
			...(options.address ? { address: options.address } : {}),
			...(typeof options.viaRelay === "boolean" ? { viaRelay: options.viaRelay } : {}),
			...(options.traits ? { traits: options.traits } : {}),
			...(options.host ? { host: options.host } : {}),
		});
		return verified.ok;
	}
	const token = tokenFromCookie(cookieHeader);
	return token !== null && samePassword(token, cookieToken(password));
}

/** 写操作是否疑似被跨站伪造（针对凭浏览器 Cookie 鉴权的远程 POST/PUT/PATCH/DELETE 请求） */
function isCrossSiteCookieMutation(input: {
	method: string | undefined;
	origin: string | undefined;
	host: string | undefined;
	secFetchSite: string | undefined;
	policy: OriginPolicy | undefined;
}): boolean {
	const method = (input.method ?? "GET").toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
	if (input.secFetchSite?.trim().toLowerCase() === "cross-site") return true;
	if (input.origin !== undefined && input.origin !== "") {
		if (!isSameOrigin(input.origin, input.host) && !(input.policy && isAllowedOrigin(input.origin, input.policy))) {
			return true;
		}
	}
	return false;
}

/**
 * 当前请求是否通过 HTTPS（直接 TLS 或经本机可信反代 `X-Forwarded-Proto: https`）到达。
 *
 * 用于决定是否给 `Set-Cookie` 加上 `Secure` 属性：
 *   - HTTPS / 反代 HTTPS 下自动带 `Secure`，防止意外走明文 HTTP 时泄露登录 Cookie；
 *   - 纯 HTTP（例如局域网直连或本地开发）不强加 `Secure`，否则浏览器会直接拒收 Cookie。
 */
export function isSecureRequest(request: {
	headers: Record<string, string | string[] | undefined>;
	socket?: { remoteAddress?: string; encrypted?: boolean };
}): boolean {
	if (request.socket?.encrypted === true) return true;
	if (!isLoopback(request.socket?.remoteAddress)) return false;
	const raw = request.headers["x-forwarded-proto"];
	const header = Array.isArray(raw) ? raw[raw.length - 1] : raw;
	if (typeof header !== "string" || header.trim() === "") return false;
	const parts = header
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part !== "");
	return parts[parts.length - 1] === "https";
}

/** 登录成功后要写回的 `Set-Cookie`（7 天；HttpOnly：前端读不到也就偷不走；HTTPS 下自动带 Secure） */
export function authCookieHeader(password: string, options?: { secure?: boolean }): string {
	return [
		`${AUTH_COOKIE}=${cookieToken(password)}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		...(options?.secure === true ? ["Secure"] : []),
		`Max-Age=${AUTH_COOKIE_MAX_AGE}`,
	].join("; ");
}

/** 独立可吊销浏览器会话 Cookie（`pop-agent-auth=s.<token>`，支持单端踢下线） */
export function webSessionCookieHeader(sessionToken: string, options?: { secure?: boolean }): string {
	return [
		`${AUTH_COOKIE}=${WEB_SESSION_COOKIE_PREFIX}${sessionToken}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		...(options?.secure === true ? ["Secure"] : []),
		`Max-Age=${AUTH_COOKIE_MAX_AGE}`,
	].join("; ");
}

/** 清掉登录态（HTTPS 下同步带 Secure，保证能覆盖带 Secure 的 Cookie） */
export function clearAuthCookieHeader(options?: { secure?: boolean }): string {
	return [
		`${AUTH_COOKIE}=`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		...(options?.secure === true ? ["Secure"] : []),
		"Max-Age=0",
	].join("; ");
}

/** 清掉登录态（登出 / 密码错误兜底） */
export const CLEAR_AUTH_COOKIE = clearAuthCookieHeader();

/** 手机端 WebView 设备会话 Cookie（只存设备令牌，每次请求仍走 deviceTokens.verifyToken，踢下线即刻失效） */
export function deviceCookieHeader(token: string, options?: { secure?: boolean }): string {
	return [
		`${DEVICE_COOKIE}=${token}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		...(options?.secure === true ? ["Secure"] : []),
		`Max-Age=${DEVICE_COOKIE_MAX_AGE}`,
	].join("; ");
}

/** 清除失效的设备会话 Cookie */
export function clearDeviceCookieHeader(options?: { secure?: boolean }): string {
	return [
		`${DEVICE_COOKIE}=`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		...(options?.secure === true ? ["Secure"] : []),
		"Max-Age=0",
	].join("; ");
}

/**
 * 免鉴权的静态路径（图标 / 清单）。
 *
 * 为什么必须放行：手机「添加到主屏幕」时，iOS 抳 `apple-touch-icon`、Android 抳
 * `manifest` 和清单里的图标，**这些子请求不保证带 Basic 凭据** —— 回 401 设备就
 * 拿不到图，自己生成一个「主题色底 + 首字母」的方块顶上去（蓝底白 A 就是这么来的）。
 * 这些响应里没有任何用户数据（纯图片 / 图标清单），放行不扩大攻击面；
 * `/api/*`、页面本身、WebSocket 仍然一律要过密码。
 */
const PUBLIC_STATIC = /^\/(favicon[^/]*|icons\/.*|apple-touch-icon[^/]*|manifest\.webmanifest)$/;

function isPublicStaticPath(path: string): boolean {
	return PUBLIC_STATIC.test(path);
}

/** 从 Cookie 头里取登录令牌 */
function tokenFromCookie(header: string | undefined): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const [name, ...rest] = part.trim().split("=");
		if (name === AUTH_COOKIE) return rest.join("=").trim();
	}
	return null;
}

/** 从 Cookie 头里取手机设备令牌 */
export function deviceTokenFromCookie(header: string | undefined): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const [name, ...rest] = part.trim().split("=");
		if (name === DEVICE_COOKIE) {
			const value = rest.join("=").trim();
			return value === "" ? null : value;
		}
	}
	return null;
}

/** 是否是本机回环地址（IPv4 / IPv6 / IPv4-mapped） */
export function isLoopback(address: string | undefined): boolean {
	if (!address) return false;
	if (address === "::1") return true;
	if (address.startsWith("127.")) return true;
	return address.startsWith("::ffff:127.");
}

/** 常量时间比较（长度不同直接 false，避免泄漏长度以外的信息） */
export function samePassword(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

/**
 * 跨源请求到底该不该被拦？—**只拦「真的是本机直连」的**。
 *
 * 为什么只拦本机：本机直连（对端回环 + Host 回环）是**不需要密码**的 —— 那才是 CSRF 的靶子：
 * 浏览器里任何一个网页都能对 `http://127.0.0.1:<port>` 发 no-cors POST（不带 cookie 也能到达），
 * 不带 body 的端点（起终端、停终端……）照样会被执行。
 *
 * 而远程来的请求（域名 / 外网 IP / 局域网 IP）无论跨不跨源都还要过**密码**那道门，
 * 再拿域名白名单卡一道只会误伤：反向代理 / 隧道 / DNS 写法千奇百怪，
 * 很多反代还会把 `Host` 重写成 `127.0.0.1` —— 那时只看 Host 就会把「用自己域名访问」
 * 当成「本机点开」，用户为了能进得去又得去配 `--allow-host`（用户 2026-10-30 明确不要白名单）。
 *
 * 所以判据是 `local`（真实来源是否回环，XFF 已经算过）：
 *   - local = true  → 本机免密码，跨源必须拦；
 *   - local = false → 密码门在后面，跨源一律放行（任何域名 / IP 都能用）。
 */
export function isCrossOriginRejected(input: {
	origin: string | undefined;
	host: string | undefined;
	policy: OriginPolicy | undefined;
	/** 真实来源是不是本机（`effectiveAddress` 的结果 + `isLoopback`）；不给时按旧的「Host 是本机」算 */
	local?: boolean;
}): boolean {
	if (input.local === false) return false; // 远程：密码门在后面，不再拿域名白名单卡
	if (!input.policy || input.origin === undefined) return false; // 非浏览器客户端（curl / 脚本）不发 Origin
	if (!isLoopbackHostHeader(input.host)) return false; // 目标是外面：交给密码门
	return !isSameOrigin(input.origin, input.host) && !isAllowedOrigin(input.origin, input.policy);
}

/**
 * 这次请求该不该拿到**登录页**（而不是 401 JSON）？
 *
 * 只认 `text/html`：fetch / EventSource / XHR 的默认 `Accept: *\/*` 必须继续拿 JSON，
 * 否则前端会把一张 HTML 当数据去解析。
 */
function wantsLoginPage(method: string | undefined, accept: string | undefined): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	return typeof accept === "string" && accept.includes("text/html");
}

/**
 * 真实来源：本机对端（比如 Vite 反代）带了 `X-Forwarded-For` 时取**最右边**那个。
 *
 * 为什么不是最左边：那个位置客户端可以自己伪造（`X-Forwarded-For: 127.0.0.1` 就冒充本机了）；
 * 最右边是**我们的代理附加的**，才是可信值。同时只在对端本身是回环时才看这个头。
 */
export function effectiveAddress(peer: string | undefined, forwardedFor: string | undefined): string | undefined {
	if (!isLoopback(peer) || !forwardedFor) return peer ? normalizeClientIp(peer) : peer;
	const parts = forwardedFor
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part !== "");
	const last = parts[parts.length - 1];
	return last ? normalizeClientIp(last) : peer ? normalizeClientIp(peer) : peer;
}

/** 从 `Authorization: Basic base64(user:pass)` 里取密码（用户名忽略） */
function passwordFromHeader(header: string | undefined): string | null {
	if (!header || !header.toLowerCase().startsWith("basic ")) return null;
	const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
	const index = decoded.indexOf(":");
	return index < 0 ? null : decoded.slice(index + 1);
}

/** 是否带有 `Authorization: Basic ...` 请求头（含畸形 Basic，避免绕过限流） */
function hasBasicAuthHeader(header: string | undefined): boolean {
	return typeof header === "string" && header.trimStart().toLowerCase().startsWith("basic ");
}

/** 从 `Authorization: Bearer <token>` 里提取设备令牌 */
export function bearerTokenFromHeader(header: string | undefined): string | null {
	if (typeof header !== "string") return null;
	const trimmed = header.trim();
	if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
	const token = trimmed.slice(7).trim();
	return token === "" ? null : token;
}

/** allow = 放行；challenge = 让浏览器弹登录框；forbid = 直接拒（没设密码时的远程） */
type AuthDecision = "allow" | "challenge" | "forbid";

export function decide(input: {
	password: string | null;
	remoteAddress: string | undefined;
	/**
	 * `Host` 头：请求**是发往谁的**。
	 *
	 * 必须一起看 —— 同机反代 / 隧道（nginx、cloudflared、tailscale serve…）打过来的连接
	 * 对端永远是 127.0.0.1：只看对端地址的话，「用公网域名访问」会被当成「在本机点开」，
	 * 不打密码就直接进（实测过）。
	 */
	host?: string | undefined;
	authorization: string | undefined;
	/** Cookie 头（WS 握手主要靠它） */
	cookie?: string | undefined;
	/** 是否允许 Basic 认证（开启 TOTP 二次验证时必须传 false，防止 Basic 绕过二次验证） */
	allowBasic?: boolean;
}): AuthDecision {
	// 只有「对端是本机」**且**「请求就是发给本机的」才算本机直连
	if (isLoopback(input.remoteAddress) && isLoopbackHostHeader(input.host)) return "allow";
	// 没设密码 = 根本不开放远程（不是"留个空密码"，那样等于谁都能进）
	if (!input.password) return "forbid";
	// 先看 cookie（浏览器加载页面时已经登录过），再看 Basic
	const token = tokenFromCookie(input.cookie);
	if (token !== null && samePassword(token, cookieToken(input.password))) return "allow";
	if (input.allowBasic === false) return "challenge";
	const provided = passwordFromHeader(input.authorization);
	return provided !== null && samePassword(provided, input.password) ? "allow" : "challenge";
}

export type AuthEvaluation =
	| {
			outcome: "allow";
			method: "local" | "cookie" | "basic" | "bearer";
			deviceId?: string;
			sessionId?: string;
			sessionToken?: string;
	  }
	| { outcome: "forbid" }
	| { outcome: "locked"; retryAfterSeconds: number; message: string }
	| {
			outcome: "challenge";
			reason: "missing" | "invalid_cookie" | "basic_totp_required" | "invalid_basic" | "invalid_bearer";
			message?: string;
	  };

/**
 * 统一的请求鉴权评估（HTTP 中间件与 WebSocket 握手共用）：
 *   1. 本机直连（回环对端 + 回环 Host）免密放行；
 *   2. 有效设备 Bearer Token 放行（由本机扫码配对签发，独立可吊销，不依赖密码 Cookie，也不受 TOTP 阻塞）；
 *   3. 远程未设密码一律 forbid；
 *   4. 有效登录 cookie 放行；
 *   5. Basic 认证：
 *      - 开启 TOTP 时一律拒绝（不能凭单密码绕过二次验证）；
 *      - 未开启 TOTP 时必须走 `loginGuard` 防爆破锁与 `loginActivity` 审计，
 *        锁定期内不比对密码，错满次数直接锁。
 */
export function evaluateAuth(input: {
	password: string | null;
	remoteAddress: string | undefined;
	host?: string | undefined;
	authorization: string | undefined;
	cookie?: string | undefined;
	totpEnabled?: boolean;
	deviceTokens?: DeviceTokenStore;
	webSessions?: WebSessionStore;
	viaRelay?: boolean;
	traits?: ClientTraits;
	guard?: LoginGuard;
	activity?: LoginActivity;
}): AuthEvaluation {
	if (isLoopback(input.remoteAddress) && isLoopbackHostHeader(input.host)) {
		return { outcome: "allow", method: "local" };
	}

	const bearer = bearerTokenFromHeader(input.authorization);
	if (bearer !== null && input.deviceTokens) {
		const matched = input.deviceTokens.verifyToken(bearer, input.remoteAddress);
		if (matched !== null) {
			return { outcome: "allow", method: "bearer", deviceId: matched.id };
		}
		if (!input.password) return { outcome: "forbid" };
		return {
			outcome: "challenge",
			reason: "invalid_bearer",
			message: "设备登录已失效或已被移除，请在电脑端重新扫码配对",
		};
	}

	const devCookie = deviceTokenFromCookie(input.cookie);
	if (devCookie !== null && input.deviceTokens) {
		const matched = input.deviceTokens.verifyToken(devCookie, input.remoteAddress);
		if (matched !== null) {
			return { outcome: "allow", method: "bearer", deviceId: matched.id };
		}
		// 失效的设备 Cookie 不能直接把已用密码登录的浏览器拦死：先看有没有有效密码/会话 Cookie，否则按 invalid_bearer 清理
		const hasValidPassCookie = isAuthenticatedCookie(input.cookie, input.password, {
			...(input.webSessions ? { webSessions: input.webSessions } : {}),
			...(input.remoteAddress ? { address: input.remoteAddress } : {}),
			...(typeof input.viaRelay === "boolean" ? { viaRelay: input.viaRelay } : {}),
			...(input.traits ? { traits: input.traits } : {}),
			...(input.host ? { host: input.host } : {}),
		});
		if (!hasValidPassCookie) {
			if (!input.password) return { outcome: "forbid" };
			return {
				outcome: "challenge",
				reason: "invalid_bearer",
				message: "设备登录已失效或已被移除，请在电脑端重新扫码配对",
			};
		}
	}

	if (!input.password) return { outcome: "forbid" };

	if (input.webSessions) {
		const sessionToken = webSessionTokenFromCookie(input.cookie);
		if (sessionToken !== null) {
			const verified = input.webSessions.verifyToken(sessionToken, {
				password: input.password,
				...(input.remoteAddress ? { address: input.remoteAddress } : {}),
				...(typeof input.viaRelay === "boolean" ? { viaRelay: input.viaRelay } : {}),
				...(input.traits ? { traits: input.traits } : {}),
				...(input.host ? { host: input.host } : {}),
			});
			if (verified.ok) {
				return { outcome: "allow", method: "cookie", sessionId: verified.session.id, sessionToken };
			}
			if (verified.reason === "fingerprint_mismatch" || verified.reason === "channel_mismatch") {
				return {
					outcome: "challenge",
					reason: "invalid_cookie",
					message: "检测到登录环境变化，为防止 Cookie 被盗用请重新登录",
				};
			}
		}
	} else {
		const token = tokenFromCookie(input.cookie);
		if (token !== null && samePassword(token, cookieToken(input.password))) {
			return { outcome: "allow", method: "cookie" };
		}
	}

	if (hasBasicAuthHeader(input.authorization)) {
		// 开启二次验证时禁止 Basic 认证：Basic 只带密码，允许它就等于留了绕过 TOTP 的后门
		if (input.totpEnabled === true) {
			return {
				outcome: "challenge",
				reason: "basic_totp_required",
				message: "已开启身份验证器，不支持 Basic 认证，请通过登录页完成二次验证",
			};
		}
		const address = input.remoteAddress ?? "unknown";
		const before = input.guard?.status(address);
		if (before?.locked) {
			return {
				outcome: "locked",
				retryAfterSeconds: before.retryAfterSeconds,
				message: describeLockout(before),
			};
		}
		const provided = passwordFromHeader(input.authorization);
		const viaRelay = input.viaRelay === true;
		const device = parseUserAgentSummary(input.traits?.userAgent);
		if (provided !== null && samePassword(provided, input.password)) {
			input.guard?.clear(address);
			return { outcome: "allow", method: "basic" };
		}
		const after = input.guard?.noteFailure(address);
		const lockout = after?.locked === true;
		if (lockout && after) {
			input.activity?.record({
				address,
				kind: "locked",
				attempts: after.failures,
				lockMinutes: input.guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
				...(viaRelay ? { viaRelay: true } : {}),
				channel: "basic",
				device,
			});
			return {
				outcome: "locked",
				retryAfterSeconds: after.retryAfterSeconds,
				message: describeLockout(after),
			};
		}
		input.activity?.record({
			address,
			kind: "failure",
			attempts: after?.failures ?? 1,
			...(viaRelay ? { viaRelay: true } : {}),
			channel: "basic",
			device,
		});
		const message =
			after && after.remainingAttempts > 0
				? `密码不正确（还可以试 ${after.remainingAttempts} 次）`
				: "密码不正确";
		return { outcome: "challenge", reason: "invalid_basic", message };
	}

	const rawToken = tokenFromCookie(input.cookie);
	return { outcome: "challenge", reason: rawToken !== null ? "invalid_cookie" : "missing" };
}

/** 把一张自建页面发出去（登录 / 设置密码共用一套 CSP） */
function sendHtmlPage(
	response: {
		setHeader: (name: string, value: string) => void;
		status: (code: number) => { end: (body?: string) => void };
	},
	html: string,
): void {
	response.setHeader("Content-Type", "text/html; charset=utf-8");
	response.setHeader("Cache-Control", "no-store");
	// connect-src 必须显式放开 'self'：default-src 'none' 会把 fetch 一起禁掉，
	// 表现就是「点了按钮没反应」（表单 POST 被浏览器拦下，根本没有请求出去）。
	// form-action 'self' 兜住无 JS 的原生表单提交，两者缺一个都会坏。
	response.setHeader(
		"Content-Security-Policy",
		[
			"default-src 'none'",
			"img-src 'self'",
			"style-src 'unsafe-inline'",
			"script-src 'unsafe-inline'",
			"connect-src 'self'",
			"form-action 'self'",
			"base-uri 'none'",
		].join("; "),
	);
	response.status(200).end(html);
}

/**
 * Express 中间件：本机放行；远程未登录时——**页面请求给登录页**，其余给 401。
 *
 * 不再发 `WWW-Authenticate`：那会让浏览器弹原生框，与自建登录页打架。
 */
export function authMiddleware(options: {
	/** 每次请求现取：密码可以在运行中被设置（首次远程访问的设置页）*/
	getPassword: () => string | null;
	brandName?: string;
	/** 开了身份验证器没有：登录页据此多渲染一格六位码，且开启时禁用 Basic 认证 */
	totpEnabled?: () => boolean;
	/** 手机 App 设备 Bearer Token 存储（独立于密码 Cookie，支持单端踢下线） */
	deviceTokens?: DeviceTokenStore;
	/** 远程浏览器独立可吊销会话存储（含公网中继浏览器访问，支持单端踢下线） */
	webSessions?: WebSessionStore;
	/** 与登录页共用同一把防爆破锁：防止绕过 /api/auth/login 用 Basic 无限爆破 */
	guard?: LoginGuard;
	/** 记录 Basic 认证失败与锁定 */
	activity?: LoginActivity;
	/** 与 WS 握手同一份白名单：HTTP 面也要过同源这道门（见下面的注释） */
	originPolicy?: OriginPolicy;
}) {
	return (
		request: {
			path: string;
			method?: string;
			headers: Record<string, string | string[] | undefined>;
			socket: { remoteAddress?: string; encrypted?: boolean };
		},
		response: {
			setHeader: (name: string, value: string) => void;
			status: (code: number) => { end: (body?: string) => void };
		},
		next: () => void,
	) => {
		// 图标 / 清单：手机加桌面时不带凭据也能取（见 isPublicStaticPath）
		if (isPublicStaticPath(request.path)) {
			next();
			return;
		}
		// 每次请求现取：密码可能刚在「设置访问密码」页里被设上
		const password = options.getPassword();
		// 先把请求头和真实来源解析好（同源门禁 / `/setup` / decide 三处都要用）
		const originHeader = request.headers.origin;
		const hostHeader = request.headers.host;
		const origin = typeof originHeader === "string" ? originHeader : undefined;
		const host = typeof hostHeader === "string" ? hostHeader : undefined;
		const forwarded = request.headers["x-forwarded-for"];
		const remoteAddress = effectiveAddress(
			request.socket.remoteAddress,
			typeof forwarded === "string" ? forwarded : undefined,
		);

		/**
		 * 本机设置**第一个密码**的入口：`/setup`。
		 *
		 * 为什么需要它：本机直连本来就免密码放行（进的是应用本身），而“远程首次访问时给设置页”
		 * 那个口子现在关掉了（不能由远程定密码）—— 总得有条路能在本机设。只认
		 * 「对端本机 + Host 本机」；反代 / 隧道打进来的（XFF 或非回环 Host）一律不给。
		 */
		if (request.path === "/setup") {
			if (!(isLoopback(remoteAddress) && isLoopbackHostHeader(host))) {
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.setHeader("Cache-Control", "no-store");
				response
					.status(403)
					.end(JSON.stringify({ ok: false, error: "访问密码只能在运行它的那台机器上设置（或启动时带 --password）" }));
				return;
			}
			if (password) {
				response.setHeader("Location", "/");
				response.status(303).end();
				return;
			}
			sendHtmlPage(
				response,
				renderSetupPage({ ...(options.brandName ? { brandName: options.brandName } : {}), ...(host ? { host } : {}) }),
			);
			return;
		}
		/**
		 * HTTP 面的同源门禁。
		 *
		 * WS 握手一直有这道门，**HTTP 面以前一条都没有** —— 回环地址在 `decide()` 里是无条件放行的，
		 * 于是浏览器里任何一个网页都能对 `http://127.0.0.1:<port>` 发 no-cors POST：
		 *   `<script>fetch('http://127.0.0.1:9090/api/terminal/start',{method:'POST',mode:'no-cors'})</script>`
		 * no-cors 的请求**不带 cookie 也能到达服务端**，所以 `SameSite=Lax` 挡不住它；
		 * 不带 body 的端点（起终端、停终端、启动订阅登录…）照样会被执行。
		 *
		 * 规则：同源（Origin 与 Host 一致）直接放行；跨源必须在白名单里；
		 * 不带 Origin 的放行（curl / 脚本 / 老客户端不发这个头）。
		 */
		if (isCrossOriginRejected({ origin, host, policy: options.originPolicy, local: isLoopback(remoteAddress) })) {
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(403).end(JSON.stringify({ ok: false, error: "跨站请求被拒绝：Origin 不在允许的来源里" }));
			return;
		}
		const authorization = request.headers.authorization;
		const cookie = request.headers.cookie;
		const traits = extractClientTraits(request.headers);
		const secFetchSiteRaw = request.headers["sec-fetch-site"];
		const secFetchSite = typeof secFetchSiteRaw === "string" ? secFetchSiteRaw : undefined;
		const viaRelay = isViaRelayRequest(request);
		const totpOn = options.totpEnabled?.() === true;
		const secure = isSecureRequest(request);
		const evaluated = evaluateAuth({
			password,
			// 复用上面已经解析好的 host（同源校验那段也要用）
			host,
			remoteAddress,
			authorization: typeof authorization === "string" ? authorization : undefined,
			cookie: typeof cookie === "string" ? cookie : undefined,
			totpEnabled: totpOn,
			...(options.deviceTokens ? { deviceTokens: options.deviceTokens } : {}),
			...(options.webSessions ? { webSessions: options.webSessions } : {}),
			viaRelay,
			traits,
			...(options.guard ? { guard: options.guard } : {}),
			...(options.activity ? { activity: options.activity } : {}),
		});
		if (evaluated.outcome === "allow") {
			// 防远程 Cookie 跨站伪造（CSRF）：凭浏览器 Cookie 鉴权的写请求必须来自同源，拒绝 cross-site
			if (
				evaluated.method === "cookie" &&
				isCrossSiteCookieMutation({
					method: request.method,
					origin,
					host,
					secFetchSite,
					policy: options.originPolicy,
				})
			) {
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.setHeader("Cache-Control", "no-store");
				response.status(403).end(JSON.stringify({ ok: false, error: "跨站请求被拒绝：禁止跨站伪造写操作" }));
				return;
			}
			// Bearer 设备令牌保持无状态，绝不回种密码 Cookie（确保单端踢下线彻底生效）
			if (evaluated.method === "cookie" && evaluated.sessionToken) {
				response.setHeader("Set-Cookie", webSessionCookieHeader(evaluated.sessionToken, { secure }));
			} else if (password && !options.webSessions && evaluated.method !== "bearer") {
				response.setHeader("Set-Cookie", authCookieHeader(password, { secure }));
			}
			next();
			return;
		}
		if (evaluated.outcome === "forbid") {
			/**
			 * 没设密码：远程一律不开放，**而且不能由远程把密码定下来**。
			 *
			 * 以前这个「设置访问密码」页对谁都渲染 —— 等于「谁先扫到这个端口谁就把密码定成自己的」，
			 * 端口一暴露就被人接管。现在只有**本机**能设：远程只拿到一句「先在本机设好」。
			 */
			const local = isLoopback(remoteAddress);
			if (
				wantsLoginPage(request.method, typeof request.headers.accept === "string" ? request.headers.accept : undefined)
			) {
				const page = renderSetupPage({
					...(options.brandName ? { brandName: options.brandName } : {}),
					...(local ? {} : { locked: true }),
				});
				sendHtmlPage(response, page);
				return;
			}
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(403).end(
				JSON.stringify({
					ok: false,
					error: local
						? "还没设访问密码：先用浏览器打开一次设置密码，或启动时带 --password"
						: "还没设访问密码：只能在本机（127.0.0.1）打开设置它，或启动时带 --password",
				}),
			);
			return;
		}
		if (evaluated.outcome === "locked") {
			response.setHeader("Retry-After", String(evaluated.retryAfterSeconds));
			response.setHeader("Cache-Control", "no-store");
			const accept = request.headers.accept;
			if (wantsLoginPage(request.method, typeof accept === "string" ? accept : undefined)) {
				response.setHeader("Content-Type", "text/html; charset=utf-8");
				response.status(429).end(
					renderLoginPage({
						...(options.brandName ? { brandName: options.brandName } : {}),
						error: evaluated.message,
						...(totpOn ? { totp: true } : {}),
					}),
				);
				return;
			}
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response
				.status(429)
				.end(JSON.stringify({ ok: false, error: evaluated.message, retryAfterSeconds: evaluated.retryAfterSeconds }));
			return;
		}
		if (evaluated.reason === "invalid_cookie") {
			response.setHeader("Set-Cookie", clearAuthCookieHeader({ secure }));
		} else if (evaluated.reason === "invalid_bearer" && deviceTokenFromCookie(typeof cookie === "string" ? cookie : undefined)) {
			response.setHeader("Set-Cookie", clearDeviceCookieHeader({ secure }));
		}
		const accept = request.headers.accept;
		if (wantsLoginPage(request.method, typeof accept === "string" ? accept : undefined)) {
			sendHtmlPage(
				response,
				renderLoginPage({
					...(options.brandName ? { brandName: options.brandName } : {}),
					...(evaluated.message ? { error: evaluated.message } : {}),
					...(totpOn ? { totp: true } : {}),
				}),
			);
			return;
		}
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		response.status(401).end(JSON.stringify({ ok: false, error: evaluated.message ?? "未登录或登录已过期" }));
	};
}
