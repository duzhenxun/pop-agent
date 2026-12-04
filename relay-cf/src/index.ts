/**
 * Cloudflare Worker 入口：将公网请求按 `hostId` 路由到对应的 `HostTunnel` Durable Object。
 *
 * 防白嫖与安全护栏：
 *   - `hostId` 强制校验 12–64 位 URL 安全字符；
 *   - 仅透传 PopAgent 合法路径前缀（`/api/*`、`/ws`、`/login`、`/setup`、`/`、`/assets/*`、`/icons/*`、`/web/*`、PWA 静态清单），
 *     防止他人拿官方免费中继充当通用网站反代。
 */
import { HostTunnel, type RelayEnv } from "./host-tunnel.js";

export { HostTunnel };

const HOST_ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;
const RELAY_HOST_COOKIE = "pop_relay_host";
const RELAY_HOST_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

function readRelayHostCookie(cookieHeader: string | null): string | null {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(";")) {
		const [name, ...rest] = part.trim().split("=");
		if (name === RELAY_HOST_COOKIE) {
			const value = rest.join("=").trim();
			return HOST_ID_PATTERN.test(value) ? value : null;
		}
	}
	return null;
}

/** 仅允许 PopAgent 自身业务路径穿过官方中继 */
export function isAllowedRelayPath(pathname: string): boolean {
	if (pathname === "/" || pathname === "/index.html" || pathname === "/login" || pathname === "/setup") return true;
	if (pathname === "/ws" || pathname === "/sw.js" || pathname === "/manifest.webmanifest") return true;
	if (
		pathname.startsWith("/api/") ||
		pathname.startsWith("/assets/") ||
		pathname.startsWith("/icons/") ||
		pathname.startsWith("/web/") ||
		pathname.startsWith("/favicon") ||
		pathname.startsWith("/apple-touch-icon")
	) {
		return true;
	}
	return false;
}

function parseHostRoute(url: URL): { hostId: string; innerPathname: string; innerPath: string } | null {
	const match = /^\/h\/([A-Za-z0-9_-]{12,64})(\/.*)?$/.exec(url.pathname);
	if (!match) return null;
	const hostId = match[1];
	const innerPathname = match[2] && match[2] !== "" ? match[2] : "/";
	return { hostId, innerPathname, innerPath: `${innerPathname}${url.search}` };
}

function json(status: number, body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

export default {
	async fetch(request: Request, env: RelayEnv): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/health") {
			return json(200, {
				ok: true,
				runtime: "cloudflare-workers",
				publicBaseUrl: env.PUBLIC_BASE_URL ?? url.origin,
			});
		}

		// 1. 桌面端出站建连
		if (url.pathname === "/tunnel/connect") {
			const hostId = request.headers.get("x-pop-host-id")?.trim() ?? "";
			if (!HOST_ID_PATTERN.test(hostId)) {
				return json(400, { ok: false, error: "Invalid x-pop-host-id" });
			}
			const stub = env.HOST_TUNNEL.get(env.HOST_TUNNEL.idFromName(hostId));
			const headers = new Headers(request.headers);
			headers.set("x-relay-action", "tunnel-connect");
			return stub.fetch(new Request(request, { headers }));
		}

		// 2. 桌面端推送转发网关
		if (request.method === "POST" && url.pathname === "/push/send") {
			const hostId = request.headers.get("x-pop-host-id")?.trim() ?? "";
			if (!HOST_ID_PATTERN.test(hostId)) {
				return json(401, { ok: false, error: "Invalid x-pop-host-id" });
			}
			const stub = env.HOST_TUNNEL.get(env.HOST_TUNNEL.idFromName(hostId));
			const headers = new Headers(request.headers);
			headers.set("x-relay-action", "push-send");
			return stub.fetch(new Request(request, { headers }));
		}

		// 3. 手机 App / 远程浏览器访问 `/h/<hostId>/*`，或携带 `pop_relay_host` Cookie 访问根路径资源（`/`, `/assets/*`, `/api/*`, `/ws`）
		const explicitRoute = parseHostRoute(url);
		const cookieHostId = explicitRoute ? null : readRelayHostCookie(request.headers.get("cookie"));
		const route = explicitRoute
			? explicitRoute
			: cookieHostId
				? { hostId: cookieHostId, innerPathname: url.pathname, innerPath: `${url.pathname}${url.search}` }
				: null;
		if (!route) {
			return json(404, { ok: false, error: "Not Found" });
		}
		if (!isAllowedRelayPath(route.innerPathname)) {
			return json(403, { ok: false, code: "relay.path_not_allowed", error: "该路径不允许通过官方中继转发" });
		}

		const stub = env.HOST_TUNNEL.get(env.HOST_TUNNEL.idFromName(route.hostId));
		const headers = new Headers(request.headers);
		const isWs = request.headers.get("upgrade")?.toLowerCase() === "websocket";
		headers.set("x-relay-action", isWs ? "proxy-ws" : "proxy-http");
		headers.set("x-relay-inner-path", route.innerPath);
		headers.set("x-relay-client-ip", request.headers.get("cf-connecting-ip") ?? "unknown");
		headers.set("x-relay-proto", url.protocol === "https:" ? "https" : "http");
		const proxied = await stub.fetch(new Request(request, { headers }));
		if (isWs || !explicitRoute) {
			return proxied;
		}
		const outHeaders = new Headers(proxied.headers);
		outHeaders.append(
			"set-cookie",
			`${RELAY_HOST_COOKIE}=${route.hostId}; Path=/; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}; Max-Age=${RELAY_HOST_COOKIE_MAX_AGE}`,
		);
		const isNullBodyStatus =
			proxied.status === 101 || proxied.status === 204 || proxied.status === 205 || proxied.status === 304;
		return new Response(isNullBodyStatus ? null : proxied.body, {
			status: proxied.status,
			statusText: proxied.statusText,
			headers: outHeaders,
		});
	},
};
