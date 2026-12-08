/**
 * 附件上传（ADR-0020 §P3）：把「粘贴/拖入的文件」变成消息里的引用。
 *
 * 关键约束：**图片不塞 WS**（ADR-0004 单条 ≤64KB）→ 先 POST 到 `/api/uploads`，
 * 消息里只带 `AttachmentRef`（id + 元数据）。服务端再按 id 读回：图片做视觉注入，
 * 其它只把路径写进提示词。
 */
import type { AttachmentRef } from "./types.ts";
import { tNow } from "./use-language.ts";

const MAX_ATTACHMENTS = 5;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** 纯函数：从剪贴板/拖拽的文件列表里挑出可上传的（限数量与大小） */
export function pickUploadableFiles<T extends { name: string; size: number; type: string }>(
	files: T[],
	alreadyAttached: number,
): { accepted: T[]; rejected: string[] } {
	const accepted: T[] = [];
	const rejected: string[] = [];
	let count = alreadyAttached;

	for (const file of files) {
		if (count >= MAX_ATTACHMENTS) {
			rejected.push(
				tNow(
					`${file.name}：一条消息最多 ${MAX_ATTACHMENTS} 个附件`,
					`${file.name}: at most ${MAX_ATTACHMENTS} attachments per message`,
				),
			);
			continue;
		}
		if (file.size === 0) {
			rejected.push(tNow(`${file.name}：空文件`, `${file.name}: empty file`));
			continue;
		}
		if (file.size > MAX_UPLOAD_BYTES) {
			rejected.push(
				tNow(
					`${file.name}：超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB`,
					`${file.name}: over ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB`,
				),
			);
			continue;
		}
		accepted.push(file);
		count += 1;
	}
	return { accepted, rejected };
}

/** 纯函数：图片附件的 markdown 引用（写进消息正文，这样刷新后图片还在） */
export function imagesMarkdown(attachments: AttachmentRef[]): string {
	const lines = attachments
		.filter((attachment) => attachment.kind === "image")
		.map((attachment) => `![${attachment.name}](/api/uploads/${attachment.id})`);
	return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

type UploadResult = { ok: true; attachment: AttachmentRef } | { ok: false; error: string };

/** 上传一个文件（原始字节 + x-file-name 头；文件名走百分号编码，避免中文乱码） */
export async function uploadFile(file: {
	name: string;
	type: string;
	arrayBuffer: () => Promise<ArrayBuffer>;
}): Promise<UploadResult> {
	try {
		const response = await fetch("/api/uploads", {
			method: "POST",
			headers: {
				"content-type": file.type || "application/octet-stream",
				"x-file-name": encodeURIComponent(file.name),
			},
			body: await file.arrayBuffer(),
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
			return {
				ok: false,
				error:
					body?.error?.message ??
					tNow(`上传失败（HTTP ${response.status}）`, `Upload failed (HTTP ${response.status})`),
			};
		}
		return { ok: true, attachment: (await response.json()) as AttachmentRef };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

const LOCAL_RESOLVE_HEAD_BYTES = 64 * 1024;

function isLoopbackPage(): boolean {
	if (typeof window === "undefined") return false;
	const host = window.location.hostname.toLowerCase();
	return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

/** 纯 JS SHA-256 兜底：WKWebView 在 http://127.0.0.1 上无 crypto.subtle 时仍可精确算前 64KB 指纹 */
export function sha256HexFallback(input: Uint8Array): string {
	const len = input.length;
	const bitLen = len * 8;
	const paddedLen = (((len + 9 + 63) >> 6) << 6);
	const buf = new Uint8Array(paddedLen);
	buf.set(input);
	buf[len] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
		for (let i = 16; i < 64; i += 1) {
			const w15 = w[i - 15]!;
			const w2 = w[i - 2]!;
			const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
			const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i += 1) {
			const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (s0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

async function computeFileHeadSha256(file: Blob): Promise<string | null> {
	try {
		const slice = file.slice(0, Math.min(file.size, LOCAL_RESOLVE_HEAD_BYTES));
		const buf = await slice.arrayBuffer();
		if (typeof crypto !== "undefined" && crypto.subtle) {
			const digest = await crypto.subtle.digest("SHA-256", buf);
			const bytes = new Uint8Array(digest);
			let hex = "";
			for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
			return hex;
		}
		return sha256HexFallback(new Uint8Array(buf));
	} catch {
		return null;
	}
}

/**
 * 浏览器/桌面壳本机回环访问时，通过「文件名 + 大小 + 修改时间 + 前 64KB SHA-256」向本机服务端反查真实原路径。
 * 远程访问、图片、空文件或未唯一命中时均静默返回 null，无缝退回上传副本。
 */
export async function resolveLocalFilePath(
	file: { name: string; size: number; lastModified?: number } & Blob,
	workspace?: string | null,
): Promise<string | null> {
	if (!isLoopbackPage() || file.size <= 0 || !file.name) return null;
	const headSha256 = await computeFileHeadSha256(file);
	if (!headSha256) return null;
	try {
		const response = await fetch("/api/uploads/resolve-local", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				kind: "file",
				name: file.name,
				size: file.size,
				headSha256,
				lastModified: typeof file.lastModified === "number" ? file.lastModified : undefined,
				workspace: workspace ?? undefined,
			}),
		});
		if (!response.ok) return null;
		const data = (await response.json().catch(() => null)) as { path?: unknown } | null;
		return typeof data?.path === "string" && data.path !== "" ? data.path : null;
	} catch {
		return null;
	}
}

/** 本机回环访问时，通过「文件夹名 + 直接子项名」向服务端反查真实文件夹路径 */
export async function resolveLocalDirectoryPath(
	name: string,
	childNames: readonly string[],
	workspace?: string | null,
): Promise<string | null> {
	if (!isLoopbackPage() || !name.trim()) return null;
	try {
		const response = await fetch("/api/uploads/resolve-local", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				kind: "directory",
				name,
				childNames: childNames.slice(0, 30),
				workspace: workspace ?? undefined,
			}),
		});
		if (!response.ok) return null;
		const data = (await response.json().catch(() => null)) as { path?: unknown } | null;
		return typeof data?.path === "string" && data.path !== "" ? data.path : null;
	} catch {
		return null;
	}
}
