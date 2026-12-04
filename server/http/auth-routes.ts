/**
 * 登录 / 登出端点（ADR-0031 修订）：自建登录页把密码 POST 到这里。
 *
 * 为什么单独成文件、且**注册在鉴权中间件之前**：密码都还没校验，不能要求先有 cookie。
 * 这两个端点自己只做三件事 —— 比对密码（常量时间）、节流失败次数、种/清 cookie。
 *
 * 登录成功后的 cookie 有效期 **7 天**（`AUTH_COOKIE_MAX_AGE`），且每次通过鉴权的访问都会
 * 顺延一次；7 天不访问才需要重新输密码。
 *
 * `/api/auth/setup`：**还没设过密码时**才开放，用来在页面上设第一个密码（设完就种 cookie 进入）。
 * 已经有密码时一律 409 —— 否则谁都能把密码改掉。
 *
 * `/api/auth/password`（GET 状态 / POST 设置或修改）：**只认本机**（对端回环 + Host 回环）。
 * 这是「设置 → 远程」里那个密码输入框用的。之所以要单独一条而不是复用 `/setup`：
 * `/setup` 只管“第一个密码”，已经有密码时 409；而用户要的是“本机随时能改”。
 * 密码落盘在 `<dataDir>/password`（`~/.pop-agent/password`），改完立即生效、不用重启。
 */
import express, { type Express, type Request, type Response } from "express";
import { BRAND_NAME } from "../brand.js";
import { isLoopbackHostHeader, isSameOrigin } from "../util/origin.js";
import {
	authCookieHeader,
	bearerTokenFromHeader,
	clearAuthCookieHeader,
	deviceCookieHeader,
	effectiveAddress,
	isAuthenticatedCookie,
	isLoopback,
	isSecureRequest,
	samePassword,
} from "./auth.js";
import type { DeviceTokenStore } from "./device-tokens.js";
import { renderLoginPage, renderSetupPage } from "./login-page.js";
import { DEFAULT_LOGIN_GUARD, describeLockout, type LoginGuard } from "./login-guard.js";
import type { LoginActivity } from "./login-activity.js";
import { formatSecret } from "./totp.js";
import type { TotpStore } from "./totp-store.js";

/** 密码长度上下限：设密码时挡一下手滑（登录只比对，不做长度限制） */
const MIN_PASSWORD_CHARS = 4;
const MAX_PASSWORD_CHARS = 200;

/**
 * 「改密码 / 设密码」这两条端点自己的节流（10 分钟 20 次）。
 *
 * 刻意**不**和登录失败锁（`login-guard.ts`）共用：那套是「错 3 次锁 30 分钟」，
 * 而这里本就是只限本机的设置操作 —— 一个人把新密码少打了一位，不该因此被锁在登录页外面。
 * 这里只防脚本狂刷。
 */
const SETTINGS_WINDOW_MS = 10 * 60_000;
const MAX_SETTINGS_FAILURES = 20;
const MAX_TRACKED_SOURCES = 512;

type Attempt = { count: number; resetAt: number };

function addressOf(request: Request): string {
	const forwarded = request.headers["x-forwarded-for"];
	return (
		effectiveAddress(request.socket.remoteAddress, typeof forwarded === "string" ? forwarded : undefined) ?? "unknown"
	);
}

function acceptsHtml(request: Request): boolean {
	const accept = request.headers.accept;
	return typeof accept === "string" && accept.includes("text/html");
}

/**
 * 「真正在本机上」：对端是回环 **且** Host 也是回环。
 *
 * 为什么两个都要：同机反代 / 隧道打过来的连接对端也是 127.0.0.1（见 `auth.ts` 的注释），
 * 只看对端就等于「用域名访问的人也能改密码」。密码管理只应该发生在运行服务的这台机器上。
 */
function isLocalRequest(request: Request): boolean {
	const host = request.headers.host;
	return isLoopback(addressOf(request)) && isLoopbackHostHeader(typeof host === "string" ? host : undefined);
}

/**
 * 远程看登录活动时的 IP 打码：IPv4 留前两段（`203.0.*.*`），IPv6 留前两组（`2400:cb00:*`）。
 * 本机看到的仍是完整地址；`unknown` 原样给。
 */
function maskAddress(address: string): string {
	if (address.includes(":")) return `${address.split(":").slice(0, 2).join(":")}:*`;
	const parts = address.split(".");
	if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
	return address === "unknown" ? address : "***";
}

/**
 * 浏览器跨站请求：挡一道。
 *
 * 这些端点注册在鉴权中间件**之前**，所以 `authMiddleware` 里那道 HTTP 同源门禁管不到它们。
 * 不拦的话，任何网页都能对你本机的 `http://127.0.0.1:<port>/api/auth/setup` 发一个
 * 表单 POST —— 本机免密 + 表单是简单请求（不触发预检）就能把密码定成攻击者的。
 * 带 Origin 且与 Host 不同源 → 拒；不带 Origin（curl / 脚本 / 老客户端）→ 放行。
 */
