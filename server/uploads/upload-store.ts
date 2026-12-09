/**
 * 附件上传的存储（ADR-0020 §P3）。
 *
 * 三条硬约束（都来自既有 ADR）：
 *   1. **图片不塞 WS**（ADR-0004 单条 ≤64KB）：走 HTTP 上传，消息里只带引用 id；
 *   2. **id 必须防目录穿越**（ADR-0006 的精神）：只接受 `[a-z0-9-]`，其余一律拒；
 *   3. **有清理**：上传目录不能无限长大 → 按保留时长清理旧文件（可在「上传附件管理」里调整时长或手动清理）。
 *
 * 不做的事：非图片文件的内容注入（ADR-0002 的原则：只给路径引用）。
 */
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import {
	DEFAULT_MAX_FILE_SIZE_MB,
	DEFAULT_RETENTION_DAYS,
	readUploadSettings,
	writeUploadSettings,
	type UploadSettings,
} from "./upload-settings.js";

const UPLOADS_DIR = "uploads";
const DAY_MS = 24 * 60 * 60 * 1000;
/** 单文件默认上限（与 ADR-0020 §P3 一致） */
export const MAX_UPLOAD_BYTES = DEFAULT_MAX_FILE_SIZE_MB * 1024 * 1024;
/** 上传文件保留期（默认 7 天） */
const DEFAULT_UPLOAD_TTL_MS = DEFAULT_RETENTION_DAYS * DAY_MS;
/** 文本预览读取上限（128KB） */
export const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;

const ID_RE = /^[a-z0-9-]{8,64}$/;
/** 落盘名拆解：`<16位hex>-<原名>` 或兼容旧版 `<id>` */
const STORED_PREFIX_RE = /^([a-z0-9]{16})-(.+)$/;

const EXT_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	".heic": "image/heic",
	".heif": "image/heif",
	".pdf": "application/pdf",
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".markdown": "text/markdown; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".jsonl": "application/x-ndjson; charset=utf-8",
	".yaml": "text/yaml; charset=utf-8",
	".yml": "text/yaml; charset=utf-8",
	".toml": "text/plain; charset=utf-8",
	".ini": "text/plain; charset=utf-8",
	".env": "text/plain; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".ts": "text/typescript; charset=utf-8",
	".tsx": "text/typescript; charset=utf-8",
	".jsx": "text/javascript; charset=utf-8",
	".py": "text/x-python; charset=utf-8",
	".sh": "text/x-shellscript; charset=utf-8",
	".zsh": "text/x-shellscript; charset=utf-8",
	".bash": "text/x-shellscript; charset=utf-8",
	".sql": "text/x-sql; charset=utf-8",
	".go": "text/x-go; charset=utf-8",
	".rs": "text/x-rust; charset=utf-8",
	".java": "text/x-java; charset=utf-8",
	".swift": "text/x-swift; charset=utf-8",
	".c": "text/x-c; charset=utf-8",
	".h": "text/x-c; charset=utf-8",
	".cpp": "text/x-c++; charset=utf-8",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".zip": "application/zip",
	".gz": "application/gzip",
	".tar": "application/x-tar",
};

const TEXT_EXTENSIONS = new Set([
	".txt",
	".log",
	".md",
	".markdown",
	".csv",
	".tsv",
	".json",
	".jsonl",
	".yaml",
	".yml",
	".toml",
	".ini",
	".cfg",
	".conf",
	".env",
	".xml",
	".html",
	".htm",
	".css",
	".scss",
	".less",
	".js",
	".mjs",
	".cjs",
	".ts",
	".tsx",
	".jsx",
	".py",
	".sh",
	".zsh",
	".bash",
	".sql",
	".go",
	".rs",
	".java",
	".kt",
	".swift",
	".c",
	".h",
	".cpp",
	".hpp",
	".rb",
	".php",
	".vue",
	".svelte",
	".svg",
]);

/** 浏览器 `<img>` 可直接渲染的图片类型（排除 HEIC/HEIF 等多数桌面浏览器无法直接显示的格式） */
const BROWSER_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/svg+xml",
	"image/bmp",
	"image/x-icon",
	"image/avif",
]);

export function uploadsDir(dataDir: string): string {
	return join(dataDir, UPLOADS_DIR);
}

