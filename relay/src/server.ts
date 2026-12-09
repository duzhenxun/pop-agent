/**
 * PopAgent 公网轻量 Relay 中继服务端（无数据库、纯内存路由表）。
 *
 * 暴露四类入口：
 *   1. `WS   /tunnel/connect`  桌面端本机主动出站挂接（校验 hostId + hostSecret）
 *   2. `ALL  /h/:hostId/*`     手机 App HTTP / SSE / 流式 TTS 透传（零缓冲直出）
 *   3. `WS   /h/:hostId/*`     手机 App WebSocket / 二进制实时语音流透传（含关闭码 4001）
 *   4. `POST /push/send`       桌面端经中继托管密钥下发原生推送（Expo / APNs / FCM）
 *   5. `GET  /health`          服务健康与在线主机数
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
	MuxType,
	decodeMuxFrame,
	encodeMuxFrame,
	encodeMuxJson,
	parseMuxJson,
	type HttpReqHeadPayload,
	type HttpResHeadPayload,
	type WsOpenPayload,
} from "./mux.js";

const HOST_ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;
const MIN_SECRET_LENGTH = 24;
const DEFAULT_MAX_STREAMS_PER_HOST = 64;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_KNOWN_HOSTS = 50_000;
const EXPO_PUSH_API = "https://exp.host/--/api/v2/push/send";

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailers",
	"transfer-encoding",
	"upgrade",
]);

export type RelayPushRequest = {
	hostId: string;
	platform: "expo" | "ios" | "android";
	pushToken: string;
	deviceId?: string;
	notification: {
		title: string;
		body: string;
		priority?: "default" | "high";
		sound?: "default" | null;
		categoryId?: string;
		data?: Record<string, unknown>;
	};
};

export type RelayPushDeliver = (request: RelayPushRequest) => Promise<{ ok: true } | { ok: false; status: number; error: string }>;

export type RelayGeoInfo = {
	country?: string;
	colo?: string;
};

export type RelayServerOptions = {
	publicBaseUrl?: string;
	maxStreamsPerHost?: number;
	maxBodyBytes?: number;
	pushDeliver?: RelayPushDeliver;
	/** 自建中继可选配置默认国家/机房代码，或按请求动态解析（如前置代理头） */
	country?: string;
	colo?: string;
	resolveGeo?: (request: IncomingMessage) => RelayGeoInfo | null | undefined;
	log?: (message: string, meta?: Record<string, unknown>) => void;
};

type ActiveHttpStream = {
	res: ServerResponse;
	headersSent: boolean;
	done: boolean;
};

type ActiveWsStream = {
	clientWs: WebSocket;
	opened: boolean;
	pendingFrames: Array<{ isBinary: boolean; data: Buffer }>;
	closed: boolean;
};

type HostTunnelSession = {
	hostId: string;
	secretHash: string;
	ws: WebSocket;
	connectedAt: number;
	nextStreamId: number;
	httpStreams: Map<number, ActiveHttpStream>;
	wsStreams: Map<number, ActiveWsStream>;
};

export type RelayServerHandle = {
	server: Server;
	listen(port: number, host?: string): Promise<AddressInfo>;
	close(): Promise<void>;
	onlineHosts(): number;
	isHostOnline(hostId: string): boolean;
};

function hashSecret(secret: string): string {
	return createHash("sha256").update(`pop-relay-host:${secret}`).digest("hex");
}

function sameHex(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function rawDataToBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (Array.isArray(data)) return Buffer.concat(data);
	return Buffer.from(data);
}

function sanitizeCloseCode(code: number): number {
	if (code === 1000) return 1000;
	if (code >= 3000 && code <= 4999) return code;
	return 1000;
}

function filterHeaders(raw: IncomingHttpHeaders): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower)) continue;
		out[lower] = value;
	}
	return out;
}

function sanitizeGeoToken(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const value = raw.trim().slice(0, 16).toUpperCase();
	return /^[A-Z0-9_-]+$/.test(value) ? value : "";
}

function firstHeaderString(raw: string | string[] | undefined): string {
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) return raw[0] ?? "";
	return "";
}

function resolveRequestGeo(req: IncomingMessage, options: RelayServerOptions): { country: string; colo: string } {
	const custom = options.resolveGeo?.(req);
	const country =
		sanitizeGeoToken(custom?.country) ||
		sanitizeGeoToken(firstHeaderString(req.headers["cf-ipcountry"])) ||
		sanitizeGeoToken(firstHeaderString(req.headers["x-relay-cf-country"])) ||
		sanitizeGeoToken(options.country);
	const colo =
		sanitizeGeoToken(custom?.colo) ||
		sanitizeGeoToken(firstHeaderString(req.headers["x-relay-cf-colo"])) ||
		sanitizeGeoToken(options.colo);
	return { country, colo };
}