function crossSite(request: Request): boolean {
	const origin = request.headers.origin;
	const host = request.headers.host;
	if (typeof origin !== "string" || origin === "") return false;
	return !isSameOrigin(origin, typeof host === "string" ? host : undefined);
}

export function registerAuthRoutes(
	app: Express,
	options: {
		/** 每次现取：密码可以在运行中被设上（见 /api/auth/setup） */
		getPassword: () => string | null;
		/** 落盘 + 立即生效（由 `createPasswordStore` 提供） */
		setPassword: (password: string) => Promise<void>;
		/** 登录失败锁定（默认 3 次 / 30 分钟）；不传就用内存里的默认值 */
		guard?: LoginGuard;
		/** 登录活动（设置 → 远程 里那一列）：不传就不记 */
		activity?: LoginActivity;
		/** 身份验证器（TOTP）：不传 = 这个版本没有二次验证 */
		totp?: TotpStore;
		/** 手机 App 设备 Bearer Token 与一次性扫码配对存储 */
		deviceTokens?: DeviceTokenStore;
		/** 生成配对二维码时的默认服务地址（例如本机局域网地址，前端可覆盖为公网/中继地址） */
		defaultServerUrl?: () => string | undefined;
		/** 二维码里展示的主机名（方便手机 App 区分多台电脑） */
		hostLabel?: string;
		/** 验证器 App 里显示的发证方 / 账号名（otpauth:// 的两个参数） */
		issuer?: string;
		account?: string;
		brandName?: string;
	},
): void {
	const brandName = options.brandName ?? BRAND_NAME;
	const guard = options.guard;
	const activity = options.activity;
	const totp = options.totp;
	const deviceTokens = options.deviceTokens;
	/** 登录页要不要渲染那一格六位码 */
	const totpOn = () => totp?.status().enabled === true;
	/** 「改密码 / 设密码」自己的计数（与登录锁无关，见文件头的说明） */
	const attempts = new Map<string, Attempt>();

	function hasValidDeviceBearer(request: Request): boolean {
		if (!deviceTokens) return false;
		const header = request.headers.authorization;
		const token = bearerTokenFromHeader(typeof header === "string" ? header : undefined);
		if (token === null) return false;
		return deviceTokens.verifyToken(token, addressOf(request)) !== null;
	}

	/**
	 * 能看 / 改「私密」设置（登录活动、登录保护、已配对设备）的人：本机，或者已登录的远程访问者（Cookie 或有效设备 Token）。
	 * 这些端点注册在鉴权中间件**之前**，所以远程在这里自己验一遍 —— 没登录的一律 403。
	 */
	function mayManage(request: Request): boolean {
		return (
			isLocalRequest(request) ||
			isAuthenticatedCookie(request.headers.cookie, options.getPassword()) ||
			hasValidDeviceBearer(request)
		);
	}

	/**
	 * 独立登录页：一张自包含 HTML（`login-page.ts`），不依赖前端构建产物。
	 *
	 * 为什么需要这条路径（生产态未登录时直接 `GET /` 就给这张页，用不上它）：
	 *   - **开发态 `GET /` 是 Vite 给的**，服务端渲染的登录页永远出不来。前端一拿 401 就跳到这里，
	 *     于是「未登录」只花一张十几 KB 的静态页，而不是把整个 SPA（几百个模块）拉起来 ——
	 *     走隧道 / 手机网络上这是 **几秒 vs 几十秒**的差别；
	 *   - 中途过期时也能直接指过来，不必经过一次空壳启动。
	 *
	 * 没设密码时给的是「设密码」页（远程只显示「去本机设」），与 `GET /` 的兜底一致。
	 */
	app.get("/login", (request, response) => {
		const password = options.getPassword();
		// 已经登录的人打开登录页 → 直接回应用。少了这一条，登录页在 `/login` 上刷新自己
		// 就会「登录成功后又看到登录框」，看着像没登录上（用户 2026-10-30 实测遇到）。
		if (isAuthenticatedCookie(request.headers.cookie, password)) {
			response.status(303).setHeader("Location", "/").end();
			return;
		}
		response.setHeader("Content-Type", "text/html; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		if (password) {
			response.status(200).end(renderLoginPage({ brandName, totp: totpOn() }));
			return;
		}
		const host = request.headers.host;
		response.status(200).end(
			renderSetupPage({
				brandName,
				...(typeof host === "string" ? { host } : {}),
				// 只有真的在本机才给设置表单（远程先在本机设好，不能让「谁先打开谁定密码」）
				...(isLocalRequest(request) ? {} : { locked: true }),
			}),
		);
	});

	/** 失败计数（顺手清掉过期的，避免 Map 只增不减）：只管「改密码 / 设密码」那两条端点 */
	function noteFailure(address: string, now: number): void {
		const current = attempts.get(address);
		if (!current || now > current.resetAt) {
			if (attempts.size >= MAX_TRACKED_SOURCES) {
				for (const [key, value] of attempts) if (now > value.resetAt) attempts.delete(key);
			}
			attempts.set(address, { count: 1, resetAt: now + SETTINGS_WINDOW_MS });
			return;
		}
		current.count += 1;
	}

	function throttled(address: string, now: number): boolean {
		const current = attempts.get(address);
		if (!current) return false;
		if (now > current.resetAt) {
			attempts.delete(address);
			return false;
		}
		return current.count >= MAX_SETTINGS_FAILURES;
	}

	app.post(
		"/api/auth/login",
		express.urlencoded({ extended: false, limit: "2kb" }),
		express.json({ limit: "2kb" }),
		(request, response) => {
			const password = options.getPassword();
			const html = acceptsHtml(request);
			// 没设密码：还没开始远程访问（引导访客去设置页）
			if (!password) {
				const error = "还没设访问密码：先设置一个再登录";
				if (html) {
					response.setHeader("Content-Type", "text/html; charset=utf-8");
					response.setHeader("Cache-Control", "no-store");
					response.status(409).end(renderLoginPage({ brandName, error }));
					return;
				}
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.setHeader("Cache-Control", "no-store");
				response.status(409).end(JSON.stringify({ ok: false, error }));
				return;
			}
			const address = addressOf(request);
			/** 锁住期间**不再比对密码**：直接告诉还要等多久（挡在线爆破） */
			const before = guard?.status(address);
			if (before?.locked) {
				const error = describeLockout(before);
				response.setHeader("Retry-After", String(before.retryAfterSeconds));
				response.setHeader("Cache-Control", "no-store");
				if (html) {
					response.setHeader("Content-Type", "text/html; charset=utf-8");
					response.status(429).end(renderLoginPage({ brandName, error }));
					return;
				}
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.status(429).end(JSON.stringify({ ok: false, error, retryAfterSeconds: before.retryAfterSeconds }));
				return;
			}
			const body = request.body as { password?: unknown } | undefined;
			const submitted = typeof body?.password === "string" ? body.password : "";
			if (submitted === "" || !samePassword(submitted, password)) {
				const after = guard?.noteFailure(address);
				// 到上限的那一次就锁：这次返回的不是 401，而是「已暂停」
				const lockout = after?.locked === true;
				const error = lockout
					? describeLockout(after)
					: after && after.remainingAttempts > 0
						? `密码不正确（还可以试 ${after.remainingAttempts} 次）`
						: "密码不正确";
				if (lockout) response.setHeader("Retry-After", String(after.retryAfterSeconds));
				// 只记「真的比对过密码」的那一次：锁住之后的 429 不再入账（否则爆破时日志全是噪音）
				if (lockout && after) {
					activity?.record({
						address,
						kind: "locked",
						attempts: after.failures,
						lockMinutes: guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
					});
				} else {
					activity?.record({ address, kind: "failure", attempts: after?.failures ?? 1 });
				}
				response.setHeader("Cache-Control", "no-store");
				if (html) {
					response.setHeader("Content-Type", "text/html; charset=utf-8");
					response.status(lockout ? 429 : 401).end(renderLoginPage({ brandName, error, totp: totpOn() }));
					return;
				}
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.status(lockout ? 429 : 401).end(JSON.stringify({ ok: false, error }));
				return;
			}
			/**
			 * 第二把钥匙：密码对了以后还要过验证码（开了才要）。
			 * 验证码错**照样计入登录锁** —— 否则"密码已知 + 暴力猜 6 位"就有 100 万次机会了。
			 */
			if (totpOn()) {
				const codeRaw = (request.body as { code?: unknown } | undefined)?.code;
				const code = typeof codeRaw === "string" ? codeRaw : "";
				if (code.trim() === "" || totp?.verify(code) !== true) {
					const after = guard?.noteFailure(address);
					const lockout = after?.locked === true;
					const error = lockout
						? describeLockout(after)
						: after && after.remainingAttempts > 0
							? `验证码不正确（还可以试 ${after.remainingAttempts} 次）`
							: "验证码不正确";
					if (lockout) response.setHeader("Retry-After", String(after.retryAfterSeconds));
					if (lockout && after) {
						activity?.record({
							address,
							kind: "locked",
							attempts: after.failures,
							lockMinutes: guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
						});
					} else {
						activity?.record({ address, kind: "failure", attempts: after?.failures ?? 1 });
					}
					response.setHeader("Cache-Control", "no-store");
					if (html) {
						response.setHeader("Content-Type", "text/html; charset=utf-8");
						response.status(lockout ? 429 : 401).end(renderLoginPage({ brandName, error, totp: true }));
						return;
					}
					response.setHeader("Content-Type", "application/json; charset=utf-8");
					response.status(lockout ? 429 : 401).end(JSON.stringify({ ok: false, error }));
					return;
				}
			}
			guard?.clear(address);
			// 登录成功也记一笔：以后看到「凌晨 3 点陌生 IP 登录成功」才知道要改密码
			activity?.record({ address, kind: "success" });
			attempts.delete(address);
			response.setHeader("Set-Cookie", authCookieHeader(password, { secure: isSecureRequest(request) }));
			// 无 JS 的表单提交：种完 cookie 直接跳回首页（不采信任何外部传入的 next，避免开放重定向）
			if (html) {
				response.redirect(303, "/");
				return;
			}
			response.setHeader("Cache-Control", "no-store");
			response.status(204).end();
		},
	);

	app.post(
		"/api/auth/setup",
		express.urlencoded({ extended: false, limit: "2kb" }),
		express.json({ limit: "2kb" }),
		async (request, response) => {
			const html = acceptsHtml(request);
			const reject = (status: number, error: string) => {
				if (html) {
					response.setHeader("Content-Type", "text/html; charset=utf-8");
					response.setHeader("Cache-Control", "no-store");
					response.status(status).end(renderLoginPage({ brandName, error }));
					return;
				}
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.setHeader("Cache-Control", "no-store");
				response.status(status).end(JSON.stringify({ ok: false, error }));
			};
			// 跨站表单能把密码定成别人的（见 crossSite 注释）——先拦下
			if (crossSite(request)) {
				reject(403, "跨站请求被拒绝：密码只能在本机页面上设置");
				return;
			}
			// 已经有密码：这是「改密码」的事，不归这个端点管（否则谁都能把密码改掉）
			if (options.getPassword()) {
				reject(409, "已经设置过访问密码了，直接用密码登录");
				return;
			}
			/**
			 * **第一个密码只能在本机定**（或启动时 `-P`）。
			 *
			 * 不拦的话：端口一暴露，谁先扫到谁设一个自己的密码，等于直接接管这台机器
			 * （能跑 shell、能读项目文件）。这里同时检查真实来源 IP 和 `Host` 头（`isLocalRequest`），
			 * 与 `GET /setup`、`GET /login` 保持一致 —— 即使本机反代/隧道没有附加 `X-Forwarded-For`，
			 * 非回环 `Host` 依然会被判为远程而拒绝。
			 */
			if (!isLocalRequest(request)) {
				reject(403, "还没设访问密码：只能在本机（127.0.0.1）设置它，或启动时带 --password");
				return;
			}
			const address = addressOf(request);
			const now = Date.now();
			if (throttled(address, now)) {
				reject(429, "请求过于频繁，请稍后再试");
				return;
			}
			const body = request.body as { password?: unknown } | undefined;
			const submitted = typeof body?.password === "string" ? body.password.trim() : "";
			// 空白字符会破坏「密码存一行」的落盘格式，一律不收
			if (submitted.length < MIN_PASSWORD_CHARS) {
				noteFailure(address, now);
				reject(400, `密码至少 ${MIN_PASSWORD_CHARS} 位`);
				return;
			}
			if (submitted.length > MAX_PASSWORD_CHARS) {
				reject(400, `密码最多 ${MAX_PASSWORD_CHARS} 位`);
				return;
			}
			try {
				await options.setPassword(submitted);
			} catch {
				reject(500, "密码保存失败（数据目录不可写？）");
				return;
			}
			attempts.delete(address);
			response.setHeader("Set-Cookie", authCookieHeader(submitted, { secure: isSecureRequest(request) }));
			if (html) {
				response.redirect(303, "/");
				return;
			}
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(200).end(JSON.stringify({ ok: true }));
		},
	);

	/**
	 * 访问密码的状态与修改（「设置 → 远程」里的那个输入框）。
	 *
	 * 只认本机：远程（含隧道 / 同机反代）一律 403 —— 密码只能在运行服务的这台机器上定。
	 * GET 只回「设没设」这个布尔值，**绝不回显密码本身**。
	 */
	app.get("/api/auth/password", (request, response) => {
		// 跨站页面不该能探到「这台机器有没有设密码」——一并挡掉。远程也能问（只回布尔值与阈值，无敏感信息）
		if (crossSite(request)) {
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(403).end(JSON.stringify({ ok: false, error: "跨站请求被拒绝" }));
			return;
		}
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		// 顺带把「登录失败几次会锁、锁多久」一起给：`设置 → 远程` 那一页只发一次请求
		const policy = guard?.policy() ?? DEFAULT_LOGIN_GUARD;
		response.status(200).end(
			JSON.stringify({
				ok: true,
				set: Boolean(options.getPassword()),
				maxFailures: policy.maxFailures,
				lockMinutes: policy.lockMinutes,
				// 二次验证开着没有：设置 → 远程 那一页拿它决定显示「绑定」还是「已开启」
				totp: totp?.status().enabled === true,
			}),
		);
	});

	/**
	 * 身份验证器（二次验证）：「设置 → 远程」里密码下面那一块。
	 *
	 * 三条端点**都只认本机**，和改密码同一条规矩 —— 验证器是用来防"密码被别人知道了"的，
	 * 如果远程也能绑定 / 关闭，那就等于给了对方一个绕过验证的按钮。
	 *
	 *   GET  /api/auth/totp          状态（开没开）
	 *   POST /api/auth/totp/setup    生成待绑定的密钥 → `{ secret, secretFormatted, otpauthUrl }`
	 *   POST /api/auth/totp/enable   用一次验证码确认绑定 `{ code }`
	 *   POST /api/auth/totp/disable  关掉（本机不需要再验码：能坐在键盘前就说明是主人）
	 */
	const totpJson = (response: Response, status: number, body: unknown) => {
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		response.status(status).end(JSON.stringify(body));
	};
	const issuer = options.issuer ?? brandName;
	const account = options.account ?? "pop-agent";

	app.get("/api/auth/totp", (request, response) => {
		if (crossSite(request)) {
			totpJson(response, 403, { ok: false, error: "跨站请求被拒绝：身份验证器只能在本机页面上操作" });
			return;
		}
		if (!isLocalRequest(request)) {
			totpJson(response, 403, { ok: false, error: "身份验证器只能在运行服务的这台机器上设置" });
			return;
		}
		totpJson(response, 200, { ok: true, ...(totp?.status() ?? { enabled: false, pending: false }) });
	});

	app.post("/api/auth/totp/setup", (request, response) => {
		if (crossSite(request)) {
			totpJson(response, 403, { ok: false, error: "跨站请求被拒绝：身份验证器只能在本机页面上操作" });
			return;
		}
		if (!isLocalRequest(request)) {
			totpJson(response, 403, { ok: false, error: "身份验证器只能在运行服务的这台机器上设置" });
			return;
		}
		if (!totp) {
			totpJson(response, 501, { ok: false, error: "这个版本没有二次验证" });
			return;
		}
		const started = totp.beginSetup({ issuer, account });
		totpJson(response, 200, {
			ok: true,
			secret: started.secret,
			secretFormatted: formatSecret(started.secret),
			otpauthUrl: started.otpauthUrl,
		});
	});

	app.post("/api/auth/totp/enable", express.json({ limit: "2kb" }), (request, response) => {
		if (crossSite(request)) {
			totpJson(response, 403, { ok: false, error: "跨站请求被拒绝：身份验证器只能在本机页面上操作" });
			return;
		}
		if (!isLocalRequest(request)) {
			totpJson(response, 403, { ok: false, error: "身份验证器只能在运行服务的这台机器上设置" });
			return;
		}
		if (!totp) {
			totpJson(response, 501, { ok: false, error: "这个版本没有二次验证" });
			return;
		}
		const codeRaw = (request.body as { code?: unknown } | undefined)?.code;
		const code = typeof codeRaw === "string" ? codeRaw : "";
		if (!totp.enable(code)) {
			// 校验失败**不丢**待绑定的密钥：用户可能只是输错了一位，二维码还在
			totpJson(response, 400, { ok: false, error: "验证码不对：确认验证器里的 6 位数字（注意还有几秒就换码）" });
			return;
		}
		totpJson(response, 200, { ok: true, enabled: true });
	});

	app.post("/api/auth/totp/disable", (request, response) => {
		if (crossSite(request)) {
			totpJson(response, 403, { ok: false, error: "跨站请求被拒绝：身份验证器只能在本机页面上操作" });
			return;
		}
		if (!isLocalRequest(request)) {
			totpJson(response, 403, { ok: false, error: "身份验证器只能在运行服务的这台机器上关闭" });
			return;
		}
		totp?.disable();
		totpJson(response, 200, { ok: true, enabled: false });
	});

	/**
	 * 登录活动（谁从哪个 IP 试过、成没成、错了几次）：**只认本机**，和改密码同一条规矩。
	 *
	 * 不给远程看：那一行行就是「谁在什么时候从哪个 IP 摸过这台机器」，
	 * 能公开的只有“有没有设密码”，不该把别人的 IP 围到任意访客都能读。
	 */
	app.get("/api/auth/activity", (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		if (crossSite(request) || !mayManage(request)) {
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.status(403).end(JSON.stringify({ ok: false, error: "需要先登录才能查看登录活动" }));
			return;
		}
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		// `list()` 已经是「最新的在最前面」；远程看到的 IP 打码，本机看完整地址
		const local = isLocalRequest(request);
		const entries = (activity?.list() ?? []).map((entry) =>
			local ? entry : { ...entry, address: maskAddress(entry.address) },
		);
		response.status(200).end(JSON.stringify({ ok: true, entries }));
	});

	/**
	 * 登录失败锁的配置（默认 3 次 / 30 分钟）：**只认本机**，和改密码同一条规矩。
	 *
	 * 为什么要单开一条 POST 而不是塞进 `/api/auth/password`：改密码那条会把密码重写、
	 * 顺手换 cookie；这只是两个数字，混在一起会让「只改个数」也担上密码流程的风险。
	 */
	app.post("/api/auth/guard", express.json({ limit: "2kb" }), (request, response) => {
		const reject = (status: number, error: string) => {
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(status).end(JSON.stringify({ ok: false, error }));
		};
		if (crossSite(request)) {
			reject(403, "跨站请求被拒绕：这项设置只能在本机页面改");
			return;
		}
		if (!mayManage(request)) {
			reject(403, "需要先登录才能修改登录保护");
			return;
		}
		if (!guard) {
			reject(501, "当前服务没有启用登录保护（没挂 guard）");
			return;
		}
		const body = request.body as { maxFailures?: unknown; lockMinutes?: unknown } | undefined;
		const saved = guard.setPolicy({ maxFailures: body?.maxFailures, lockMinutes: body?.lockMinutes });
		if (!saved.ok) {
			reject(400, saved.error);
			return;
		}
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		response
			.status(200)
			.end(JSON.stringify({ ok: true, maxFailures: saved.policy.maxFailures, lockMinutes: saved.policy.lockMinutes }));
	});

	app.post(
		"/api/auth/password",
		express.urlencoded({ extended: false, limit: "2kb" }),
		express.json({ limit: "2kb" }),
		async (request, response) => {
			const reject = (status: number, error: string) => {
				response.setHeader("Content-Type", "application/json; charset=utf-8");
				response.setHeader("Cache-Control", "no-store");
				response.status(status).end(JSON.stringify({ ok: false, error }));
			};
			if (crossSite(request)) {
				reject(403, "跨站请求被拒绝：密码只能在本机页面上设置");
				return;
			}
			// 本机直接改（老规矩）；远程必须先证明知道当前密码
			const local = isLocalRequest(request);
			const address = addressOf(request);
			const now = Date.now();
			if (throttled(address, now)) {
				reject(429, "请求过于频繁，请稍后再试");
				return;
			}
			const body = request.body as { password?: unknown; currentPassword?: unknown; code?: unknown } | undefined;
			if (!local) {
				const current = options.getPassword();
				// 远程还没设过密码：不许远程来「第一个设」（谁先到谁定），必须先在本机设好
				if (!current) {
					reject(403, "还没设访问密码：请先在运行服务的这台机器上设置");
					return;
				}
				// 远程改密码必须先处于已登录态，防止未登录访客直接利用此端点试探或接管
				if (!isAuthenticatedCookie(request.headers.cookie, current)) {
					reject(401, "需要先登录才能修改密码");
					return;
				}
				// 远程改密码的「当前密码」和登录共用同一道锁：错够次数就暂停，挡住在线爆破
				const lock = guard?.status(address);
				if (lock?.locked) {
					response.setHeader("Retry-After", String(lock.retryAfterSeconds));
					reject(429, describeLockout(lock));
					return;
				}
				const typed = typeof body?.currentPassword === "string" ? body.currentPassword : "";
				if (typed === "" || !samePassword(typed, current)) {
					const after = guard?.noteFailure(address);
					const lockout = after?.locked === true;
					if (lockout) response.setHeader("Retry-After", String(after.retryAfterSeconds));
					if (lockout && after) {
						activity?.record({
							address,
							kind: "locked",
							attempts: after.failures,
							lockMinutes: guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
						});
					} else {
						activity?.record({ address, kind: "failure", attempts: after?.failures ?? 1 });
					}
					reject(lockout ? 429 : 401, lockout ? describeLockout(after) : "当前密码不正确");
					return;
				}
				// 开启身份验证器时，远程改密码必须同时过二次验证（否则知道旧密码就能直接改密接管）
				if (totpOn()) {
					const code = typeof body?.code === "string" ? body.code : "";
					if (code.trim() === "" || totp?.verify(code) !== true) {
						const after = guard?.noteFailure(address);
						const lockout = after?.locked === true;
						if (lockout) response.setHeader("Retry-After", String(after.retryAfterSeconds));
						if (lockout && after) {
							activity?.record({
								address,
								kind: "locked",
								attempts: after.failures,
								lockMinutes: guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
							});
						} else {
							activity?.record({ address, kind: "failure", attempts: after?.failures ?? 1 });
						}
						const error = lockout
							? describeLockout(after)
							: after && after.remainingAttempts > 0
								? `验证码不正确（还可以试 ${after.remainingAttempts} 次）`
								: "验证码不正确";
						reject(lockout ? 429 : 401, error);
						return;
					}
				}
			}
			const submitted = typeof body?.password === "string" ? body.password.trim() : "";
			// 空白字符会破坏「密码存一行」的落盘格式，一律不收
			if (submitted.length < MIN_PASSWORD_CHARS) {
				noteFailure(address, now);
				reject(400, `密码至少 ${MIN_PASSWORD_CHARS} 位`);
				return;
			}
			if (submitted.length > MAX_PASSWORD_CHARS) {
				reject(400, `密码最多 ${MAX_PASSWORD_CHARS} 位`);
				return;
			}
			try {
				await options.setPassword(submitted);
			} catch {
				reject(500, "密码保存失败（数据目录不可写？）");
				return;
			}
			attempts.delete(address);
			// 密码已经换了：旧密码的爆破计数没意义了，把所有来源的锁一起放开
			guard?.clearAll();
			// 顺手给本机也种上 cookie：改完密码不用重新登录（本机本来也免密码，这里只是保持一致）
			response.setHeader("Set-Cookie", authCookieHeader(submitted, { secure: isSecureRequest(request) }));
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(200).end(JSON.stringify({ ok: true, set: true }));
		},
	);

	// ---------------------------------------------------------------------------
	// 手机 App 扫码配对与已配对设备管理（Bearer Token，单端可踢下线）
	// ---------------------------------------------------------------------------

	const deviceJson = (response: Response, status: number, body: unknown) => {
		response.setHeader("Content-Type", "application/json; charset=utf-8");
		response.setHeader("Cache-Control", "no-store");
		response.status(status).end(JSON.stringify(body));
	};

	/** 规范化用户填写的服务地址：只收 http/https，去掉末尾多余斜杠 */
	function normalizeServerUrl(raw: unknown): string | undefined {
		if (typeof raw !== "string") return undefined;
		const trimmed = raw.trim();
		if (trimmed === "") return undefined;
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
			return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
		} catch {
			return undefined;
		}
	}

	/**
	 * 生成一次性扫码配对二维码（仅本机桌面端可调用，2 分钟过期、用完即毁）。
	 *
	 * 为什么必须只认本机：扫码配对会签发可长期访问的设备 Bearer Token（且不每次过 TOTP），
	 * 必须由坐在电脑前的主人授权，不能让远程访客替别人开新设备通道。
	 */
	app.post("/api/auth/pair/create", express.json({ limit: "2kb" }), (request, response) => {
		if (crossSite(request)) {
			deviceJson(response, 403, { ok: false, error: "跨站请求被拒绝：配对二维码只能在本机页面生成" });
			return;
		}
		if (!isLocalRequest(request)) {
			deviceJson(response, 403, { ok: false, error: "配对二维码只能在运行服务的这台机器上生成" });
			return;
		}
		if (!deviceTokens) {
			deviceJson(response, 501, { ok: false, error: "当前服务未启用设备配对" });
			return;
		}
		const body = request.body as { serverUrl?: unknown; ttlSeconds?: unknown } | undefined;
		const customUrl = normalizeServerUrl(body?.serverUrl);
		if (typeof body?.serverUrl === "string" && body.serverUrl.trim() !== "" && customUrl === undefined) {
			deviceJson(response, 400, { ok: false, error: "服务地址格式不对：请填写完整的 http:// 或 https:// 地址" });
			return;
		}
		const serverUrl = customUrl ?? options.defaultServerUrl?.();
		const ttlMs =
			typeof body?.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
				? body.ttlSeconds * 1000
				: undefined;
		const ticket = deviceTokens.createPairingCode({
			...(serverUrl ? { serverUrl } : {}),
			...(ttlMs !== undefined ? { ttlMs } : {}),
			...(options.hostLabel ? { hostLabel: options.hostLabel } : {}),
		});
		deviceJson(response, 200, { ok: true, ...ticket });
	});

	/**
	 * 手机 App 扫码后调用：用一次性配对码换取长期设备 Bearer Token。
	 *
	 * 注册在鉴权中间件之前（手机此时还没有凭据），但受 `loginGuard` 防爆破锁保护：
	 * 错满次数立即锁，锁定期内直接 429。
	 */
	app.post("/api/auth/pair/exchange", express.json({ limit: "2kb" }), (request, response) => {
		if (crossSite(request)) {
			deviceJson(response, 403, { ok: false, error: "跨站请求被拒绝" });
			return;
		}
		if (!deviceTokens) {
			deviceJson(response, 501, { ok: false, error: "当前服务未启用设备配对" });
			return;
		}
		const address = addressOf(request);
		const before = guard?.status(address);
		if (before?.locked) {
			response.setHeader("Retry-After", String(before.retryAfterSeconds));
			deviceJson(response, 429, {
				ok: false,
				error: describeLockout(before),
				retryAfterSeconds: before.retryAfterSeconds,
			});
			return;
		}
		const body = request.body as { code?: unknown; deviceName?: unknown; platform?: unknown } | undefined;
		const code = typeof body?.code === "string" ? body.code : "";
		const deviceName = typeof body?.deviceName === "string" ? body.deviceName : undefined;
		const platform = typeof body?.platform === "string" ? body.platform : undefined;
		const exchanged = deviceTokens.exchangePairingCode({
			code,
			...(deviceName ? { deviceName } : {}),
			...(platform ? { platform } : {}),
			address,
		});
		if (!exchanged.ok) {
			const after = guard?.noteFailure(address);
			const lockout = after?.locked === true;
			if (lockout) response.setHeader("Retry-After", String(after.retryAfterSeconds));
			if (lockout && after) {
				activity?.record({
					address,
					kind: "locked",
					attempts: after.failures,
					lockMinutes: guard?.policy().lockMinutes ?? DEFAULT_LOGIN_GUARD.lockMinutes,
				});
			} else {
				activity?.record({ address, kind: "failure", attempts: after?.failures ?? 1 });
			}
			deviceJson(response, lockout ? 429 : 401, {
				ok: false,
				error: lockout ? describeLockout(after) : exchanged.error,
				...(lockout && after ? { retryAfterSeconds: after.retryAfterSeconds } : {}),
			});
			return;
		}
		guard?.clear(address);
		activity?.record({ address, kind: "success" });
		deviceJson(response, 200, { ok: true, token: exchanged.token, device: exchanged.device });
	});

	/**
	 * 手机 App 内嵌完整 H5 WebView 鉴权桥接：
	 * 用已配对的 `Authorization: Bearer <deviceToken>` 换取设备级 `pop-agent-dev` HttpOnly Cookie，
	 * 使 WebView 内的 `/assets/*`、`/api/*`、`/ws` 全部免输密码直通，且桌面端「踢下线」时立即失效。
	 */
	app.post("/api/auth/device-session", (request, response) => {
		if (!deviceTokens) {
			deviceJson(response, 501, { ok: false, error: "当前服务未启用设备配对" });
			return;
		}
		const address = addressOf(request);
		const before = guard?.status(address);
		if (before?.locked) {
			response.setHeader("Retry-After", String(before.retryAfterSeconds));
			deviceJson(response, 429, {
				ok: false,
				error: describeLockout(before),
				retryAfterSeconds: before.retryAfterSeconds,
			});
			return;
		}
		const rawAuth = request.headers.authorization;
		const bearer = bearerTokenFromHeader(typeof rawAuth === "string" ? rawAuth : undefined);
		const matched = bearer ? deviceTokens.verifyToken(bearer, address) : null;
		if (!bearer || !matched) {
			const after = guard?.noteFailure(address);
			const lockout = after?.locked === true;
			if (lockout && after) response.setHeader("Retry-After", String(after.retryAfterSeconds));
			deviceJson(response, lockout ? 429 : 401, {
				ok: false,
				error: lockout && after ? describeLockout(after) : "设备登录已失效或已被移除，请重新扫码配对",
			});
			return;
		}
		guard?.clear(address);
		const secure = isSecureRequest(request);
		response.setHeader("Set-Cookie", deviceCookieHeader(bearer, { secure }));
		response.setHeader("Cache-Control", "no-store");
		const accept = typeof request.headers.accept === "string" ? request.headers.accept : "";
		if (accept.includes("text/html")) {
			const params = new URLSearchParams();
			const sessionQ = typeof request.query.session === "string" ? request.query.session.trim() : "";
			const engineQ = typeof request.query.engine === "string" ? request.query.engine.trim() : "";
			if (sessionQ) params.set("session", sessionQ);
			if (engineQ) params.set("engine", engineQ);
			const qs = params.toString();
			response.setHeader("Location", qs ? `/?${qs}` : "/");
			response.status(303).end();
			return;
		}
		deviceJson(response, 200, { ok: true, device: { id: matched.id, name: matched.name } });
	});

	/** 查看已配对设备列表（本机看完整 IP，远程 IP 打码） */
	app.get("/api/auth/devices", (request, response) => {
		if (crossSite(request) || !mayManage(request)) {
			deviceJson(response, 403, { ok: false, error: "需要先登录才能查看已配对设备" });
			return;
		}
		if (!deviceTokens) {
			deviceJson(response, 200, { ok: true, devices: [], ...(options.defaultServerUrl?.() ? { defaultServerUrl: options.defaultServerUrl() } : {}) });
			return;
		}
		const local = isLocalRequest(request);
		const devices = deviceTokens.list().map((item) =>
			local || !item.lastAddress ? item : { ...item, lastAddress: maskAddress(item.lastAddress) },
		);
		const defaultServerUrl = options.defaultServerUrl?.();
		deviceJson(response, 200, {
			ok: true,
			devices,
			...(defaultServerUrl ? { defaultServerUrl } : {}),
		});
	});

	/** 单端踢下线：立即吊销该设备 Token 并断开其活跃 WebSocket */
	app.delete("/api/auth/devices/:id", (request, response) => {
		if (crossSite(request) || !mayManage(request)) {
			deviceJson(response, 403, { ok: false, error: "需要先登录才能移除设备" });
			return;
		}
		if (!deviceTokens) {
			deviceJson(response, 501, { ok: false, error: "当前服务未启用设备配对" });
			return;
		}
		const rawId = request.params.id;
		const id = typeof rawId === "string" ? rawId.trim() : "";
		if (id === "" || !deviceTokens.revoke(id)) {
			deviceJson(response, 404, { ok: false, error: "未找到该设备" });
			return;
		}
		deviceJson(response, 200, { ok: true, revoked: true, id });
	});

	/** 一键踢下线全部已配对设备（仅本机操作） */
	app.post("/api/auth/devices/revoke-all", (request, response) => {
		if (crossSite(request)) {
			deviceJson(response, 403, { ok: false, error: "跨站请求被拒绝" });
			return;
		}
		if (!isLocalRequest(request)) {
			deviceJson(response, 403, { ok: false, error: "清空全部已配对设备只能在运行服务的本机执行" });
			return;
		}
		if (!deviceTokens) {
			deviceJson(response, 501, { ok: false, error: "当前服务未启用设备配对" });
			return;
		}
		const revoked = deviceTokens.revokeAll();
		deviceJson(response, 200, { ok: true, revoked });
	});

	app.post("/api/auth/logout", (request, response) => {
		if (crossSite(request)) {
			response.setHeader("Content-Type", "application/json; charset=utf-8");
			response.setHeader("Cache-Control", "no-store");
			response.status(403).end(JSON.stringify({ ok: false, error: "跨站请求被拒绝" }));
			return;
		}
		response.setHeader("Set-Cookie", clearAuthCookieHeader({ secure: isSecureRequest(request) }));
		response.status(204).end();
	});
}
