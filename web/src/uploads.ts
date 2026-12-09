/** 上传附件管理的前端接口（与 server/uploads/upload-routes.ts 对应） */

export type UploadSettings = {
	/** 自动保留天数；0 表示永久保留（不自动清理），其余为 1–3650 整数 */
	retentionDays: number;
	/** 单文件上传上限（MB），范围 1–100 */
	maxFileSizeMb: number;
};

export type UploadItem = {
	id: string;
	name: string;
	diskName: string;
	path: string;
	bytes: number;
	mime: string;
	kind: "image" | "file";
	renderableImage: boolean;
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

export type UploadListResponse = {
	dir: string;
	settings: UploadSettings;
	stats: UploadListStats;
	items: UploadItem[];
};

export type UploadCleanupResponse = {
	removed: number;
	freedBytes: number;
};

export type UploadTextPreviewResponse =
	| { ok: true; id: string; name: string; mime: string; bytes: number; text: string; truncated: boolean }
	| { ok: false; binary: true; id: string; name: string; mime: string; bytes: number };

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(path, {
		credentials: "same-origin",
		...init,
		headers: {
			...(init?.body ? { "content-type": "application/json" } : {}),
			...(init?.headers ?? {}),
		},
	});
	const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } | string };
	if (!response.ok) {
		const message =
			typeof body.error === "string"
				? body.error
				: body.error?.message || `HTTP ${response.status}`;
		throw new Error(message);
	}
	return body as T;
}

export function fetchUploadsList(): Promise<UploadListResponse> {
	return requestJson<UploadListResponse>("/api/uploads");
}

export function saveUploadSettings(patch: Partial<UploadSettings>): Promise<{ dir: string; settings: UploadSettings }> {
	return requestJson<{ dir: string; settings: UploadSettings }>("/api/uploads/settings", {
		method: "PUT",
		body: JSON.stringify(patch),
	});
}

export function cleanupUploads(input: {
	mode: "expired" | "older_than" | "all";
	days?: number;
}): Promise<UploadCleanupResponse> {
	return requestJson<UploadCleanupResponse>("/api/uploads/cleanup", {
		method: "POST",
		body: JSON.stringify(input),
	});
}

export function deleteUploads(ids: readonly string[]): Promise<UploadCleanupResponse> {
	return requestJson<UploadCleanupResponse>("/api/uploads/delete", {
		method: "POST",
		body: JSON.stringify({ ids }),
	});
}

export function fetchUploadTextPreview(id: string): Promise<UploadTextPreviewResponse> {
	return requestJson<UploadTextPreviewResponse>(`/api/uploads/${encodeURIComponent(id)}/preview`);
}

export function uploadRawUrl(id: string, download = false): string {
	return `/api/uploads/${encodeURIComponent(id)}${download ? "?download=1" : ""}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	const kb = bytes / 1024;
	if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
	return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUploadTime(mtimeMs: number): string {
	const d = new Date(mtimeMs);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fileBadgeOf(name: string, mime: string): string {
	const dot = name.lastIndexOf(".");
	if (dot > 0 && dot < name.length - 1) {
		const ext = name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
		if (ext.length > 0 && ext.length <= 6) return ext;
	}
	if (mime.startsWith("image/")) return "IMG";
	if (mime === "application/pdf") return "PDF";
	if (mime.startsWith("text/")) return "TXT";
	if (mime.startsWith("audio/")) return "AUD";
	if (mime.startsWith("video/")) return "VID";
	return "FILE";
}