function extractClientIp(request: IncomingMessage): string {
	const peer = request.socket.remoteAddress ?? "unknown";
	const forwarded = request.headers["x-forwarded-for"];
	const raw = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
	if (typeof raw === "string" && raw.trim() !== "") {
		const parts = raw
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
		const last = parts[parts.length - 1];
		if (last) return last;
	}
	return peer;
}

function extractProto(request: IncomingMessage): string {
	if ((request.socket as { encrypted?: boolean }).encrypted === true) return "https";
	const raw = request.headers["x-forwarded-proto"];
	const header = Array.isArray(raw) ? raw[raw.length - 1] : raw;
	if (typeof header === "string" && header.trim() !== "") {
		const parts = header
			.split(",")
			.map((item) => item.trim().toLowerCase())
			.filter(Boolean);
		if (parts[parts.length - 1] === "https") return "https";
	}
	return "http";
}

function parseHostRoute(rawUrl: string): { hostId: string; innerPath: string } | null {
	const parsed = new URL(rawUrl, "http://relay.local");
	const match = /^\/h\/([A-Za-z0-9_-]{12,64})(\/.*)?$/.exec(parsed.pathname);
	if (!match) return null;
	const hostId = match[1];
	const innerPathname = match[2] && match[2] !== "" ? match[2] : "/";
	return { hostId, innerPath: `${innerPathname}${parsed.search}` };
}

