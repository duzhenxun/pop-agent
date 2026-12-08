/**
 * 本机出站公网 Relay 隧道客户端：
 *   - 主动向外建立 WSS 长连接到公网 Relay（`/tunnel/connect`），无需本机公网 IP 或端口映射；
 *   - 收到多路复用帧后，转发到本机 `http://127.0.0.1:<localPort>` 或 `ws://127.0.0.1:<localPort>`；
 *   - **核心安全红线**：转发给本机回环时，强制覆写非回环 `Host` 头 + 手机真实 `X-Forwarded-For` +
 *     `X-Forwarded-Proto`，确保所有经中继进来的请求一律走远程鉴权（Bearer Token / 密码+TOTP），
 *     绝不会因为 TCP 对端是 127.0.0.1 而被误判为本机免密！
 */
import { request as httpRequest, type ClientRequest } from "node:http";
import { WebSocket, type RawData } from "ws";
import { isLoopbackHostHeader } from "../util/origin.js";
import { webVersion } from "../util/version.js";
import { normalizeRelayUrl, saveRelayConfig, type RelayConfig } from "./config.js";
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

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const FALLBACK_NON_LOOPBACK_HOST = "relay.pop-agent.invalid";
/** 由本机 Relay 隧道客户端统一写入：标记请求经由公网中继进入 */
export const RELAY_FORWARD_HEADER = "x-pop-via-relay";

/** 判断一条 HTTP 请求是否经由公网中继转发进入 */
export function isViaRelayRequest(request: { headers: Record<string, unknown> }): boolean {
	const value = request.headers[RELAY_FORWARD_HEADER];
	if (typeof value === "string") return value === "1";
	if (Array.isArray(value)) return value.includes("1");
	return false;
}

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

export type RelayTunnelState = "disabled" | "connecting" | "connected" | "reconnecting" | "error";

export type RelayTunnelStatus = {
	state: RelayTunnelState;
	enabled: boolean;
	relayUrl: string | null;
	hostId: string;
	/** 手机 App 连接的公网入口（例如 `https://relay.example.com/h/<hostId>`） */
	publicUrl: string | null;
	/** 中继推送转发地址（例如 `https://relay.example.com/push/send`） */
	pushRelayUrl: string | null;
	connectedAt: number | null;
	lastError: string | null;
};

export type RelayTunnelClient = {
	start(): void;
	stop(): void;
	status(): RelayTunnelStatus;
	/** 返回调用公网中继 `/push/send` 时需要附带的主机鉴权请求头 */
	pushHeaders(): Record<string, string>;
	/** 运行时启用/关闭/切换公网中继地址并持久化 */
	reconfigure(patch: { enabled?: boolean; relayUrl?: string | null }): { ok: true; status: RelayTunnelStatus } | { ok: false; error: string };
	/** 等待隧道进入 connected 状态（供单测与启动探活使用） */
	waitConnected(timeoutMs?: number): Promise<boolean>;
};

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

function safeNonLoopbackHost(candidate: string | undefined, fallbackHost: string): string {
	const picked = candidate && candidate.trim() !== "" ? candidate.trim() : fallbackHost;
	if (!isLoopbackHostHeader(picked)) return picked;
	if (!isLoopbackHostHeader(fallbackHost)) return fallbackHost;
	return FALLBACK_NON_LOOPBACK_HOST;
}

function buildForwardedHeaders(
	incoming: Record<string, string | string[]>,
	options: { fallbackHost: string; remoteIp: string; proto: string },
): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	let incomingHost: string | undefined;
	for (const [key, value] of Object.entries(incoming)) {
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower)) continue;
		if (lower === "host") {
			incomingHost = Array.isArray(value) ? value[0] : value;
			continue;
		}
		if (lower === "x-forwarded-for" || lower === "x-forwarded-proto" || lower === RELAY_FORWARD_HEADER) continue;
		out[lower] = value;
	}
	// 安全红线：强制非回环 Host + 真实来源 IP + 公网协议 + 中继来源标记，绝不允许触发本机免密放行
	out.host = safeNonLoopbackHost(incomingHost, options.fallbackHost);
	out["x-forwarded-for"] = options.remoteIp || "unknown";
	out["x-forwarded-proto"] = options.proto || "https";
	out[RELAY_FORWARD_HEADER] = "1";
	return out;
}

export function detectRelayPlatform(platform: string = process.platform): string {
	if (platform === "darwin") return "macOS";
	if (platform === "win32") return "Windows";
	if (platform === "linux") return "Linux";
	return platform;
}

