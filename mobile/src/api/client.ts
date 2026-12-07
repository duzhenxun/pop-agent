/**
 * PopAgent 移动端实时协议客户端：
 *   - WebSocket `/ws?client=<id>&slim=1`（携带 `Authorization: Bearer <token>`）；
 *   - HTTP `POST /api/rpc` 发送指令、审批放行/拒绝、切换会话与引擎；
 *   - 监听 `4001` 关闭码（桌面端踢下线）立刻回调 `onRevoked`；
 *   - 封装 `transcribeAudio`（整段 WAV/PCM 转写）与 `streamTts`（NDJSON 分句流式 TTS）。
 */
import type { ApprovalDecision, AttachmentRef, PairedHost, ServerMessage, Snapshot } from "../types";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "offline" | "revoked";

export type TtsAudioSegment = {
	index: number;
	text: string;
	contentType: string;
	audioBase64: string;
};

export type TtsProviderInfo = {
	id: string;
	label: string;
	configured: boolean;
	note?: string;
};

export type TtsVoiceOption = {
	id: string;
	name: string;
	lang?: string;
	gender?: string;
};

type ListenerSet = {
	onConnection?: (state: ConnectionState, detail?: string) => void;
	onSnapshot?: (snapshot: Snapshot) => void;
	onDelta?: (delta: string, conversationId?: string) => void;
	onNotice?: (text: string, level: string) => void;
	onRevoked?: () => void;
};

function toWsUrl(httpBaseUrl: string, path: string): string {
	const parsed = new URL(httpBaseUrl);
	const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
	const prefix = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
	return `${wsProto}//${parsed.host}${prefix}${path}`;
}

export class PopAgentClient {
	private readonly host: PairedHost;
	private readonly clientId: string;
	private readonly listeners: ListenerSet;
	private ws: WebSocket | null = null;
	private seq = 0;
	private attempt = 0;
	private stopped = false;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private lastSnapshot: Snapshot | null = null;

	constructor(host: PairedHost, listeners: ListenerSet = {}) {
		this.host = host;
		this.clientId = `mob-${host.deviceId || Math.random().toString(36).slice(2, 10)}`;
		this.listeners = listeners;
	}

	getHost(): PairedHost {
		return this.host;
	}

	getLastSnapshot(): Snapshot | null {
		return this.lastSnapshot;
	}

	connect(): void {
		this.stopped = false;
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
			return;
		}
		this.listeners.onConnection?.(this.attempt === 0 ? "connecting" : "reconnecting");

		const wsUrl = toWsUrl(this.host.baseUrl, `/ws?client=${encodeURIComponent(this.clientId)}&slim=1`);
		// React Native 内置 WebSocket 第 3 个参数支持自定义请求头（iOS / Android 原生层均支持）
		const RNWebSocket = WebSocket as unknown as new (
			url: string,
			protocols?: string | string[] | null,
			options?: { headers?: Record<string, string> },
		) => WebSocket;
		const socket = new RNWebSocket(wsUrl, null, {
			headers: {
				Authorization: `Bearer ${this.host.token}`,
			},
		});
		this.ws = socket;

		socket.onopen = () => {
			if (this.ws !== socket) return;
			this.attempt = 0;
			this.listeners.onConnection?.("connected");
			void this.rpc("get_state");
		};

		socket.onmessage = (event) => {
			if (this.ws !== socket || typeof event.data !== "string") return;
			let msg: ServerMessage;
			try {
				msg = JSON.parse(event.data) as ServerMessage;
			} catch {
				return;
			}
			if (msg.type === "event") {
				if (msg.event === "snapshot" && msg.snapshot) {
					// `slim=1` 后续快照在项目清单未变时会省略 `piProjects`，保留上一次清单避免侧栏项目被清空
					const merged: Snapshot = {
						...msg.snapshot,
						...(msg.snapshot.piProjects === undefined && this.lastSnapshot?.piProjects
							? { piProjects: this.lastSnapshot.piProjects }
							: {}),
					};
					this.lastSnapshot = merged;
					this.listeners.onSnapshot?.(merged);
				} else if (msg.event === "message_delta") {
					const chunk = msg.delta ?? msg.text ?? "";
					if (chunk !== "") this.listeners.onDelta?.(chunk, msg.conversationId);
				} else if (msg.event === "notice" && msg.notice) {
					this.listeners.onNotice?.(msg.notice.text, msg.notice.level);
				}
			}
		};