/** 纯函数：id 是否安全（防 `../` 与绝对路径） */
export function isSafeUploadId(id: string): boolean {
	return ID_RE.test(id);
}

/**
 * 纯函数：把用户给的文件名收敛成「能拼进磁盘路径的一段后缀」。
 *
 * 为什么存盘时要带原名（用户 2026-11-26）：模型拿到的提示词里写的是**磁盘路径** ——
 * 只给 `<id>` 的话，`/Users/x/.pop-agent/uploads/a1b2c3d4` 这种没有扩展名的串既看不出
 * 是什么文件，也看不出该用哪种方式读。所以落盘名是 `<id>-<清洗过的原名>`。
 *
 * 保留：字母 / 数字 / `.` `_` `-`（含中文等各语种字母）；其余一律换成 `_`，
 * 去掉开头的点（不能变成隐藏文件），长度封顶 80。
 */
function safeNameSuffix(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? "";
	const cleaned = base
		.replace(/[^\p{L}\p{N}._-]+/gu, "_")
		.replace(/^\.+/, "")
		.slice(0, 80);
	return cleaned === "" ? "" : `-${cleaned}`;
}

/** 从落盘文件名解析出 id 与原始展示名；非合法上传文件名返回 null */
function parseStoredFileName(diskName: string): { id: string; name: string } | null {
	if (!diskName || diskName.startsWith(".")) return null;
	const prefixed = STORED_PREFIX_RE.exec(diskName);
	if (prefixed) {
		return { id: prefixed[1]!, name: prefixed[2]! };
	}
	if (isSafeUploadId(diskName)) {
		return { id: diskName, name: diskName };
	}
	// 兼容较早可能使用带连字符 UUID 作为前缀的文件
	const dash = diskName.indexOf("-");
	if (dash >= 8) {
		const candidate = diskName.slice(0, dash);
		if (isSafeUploadId(candidate)) {
			return { id: candidate, name: diskName.slice(dash + 1) || candidate };
		}
	}
	return null;
}

/**
 * 找到某个 id 对应的落盘文件：先试老的 `<id>`（存量上传），再找 `<id>-<原名>`。
 * 返回绝对路径与展示名；找不到返回 null。
 */
async function storedEntry(dir: string, id: string): Promise<{ path: string; diskName: string; name: string } | null> {
	if (!isSafeUploadId(id)) return null;
	const exact = join(dir, id);
	try {
		const info = await stat(exact);
		if (info.isFile()) return { path: exact, diskName: id, name: id };
	} catch {
		// 不是存量那种无后缀命名，往下找带原名的
	}
	try {
		const names = await readdir(dir);
		const hit = names.find((name) => name.startsWith(`${id}-`));
		if (hit === undefined) return null;
		return { path: join(dir, hit), diskName: hit, name: hit.slice(id.length + 1) || hit };
	} catch {
		return null;
	}
}

/** 纯函数：按魔术字节嗅探类型（不信任客户端给的 content-type） */
function sniffMime(bytes: Uint8Array): string | null {
	const head = bytes.subarray(0, 16);
	if (head.byteLength >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
		return "image/png";
	}
	if (head.byteLength >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
		return "image/jpeg";
	}
	if (head.byteLength >= 3 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
		return "image/gif";
	}
	if (
		head.byteLength >= 12 &&
		head[0] === 0x52 &&
		head[1] === 0x49 &&
		head[2] === 0x46 &&
		head[3] === 0x46 &&
		head[8] === 0x57 &&
		head[9] === 0x45 &&
		head[10] === 0x42 &&
		head[11] === 0x50
	) {
		return "image/webp";
	}
	if (head.byteLength >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
		return "image/bmp";
	}
	if (head.byteLength >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
		return "application/pdf";
	}
	return null;
}

function mimeFromExt(name: string): string | null {
	const ext = extname(name).toLowerCase();
	return EXT_MIME[ext] ?? null;
}

function inferMime(headBytes: Uint8Array, name: string, fallback = "application/octet-stream"): string {
	return sniffMime(headBytes) ?? mimeFromExt(name) ?? fallback;
}

