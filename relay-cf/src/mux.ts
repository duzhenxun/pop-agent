/**
 * Cloudflare Workers / V8 原生二进制多路复用帧编解码（与 `server/relay/mux.ts` 字节级兼容）。
 *
 * 帧布局（9 字节固定头 + 负载）：
 *   - Byte 0     : type (uint8)
 *   - Byte 1..4  : streamId (uint32BE，控制帧为 0)
 *   - Byte 5..8  : flags (uint32BE，如 WS_CLOSE 的 closeCode，否则 0)
 *   - Byte 9..N  : payload
 */
export const MUX_HEADER_BYTES = 9;

export const MuxType = {
	HTTP_REQ_HEAD: 0x01,
	HTTP_REQ_BODY: 0x02,
	HTTP_REQ_END: 0x03,
	HTTP_RES_HEAD: 0x04,
	HTTP_RES_BODY: 0x05,
	HTTP_RES_END: 0x06,
	STREAM_ABORT: 0x07,

	WS_OPEN: 0x10,
	WS_OPEN_OK: 0x11,
	WS_TEXT: 0x12,
	WS_BINARY: 0x13,
	WS_CLOSE: 0x14,

	PING: 0x20,
	PONG: 0x21,
} as const;

export type MuxFrameType = (typeof MuxType)[keyof typeof MuxType];

export type MuxFrame = {
	type: MuxFrameType;
	streamId: number;
	flags: number;
	payload: Uint8Array;
};

export type HttpReqHeadPayload = {
	method: string;
	path: string;
	headers: Record<string, string | string[]>;
	remoteIp: string;
	proto?: string;
};

export type HttpResHeadPayload = {
	status: number;
	headers: Record<string, string | string[]>;
};

export type WsOpenPayload = {
	path: string;
	headers: Record<string, string | string[]>;
	remoteIp: string;
	proto?: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeMuxFrame(
	type: MuxFrameType,
	streamId: number,
	payload: Uint8Array | string = new Uint8Array(0),
	flags = 0,
): Uint8Array {
	const body = typeof payload === "string" ? encoder.encode(payload) : payload;
	const frame = new Uint8Array(MUX_HEADER_BYTES + body.length);
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	view.setUint8(0, type);
	view.setUint32(1, streamId >>> 0, false);
	view.setUint32(5, flags >>> 0, false);
	if (body.length > 0) frame.set(body, MUX_HEADER_BYTES);
	return frame;
}

export function encodeMuxJson(
	type: MuxFrameType,
	streamId: number,
	data: unknown,
	flags = 0,
): Uint8Array {
	return encodeMuxFrame(type, streamId, encoder.encode(JSON.stringify(data)), flags);
}

export function decodeMuxFrame(raw: ArrayBuffer | Uint8Array): MuxFrame | null {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	if (bytes.byteLength < MUX_HEADER_BYTES) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const type = view.getUint8(0) as MuxFrameType;
	const streamId = view.getUint32(1, false);
	const flags = view.getUint32(5, false);
	const payload = bytes.subarray(MUX_HEADER_BYTES);
	return { type, streamId, flags, payload };
}

export function decodeUtf8(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}

export function parseMuxJson<T>(payload: Uint8Array): T | null {
	try {
		return JSON.parse(decoder.decode(payload)) as T;
	} catch {
		return null;
	}
}
