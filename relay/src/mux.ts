/**
 * 公网 Relay 隧道的二进制多路复用帧编解码（与 `server/relay/mux.ts` 保持字节级一致）。
 *
 * 帧布局（承载在单条出站 WSS 的 binary message 内，无需二次粘包拆包）：
 *   - Byte 0     : type (uint8)
 *   - Byte 1..4  : streamId (uint32BE，控制帧固定为 0)
 *   - Byte 5..8  : flags (uint32BE，如 WS_CLOSE 的 closeCode，否则为 0)
 *   - Byte 9..N  : payload（HEAD 帧为 UTF-8 JSON，BODY / WS_BINARY 为原始字节）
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
	payload: Buffer;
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

export function encodeMuxFrame(
	type: MuxFrameType,
	streamId: number,
	payload: Buffer | string = Buffer.alloc(0),
	flags = 0,
): Buffer {
	const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
	const frame = Buffer.allocUnsafe(MUX_HEADER_BYTES + body.length);
	frame.writeUInt8(type, 0);
	frame.writeUInt32BE(streamId >>> 0, 1);
	frame.writeUInt32BE(flags >>> 0, 5);
	if (body.length > 0) body.copy(frame, MUX_HEADER_BYTES);
	return frame;
}

export function encodeMuxJson(
	type: MuxFrameType,
	streamId: number,
	data: unknown,
	flags = 0,
): Buffer {
	return encodeMuxFrame(type, streamId, Buffer.from(JSON.stringify(data), "utf8"), flags);
}

export function decodeMuxFrame(raw: Buffer): MuxFrame | null {
	if (raw.length < MUX_HEADER_BYTES) return null;
	const type = raw.readUInt8(0) as MuxFrameType;
	const streamId = raw.readUInt32BE(1);
	const flags = raw.readUInt32BE(5);
	const payload = raw.subarray(MUX_HEADER_BYTES);
	return { type, streamId, flags, payload };
}

export function parseMuxJson<T>(payload: Buffer): T | null {
	try {
		return JSON.parse(payload.toString("utf8")) as T;
	} catch {
		return null;
	}
}