/** 只读文件前 16 字节嗅探魔术字节（列目录时不把大文件整份读进内存） */
async function readHeadBytes(filePath: string, size = 16): Promise<Uint8Array> {
	const handle = await open(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(size);
		const { bytesRead } = await handle.read(buf, 0, size, 0);
		return buf.subarray(0, Math.max(0, bytesRead));
	} finally {
		await handle.close();
	}
}

function isPreviewableText(name: string, mime: string): boolean {
	if (mime.startsWith("text/") || mime.startsWith("application/json") || mime.startsWith("application/xml")) {
		return true;
	}
	return TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

function looksBinary(bytes: Uint8Array): boolean {
	const len = Math.min(bytes.byteLength, 8192);
	for (let i = 0; i < len; i += 1) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

export function isImageMime(mime: string): boolean {
	return mime.startsWith("image/");
}

export function isBrowserImageMime(mime: string): boolean {
	return BROWSER_IMAGE_MIMES.has(mime.split(";")[0]?.trim().toLowerCase() ?? "");
}

type SavedUpload = { id: string; path: string; bytes: number; mime: string; name: string };

type SaveUploadInput = {
	/** 原始字节 */
	bytes: Uint8Array;
	/** 客户端声明的类型（仅用于非图片时的兜底） */
	declaredMime?: string;
	name?: string;
};

export type UploadItem = {
	id: string;
	name: string;
	diskName: string;
	path: string;
	bytes: number;
	mime: string;
	kind: "image" | "file";
	/** 能否直接用 `<img>` 缩略图展示（如 HEIC 在多数浏览器不可直渲） */
	renderableImage: boolean;
	/** 是否适合文本预览 */
	previewableText: boolean;
	mtimeMs: number;
	expired: boolean;
};

export type UploadListStats = {
	totalCount: number;
	totalBytes: number;
	imageCount: number;
	fileCount: number;
	expiredCount: number;
	expiredBytes: number;
};

export type UploadListResult = {
	dir: string;
	settings: UploadSettings;
	stats: UploadListStats;
	items: UploadItem[];
};

export type UploadCleanupOptions = {
	mode?: "expired" | "older_than" | "all";
	/** 仅当 mode === "older_than" 时使用（正数天） */
	days?: number;
};

export type UploadCleanupResult = {
	removed: number;
	freedBytes: number;
};

export type UploadTextPreviewResult =
	| { ok: true; id: string; name: string; mime: string; bytes: number; text: string; truncated: boolean }
	| { ok: false; binary: true; id: string; name: string; mime: string; bytes: number };

export function createUploadStore(options: { dataDir: string; now?: () => number; ttlMs?: number }) {
	const now = options.now ?? (() => Date.now());
	const explicitTtlMs = options.ttlMs;

	/** 解析当前有效的自动清理时长（ms）；返回 null 表示永久保留、不自动清理 */
	const effectiveTtlMs = (): number | null => {
		const { settings, stored } = readUploadSettings(options.dataDir);
		if (stored) {
			return settings.retentionDays === 0 ? null : settings.retentionDays * DAY_MS;
		}
		if (explicitTtlMs !== undefined) {
			return explicitTtlMs <= 0 ? null : explicitTtlMs;
		}
		return DEFAULT_UPLOAD_TTL_MS;
	};

	const currentSettings = (): UploadSettings => {
		const { settings, stored } = readUploadSettings(options.dataDir);
		if (!stored && explicitTtlMs !== undefined) {
			return {
				...settings,
				retentionDays: explicitTtlMs <= 0 ? 0 : Math.max(1, Math.round(explicitTtlMs / DAY_MS)),
			};
		}
		return settings;
	};

	return {
		/** 上传目录的绝对路径 */
		dir(): string {
			return uploadsDir(options.dataDir);
		},

		/** 读取当前上传设置 */
		getSettings(): UploadSettings {
			return currentSettings();
		},

		/** 更新上传设置并持久化到 `<dataDir>/upload-settings.json` */
		updateSettings(patch: unknown): UploadSettings {
			return writeUploadSettings(options.dataDir, patch);
		},

		/** 保存一个上传；超限抛错（调用方转成 4xx） */
		async save(input: SaveUploadInput): Promise<SavedUpload> {
			if (input.bytes.byteLength === 0) throw new Error("空文件");
			const settings = currentSettings();
			const maxBytes = settings.maxFileSizeMb * 1024 * 1024;
			if (input.bytes.byteLength > maxBytes) {
				throw new Error(`文件超过上限（${settings.maxFileSizeMb}MB）`);
			}
			const id = randomUUID().replace(/-/g, "").slice(0, 16);
			const name = (input.name ?? "附件").slice(0, 200);
			const mime = inferMime(input.bytes, name, input.declaredMime || "application/octet-stream");
			const dir = uploadsDir(options.dataDir);
			await mkdir(dir, { recursive: true });
			/** 存盘名带原名：模型看到的提示词里就是**能读懂、带扩展名**的路径 */
			const path = join(dir, `${id}${safeNameSuffix(name)}`);
			await writeFile(path, input.bytes);
			// 顺手清理旧文件（不做后台任务，省一个定时器）
			await this.cleanup();
			return {
				id,
				path,
				bytes: input.bytes.byteLength,
				mime,
				name,
			};
		},

		/** 读回一个上传（校验 id 安全 + 文件存在） */
		async read(id: string): Promise<{ bytes: Buffer; mime: string; name: string } | null> {
			const entry = await storedEntry(uploadsDir(options.dataDir), id);
			if (entry === null) return null;
			try {
				const bytes = await readFile(entry.path);
				return {
					bytes,
					mime: inferMime(bytes, entry.name),
					name: entry.name,
				};
			} catch {
				return null;
			}
		},

		/** 安全读取文本文件预览（截断到 maxBytes，二进制文件不硬解） */
		async readTextPreview(id: string, maxBytes = MAX_TEXT_PREVIEW_BYTES): Promise<UploadTextPreviewResult | null> {
			const entry = await storedEntry(uploadsDir(options.dataDir), id);
			if (entry === null) return null;
			try {
				const info = await stat(entry.path);
				if (!info.isFile()) return null;
				const limit = Math.max(1024, Math.min(maxBytes, MAX_TEXT_PREVIEW_BYTES));
				const readSize = Math.min(info.size, limit);
				const handle = await open(entry.path, "r");
				let chunk: Buffer;
				try {
					chunk = Buffer.allocUnsafe(readSize);
					let offset = 0;
					while (offset < readSize) {
						const { bytesRead } = await handle.read(chunk, offset, readSize - offset, offset);
						if (bytesRead <= 0) break;
						offset += bytesRead;
					}
					chunk = chunk.subarray(0, offset);
				} finally {
					await handle.close();
				}
				const mime = inferMime(chunk, entry.name);
				if (looksBinary(chunk)) {
					return { ok: false, binary: true, id, name: entry.name, mime, bytes: info.size };
				}
				return {
					ok: true,
					id,
					name: entry.name,
					mime,
					bytes: info.size,
					text: chunk.toString("utf8"),
					truncated: info.size > readSize,
				};
			} catch {
				return null;
			}
		},

		/**
		 * 上传副本的**绝对路径**（给提示词用，见 `session/attachment-resolve.ts`）。
		 *
		 * 以前没这个方法，于是 `resolveAttachments()` 回落成 `attachment.name` ——
		 * 模型收到的是「（附上文件，未注入内容：截图.png）」，一个没有目录的文件名，
		 * 根本读不到（用户 2026-11-26：「拖进来的文件，发送时没有发路径」）。
		 */
		async pathOf(id: string): Promise<string | null> {
			const entry = await storedEntry(uploadsDir(options.dataDir), id);
			return entry?.path ?? null;
		},

		/** 列出上传目录中的所有文件、统计信息与当前设置 */
		async list(): Promise<UploadListResult> {
			const dir = uploadsDir(options.dataDir);
			const settings = currentSettings();
			const ttlMs = effectiveTtlMs();
			const deadline = ttlMs === null ? null : now() - ttlMs;

			let diskNames: string[];
			try {
				diskNames = await readdir(dir);
			} catch {
				return {
					dir,
					settings,
					stats: { totalCount: 0, totalBytes: 0, imageCount: 0, fileCount: 0, expiredCount: 0, expiredBytes: 0 },
					items: [],
				};
			}

			const items: UploadItem[] = [];
			// 并发扫描但分批，避免一次性打开太多文件描述符（EMFILE）
			const BATCH = 24;
			for (let i = 0; i < diskNames.length; i += BATCH) {
				const slice = diskNames.slice(i, i + BATCH);
				const settled = await Promise.all(
					slice.map(async (diskName): Promise<UploadItem | null> => {
						const parsed = parseStoredFileName(diskName);
						if (!parsed) return null;
						const fullPath = join(dir, diskName);
						try {
							const info = await stat(fullPath);
							if (!info.isFile()) return null;
							const head = info.size > 0 ? await readHeadBytes(fullPath, 16) : new Uint8Array();
							const mime = inferMime(head, parsed.name);
							const isImg = isImageMime(mime);
							const expired = deadline !== null && info.mtimeMs < deadline;
							return {
								id: parsed.id,
								name: parsed.name,
								diskName,
								path: fullPath,
								bytes: info.size,
								mime,
								kind: isImg ? "image" : "file",
								renderableImage: isBrowserImageMime(mime),
								previewableText: !isImg && isPreviewableText(parsed.name, mime),
								mtimeMs: info.mtimeMs,
								expired,
							};
						} catch {
							return null;
						}
					}),
				);
				for (const item of settled) {
					if (item) items.push(item);
				}
			}

			items.sort((a, b) => b.mtimeMs - a.mtimeMs);

			let totalBytes = 0;
			let imageCount = 0;
			let fileCount = 0;
			let expiredCount = 0;
			let expiredBytes = 0;
			for (const item of items) {
				totalBytes += item.bytes;
				if (item.kind === "image") imageCount += 1;
				else fileCount += 1;
				if (item.expired) {
					expiredCount += 1;
					expiredBytes += item.bytes;
				}
			}

			return {
				dir,
				settings,
				stats: {
					totalCount: items.length,
					totalBytes,
					imageCount,
					fileCount,
					expiredCount,
					expiredBytes,
				},
				items,
			};
		},

		/** 按 id 批量删除指定上传文件 */
		async remove(ids: readonly string[]): Promise<UploadCleanupResult> {
			const dir = uploadsDir(options.dataDir);
			const unique = [...new Set(ids)].filter(isSafeUploadId);
			let removed = 0;
			let freedBytes = 0;
			for (const id of unique) {
				const entry = await storedEntry(dir, id);
				if (!entry) continue;
				try {
					const info = await stat(entry.path);
					await rm(entry.path, { force: true });
					removed += 1;
					freedBytes += info.isFile() ? info.size : 0;
				} catch {
					// 单个文件异常不阻塞其余删除
				}
			}
			return { removed, freedBytes };
		},

		/** 按模式执行清理（expired / older_than / all），返回删掉的数量与释放字节 */
		async cleanupDetailed(cleanupOptions: UploadCleanupOptions = {}): Promise<UploadCleanupResult> {
			const mode = cleanupOptions.mode ?? "expired";
			const dir = uploadsDir(options.dataDir);
			let names: string[];
			try {
				names = await readdir(dir);
			} catch {
				return { removed: 0, freedBytes: 0 };
			}

			let deadline: number | null = null;
			if (mode === "expired") {
				const ttlMs = effectiveTtlMs();
				if (ttlMs === null) return { removed: 0, freedBytes: 0 };
				deadline = now() - ttlMs;
			} else if (mode === "older_than") {
				const days = cleanupOptions.days;
				if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) {
					throw new Error("清理天数必须是大于 0 的数字");
				}
				deadline = now() - days * DAY_MS;
			}

			let removed = 0;
			let freedBytes = 0;
			for (const name of names) {
				if (name.startsWith(".")) continue;
				const fullPath = join(dir, name);
				try {
					const info = await stat(fullPath);
					if (!info.isFile()) continue;
					const shouldDelete = mode === "all" || (deadline !== null && info.mtimeMs < deadline);
					if (shouldDelete) {
						await rm(fullPath, { force: true });
						removed += 1;
						freedBytes += info.size;
					}
				} catch {
					// 单个文件的问题不影响其他清理
				}
			}
			return { removed, freedBytes };
		},

		/** 清理超过保留期的上传（返回删掉的数量，保持既有调用方与单测兼容） */
		async cleanup(): Promise<number> {
			const result = await this.cleanupDetailed({ mode: "expired" });
			return result.removed;
		},
	};
}

export type UploadStore = ReturnType<typeof createUploadStore>;
