/**
 * 本机公网 Relay 状态与配置路由：
 *   - `GET  /api/relay/status`：返回中继连接状态与公网入口（供桌面端与已登录远程端查看）；
 *   - `POST /api/relay/config`：仅允许本机修改中继开关与公网地址（带跨站校验）。
 */
import express, { type Express, type Request } from "express";
import { effectiveAddress, isLoopback } from "../http/auth.js";
import { isLoopbackHostHeader, isSameOrigin } from "../util/origin.js";
import { DEFAULT_OFFICIAL_RELAY_URL } from "./config.js";
import type { RelayTunnelClient } from "./tunnel-client.js";

function isLocalOnly(request: Request): boolean {
	const forwarded = request.headers["x-forwarded-for"];
	const remote = effectiveAddress(
		request.socket.remoteAddress,
		typeof forwarded === "string" ? forwarded : undefined,
	);
	const host = typeof request.headers.host === "string" ? request.headers.host : undefined;
	return isLoopback(remote) && isLoopbackHostHeader(host);
}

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

	app.post("/api/relay/config", express.json({ limit: "2kb" }), async (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		if (isCrossSite(request) || !isLocalOnly(request)) {
			response.status(403).json({ ok: false, error: "公网中继配置只能在运行服务的本机修改" });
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