export function createRelayTunnelClient(options: {
	localPort: () => number;
	config: RelayConfig;
	configFile?: string;
	clientVersion?: string;
	clientPlatform?: string;
	heartbeatMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	log?: (message: string, meta?: Record<string, unknown>) => void;
}): RelayTunnelClient {
	let config: RelayConfig = { ...options.config };
	let state: RelayTunnelState = config.enabled && config.relayUrl ? "connecting" : "disabled";
	let ws: WebSocket | null = null;
	let stopped = false;
	let attempt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let beatTimer: ReturnType<typeof setInterval> | null = null;
	let connectedAt: number | null = null;
	let lastError: string | null = null;
	let serverAssignedPublicUrl: string | null = null;

	const activeHttp = new Map<number, ClientRequest>();
	const activeWs = new Map<number, WebSocket>();
	const connectWaiters: Array<(ok: boolean) => void> = [];

	const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
	const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const rawVersion = (options.clientVersion ?? webVersion()).trim();
	const clientVersion = rawVersion && rawVersion !== "unknown" ? rawVersion : "";
	const clientPlatform = (options.clientPlatform ?? detectRelayPlatform()).trim();

	function resolveWaiters(ok: boolean): void {
		const list = connectWaiters.splice(0);
		for (const resolve of list) resolve(ok);
	}

	function sendFrame(frame: Buffer): void {
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(frame, { binary: true });
		}
	}

	function cleanupActiveStreams(): void {
		for (const [, req] of activeHttp) req.destroy();
		activeHttp.clear();
		for (const [, localWs] of activeWs) {
			if (localWs.readyState === WebSocket.OPEN || localWs.readyState === WebSocket.CONNECTING) {
				localWs.close(1001, "tunnel disconnected");
			}
		}
		activeWs.clear();
	}

	function clearTimers(): void {
		if (retryTimer) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		if (beatTimer) {
			clearInterval(beatTimer);
			beatTimer = null;
		}
	}

	function handleFrame(raw: Buffer, fallbackHost: string, defaultProto: string): void {
		const frame = decodeMuxFrame(raw);
		if (!frame) return;

		if (frame.type === MuxType.PING) {
			sendFrame(encodeMuxFrame(MuxType.PONG, 0, frame.payload));
			return;
		}
		if (frame.type === MuxType.PONG) return;

		// 1. HTTP 请求头：打开到本机 127.0.0.1:<localPort> 的流式请求
		if (frame.type === MuxType.HTTP_REQ_HEAD) {
			const head = parseMuxJson<HttpReqHeadPayload>(frame.payload);
			if (!head) {
				sendFrame(encodeMuxFrame(MuxType.STREAM_ABORT, frame.streamId, "invalid request head"));
				return;
			}
			const headers = buildForwardedHeaders(head.headers ?? {}, {
				fallbackHost,
				remoteIp: head.remoteIp,
				proto: head.proto ?? defaultProto,
			});
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port: options.localPort(),
					method: head.method,
					path: head.path.startsWith("/") ? head.path : `/${head.path}`,
					headers,
				},
				(res) => {
					const resHeaders: Record<string, string | string[]> = {};
					for (const [k, v] of Object.entries(res.headers)) {
						if (v !== undefined && !HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
							resHeaders[k] = v;
						}
					}
					const payload: HttpResHeadPayload = { status: res.statusCode ?? 200, headers: resHeaders };
					sendFrame(encodeMuxJson(MuxType.HTTP_RES_HEAD, frame.streamId, payload));
					res.on("data", (chunk: Buffer) => {
						sendFrame(encodeMuxFrame(MuxType.HTTP_RES_BODY, frame.streamId, chunk));
					});
					res.on("end", () => {
						activeHttp.delete(frame.streamId);
						sendFrame(encodeMuxFrame(MuxType.HTTP_RES_END, frame.streamId));
					});
					res.on("error", (err) => {
						activeHttp.delete(frame.streamId);
						sendFrame(encodeMuxFrame(MuxType.STREAM_ABORT, frame.streamId, err.message));
					});
				},
			);
			req.on("error", (err) => {
				activeHttp.delete(frame.streamId);
				sendFrame(encodeMuxFrame(MuxType.STREAM_ABORT, frame.streamId, err.message));
			});
			activeHttp.set(frame.streamId, req);
			return;
		}

		if (frame.type === MuxType.HTTP_REQ_BODY) {
			const req = activeHttp.get(frame.streamId);
			if (req && !req.destroyed && frame.payload.length > 0) req.write(frame.payload);
			return;
		}
		if (frame.type === MuxType.HTTP_REQ_END) {
			const req = activeHttp.get(frame.streamId);
			if (req && !req.destroyed) req.end();
			return;
		}
		if (frame.type === MuxType.STREAM_ABORT) {
			const req = activeHttp.get(frame.streamId);
			if (req) {
				activeHttp.delete(frame.streamId);
				req.destroy();
			}
			return;
		}

		// 2. WebSocket 透传：打开到本机 ws://127.0.0.1:<localPort><path> 的直连
		if (frame.type === MuxType.WS_OPEN) {
			const open = parseMuxJson<WsOpenPayload>(frame.payload);
			if (!open) {
				sendFrame(encodeMuxFrame(MuxType.WS_CLOSE, frame.streamId, "bad ws open", 1002));
				return;
			}
			const headers = buildForwardedHeaders(open.headers ?? {}, {
				fallbackHost,
				remoteIp: open.remoteIp,
				proto: open.proto ?? defaultProto,
			});
			// 剥掉 WS 握手协议自带头，由 ws 库自己生成合法握手
			delete headers["sec-websocket-key"];
			delete headers["sec-websocket-version"];
			delete headers["sec-websocket-extensions"];

			const targetPath = open.path.startsWith("/") ? open.path : `/${open.path}`;
			const localWs = new WebSocket(`ws://127.0.0.1:${options.localPort()}${targetPath}`, {
				headers: headers as Record<string, string>,
			});
			activeWs.set(frame.streamId, localWs);

			let closed = false;
			const closeDownstream = (code: number, reason: string) => {
				if (closed) return;
				closed = true;
				activeWs.delete(frame.streamId);
				sendFrame(encodeMuxFrame(MuxType.WS_CLOSE, frame.streamId, reason, sanitizeCloseCode(code)));
			};

			localWs.on("open", () => {
				sendFrame(encodeMuxJson(MuxType.WS_OPEN_OK, frame.streamId, {}));
			});
			localWs.on("message", (data, isBinary) => {
				const buf = rawDataToBuffer(data);
				sendFrame(encodeMuxFrame(isBinary ? MuxType.WS_BINARY : MuxType.WS_TEXT, frame.streamId, buf));
			});
			localWs.on("close", (code, reason) => {
				closeDownstream(code, reason.toString("utf8"));
			});
			localWs.on("unexpected-response", (_req, res) => {
				const status = res.statusCode ?? 403;
				res.resume();
				// 本机鉴权拒绝（401/403）→ 用 4403 / 4401 透传给手机端
				closeDownstream(status === 401 ? 4401 : 4403, `upstream rejected (${status})`);
			});
			localWs.on("error", (err) => {
				closeDownstream(1011, err.message.slice(0, 100));
			});
			return;
		}

		const localWs = activeWs.get(frame.streamId);
		if (!localWs) return;
		if (frame.type === MuxType.WS_TEXT) {
			if (localWs.readyState === WebSocket.OPEN) localWs.send(frame.payload.toString("utf8"));
			return;
		}
		if (frame.type === MuxType.WS_BINARY) {
			if (localWs.readyState === WebSocket.OPEN) localWs.send(frame.payload, { binary: true });
			return;
		}
		if (frame.type === MuxType.WS_CLOSE) {
			activeWs.delete(frame.streamId);
			if (localWs.readyState === WebSocket.OPEN || localWs.readyState === WebSocket.CONNECTING) {
				localWs.close(sanitizeCloseCode(frame.flags), frame.payload.toString("utf8").slice(0, 120));
			}
		}
	}

	function scheduleReconnect(): void {
		if (stopped || !config.enabled || !config.relayUrl) return;
		const delay = Math.min(baseBackoffMs * 2 ** attempt, maxBackoffMs);
		attempt += 1;
		state = "reconnecting";
		retryTimer = setTimeout(() => {
			retryTimer = null;
			connectNow();
		}, delay);
	}

	function connectNow(): void {
		clearTimers();
		if (stopped || !config.enabled || !config.relayUrl) {
			state = "disabled";
			return;
		}
		const normalized = normalizeRelayUrl(config.relayUrl);
		if (!normalized) {
			state = "error";
			lastError = "中继地址格式无效";
			resolveWaiters(false);
			return;
		}

		state = attempt === 0 ? "connecting" : "reconnecting";
		const connectHeaders: Record<string, string> = {
			"x-pop-host-id": config.hostId,
			"x-pop-host-secret": config.hostSecret,
		};
		if (clientVersion) connectHeaders["x-pop-version"] = clientVersion;
		if (clientPlatform) connectHeaders["x-pop-platform"] = clientPlatform;
		const socket = new WebSocket(normalized.wsConnectUrl, {
			headers: connectHeaders,
		});
		ws = socket;

		socket.on("open", () => {
			if (ws !== socket) return;
			attempt = 0;
			state = "connected";
			connectedAt = Date.now();
			lastError = null;
			options.log?.("公网 Relay 隧道已连接", {
				relayUrl: normalized.httpBase,
				publicUrl: `${normalized.httpBase}/h/${config.hostId}`,
			});
			beatTimer = setInterval(() => {
				if (socket.readyState === WebSocket.OPEN) {
					socket.send(encodeMuxFrame(MuxType.PING, 0), { binary: true });
				}
			}, heartbeatMs);
			resolveWaiters(true);
		});

		socket.on("message", (data, isBinary) => {
			if (ws !== socket) return;
			if (!isBinary) {
				try {
					const ctrl = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: string; publicUrl?: string };
					if (ctrl.type === "registered" && typeof ctrl.publicUrl === "string") {
						serverAssignedPublicUrl = ctrl.publicUrl;
					}
				} catch {
					// 忽略非预期文本控制帧
				}
				return;
			}
			handleFrame(rawDataToBuffer(data), normalized.publicHost, normalized.proto);
		});

		socket.on("close", (code, reason) => {
			if (ws !== socket) return;
			ws = null;
			connectedAt = null;
			clearTimers();
			cleanupActiveStreams();
			const reasonText = reason.toString("utf8");
			if (!stopped && config.enabled) {
				lastError = reasonText || `隧道已断开（${code}）`;
				scheduleReconnect();
			} else {
				state = "disabled";
			}
		});

		socket.on("error", (err) => {
			if (ws !== socket) return;
			lastError = err.message;
			options.log?.("公网 Relay 隧道异常", { message: err.message });
		});
	}

	function currentStatus(): RelayTunnelStatus {
		const normalized = config.relayUrl ? normalizeRelayUrl(config.relayUrl) : null;
		const publicUrl =
			config.enabled && normalized
				? serverAssignedPublicUrl ?? `${normalized.httpBase}/h/${config.hostId}`
				: null;
		const pushRelayUrl = config.enabled && normalized ? `${normalized.httpBase}/push/send` : null;
		return {
			state,
			enabled: config.enabled,
			relayUrl: normalized?.httpBase ?? config.relayUrl,
			hostId: config.hostId,
			publicUrl,
			pushRelayUrl,
			connectedAt,
			lastError,
		};
	}

	return {
		start() {
			stopped = false;
			if (config.enabled && config.relayUrl) {
				connectNow();
			} else {
				state = "disabled";
			}
		},

		stop() {
			stopped = true;
			clearTimers();
			cleanupActiveStreams();
			if (ws) {
				const old = ws;
				ws = null;
				old.close(1000, "client stopping");
			}
			connectedAt = null;
			state = "disabled";
			resolveWaiters(false);
		},

		status: currentStatus,

		pushHeaders: () => ({
			"x-pop-host-id": config.hostId,
			"x-pop-host-secret": config.hostSecret,
		}),

		reconfigure(patch) {
			let nextUrl = config.relayUrl;
			if (patch.relayUrl !== undefined) {
				if (patch.relayUrl === null || patch.relayUrl.trim() === "") {
					nextUrl = null;
				} else {
					const normalized = normalizeRelayUrl(patch.relayUrl);
					if (!normalized) {
						return { ok: false, error: "中继地址无效，请输入完整的 https:// 或 wss:// 地址" };
					}
					nextUrl = normalized.httpBase;
				}
			}
			const nextEnabled = patch.enabled !== undefined ? patch.enabled : config.enabled;
			if (nextEnabled && !nextUrl) {
				return { ok: false, error: "启用公网中继前请先填写中继地址" };
			}
			config = { ...config, enabled: nextEnabled, relayUrl: nextUrl };
			serverAssignedPublicUrl = null;
			if (options.configFile) saveRelayConfig(options.configFile, config);

			clearTimers();
			cleanupActiveStreams();
			if (ws) {
				const old = ws;
				ws = null;
				old.close(1000, "reconfigured");
			}
			attempt = 0;
			connectedAt = null;
			lastError = null;
			if (config.enabled && config.relayUrl) {
				stopped = false;
				connectNow();
			} else {
				state = "disabled";
			}
			return { ok: true, status: currentStatus() };
		},

		waitConnected(timeoutMs = 5_000) {
			if (state === "connected") return Promise.resolve(true);
			return new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => {
					const idx = connectWaiters.indexOf(done);
					if (idx >= 0) connectWaiters.splice(idx, 1);
					resolve(false);
				}, timeoutMs);
				const done = (ok: boolean) => {
					clearTimeout(timer);
					resolve(ok);
				};
				connectWaiters.push(done);
			});
		},
	};
}
