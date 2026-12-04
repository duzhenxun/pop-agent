/**
 * 每台在线电脑对应一个独立的 `HostTunnel` Durable Object 实例（按 `hostId` 寻址）。
 *
 * 优势：
 *   1. 使用 **WebSocket Hibernation API**（`ctx.acceptWebSocket`）：电脑闲置挂机时 DO 自动休眠，
 *      空闲时长几乎不计费，有手机请求或语音帧进来毫秒级唤醒；
 *   2. `secretHash` 持久化在 DO 内置 SQLite Storage 中，跨部署/重启永久绑定 `hostId`，杜绝抢注；
 *   3. HTTP 响应走 `TransformStream` 逐块直出，保障 `POST /api/tts/stream` 和 SSE 零缓冲首字低延迟；
 *   4. WebSocket 走 `WebSocketPair` + Hibernation 双向转发文本/二进制帧，零 base64 膨胀透传 PCM 语音。
 */
import { DurableObject } from "cloudflare:workers";
import {
	MuxType,
	decodeMuxFrame,
	decodeUtf8,
	encodeMuxFrame,
	encodeMuxJson,
	parseMuxJson,
	type HttpReqHeadPayload,
	type HttpResHeadPayload,
	type WsOpenPayload,
} from "./mux.js";
import { deliverPushNotification, type PushDeliverySecrets } from "./push-delivery.js";

export interface RelayEnv extends PushDeliverySecrets {
	HOST_TUNNEL: DurableObjectNamespace;
	PUBLIC_BASE_URL?: string;
}

const MIN_SECRET_LENGTH = 24;
const MAX_CONCURRENT_STREAMS = 32;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const RESPONSE_HEAD_TIMEOUT_MS = 30_000;

const TUNNEL_TAG = "tunnel";
const CLIENT_TAG_PREFIX = "client:";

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

type ActiveHttpStream = {
	writer: WritableStreamDefaultWriter<Uint8Array>;
	resolveHead: (res: Response) => void;
	rejectHead: (err: Error) => void;
	readable: ReadableStream<Uint8Array>;
	headersSent: boolean;
	done: boolean;
	headTimer: ReturnType<typeof setTimeout>;
};

type ClientWsMeta = {
	streamId: number;
	opened: boolean;
	pending: Array<{ isBinary: boolean; data: string | Uint8Array }>;
};

async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	const bytes = new Uint8Array(digest);
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}

function sanitizeCloseCode(code: number): number {
	if (code === 1000) return 1000;
	if (code >= 3000 && code <= 4999) return code;
	return 1000;
}

function headersToRecord(headers: Headers): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower)) return;
		// 跳过 Cloudflare 内部代理头，保留业务头与 Authorization / Cookie
		if (lower.startsWith("cf-")) return;
		// 禁止上游 Express 预压缩：Cloudflare Worker 流式响应会剥掉 content-encoding 头，
		// 强制 identity 让上游返回明文，再由 Cloudflare 边缘按客户端能力自动压缩
		if (lower === "accept-encoding") return;
		out[lower] = value;
	});
	out["accept-encoding"] = "identity";
	return out;
}

