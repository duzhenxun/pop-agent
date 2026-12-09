/**
 * 本机出站公网 Relay 隧道客户端：
 *   - 主动向外建立 WSS 长连接到公网 Relay（`/tunnel/connect`），无需本机公网 IP 或端口映射；
 *   - 收到多路复用帧后，转发到本机 `http://127.0.0.1:<localPort>` 或 `ws://127.0.0.1:<localPort>`；
 *   - **核心安全红线**：转发给本机回环时，强制覆写非回环 `Host` 头 + 手机真实 `X-Forwarded-For` +
 *     `X-Forwarded-Proto`，确保所有经中继进来的请求一律走远程鉴权（Bearer Token / 密码+TOTP），
 *     绝不会因为 TCP 对端是 127.0.0.1 而被误判为本机免密！
 */
import { request as httpRequest, type ClientRequest } from "node:http";
import { networkInterfaces } from "node:os";
import { performance } from "node:perf_hooks";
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
const DEFAULT_NETWORK_CHECK_MS = 5_000;
const DEFAULT_GEO_PROBE_MS = 45_000;
const GEO_RECONNECT_COOLDOWN_MS = 8_000;
const PING_PAYLOAD_BYTES = 12;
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
	/** 当前设备出口国家/地区代码（来自中继边缘，如 `CN` / `HK`） */
	country: string | null;
	/** 当前中继机房 IATA 代码（来自中继边缘，如 `HKG` / `SIN` / `SEA`） */
	colo: string | null;
	/** 最近一次隧道 PING/PONG 延迟（ms） */
	rttMs: number | null;
	/** 最近一次延迟测量的时间戳（ms） */
	rttUpdatedAt: number | null;
};