		socket.onclose = (event) => {
			if (this.ws !== socket) return;
			this.ws = null;
			// 4001 = 桌面端点击「踢下线」或设备令牌失效
			if (event.code === 4001 || event.code === 4401 || event.code === 4403) {
				this.stopped = true;
				this.listeners.onConnection?.("revoked", "设备已被桌面端移除，请重新扫码配对");
				this.listeners.onRevoked?.();
				return;
			}
			if (this.stopped) {
				this.listeners.onConnection?.("disconnected");
				return;
			}
			const delay = Math.min(800 * 2 ** this.attempt, 10_000);
			this.attempt += 1;
			this.listeners.onConnection?.("reconnecting", event.reason || "连接中断，正在重连…");
			this.retryTimer = setTimeout(() => {
				this.retryTimer = null;
				if (!this.stopped) this.connect();
			}, delay);
		};

		socket.onerror = () => {
			// 由 onclose 统一触发退避重连
		};
	}

	/** 切回前台时立即重连并拉取权威快照对账 */
	resync(): void {
		if (this.stopped) return;
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			void this.rpc("get_state");
			return;
		}
		this.attempt = 0;
		this.connect();
	}

	disconnect(): void {
		this.stopped = true;
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		if (this.ws) {
			const old = this.ws;
			this.ws = null;
			try {
				old.close(1000, "app closing");
			} catch {
				// ignore
			}
		}
		this.listeners.onConnection?.("disconnected");
	}

	async rpc(
		type: string,
		payload?: Record<string, unknown>,
	): Promise<{ ok: true; result?: unknown } | { ok: false; error: string; status?: number }> {
		const id = `mob-req-${++this.seq}`;
		try {
			const response = await fetch(`${this.host.baseUrl}/api/rpc`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${this.host.token}`,
					"x-agent-client": this.clientId,
				},
				body: JSON.stringify(payload !== undefined ? { id, type, payload } : { id, type }),
			});
			if (response.status === 401) {
				this.stopped = true;
				this.listeners.onConnection?.("revoked", "设备登录已失效");
				this.listeners.onRevoked?.();
				return { ok: false, error: "设备登录已失效，请重新扫码配对", status: 401 };
			}
			if (response.status === 503) {
				this.listeners.onConnection?.("offline", "目标电脑当前离线或已休眠");
				return { ok: false, error: "目标电脑当前离线或已休眠", status: 503 };
			}
			const body = (await response.json().catch(() => null)) as {
				ok?: boolean;
				result?: unknown;
				error?: { message?: string } | string;
			} | null;
			if (!response.ok || body?.ok === false) {
				const errText =
					typeof body?.error === "string"
						? body.error
						: typeof body?.error?.message === "string"
							? body.error.message
							: `请求失败（HTTP ${response.status}）`;
				return { ok: false, error: errText, status: response.status };
			}
			return { ok: true, result: body?.result };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? `网络异常：${error.message}` : "网络异常",
			};
		}
	}

	sendMessage(
		text: string,
		options: { conversationId?: string; mode?: "now" | "queue" | "steer"; attachments?: AttachmentRef[] } = {},
	) {
		return this.rpc("send_message", {
			text,
			...(options.mode ? { mode: options.mode } : {}),
			...(options.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}),
		});
	}

	/** 上传拍照/相册图片到服务端 `/api/uploads`，返回可直接附带在消息里的 `AttachmentRef` */
	async uploadAttachment(
		bytes: Uint8Array,
		options: { name: string; mime: string },
	): Promise<{ ok: true; attachment: AttachmentRef } | { ok: false; error: string }> {
		try {
			const response = await fetch(`${this.host.baseUrl}/api/uploads`, {
				method: "POST",
				headers: {
					"content-type": options.mime || "image/jpeg",
					"x-file-name": encodeURIComponent(options.name || "photo.jpg"),
					authorization: `Bearer ${this.host.token}`,
					"x-agent-client": this.clientId,
				},
				body: bytes as unknown as BodyInit,
			});
			const body = (await response.json().catch(() => null)) as
				| (AttachmentRef & { error?: { message?: string } })
				| null;
			if (!response.ok || !body || typeof body.id !== "string") {
				return {
					ok: false,
					error: body?.error?.message ?? `上传失败（HTTP ${response.status}）`,
				};
			}
			return {
				ok: true,
				attachment: {
					id: body.id,
					kind: body.kind ?? "image",
					name: body.name ?? options.name,
					mime: body.mime ?? options.mime,
					bytes: body.bytes ?? bytes.byteLength,
				},
			};
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? `上传异常：${error.message}` : "上传异常",
			};
		}
	}

	interrupt(conversationId?: string) {
		return this.rpc("interrupt", { conversationId: conversationId ?? this.lastSnapshot?.active.conversationId ?? "" });
	}

	approve(requestId: string, decision: ApprovalDecision) {
		return this.rpc("approve", { requestId, decision });
	}

	switchConversation(conversationId: string) {
		return this.rpc("switch_conversation", { conversationId });
	}

	newConversation(workspace?: string) {
		return this.rpc("new_chat", workspace ? { workspace } : {});
	}

	setEngine(engine: string) {
		return this.rpc("set_engine", { engine });
	}

	setModel(modelId: string, conversationId?: string) {
		return this.rpc("set_model", {
			modelId,
			...(conversationId ? { conversationId } : {}),
		});
	}

	setThinkingLevel(level: string) {
		return this.rpc("set_thinking_level", { level });
	}

	setApprovalMode(mode: "ask" | "allow", conversationId?: string) {
		return this.rpc("set_approval_mode", {
			mode,
			...(conversationId ? { conversationId } : {}),
		});
	}

	refreshActions(conversationId?: string, count?: number) {
		return this.rpc("refresh_actions", {
			...(conversationId ? { conversationId } : {}),
			...(typeof count === "number" ? { count } : {}),
		});
	}

	async fetchGitBranch(root?: string): Promise<{ isRepo: boolean; branch: string | null }> {
		try {
			const qs = root ? `?root=${encodeURIComponent(root)}` : "";
			const response = await fetch(`${this.host.baseUrl}/api/files/branch${qs}`, {
				headers: { Authorization: `Bearer ${this.host.token}` },
			});
			if (!response.ok) return { isRepo: false, branch: null };
			const json = (await response.json()) as { isRepo?: boolean; branch?: string | null };
			return {
				isRepo: Boolean(json.isRepo),
				branch: typeof json.branch === "string" && json.branch.trim() ? json.branch.trim() : null,
			};
		} catch {
			return { isRepo: false, branch: null };
		}
	}

	/** 上传 WAV/PCM 录音字节到服务端 `/api/asr/transcribe` 拿识别文字 */
	async transcribeAudio(
		audioBytes: Uint8Array,
		engine: "auto" | "local" | "cloud" = "auto",
	): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
		try {
			const response = await fetch(`${this.host.baseUrl}/api/asr/transcribe?engine=${engine}`, {
				method: "POST",
				headers: {
					"content-type": "audio/wav",
					authorization: `Bearer ${this.host.token}`,
					"x-agent-client": this.clientId,
				},
				body: audioBytes as unknown as BodyInit,
			});
			const body = (await response.json().catch(() => null)) as {
				ok?: boolean;
				text?: string;
				error?: string;
				message?: string;
			} | null;
			if (!response.ok || body?.ok !== true) {
				return {
					ok: false,
					error: body?.error ?? body?.message ?? `语音识别失败（HTTP ${response.status}）`,
				};
			}
			return { ok: true, text: (body.text ?? "").trim() };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? `识别请求异常：${error.message}` : "识别请求异常",
			};
		}
	}

	/** 请求流式分句 TTS（NDJSON），每收到一句立刻回调给原生音频播放器 */
	async streamTts(
		text: string,
		options: {
			provider?: string;
			voice?: string;
			rate?: number;
			concise?: boolean;
			signal?: AbortSignal;
			onMeta?: (meta: { spokenText?: string; fullText?: string; totalSegments?: number }) => void;
			onSegment: (segment: TtsAudioSegment) => Promise<void> | void;
		},
	): Promise<{ ok: true } | { ok: false; error: string }> {
		try {
			const response = await fetch(`${this.host.baseUrl}/api/tts/stream`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${this.host.token}`,
					"x-agent-client": this.clientId,
				},
				body: JSON.stringify({
					text,
					concise: options.concise !== false,
					...(options.provider ? { provider: options.provider } : {}),
					...(options.voice ? { voice: options.voice } : {}),
					...(options.rate ? { rate: options.rate } : {}),
				}),
				signal: options.signal,
			});
			if (!response.ok) {
				const errBody = (await response.json().catch(() => null)) as { error?: string } | null;
				return { ok: false, error: errBody?.error ?? `TTS 合成失败（HTTP ${response.status}）` };
			}
			const raw = await response.text();
			for (const line of raw.split("\n")) {
				if (options.signal?.aborted) return { ok: true };
				const trimmed = line.trim();
				if (trimmed === "") continue;
				const frame = JSON.parse(trimmed) as {
					type?: string;
					index?: number;
					text?: string;
					spokenText?: string;
					fullText?: string;
					totalSegments?: number;
					contentType?: string;
					audioBase64?: string;
					error?: string;
				};
				if (frame.type === "error") {
					return { ok: false, error: frame.error ?? "TTS 流中断" };
				}
				if (frame.type === "meta") {
					options.onMeta?.({
						spokenText: frame.spokenText,
						fullText: frame.fullText,
						totalSegments: frame.totalSegments,
					});
					continue;
				}
				if (
					frame.type === "audio" &&
					typeof frame.audioBase64 === "string" &&
					typeof frame.index === "number"
				) {
					await options.onSegment({
						index: frame.index,
						text: frame.text ?? "",
						contentType: frame.contentType ?? "audio/mpeg",
						audioBase64: frame.audioBase64,
					});
				}
			}
			return { ok: true };
		} catch (error) {
			if (options.signal?.aborted) return { ok: true };
			return {
				ok: false,
				error: error instanceof Error ? `TTS 请求失败：${error.message}` : "TTS 请求失败",
			};
		}
	}

	/** 拉取电脑端已配置的 TTS 模型引擎列表（edge / kokoro / qwen3 / deepseek / qwen 等） */
	async fetchTtsProviders(): Promise<{ ok: true; providers: TtsProviderInfo[] } | { ok: false; error: string }> {
		try {
			const response = await fetch(`${this.host.baseUrl}/api/tts/providers`, {
				headers: {
					authorization: `Bearer ${this.host.token}`,
					"x-agent-client": this.clientId,
				},
			});
			const body = (await response.json().catch(() => null)) as { providers?: TtsProviderInfo[]; error?: string } | null;
			if (!response.ok || !Array.isArray(body?.providers)) {
				return { ok: false, error: body?.error ?? `获取语音模型失败（HTTP ${response.status}）` };
			}
			return { ok: true, providers: body.providers };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : "网络异常" };
		}
	}

	/** 拉取指定 TTS 引擎下的全部可用音色 */
	async fetchTtsVoices(provider: string): Promise<{ ok: true; voices: TtsVoiceOption[] } | { ok: false; error: string }> {
		try {
			const response = await fetch(
				`${this.host.baseUrl}/api/tts/voices?provider=${encodeURIComponent(provider)}`,
				{
					headers: {
						authorization: `Bearer ${this.host.token}`,
						"x-agent-client": this.clientId,
					},
				},
			);
			const body = (await response.json().catch(() => null)) as { voices?: TtsVoiceOption[]; error?: string } | null;
			if (!response.ok || !Array.isArray(body?.voices)) {
				return { ok: false, error: body?.error ?? `获取音色列表失败（HTTP ${response.status}）` };
			}
			return { ok: true, voices: body.voices };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : "网络异常" };
		}
	}
}