function recordToHeaders(record: Record<string, string | string[]>): Headers {
	const out = new Headers();
	for (const [key, value] of Object.entries(record)) {
		if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
		if (Array.isArray(value)) {
			for (const v of value) out.append(key, v);
		} else if (typeof value === "string") {
			out.set(key, value);
		}
	}
	return out;
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

export class HostTunnel extends DurableObject<RelayEnv> {
	private nextStreamId = 1;
	private readonly httpStreams = new Map<number, ActiveHttpStream>();
	private readonly wsPending = new Map<number, ClientWsMeta>();

	private getTunnelSocket(): WebSocket | null {
		const list = this.ctx.getWebSockets(TUNNEL_TAG);
		return list.length > 0 ? list[list.length - 1] : null;
	}

	private getClientSocket(streamId: number): WebSocket | null {
		const list = this.ctx.getWebSockets(`${CLIENT_TAG_PREFIX}${streamId}`);
		return list.length > 0 ? list[0] : null;
	}

	private allocateStreamId(): number {
		let id = this.nextStreamId;
		this.nextStreamId = id >= 0x7fffffff ? 1 : id + 1;
		while (this.httpStreams.has(id) || this.getClientSocket(id) !== null) {
			id = id >= 0x7fffffff ? 1 : id + 1;
		}
		return id;
	}

	private sendTunnel(frame: Uint8Array): boolean {
		const tunnel = this.getTunnelSocket();
		if (!tunnel) return false;
		try {
			tunnel.send(frame);
			return true;
		} catch {
			return false;
		}
	}

	private activeClientWsCount(): number {
		return this.ctx.getWebSockets().filter((ws) => {
			const tags = this.ctx.getTags(ws);
			return tags.some((t) => t.startsWith(CLIENT_TAG_PREFIX));
		}).length;
	}

	private async verifyOrBindSecret(secret: string): Promise<boolean> {
		if (secret.length < MIN_SECRET_LENGTH) return false;
		const candidateHash = await sha256Hex(`pop-relay-host:${secret}`);
		const storedHash = await this.ctx.storage.get<string>("secretHash");
		if (storedHash) {
			return constantTimeEqual(storedHash, candidateHash);
		}
		await this.ctx.storage.put("secretHash", candidateHash);
		return true;
	}

	private async verifyExistingSecret(secret: string): Promise<boolean> {
		if (secret.length < MIN_SECRET_LENGTH) return false;
		const storedHash = await this.ctx.storage.get<string>("secretHash");
		if (!storedHash) return false;
		const candidateHash = await sha256Hex(`pop-relay-host:${secret}`);
		return constantTimeEqual(storedHash, candidateHash);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const action = request.headers.get("x-relay-action") ?? "";

		if (action === "tunnel-connect") {
			return this.handleTunnelConnect(request);
		}
		if (action === "push-send") {
			return this.handlePushSend(request);
		}
		if (action === "proxy-ws") {
			return this.handleClientWsUpgrade(request);
		}
		if (action === "proxy-http") {
			return this.handleClientHttp(request, url);
		}

		return jsonResponse(404, { ok: false, error: "Not Found" });
	}

	private async handleTunnelConnect(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return jsonResponse(426, { ok: false, error: "Expected WebSocket upgrade" });
		}
		const hostId = request.headers.get("x-pop-host-id")?.trim() ?? "";
		const secret = request.headers.get("x-pop-host-secret")?.trim() ?? "";
		if (hostId === "" || secret.length < MIN_SECRET_LENGTH) {
			return jsonResponse(400, { ok: false, error: "Missing or invalid host credentials" });
		}
		const ok = await this.verifyOrBindSecret(secret);
		if (!ok) {
			return jsonResponse(403, { ok: false, error: "Invalid host secret for this hostId" });
		}

		// 关闭旧隧道连接（重连替换）
		for (const old of this.ctx.getWebSockets(TUNNEL_TAG)) {
			try {
				old.close(1000, "replaced by reconnect");
			} catch {
				// ignore
			}
		}

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		this.ctx.acceptWebSocket(server, [TUNNEL_TAG]);
		server.serializeAttachment({ role: "tunnel", hostId, connectedAt: Date.now() });

		const base = this.env.PUBLIC_BASE_URL?.replace(/\/+$/, "");
		server.send(
			JSON.stringify({
				type: "registered",
				hostId,
				...(base ? { publicUrl: `${base}/h/${hostId}` } : {}),
			}),
		);

		return new Response(null, { status: 101, webSocket: client });
	}

	private async handlePushSend(request: Request): Promise<Response> {
		const secret = request.headers.get("x-pop-host-secret")?.trim() ?? "";
		if (!(await this.verifyExistingSecret(secret))) {
			return jsonResponse(401, { ok: false, error: "主机鉴权失败" });
		}
		let body: Record<string, unknown>;
		try {
			const parsed = (await request.json()) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return jsonResponse(400, { ok: false, error: "请求体必须是有效 JSON" });
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return jsonResponse(400, { ok: false, error: "请求体必须是有效 JSON" });
		}
		const platform = body.platform;
		const pushToken = typeof body.pushToken === "string" ? body.pushToken.trim() : "";
		const notification = body.notification as
			| {
					title?: unknown;
					body?: unknown;
					priority?: unknown;
					sound?: unknown;
					categoryId?: unknown;
					data?: unknown;
			  }
			| undefined;
		if (
			(platform !== "expo" && platform !== "ios" && platform !== "android") ||
			pushToken === "" ||
			!notification ||
			typeof notification.title !== "string" ||
			typeof notification.body !== "string"
		) {
			return jsonResponse(400, { ok: false, error: "缺少合法的 platform / pushToken / notification" });
		}

		const delivered = await deliverPushNotification(
			{
				platform,
				pushToken,
				notification: {
					title: notification.title,
					body: notification.body,
					...(notification.priority === "high" || notification.priority === "default"
						? { priority: notification.priority }
						: {}),
					...(notification.sound === "default" || notification.sound === null
						? { sound: notification.sound }
						: {}),
					...(typeof notification.categoryId === "string" ? { categoryId: notification.categoryId } : {}),
					...(notification.data && typeof notification.data === "object"
						? { data: notification.data as Record<string, unknown> }
						: {}),
				},
			},
			this.env,
		);
		if (!delivered.ok) {
			return jsonResponse(delivered.status, { ok: false, error: delivered.error });
		}
		return jsonResponse(200, { ok: true });
	}

	private async handleClientWsUpgrade(request: Request): Promise<Response> {
		if (!this.getTunnelSocket()) {
			return jsonResponse(503, { ok: false, code: "host.offline", error: "目标电脑当前离线或已休眠" });
		}
		if (this.httpStreams.size + this.activeClientWsCount() >= MAX_CONCURRENT_STREAMS) {
			return jsonResponse(429, { ok: false, code: "relay.too_many_streams", error: "当前并发连接过多" });
		}

		const innerPath = request.headers.get("x-relay-inner-path") || "/ws";
		const remoteIp = request.headers.get("x-relay-client-ip") || "unknown";
		const proto = request.headers.get("x-relay-proto") || "https";
		const streamId = this.allocateStreamId();

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		this.ctx.acceptWebSocket(server, [`${CLIENT_TAG_PREFIX}${streamId}`]);
		server.serializeAttachment({ role: "client", streamId, opened: false });
		this.wsPending.set(streamId, { streamId, opened: false, pending: [] });

		const headers = headersToRecord(request.headers);
		delete headers["x-relay-action"];
		delete headers["x-relay-inner-path"];
		delete headers["x-relay-client-ip"];
		delete headers["x-relay-proto"];

		const openPayload: WsOpenPayload = { path: innerPath, headers, remoteIp, proto };
		if (!this.sendTunnel(encodeMuxJson(MuxType.WS_OPEN, streamId, openPayload))) {
			this.wsPending.delete(streamId);
			server.close(1001, "host offline");
			return jsonResponse(503, { ok: false, code: "host.offline", error: "目标电脑当前离线" });
		}

		return new Response(null, { status: 101, webSocket: client });
	}

	private async handleClientHttp(request: Request, _url: URL): Promise<Response> {
		if (!this.getTunnelSocket()) {
			return jsonResponse(503, { ok: false, code: "host.offline", error: "目标电脑当前离线或已休眠" });
		}
		if (this.httpStreams.size + this.activeClientWsCount() >= MAX_CONCURRENT_STREAMS) {
			return jsonResponse(429, { ok: false, code: "relay.too_many_streams", error: "当前并发连接过多" });
		}

		const innerPath = request.headers.get("x-relay-inner-path") || "/";
		const remoteIp = request.headers.get("x-relay-client-ip") || "unknown";
		const proto = request.headers.get("x-relay-proto") || "https";
		const streamId = this.allocateStreamId();

		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const writer = writable.getWriter();

		let resolveHead!: (res: Response) => void;
		let rejectHead!: (err: Error) => void;
		const headPromise = new Promise<Response>((resolve, reject) => {
			resolveHead = resolve;
			rejectHead = reject;
		});

		const headTimer = setTimeout(() => {
			const active = this.httpStreams.get(streamId);
			if (active && !active.headersSent) {
				active.done = true;
				this.httpStreams.delete(streamId);
				this.sendTunnel(encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "upstream response timeout"));
				void active.writer.abort().catch(() => undefined);
				active.rejectHead(new Error("目标电脑响应超时"));
			}
		}, RESPONSE_HEAD_TIMEOUT_MS);

		// 客户端取消读取流（例如手机锁屏打断 TTS）时立刻向本机发送 STREAM_ABORT
		const wrappedReadable = new ReadableStream<Uint8Array>({
			async pull(controller) {
				const reader = readable.getReader();
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) {
							controller.close();
							return;
						}
						controller.enqueue(value);
					}
				} catch (err) {
					controller.error(err);
				} finally {
					reader.releaseLock();
				}
			},
			cancel: () => {
				const active = this.httpStreams.get(streamId);
				if (active && !active.done) {
					active.done = true;
					clearTimeout(active.headTimer);
					this.httpStreams.delete(streamId);
					this.sendTunnel(encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "client cancelled"));
				}
				void readable.cancel().catch(() => undefined);
			},
		});

		const stream: ActiveHttpStream = {
			writer,
			resolveHead,
			rejectHead,
			readable: wrappedReadable,
			headersSent: false,
			done: false,
			headTimer,
		};
		this.httpStreams.set(streamId, stream);

		const headers = headersToRecord(request.headers);
		delete headers["x-relay-action"];
		delete headers["x-relay-inner-path"];
		delete headers["x-relay-client-ip"];
		delete headers["x-relay-proto"];

		const headPayload: HttpReqHeadPayload = {
			method: request.method,
			path: innerPath,
			headers,
			remoteIp,
			proto,
		};
		this.sendTunnel(encodeMuxJson(MuxType.HTTP_REQ_HEAD, streamId, headPayload));

		// 异步泵送请求体，避免阻塞响应头返回
		this.ctx.waitUntil(
			(async () => {
				try {
					if (request.body) {
						const reader = request.body.getReader();
						let total = 0;
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							if (stream.done) return;
							total += value.byteLength;
							if (total > MAX_BODY_BYTES) {
								stream.done = true;
								clearTimeout(stream.headTimer);
								this.httpStreams.delete(streamId);
								this.sendTunnel(encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "request body too large"));
								if (!stream.headersSent) {
									stream.resolveHead(
										jsonResponse(413, { ok: false, code: "relay.payload_too_large", error: "请求体超过中继限制" }),
									);
								}
								void stream.writer.abort().catch(() => undefined);
								return;
							}
							this.sendTunnel(encodeMuxFrame(MuxType.HTTP_REQ_BODY, streamId, value));
						}
					}
					if (!stream.done) {
						this.sendTunnel(encodeMuxFrame(MuxType.HTTP_REQ_END, streamId));
					}
				} catch {
					if (!stream.done) {
						stream.done = true;
						clearTimeout(stream.headTimer);
						this.httpStreams.delete(streamId);
						this.sendTunnel(encodeMuxFrame(MuxType.STREAM_ABORT, streamId, "request body read error"));
					}
				}
			})(),
		);

		try {
			return await headPromise;
		} catch (err) {
			return jsonResponse(504, {
				ok: false,
				code: "host.timeout",
				error: err instanceof Error ? err.message : "中继转发失败",
			});
		}
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const tags = this.ctx.getTags(ws);
		if (tags.includes(TUNNEL_TAG)) {
			if (typeof message === "string") return;
			this.handleTunnelBinaryFrame(message);
			return;
		}
		const clientTag = tags.find((t) => t.startsWith(CLIENT_TAG_PREFIX));
		if (!clientTag) return;
		const streamId = Number.parseInt(clientTag.slice(CLIENT_TAG_PREFIX.length), 10);
		if (!Number.isFinite(streamId)) return;

		const isBinary = typeof message !== "string";
		const pending = this.wsPending.get(streamId);
		const attachment = (ws.deserializeAttachment() as { opened?: boolean } | null) ?? null;
		const isOpened = pending ? pending.opened : attachment?.opened === true;

		if (!isOpened && pending) {
			pending.pending.push({
				isBinary,
				data: isBinary ? new Uint8Array(message) : message,
			});
			return;
		}
		const payload = isBinary ? new Uint8Array(message) : message;
		this.sendTunnel(encodeMuxFrame(isBinary ? MuxType.WS_BINARY : MuxType.WS_TEXT, streamId, payload));
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		const tags = this.ctx.getTags(ws);
		if (tags.includes(TUNNEL_TAG)) {
			// 只有当它是最后一条活跃隧道时才清理全部下行流
			const remaining = this.ctx.getWebSockets(TUNNEL_TAG).filter((item) => item !== ws);
			if (remaining.length === 0) this.teardownAllDownstreams();
			return;
		}
		const clientTag = tags.find((t) => t.startsWith(CLIENT_TAG_PREFIX));
		if (!clientTag) return;
		const streamId = Number.parseInt(clientTag.slice(CLIENT_TAG_PREFIX.length), 10);
		if (!Number.isFinite(streamId)) return;
		this.wsPending.delete(streamId);
		this.sendTunnel(encodeMuxFrame(MuxType.WS_CLOSE, streamId, reason || "", sanitizeCloseCode(code)));
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		await this.webSocketClose(ws, 1011, "socket error");
	}

	private teardownAllDownstreams(): void {
		for (const [, stream] of this.httpStreams) {
			if (!stream.done) {
				stream.done = true;
				clearTimeout(stream.headTimer);
				if (!stream.headersSent) {
					stream.resolveHead(
						jsonResponse(502, { ok: false, code: "host.disconnected", error: "目标电脑连接已断开" }),
					);
				}
				void stream.writer.abort().catch(() => undefined);
			}
		}
		this.httpStreams.clear();
		this.wsPending.clear();

		for (const ws of this.ctx.getWebSockets()) {
			const tags = this.ctx.getTags(ws);
			if (tags.some((t) => t.startsWith(CLIENT_TAG_PREFIX))) {
				try {
					ws.close(1001, "host disconnected");
				} catch {
					// ignore
				}
			}
		}
	}

	private handleTunnelBinaryFrame(raw: ArrayBuffer): void {
		const frame = decodeMuxFrame(raw);
		if (!frame) return;

		if (frame.type === MuxType.PING) {
			this.sendTunnel(encodeMuxFrame(MuxType.PONG, 0, frame.payload));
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
			const stream = this.httpStreams.get(frame.streamId);
			if (!stream || stream.done) return;

			if (frame.type === MuxType.HTTP_RES_HEAD) {
				const head = parseMuxJson<HttpResHeadPayload>(frame.payload);
				if (!head || stream.headersSent) return;
				stream.headersSent = true;
				clearTimeout(stream.headTimer);
				const status = head.status || 200;
				const headers = recordToHeaders(head.headers ?? {});
				// Fetch / Workers 规范：101 / 204 / 205 / 304 严禁携带非空 body（如登录成功 POST /api/auth/login 返回 204），
				// 否则 new Response(stream.readable, { status: 204 }) 会抛 TypeError 导致请求挂死断连。
				const isNullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;
				if (isNullBodyStatus) {
					headers.delete("content-length");
					headers.delete("transfer-encoding");
				}
				try {
					stream.resolveHead(
						new Response(isNullBodyStatus ? null : stream.readable, {
							status,
							headers,
						}),
					);
				} catch (err) {
					stream.resolveHead(
						jsonResponse(502, {
							ok: false,
							code: "relay.response_error",
							error: err instanceof Error ? err.message : "中继构造响应失败",
						}),
					);
				}
				if (isNullBodyStatus) {
					stream.done = true;
					this.httpStreams.delete(frame.streamId);
					void stream.writer.close().catch(() => undefined);
				}
				return;
			}
			if (frame.type === MuxType.HTTP_RES_BODY) {
				if (frame.payload.byteLength > 0) {
					void stream.writer.write(new Uint8Array(frame.payload)).catch(() => undefined);
				}
				return;
			}
			if (frame.type === MuxType.HTTP_RES_END) {
				stream.done = true;
				clearTimeout(stream.headTimer);
				this.httpStreams.delete(frame.streamId);
				void stream.writer.close().catch(() => undefined);
				return;
			}
			if (frame.type === MuxType.STREAM_ABORT) {
				stream.done = true;
				clearTimeout(stream.headTimer);
				this.httpStreams.delete(frame.streamId);
				if (!stream.headersSent) {
					stream.resolveHead(
						jsonResponse(502, {
							ok: false,
							code: "host.stream_aborted",
							error: decodeUtf8(frame.payload) || "目标电脑中止了请求",
						}),
					);
				}
				void stream.writer.abort().catch(() => undefined);
				return;
			}
		}

		// WebSocket 下行帧
		const clientWs = this.getClientSocket(frame.streamId);
		if (!clientWs) return;

		if (frame.type === MuxType.WS_OPEN_OK) {
			const meta = this.wsPending.get(frame.streamId);
			clientWs.serializeAttachment({ role: "client", streamId: frame.streamId, opened: true });
			if (meta) {
				meta.opened = true;
				const queued = meta.pending.splice(0);
				for (const item of queued) {
					this.sendTunnel(
						encodeMuxFrame(item.isBinary ? MuxType.WS_BINARY : MuxType.WS_TEXT, frame.streamId, item.data),
					);
				}
			}
			return;
		}
		if (frame.type === MuxType.WS_TEXT) {
			try {
				clientWs.send(decodeUtf8(frame.payload));
			} catch {
				// ignore
			}
			return;
		}
		if (frame.type === MuxType.WS_BINARY) {
			try {
				clientWs.send(frame.payload);
			} catch {
				// ignore
			}
			return;
		}
		if (frame.type === MuxType.WS_CLOSE) {
			this.wsPending.delete(frame.streamId);
			const code = sanitizeCloseCode(frame.flags);
			const reason = decodeUtf8(frame.payload).slice(0, 120);
			try {
				clientWs.close(code, reason);
			} catch {
				// ignore
			}
		}
	}
}
