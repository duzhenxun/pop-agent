/** 分享管理前端接口与公共工具（与 server/share/share-routes.ts 对应） */

export type ShareScope = "cloud" | "local";

export type ShareItem = {
	token: string;
	scope?: ShareScope;
	conversationId: string;
	title: string;
	sessionTitle?: string;
	engine: string;
	engineLabel: string;
	workspace?: string;
	workspaceName?: string;
	sessionExists?: boolean;
	createdAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	messageCount: number;
	hasCanvas: boolean;
	path: string;
	url: string;
};

export type CloudAccount = {
	licenseId: string;
	keyPrefix: string;
	email?: string;
	label: string;
	plan: string;
	maxShares: number;
	activeShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
};

export type CloudInfo = {
	enabled: boolean;
	baseUrl: string;
	email?: string;
	hasApiKey: boolean;
	apiKeyPreview: string | null;
	account: CloudAccount | null;
	error: string | null;
};

export type ShareListResponse = {
	ok: true;
	items: ShareItem[];
	publicBaseUrl: string | null;
	isPublicRelay: boolean;
	isLan: boolean;
	cloud: CloudInfo;
};

export function shareItemKey(item: Pick<ShareItem, "token" | "scope">): string {
	return `${item.scope ?? "local"}:${item.token}`;
}

export function fullShareUrl(item: Pick<ShareItem, "path" | "url">): string {
	if (/^https?:\/\//i.test(item.url)) return item.url;
	const hostPrefix = /^(\/h\/[A-Za-z0-9_-]{12,64})(?:\/|$)/.exec(window.location.pathname)?.[1] ?? "";
	return `${window.location.origin}${hostPrefix}${item.path}`;
}

export function hostOfShareUrl(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

export function formatShareDateTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShareShortTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShareDate(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function requestShareJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, init);
	const text = await res.text();
	let body: (T & { ok?: boolean; error?: { message?: string } }) | null = null;
	try {
		body = JSON.parse(text) as T & { ok?: boolean; error?: { message?: string } };
	} catch {
		const looksLikeHtml = text.trimStart().startsWith("<");
		throw new Error(
			looksLikeHtml
				? `服务端还没有最新分享接口（HTTP ${res.status}），请重启服务后再试`
				: `服务端返回了非 JSON 响应（HTTP ${res.status}）`,
		);
	}
	if (!res.ok || body?.ok === false) {
		throw new Error(body?.error?.message ?? `请求失败（HTTP ${res.status}）`);
	}
	return body;
}

export function fetchSharesList(conversationId?: string): Promise<ShareListResponse> {
	const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
	return requestShareJson<ShareListResponse>(`/api/shares${qs}`);
}

export function revokeShareItem(
	token: string,
	scope: ShareScope,
): Promise<{ ok: true; revoked: boolean; account?: CloudAccount | null }> {
	return requestShareJson(`/api/shares/${encodeURIComponent(token)}?scope=${scope}`, {
		method: "DELETE",
	});
}

export function cleanupExpiredLocalShares(): Promise<{ ok: true; removed: number }> {
	return requestShareJson("/api/shares/cleanup-expired", {
		method: "POST",
	});
}

export function saveCloudShareConfig(payload: {
	baseUrl?: string;
	email?: string;
	apiKey?: string;
	enabled: boolean;
	clearApiKey?: boolean;
}): Promise<{
	ok: true;
	config: Omit<CloudInfo, "account" | "error">;
	account: CloudAccount | null;
	accountError: string | null;
	accountErrorCode?: string | null;
	activated?: boolean;
}> {
	return requestShareJson("/api/shares/cloud-config", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
}