export type RelayLatencyTestResult = {
	ok: boolean;
	/** 本次测速前是否因网络/机房变化触发了隧道重连同步 */
	reconnected: boolean;
	/** 中位延迟（ms） */
	rttMs: number | null;
	minRttMs: number | null;
	maxRttMs: number | null;
	jitterMs: number | null;
	samples: number[];
	/** 边缘 HTTP `/probe` 往返延迟（ms） */
	edgeRttMs: number | null;
	status: RelayTunnelStatus;
	error?: string;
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
	/** 执行轻量延迟测试（仅 PING/PONG + /probe，无下载流量），网络或机房变化时自动重连同步两端 */
	testLatency(options?: { allowReconnect?: boolean; samples?: number }): Promise<RelayLatencyTestResult>;
	/** 主动向中继探测一次出口国家与机房，有变化时同步重连（供测试或网络事件触发） */
	checkNetworkSync(options?: { allowReconnect?: boolean; verifyTunnelLiveness?: boolean }): Promise<{
		reconnected: boolean;
		country: string | null;
		colo: string | null;
	}>;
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

function sanitizeGeoToken(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim().slice(0, 16).toUpperCase();
	return /^[A-Z0-9_-]+$/.test(value) ? value : null;
}

function defaultNetworkFingerprint(): string {
	const ifaces = networkInterfaces();
	const entries: string[] = [];
	for (const [name, list] of Object.entries(ifaces)) {
		if (!list) continue;
		for (const item of list) {
			if (item.internal) continue;
			entries.push(`${name}:${item.family}:${item.address}`);
		}
	}
	entries.sort();
	return entries.join("|");
}

function encodePingPayload(seq: number, sentAt: number): Buffer {
	const buf = Buffer.allocUnsafe(PING_PAYLOAD_BYTES);
	buf.writeUInt32BE(seq >>> 0, 0);
	buf.writeDoubleBE(sentAt, 4);
	return buf;
}

function decodePingPayload(buf: Buffer): { seq: number; sentAt: number } | null {
	if (buf.length !== PING_PAYLOAD_BYTES) return null;
	const seq = buf.readUInt32BE(0);
	const sentAt = buf.readDoubleBE(4);
	if (!Number.isFinite(sentAt) || sentAt < 0) return null;
	return { seq, sentAt };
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
	networkCheckMs?: number;
	geoProbeMs?: number;
	networkFingerprint?: () => string;
	probeFetch?: typeof fetch;
	log?: (message: string, meta?: Record<string, unknown>) => void;
}): RelayTunnelClient {
	let config: RelayConfig = { ...options.config };
	let state: RelayTunnelState = config.enabled && config.relayUrl ? "connecting" : "disabled";
	let ws: WebSocket | null = null;
	let stopped = false;
	let attempt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let beatTimer: ReturnType<typeof setInterval> | null = null;
	let netWatchTimer: ReturnType<typeof setInterval> | null = null;
	let geoProbeTimer: ReturnType<typeof setInterval> | null = null;
	let deferredReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let connectedAt: number | null = null;
	let lastError: string | null = null;
	let serverAssignedPublicUrl: string | null = null;
	let country: string | null = null;
	let colo: string | null = null;
	let rttMs: number | null = null;
	let rttUpdatedAt: number | null = null;
	let registeredReceived = false;
	let registeredGeoProvided = false;
	let lastPongAt = 0;
	let pingSeq = 1;
	let lastNetFingerprint = "";
	let geoSyncInFlight = false;
	let pendingGeoReconnect = false;
	let lastGeoReconnectAt = 0;
	let pendingExpectedProbeKey: string | null = null;
	let ignoredProbeKey: string | null = null;

	const activeHttp = new Map<number, ClientRequest>();
	const activeWs = new Map<number, WebSocket>();
	const connectWaiters: Array<(ok: boolean) => void> = [];
	const registeredWaiters: Array<() => void> = [];
	const pendingPings = new Map<
		number,
		{ sentAt: number; resolve?: (rtt: number | null) => void; timer?: ReturnType<typeof setTimeout> }
	>();

	const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
	const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const networkCheckMs = options.networkCheckMs ?? DEFAULT_NETWORK_CHECK_MS;
	const geoProbeMs = options.geoProbeMs ?? DEFAULT_GEO_PROBE_MS;
	const getNetworkFingerprint = options.networkFingerprint ?? defaultNetworkFingerprint;
	const doFetch = options.probeFetch ?? globalThis.fetch;
	const rawVersion = (options.clientVersion ?? webVersion()).trim();
	const clientVersion = rawVersion && rawVersion !== "unknown" ? rawVersion : "";
	const clientPlatform = (options.clientPlatform ?? detectRelayPlatform()).trim();

	function resolveWaiters(ok: boolean): void {
		const list = connectWaiters.splice(0);
		for (const resolve of list) resolve(ok);
	}

	function resolveRegisteredWaiters(): void {
		const list = registeredWaiters.splice(0);
		for (const resolve of list) resolve();
	}

	function waitRegistered(timeoutMs = 1_000): Promise<boolean> {
		if (registeredReceived) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				const idx = registeredWaiters.indexOf(done);
				if (idx >= 0) registeredWaiters.splice(idx, 1);
				resolve(false);
			}, timeoutMs);
			const done = () => {
				clearTimeout(timer);
				resolve(true);
			};
			registeredWaiters.push(done);
		});
	}

	function clearPendingPings(): void {
		for (const [, entry] of pendingPings) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.resolve?.(null);
		}
		pendingPings.clear();
	}

	function resetGeoAndMetrics(): void {
		country = null;
		colo = null;
		rttMs = null;
		rttUpdatedAt = null;
		registeredReceived = false;
		registeredGeoProvided = false;
		pendingGeoReconnect = false;
		pendingExpectedProbeKey = null;
		ignoredProbeKey = null;
		clearPendingPings();
	}

	function sendFrame(frame: Buffer): void {
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(frame, { binary: true });
		}
	}

	function sendPing(timeoutMs?: number): Promise<number | null> {
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
		const seq = pingSeq;
		pingSeq = pingSeq >= 0x7fffffff ? 1 : pingSeq + 1;
		const sentAt = performance.now();
		const payload = encodePingPayload(seq, sentAt);
		try {
			ws.send(encodeMuxFrame(MuxType.PING, 0, payload), { binary: true });
		} catch {
			return Promise.resolve(null);
		}
		if (timeoutMs === undefined) {
			return Promise.resolve(null);
		}
		return new Promise<number | null>((resolve) => {
			const timer = setTimeout(() => {
				pendingPings.delete(seq);
				resolve(null);
			}, timeoutMs);
			pendingPings.set(seq, { sentAt, resolve, timer });
		});
	}

	function maybeFlushDeferredGeoReconnect(): void {
		if (!pendingGeoReconnect || stopped || !config.enabled) return;
		if (activeHttp.size > 0) return;
		pendingGeoReconnect = false;
		if (deferredReconnectTimer) {
			clearTimeout(deferredReconnectTimer);
			deferredReconnectTimer = null;
		}
		reconnectImmediately("network/geo changed (streams drained)");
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
		if (deferredReconnectTimer) {
			clearTimeout(deferredReconnectTimer);
			deferredReconnectTimer = null;
		}
		clearPendingPings();
	}

	function clearWatchers(): void {
		if (netWatchTimer) {
			clearInterval(netWatchTimer);
			netWatchTimer = null;
		}
		if (geoProbeTimer) {
			clearInterval(geoProbeTimer);
			geoProbeTimer = null;
		}
	}

	function startWatchers(): void {
		clearWatchers();
		if (stopped || !config.enabled || !config.relayUrl) return;
		lastNetFingerprint = getNetworkFingerprint();
		if (networkCheckMs > 0) {
			netWatchTimer = setInterval(() => {
				if (stopped || !config.enabled) return;
				const next = getNetworkFingerprint();
				if (next !== lastNetFingerprint) {
					lastNetFingerprint = next;
					options.log?.("检测到本机网络接口变化，开始探测中继状态");
					void checkNetworkSyncInternal({ allowReconnect: true, verifyTunnelLiveness: true, bypassCooldown: true });
				}
			}, networkCheckMs);
		}
		if (geoProbeMs > 0) {
			geoProbeTimer = setInterval(() => {
				if (stopped || !config.enabled || state !== "connected") return;
				void checkNetworkSyncInternal({ allowReconnect: true, verifyTunnelLiveness: false, bypassCooldown: false });
			}, geoProbeMs);
		}
	}

	type GeoProbeResult = {
		ok: boolean;
		country: string | null;
		colo: string | null;
		edgeRttMs: number | null;
	};

	async function probeRelayGeo(): Promise<GeoProbeResult> {
		const normalized = config.relayUrl ? normalizeRelayUrl(config.relayUrl) : null;
		if (!normalized) return { ok: false, country: null, colo: null, edgeRttMs: null };
		const urls = [`${normalized.httpBase}/probe`, `${normalized.httpBase}/health`];
		for (const target of urls) {
			const started = performance.now();
			try {
				const res = await doFetch(target, {
					method: "GET",
					headers: { "cache-control": "no-store" },
					signal: AbortSignal.timeout(5_000),
				});
				const edgeRttMs = Math.max(1, Math.round(performance.now() - started));
				if (res.status === 404 && target.endsWith("/probe")) {
					continue;
				}
				if (!res.ok) {
					return { ok: false, country: null, colo: null, edgeRttMs };
				}
				const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
				if (!body || typeof body !== "object") {
					return { ok: false, country: null, colo: null, edgeRttMs };
				}
				return {
					ok: true,
					country: sanitizeGeoToken(body.country),
					colo: sanitizeGeoToken(body.colo),
					edgeRttMs,
				};
			} catch {
				return { ok: false, country: null, colo: null, edgeRttMs: null };
			}
		}
		return { ok: false, country: null, colo: null, edgeRttMs: null };
	}

	function reconnectImmediately(reason: string): void {
		if (stopped || !config.enabled || !config.relayUrl) return;
		options.log?.("主动重连公网 Relay 隧道", { reason });
		clearTimers();
		cleanupActiveStreams();
		if (ws) {
			const old = ws;
			ws = null;
			try {
				old.close(1000, reason.slice(0, 80));
			} catch {
				// ignore
			}
		}
		attempt = 0;
		connectedAt = null;
		registeredReceived = false;
		pendingGeoReconnect = false;
		lastGeoReconnectAt = Date.now();
		connectNow();
	}

	async function checkNetworkSyncInternal(opts: {
		allowReconnect: boolean;
		verifyTunnelLiveness: boolean;
		bypassCooldown: boolean;
	}): Promise<{ reconnected: boolean; country: string | null; colo: string | null; probe: GeoProbeResult }> {
		if (stopped || !config.enabled || !config.relayUrl) {
			return {
				reconnected: false,
				country,
				colo,
				probe: { ok: false, country: null, colo: null, edgeRttMs: null },
			};
		}
		if (geoSyncInFlight && !opts.bypassCooldown) {
			return {
				reconnected: false,
				country,
				colo,
				probe: { ok: false, country: null, colo: null, edgeRttMs: null },
			};
		}
		geoSyncInFlight = true;
		try {
			const probe = await probeRelayGeo();
			let reconnected = false;
			if (probe.ok) {
				const countryChanged = probe.country !== null && probe.country !== country;
				const coloChanged = probe.colo !== null && probe.colo !== colo;
				const geoChanged = countryChanged || coloChanged;

				if (geoChanged) {
					const probeKey = `${probe.country ?? ""}:${probe.colo ?? ""}`;
					const hasExistingGeo = country !== null || colo !== null;
					const skipLoop = !opts.bypassCooldown && ignoredProbeKey === probeKey;
					const shouldReconnectServer =
						opts.allowReconnect &&
						state === "connected" &&
						registeredGeoProvided &&
						hasExistingGeo &&
						!skipLoop &&
						(opts.bypassCooldown || Date.now() - lastGeoReconnectAt >= GEO_RECONNECT_COOLDOWN_MS);

					if (shouldReconnectServer) {
						pendingExpectedProbeKey = probeKey;
						if (activeHttp.size === 0 || opts.bypassCooldown) {
							reconnectImmediately("geo changed");
							reconnected = true;
						} else {
							pendingGeoReconnect = true;
							if (!deferredReconnectTimer) {
								deferredReconnectTimer = setTimeout(() => {
									deferredReconnectTimer = null;
									if (pendingGeoReconnect && !stopped && config.enabled) {
										reconnectImmediately("geo changed (deferred)");
									}
								}, 3_000);
							}
						}
					} else if (!registeredGeoProvided || !hasExistingGeo) {
						// 老版中继未在 registered 下发地区，或首次补齐时直接刷新本地展示值，避免无意义重连
						if (probe.country !== null) country = probe.country;
						if (probe.colo !== null) colo = probe.colo;
					}
				} else {
					ignoredProbeKey = null;
				}
			}

			if (!reconnected && opts.verifyTunnelLiveness && opts.allowReconnect && state === "connected") {
				const liveRtt = await sendPing(3_000);
				if (liveRtt === null && !stopped && config.enabled) {
					reconnectImmediately("network changed (ping timeout)");
					reconnected = true;
				}
			}

			return { reconnected, country, colo, probe };
		} finally {
			geoSyncInFlight = false;
		}
	}

	function handleFrame(raw: Buffer, fallbackHost: string, defaultProto: string): void {
		const frame = decodeMuxFrame(raw);
		if (!frame) return;

		if (frame.type === MuxType.PING) {
			sendFrame(encodeMuxFrame(MuxType.PONG, 0, frame.payload));
			return;
		}
		if (frame.type === MuxType.PONG) {
			lastPongAt = Date.now();
			const decoded = decodePingPayload(frame.payload);
			if (decoded) {
				const measured = Math.max(1, Math.round(performance.now() - decoded.sentAt));
				rttMs = measured;
				rttUpdatedAt = Date.now();
				const pending = pendingPings.get(decoded.seq);
				if (pending) {
					pendingPings.delete(decoded.seq);
					if (pending.timer) clearTimeout(pending.timer);
					pending.resolve?.(measured);
				}
			}
			return;
		}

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
						maybeFlushDeferredGeoReconnect();
					});
					res.on("error", (err) => {
						activeHttp.delete(frame.streamId);
						sendFrame(encodeMuxFrame(MuxType.STREAM_ABORT, frame.streamId, err.message));
						maybeFlushDeferredGeoReconnect();
					});
				},
			);
			req.on("error", (err) => {
				activeHttp.delete(frame.streamId);
				sendFrame(encodeMuxFrame(MuxType.STREAM_ABORT, frame.streamId, err.message));
				maybeFlushDeferredGeoReconnect();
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
			lastPongAt = connectedAt;
			lastError = null;
			options.log?.("公网 Relay 隧道已连接", {
				relayUrl: normalized.httpBase,
				publicUrl: `${normalized.httpBase}/h/${config.hostId}`,
			});
			// 建连后立即发一帧带时间戳的 PING，尽快得到首次延迟读数
			void sendPing();
			const pongTimeoutMs = Math.max(heartbeatMs * 2 + 5_000, 20_000);
			beatTimer = setInterval(() => {
				if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
				if (Date.now() - lastPongAt > pongTimeoutMs) {
					options.log?.("公网 Relay 心跳超时，主动重连", { elapsedMs: Date.now() - lastPongAt });
					socket.terminate();
					return;
				}
				void sendPing();
			}, heartbeatMs);
			resolveWaiters(true);
		});

		socket.on("message", (data, isBinary) => {
			if (ws !== socket) return;
			if (!isBinary) {
				try {
					const ctrl = JSON.parse(rawDataToBuffer(data).toString("utf8")) as {
						type?: string;
						publicUrl?: string;
						country?: unknown;
						colo?: unknown;
					};
					if (ctrl.type === "registered") {
						registeredReceived = true;
						if (typeof ctrl.publicUrl === "string") {
							serverAssignedPublicUrl = ctrl.publicUrl;
						}
						const nextCountry = sanitizeGeoToken(ctrl.country);
						const nextColo = sanitizeGeoToken(ctrl.colo);
						if (nextCountry !== null || nextColo !== null) {
							registeredGeoProvided = true;
							const actualKey = `${nextCountry ?? ""}:${nextColo ?? ""}`;
							if (pendingExpectedProbeKey) {
								// 如果按探针重连后 WS 仍落在旧路线（例如仅代理 HTTP），记下该探针组合避免定时探测死循环重连
								ignoredProbeKey = actualKey === pendingExpectedProbeKey ? null : pendingExpectedProbeKey;
								pendingExpectedProbeKey = null;
							}
							country = nextCountry;
							colo = nextColo;
						}
						resolveRegisteredWaiters();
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
			registeredReceived = false;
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
			country,
			colo,
			rttMs,
			rttUpdatedAt,
		};
	}

	async function waitConnectedInternal(timeoutMs = 5_000): Promise<boolean> {
		if (state === "connected") return true;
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
	}

	return {
		start() {
			stopped = false;
			if (config.enabled && config.relayUrl) {
				connectNow();
				startWatchers();
			} else {
				state = "disabled";
				clearWatchers();
			}
		},

		stop() {
			stopped = true;
			clearWatchers();
			clearTimers();
			cleanupActiveStreams();
			if (ws) {
				const old = ws;
				ws = null;
				old.close(1000, "client stopping");
			}
			connectedAt = null;
			resetGeoAndMetrics();
			state = "disabled";
			resolveWaiters(false);
			resolveRegisteredWaiters();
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
			resetGeoAndMetrics();
			if (options.configFile) saveRelayConfig(options.configFile, config);

			clearWatchers();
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
				startWatchers();
			} else {
				state = "disabled";
			}
			return { ok: true, status: currentStatus() };
		},

		waitConnected: waitConnectedInternal,

		async checkNetworkSync(opts) {
			const res = await checkNetworkSyncInternal({
				allowReconnect: opts?.allowReconnect ?? true,
				verifyTunnelLiveness: opts?.verifyTunnelLiveness ?? false,
				bypassCooldown: true,
			});
			if (res.reconnected) {
				await waitConnectedInternal(4_000);
				await waitRegistered(1_000);
			}
			return { reconnected: res.reconnected, country, colo };
		},

		async testLatency(opts) {
			if (!config.enabled || !config.relayUrl) {
				return {
					ok: false,
					reconnected: false,
					rttMs: null,
					minRttMs: null,
					maxRttMs: null,
					jitterMs: null,
					samples: [],
					edgeRttMs: null,
					status: currentStatus(),
					error: "公网中继未开启",
				};
			}
			const allowReconnect = opts?.allowReconnect ?? true;
			const sampleCount = Math.min(Math.max(Math.floor(opts?.samples ?? 3), 1), 5);
			const sync = await checkNetworkSyncInternal({
				allowReconnect,
				verifyTunnelLiveness: false,
				bypassCooldown: true,
			});
			let reconnected = sync.reconnected;

			if (!reconnected && allowReconnect && state !== "connected") {
				reconnectImmediately("latency test reconnect");
				reconnected = true;
			}

			if (reconnected) {
				await waitConnectedInternal(4_000);
				await waitRegistered(1_000);
			}

			if (state !== "connected") {
				return {
					ok: false,
					reconnected,
					rttMs: null,
					minRttMs: null,
					maxRttMs: null,
					jitterMs: null,
					samples: [],
					edgeRttMs: sync.probe.edgeRttMs,
					status: currentStatus(),
					error: lastError ?? "公网中继暂未连接",
				};
			}

			const samples: number[] = [];
			for (let i = 0; i < sampleCount; i += 1) {
				const measured = await sendPing(3_000);
				if (measured !== null) samples.push(measured);
				if (i + 1 < sampleCount) {
					await new Promise((resolve) => setTimeout(resolve, 60));
				}
			}

			if (samples.length === 0) {
				return {
					ok: false,
					reconnected,
					rttMs: null,
					minRttMs: null,
					maxRttMs: null,
					jitterMs: null,
					samples: [],
					edgeRttMs: sync.probe.edgeRttMs,
					status: currentStatus(),
					error: "延迟测试超时，未收到中继心跳回包",
				};
			}

			const sorted = [...samples].sort((a, b) => a - b);
			const median = sorted[Math.floor(sorted.length / 2)];
			const minRttMs = sorted[0];
			const maxRttMs = sorted[sorted.length - 1];
			const jitterMs = maxRttMs - minRttMs;
			rttMs = median;
			rttUpdatedAt = Date.now();

			return {
				ok: true,
				reconnected,
				rttMs: median,
				minRttMs,
				maxRttMs,
				jitterMs,
				samples,
				edgeRttMs: sync.probe.edgeRttMs,
				status: currentStatus(),
			};
		},
	};
}