async function defaultPushDeliver(request: RelayPushRequest): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	if (request.platform !== "expo") {
		return {
			ok: false,
			status: 501,
			error: "当前 Relay 实例未配置原生 APNs/FCM 凭证（Expo Token 可直发，APNs/FCM 请注入 pushDeliver）",
		};
	}
	const response = await fetch(EXPO_PUSH_API, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			to: request.pushToken,
			title: request.notification.title,
			body: request.notification.body,
			sound: request.notification.sound ?? "default",
			priority: request.notification.priority ?? "default",
			...(request.notification.categoryId ? { categoryId: request.notification.categoryId } : {}),
			...(request.notification.data ? { data: request.notification.data } : {}),
		}),
	});
	if (!response.ok) return { ok: false, status: 502, error: `Expo 推送失败 HTTP ${response.status}` };
	return { ok: true };
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) return null;
		chunks.push(buf);
	}
	try {
		const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function createRelayServer(options: RelayServerOptions = {}): RelayServerHandle {
	const maxStreams = options.maxStreamsPerHost ?? DEFAULT_MAX_STREAMS_PER_HOST;
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const pushDeliver = options.pushDeliver ?? defaultPushDeliver;
	const startedAt = Date.now();

	/** 在线桌面主机：hostId -> TunnelSession */
	const sessions = new Map<string, HostTunnelSession>();
	/** 已见主机的 secretHash 绑定（防止主机短暂离线时被第三方抢注同 hostId） */
	const knownSecrets = new Map<string, string>();

	const tunnelWss = new WebSocketServer({ noServer: true, maxPayload: maxBodyBytes });
	const clientWss = new WebSocketServer({ noServer: true, maxPayload: maxBodyBytes });

	function allocateStreamId(session: HostTunnelSession): number {
		let id = session.nextStreamId;
		session.nextStreamId = id >= 0x7fffffff ? 1 : id + 1;
		while (session.httpStreams.has(id) || session.wsStreams.has(id)) {
			id = id >= 0x7fffffff ? 1 : id + 1;
		}
		return id;
	}

	function sendTunnel(session: HostTunnelSession, frame: Buffer): boolean {
		if (session.ws.readyState !== WebSocket.OPEN) return false;
		session.ws.send(frame, { binary: true });
		return true;
	}

	function teardownSession(session: HostTunnelSession): void {
		if (sessions.get(session.hostId) === session) {
			sessions.delete(session.hostId);
		}
		for (const [, stream] of session.httpStreams) {
			if (!stream.done) {
				stream.done = true;
				if (!stream.headersSent && !stream.res.headersSent) {
					sendJson(stream.res, 502, { ok: false, code: "host.disconnected", error: "目标电脑连接已断开" });
				} else if (!stream.res.writableEnded) {
					stream.res.end();
				}
			}
		}
		session.httpStreams.clear();

		for (const [, wsStream] of session.wsStreams) {
			if (!wsStream.closed) {
				wsStream.closed = true;
				if (
					wsStream.clientWs.readyState === WebSocket.OPEN ||
					wsStream.clientWs.readyState === WebSocket.CONNECTING
				) {
					wsStream.clientWs.close(1001, "host disconnected");
				}
			}
		}
		session.wsStreams.clear();
	}

	function handleTunnelFrame(session: HostTunnelSession, raw: Buffer): void {
		const frame = decodeMuxFrame(raw);
		if (!frame) return;

		if (frame.type === MuxType.PING) {
			sendTunnel(session, encodeMuxFrame(MuxType.PONG, 0, frame.payload));
			return;
		}
		if (frame.type === MuxType.PONG) return;

		// HTTP 下行帧
		if (
			frame.type === MuxType.HTTP_RES_HEAD ||
			frame.type === MuxType.HTTP_RES_BODY ||
			frame.type === MuxType.HTTP_RES_END ||
			frame.type === MuxType.STREAM_ABORT
		) {
			const stream = session.httpStreams.get(frame.streamId);
			if (!stream || stream.done) return;

			if (frame.type === MuxType.HTTP_RES_HEAD) {
				const head = parseMuxJson<HttpResHeadPayload>(frame.payload);
				if (!head) return;
				const headers: Record<string, string | string[]> = {};
				for (const [k, v] of Object.entries(head.headers ?? {})) {
					if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) headers[k] = v;
				}
				if (!stream.res.headersSent) {
					stream.headersSent = true;
					stream.res.writeHead(head.status || 200, headers);
					stream.res.flushHeaders?.();
				}
				return;
			}
			if (frame.type === MuxType.HTTP_RES_BODY) {
				if (!stream.res.destroyed && !stream.res.writableEnded && frame.payload.length > 0) {
					stream.res.write(frame.payload);
				}
				return;
			}
			if (frame.type === MuxType.HTTP_RES_END) {
				stream.done = true;
				session.httpStreams.delete(frame.streamId);
				if (!stream.res.destroyed && !stream.res.writableEnded) stream.res.end();
				return;
			}
			if (frame.type === MuxType.STREAM_ABORT) {
				stream.done = true;
				session.httpStreams.delete(frame.streamId);
				if (!stream.headersSent && !stream.res.headersSent) {
					sendJson(stream.res, 502, {
						ok: false,
						code: "host.stream_aborted",
						error: frame.payload.toString("utf8") || "目标电脑中止了请求",
					});
				} else if (!stream.res.writableEnded) {
					stream.res.end();
				}
				return;
			}
		}

		// WebSocket 下行帧
		const wsStream = session.wsStreams.get(frame.streamId);
		if (!wsStream || wsStream.closed) return;

		if (frame.type === MuxType.WS_OPEN_OK) {
			wsStream.opened = true;
			const queued = wsStream.pendingFrames.splice(0);
			for (const item of queued) {
				sendTunnel(
					session,
					encodeMuxFrame(item.isBinary ? MuxType.WS_BINARY : MuxType.WS_TEXT, frame.streamId, item.data),
				);
			}
			return;
		}
		if (frame.type === MuxType.WS_TEXT) {
			if (wsStream.clientWs.readyState === WebSocket.OPEN) {
				wsStream.clientWs.send(frame.payload.toString("utf8"));
			}
			return;
		}
		if (frame.type === MuxType.WS_BINARY) {
			if (wsStream.clientWs.readyState === WebSocket.OPEN) {
				wsStream.clientWs.send(frame.payload, { binary: true });
			}
			return;
		}
		if (frame.type === MuxType.WS_CLOSE) {
			wsStream.closed = true;
			session.wsStreams.delete(frame.streamId);
			const code = sanitizeCloseCode(frame.flags);
			const reason = frame.payload.toString("utf8").slice(0, 120);
			if (
				wsStream.clientWs.readyState === WebSocket.OPEN ||
				wsStream.clientWs.readyState === WebSocket.CONNECTING
			) {
				wsStream.clientWs.close(code, reason);
			}
		}
	}

	function handleHttpProxy(req: IncomingMessage, res: ServerResponse, hostId: string, innerPath: string): void {
		const session = sessions.get(hostId);
		if (!session || session.ws.readyState !== WebSocket.OPEN) {
			sendJson(res, 503, { ok: false, code: "host.offline", error: "目标电脑当前离线或已休眠" });
			return;
		}
		if (session.httpStreams.size + session.wsStreams.size >= maxStreams) {
			sendJson(res, 429, { ok: false, code: "relay.too_many_streams", error: "当前并发连接过多，请稍后重试" });
			return;
		}

		const streamId = allocateStreamId(session);
		const stream: ActiveHttpStream = { res, headersSent: false, done: false };
		session.httpStreams.set(streamId, stream);

		const head: HttpReqHeadPayload = {
			method: req.method ?? "GET",
			path: innerPath,
			headers: filterHeaders(req.headers),
			remoteIp: extractClientIp(req),
			proto: extractProto(req),
		};
		sendTunnel(session, encodeMuxJson(MuxType.HTTP_REQ_HEAD, streamId, head));

		let receivedBytes = 0;
		let abortedByLimit = false;
		req.on("data", (chunk: Buffer) => {
			if (stream.done || abortedByLimit) return;
			receivedBytes += chunk.length;
			if (receivedBytes > maxBodyBytes) {
				abortedByLimit = true;
				stream.done = true;
				session.httpStreams.delete(streamId);
				sendTunnel(session, encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "request body too large"));
				sendJson(res, 413, { ok: false, code: "relay.payload_too_large", error: "请求体超过中继限制" });
				req.destroy();
				return;
			}
			sendTunnel(session, encodeMuxFrame(MuxType.HTTP_REQ_BODY, streamId, chunk));
		});
		req.on("end", () => {
			if (!stream.done && !abortedByLimit) {
				sendTunnel(session, encodeMuxFrame(MuxType.HTTP_REQ_END, streamId));
			}
		});
		req.on("error", () => {
			if (!stream.done) {
				stream.done = true;
				session.httpStreams.delete(streamId);
				sendTunnel(session, encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "client request error"));
			}
		});
		res.on("close", () => {
			if (!stream.done && !res.writableEnded) {
				stream.done = true;
				session.httpStreams.delete(streamId);
				sendTunnel(session, encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "client disconnected"));
			}
		});
	}

	const server = createServer(async (req, res) => {
		const rawUrl = req.url ?? "/";
		const parsed = new URL(rawUrl, "http://relay.local");

		if (req.method === "GET" && (parsed.pathname === "/health" || parsed.pathname === "/probe")) {
			const { country, colo } = resolveRequestGeo(req, options);
			sendJson(res, 200, {
				ok: true,
				onlineHosts: sessions.size,
				uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
				...(country ? { country } : {}),
				...(colo ? { colo } : {}),
				serverTime: Date.now(),
			});
			return;
		}

		if (req.method === "POST" && parsed.pathname === "/push/send") {
			const hostId = String(req.headers["x-pop-host-id"] ?? "").trim();
			const secret = String(req.headers["x-pop-host-secret"] ?? "").trim();
			const expectedHash = knownSecrets.get(hostId);
			if (!expectedHash || secret === "" || !sameHex(hashSecret(secret), expectedHash)) {
				sendJson(res, 401, { ok: false, error: "主机鉴权失败" });
				return;
			}
			const body = await readJsonBody(req, 32 * 1024);
			if (!body) {
				sendJson(res, 400, { ok: false, error: "请求体必须是有效 JSON" });
				return;
			}
			const platform = body.platform;
			const pushToken = typeof body.pushToken === "string" ? body.pushToken.trim() : "";
			const notification = body.notification as RelayPushRequest["notification"] | undefined;
			if (
				(platform !== "expo" && platform !== "ios" && platform !== "android") ||
				pushToken === "" ||
				!notification ||
				typeof notification.title !== "string" ||
				typeof notification.body !== "string"
			) {
				sendJson(res, 400, { ok: false, error: "缺少合法的 platform / pushToken / notification" });
				return;
			}
			const result = await pushDeliver({
				hostId,
				platform,
				pushToken,
				...(typeof body.deviceId === "string" ? { deviceId: body.deviceId } : {}),
				notification,
			});
			if (!result.ok) {
				sendJson(res, result.status, { ok: false, error: result.error });
				return;
			}
			sendJson(res, 200, { ok: true });
			return;
		}

		const route = parseHostRoute(rawUrl);
		if (route) {
			handleHttpProxy(req, res, route.hostId, route.innerPath);
			return;
		}

		sendJson(res, 404, { ok: false, error: "Not Found" });
	});

	server.on("upgrade", (req, socket, head) => {
		const rawUrl = req.url ?? "/";
		const parsed = new URL(rawUrl, "http://relay.local");

		// 1. 桌面端出站隧道连接
		if (parsed.pathname === "/tunnel/connect") {
			const hostId = String(req.headers["x-pop-host-id"] ?? "").trim();
			const secret = String(req.headers["x-pop-host-secret"] ?? "").trim();
			if (!HOST_ID_PATTERN.test(hostId) || secret.length < MIN_SECRET_LENGTH) {
				socket.write("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			const secretHash = hashSecret(secret);
			const existingHash = knownSecrets.get(hostId);
			if (existingHash && !sameHex(existingHash, secretHash)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			if (!existingHash) {
				if (knownSecrets.size >= MAX_KNOWN_HOSTS) {
					const oldest = knownSecrets.keys().next().value;
					if (oldest && !sessions.has(oldest)) knownSecrets.delete(oldest);
				}
				knownSecrets.set(hostId, secretHash);
			}

			tunnelWss.handleUpgrade(req, socket, head, (ws) => {
				const previous = sessions.get(hostId);
				if (previous) {
					teardownSession(previous);
					previous.ws.close(1000, "replaced by reconnect");
				}
				const session: HostTunnelSession = {
					hostId,
					secretHash,
					ws,
					connectedAt: Date.now(),
					nextStreamId: 1,
					httpStreams: new Map(),
					wsStreams: new Map(),
				};
				sessions.set(hostId, session);
				options.log?.("主机隧道已上线", { hostId, onlineHosts: sessions.size });

				const base = options.publicBaseUrl?.replace(/\/+$/, "");
				const { country, colo } = resolveRequestGeo(req, options);
				ws.send(
					JSON.stringify({
						type: "registered",
						hostId,
						...(base ? { publicUrl: `${base}/h/${hostId}` } : {}),
						...(country ? { country } : {}),
						...(colo ? { colo } : {}),
					}),
				);

				ws.on("message", (data, isBinary) => {
					if (!isBinary) return;
					handleTunnelFrame(session, rawDataToBuffer(data));
				});
				ws.on("close", () => {
					teardownSession(session);
					options.log?.("主机隧道已下线", { hostId, onlineHosts: sessions.size });
				});
				ws.on("error", () => {
					teardownSession(session);
				});
			});
			return;
		}

		// 2. 手机端 WebSocket（主事件流 / 实时语音流 / 终端流）经中继透传
		const route = parseHostRoute(rawUrl);
		if (!route) {
			socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const session = sessions.get(route.hostId);
		if (!session || session.ws.readyState !== WebSocket.OPEN) {
			socket.write("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		if (session.httpStreams.size + session.wsStreams.size >= maxStreams) {
			socket.write("HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\n\r\n");
			socket.destroy();
			return;
		}

		clientWss.handleUpgrade(req, socket, head, (clientWs) => {
			const streamId = allocateStreamId(session);
			const wsStream: ActiveWsStream = {
				clientWs,
				opened: false,
				pendingFrames: [],
				closed: false,
			};
			session.wsStreams.set(streamId, wsStream);

			const openPayload: WsOpenPayload = {
				path: route.innerPath,
				headers: filterHeaders(req.headers),
				remoteIp: extractClientIp(req),
				proto: extractProto(req),
			};
			sendTunnel(session, encodeMuxJson(MuxType.WS_OPEN, streamId, openPayload));

			clientWs.on("message", (data, isBinary) => {
				if (wsStream.closed) return;
				const buf = rawDataToBuffer(data);
				if (!wsStream.opened) {
					wsStream.pendingFrames.push({ isBinary, data: buf });
					return;
				}
				sendTunnel(session, encodeMuxFrame(isBinary ? MuxType.WS_BINARY : MuxType.WS_TEXT, streamId, buf));
			});
			clientWs.on("close", (code, reason) => {
				if (wsStream.closed) return;
				wsStream.closed = true;
				session.wsStreams.delete(streamId);
				sendTunnel(session, encodeMuxFrame(MuxType.WS_CLOSE, streamId, reason, sanitizeCloseCode(code)));
			});
			clientWs.on("error", () => {
				if (wsStream.closed) return;
				wsStream.closed = true;
				session.wsStreams.delete(streamId);
				sendTunnel(session, encodeMuxFrame(MuxType.WS_CLOSE, streamId, "client error", 1011));
			});
		});
	});

	return {
		server,
		listen(port, host = "0.0.0.0") {
			return new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.off("error", reject);
					resolve(server.address() as AddressInfo);
				});
			});
		},
		async close() {
			for (const session of [...sessions.values()]) {
				teardownSession(session);
				session.ws.close(1001, "relay shutting down");
			}
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
		onlineHosts: () => sessions.size,
		isHostOnline: (hostId) => {
			const s = sessions.get(hostId);
			return Boolean(s && s.ws.readyState === WebSocket.OPEN);
		},
	};
}
