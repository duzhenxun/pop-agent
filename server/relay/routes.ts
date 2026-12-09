/**
 * 本机公网 Relay 状态与配置路由（已挂在 authMiddleware 之后）：
 *   - `GET  /api/relay/status`：返回中继连接状态与公网入口（供桌面端与已登录远程端查看）；
 *   - `POST /api/relay/config`：非中继访问（本机或已登录直连域名 / 局域网）均可修改中继开关与公网地址（带跨站校验）。
 */
import express, { type Express, type Request } from "express";
import { isSameOrigin } from "../util/origin.js";
import { DEFAULT_OFFICIAL_RELAY_URL } from "./config.js";
import { isViaRelayRequest, type RelayTunnelClient } from "./tunnel-client.js";

function isCrossSite(request: Request): boolean {
	const origin = request.headers.origin;
	const host = request.headers.host;
	if (typeof origin !== "string" || origin === "") return false;
	return !isSameOrigin(origin, typeof host === "string" ? host : undefined);
}

export function registerRelayRoutes(app: Express, client: RelayTunnelClient): void {
	app.get("/api/relay/status", (_request, response) => {
		response.setHeader("Cache-Control", "no-store");
		response.json({ ok: true, defaultRelayUrl: DEFAULT_OFFICIAL_RELAY_URL, ...client.status() });
	});

	app.post("/api/relay/ping", async (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		if (isCrossSite(request)) {
			response.status(403).json({ ok: false, error: "跨站请求被拒绝" });
			return;
		}
		// 通过中继自身发起测速时不允许重连当前隧道，避免切断本次响应本身
		const result = await client.testLatency({ allowReconnect: !isViaRelayRequest(request) });
		response.status(result.ok ? 200 : 503).json({
			...result,
			defaultRelayUrl: DEFAULT_OFFICIAL_RELAY_URL,
		});
	});

	app.post("/api/relay/config", express.json({ limit: "2kb" }), async (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		if (isCrossSite(request)) {
			response.status(403).json({ ok: false, error: "跨站请求被拒绝：不能修改公网中继配置" });
			return;
		}
		if (isViaRelayRequest(request)) {
			response.status(403).json({ ok: false, error: "通过公网中继访问时不能修改中继配置，请在本机或直连地址操作" });
			return;
		}
		const body = (request.body ?? {}) as { enabled?: unknown; relayUrl?: unknown; wait?: unknown };
		const patch: { enabled?: boolean; relayUrl?: string | null } = {};
		if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
		if (body.relayUrl === null) {
			patch.relayUrl = DEFAULT_OFFICIAL_RELAY_URL;
		} else if (typeof body.relayUrl === "string") {
			patch.relayUrl = body.relayUrl.trim() === "" ? DEFAULT_OFFICIAL_RELAY_URL : body.relayUrl;
		} else if (patch.enabled === true && !client.status().relayUrl) {
			patch.relayUrl = DEFAULT_OFFICIAL_RELAY_URL;
		}
		const result = client.reconfigure(patch);
		if (!result.ok) {
			response.status(400).json(result);
			return;
		}
		let connected = result.status.state === "connected";
		if (body.wait === true && result.status.enabled && !connected) {
			connected = await client.waitConnected(4000);
		}
		response.json({
			ok: true,
			connected,
			defaultRelayUrl: DEFAULT_OFFICIAL_RELAY_URL,
			status: client.status(),
		});
	});
}
