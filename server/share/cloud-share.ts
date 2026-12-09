/**
 * PopAgent 桌面端对接独立云分享服务（如 `https://s.xs25.cn`）的配置与 HTTP 客户端。
 *
 * 配置落盘 `<dataDir>/share-cloud.json`（权限 0600，保护用户付费 License Key）。
 * 明文 Key 永不回传给浏览器，前端只看得到脱敏前缀（如 `pop_share_k8M2...`）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ShareSnapshot } from "./share-store.js";

export const DEFAULT_CLOUD_SHARE_URL = "https://s.xs25.cn";
const CLOUD_TIMEOUT_MS = 20_000;

export type CloudShareConfig = {
	enabled: boolean;
	baseUrl: string;
	apiKey: string;
	email: string;
};

export type CloudShareConfigView = {
	enabled: boolean;
	baseUrl: string;
	email: string;
	hasApiKey: boolean;
	apiKeyPreview: string | null;
};

export type CloudAccountStatus = {
	licenseId: string;
	keyPrefix: string;
	email?: string;
	label: string;
	hostId?: string;
	plan: string;
	maxShares: number;
	activeShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
	createdAt: number;
};

export type CloudShareClientOptions = {
	/** 读取本机公网中继的 hostId，让激活 / 发布分享自动关联当前设备 */
	hostIdOf?: () => string | null | undefined;
	/** 设备显示名（如本机 hostname） */
	defaultLabel?: string;
};

export type CloudShareItem = {
	token: string;
	slug: string;
	sessionId: string;
	title: string;
	engine: string;
	engineLabel: string;
	messageCount: number;
	hasCanvas: boolean;
	sizeBytes: number;
	createdAt: number;
	updatedAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	path: string;
	url: string;
};

export type CloudShareClient = {
	getConfig(): CloudShareConfig;
	getView(): CloudShareConfigView;
	isReady(): boolean;
	updateConfig(patch: {
		enabled?: boolean;
		baseUrl?: string;
		apiKey?: string;
		email?: string;
		clearApiKey?: boolean;
	}): CloudShareConfigView;
	fetchAccount(opts?: {
		verify?: boolean;
		email?: string;
	}): Promise<
		| { ok: true; account: CloudAccountStatus; activated?: boolean }
		| { ok: false; status: number; code: string; message: string }
	>;
	publish(input: {
		sessionId: string;
		snapshot: ShareSnapshot;
		expiresInHours: number | null;
		replaceExisting?: boolean;
	}): Promise<
		| { ok: true; share: CloudShareItem; replaced: boolean; account?: CloudAccountStatus }
		| { ok: false; status: number; code: string; message: string }
	>;
	list(
		sessionId?: string,
	): Promise<
		| { ok: true; items: CloudShareItem[]; account?: CloudAccountStatus }
		| { ok: false; status: number; code: string; message: string }
	>;
	revoke(
		slug: string,
	): Promise<{ ok: true; account?: CloudAccountStatus } | { ok: false; status: number; code: string; message: string }>;
};

export function normalizeCloudBaseUrl(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return DEFAULT_CLOUD_SHARE_URL;
	const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	const parsed = new URL(withProto);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("云分享服务地址必须以 http:// 或 https:// 开头");
	}
	return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function previewKey(key: string): string | null {
	const t = key.trim();
	if (!t) return null;
	return t.length <= 12 ? `${t.slice(0, 4)}***` : `${t.slice(0, 14)}…${t.slice(-4)}`;
}

function formatCloudFetchError(error: unknown): string {
	if (error instanceof Error && error.name === "AbortError") {
		return "连接云分享服务超时";
	}
	const cause = (error as { cause?: { code?: string; hostname?: string; message?: string } } | null)?.cause;
	if (cause?.code === "ENOTFOUND") {
		const host = cause.hostname ? ` ${cause.hostname}` : "";
		return `域名${host} 暂无法解析（DNS ENOTFOUND），请稍后重试或检查网络 DNS`;
	}
	if (cause?.code === "ECONNREFUSED") {
		return "云分享服务拒绝连接（ECONNREFUSED）";
	}
	if (cause?.code === "ETIMEDOUT" || cause?.code === "UND_ERR_CONNECT_TIMEOUT") {
		return "连接云分享服务超时（ETIMEDOUT）";
	}
	const detail = cause?.message || (error instanceof Error ? error.message : String(error));
	const codeSuffix = cause?.code && !detail.includes(cause.code) ? ` (${cause.code})` : "";
	return `无法连接云分享服务：${detail}${codeSuffix}`;
}

export function createCloudShareClient(
	dataDir: string | null,
	log?: (message: string, ctx?: Record<string, unknown>) => void,
	options?: CloudShareClientOptions,
): CloudShareClient {
	const file = dataDir ? join(dataDir, "share-cloud.json") : null;
	const currentHostId = (): string => (options?.hostIdOf?.() ?? "").trim();
	const currentDevice = (): string => (options?.defaultLabel ?? "").trim();
	let config: CloudShareConfig = {
		enabled: false,
		baseUrl: DEFAULT_CLOUD_SHARE_URL,
		apiKey: "",
		email: "",
	};

	if (file && existsSync(file)) {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CloudShareConfig>;
			config = {
				enabled: parsed.enabled === true,
				baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? normalizeCloudBaseUrl(parsed.baseUrl) : DEFAULT_CLOUD_SHARE_URL,
				apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
				email: typeof parsed.email === "string" ? parsed.email.trim().toLowerCase() : "",
			};
		} catch (error) {
			log?.("读取 share-cloud.json 失败，使用默认配置", { error: String(error) });
		}
	}

	const save = (): void => {
		if (!file) return;
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, file);
		try {
			chmodSync(file, 0o600);
		} catch {
			// Windows 或特殊文件系统忽略 chmod
		}
	};

	const getView = (): CloudShareConfigView => ({
		enabled: config.enabled,
		baseUrl: config.baseUrl,
		email: config.email,
		hasApiKey: config.apiKey !== "",
		apiKeyPreview: previewKey(config.apiKey),
	});

	const isReady = (): boolean => config.enabled && config.apiKey !== "" && config.baseUrl !== "";

	async function callApi<T>(
		method: string,
		path: string,
		body?: unknown,
		extraHeaders?: Record<string, string>,
	): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; message: string }> {
		if (!config.apiKey) {
			return { ok: false, status: 401, code: "cloud.no_key", message: "尚未配置云分享 Key" };
		}
		const url = `${config.baseUrl.replace(/\/+$/, "")}${path}`;
		const hostId = currentHostId();
		const device = currentDevice();
		const email = (extraHeaders?.["x-pop-email"] ?? config.email ?? "").trim().toLowerCase();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);
		try {
			const res = await fetch(url, {
				method,
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					...(hostId ? { "x-pop-host-id": hostId } : {}),
					...(device ? { "x-pop-device": encodeURIComponent(device) } : {}),
					...(email ? { "x-pop-email": email } : {}),
					...(body !== undefined ? { "Content-Type": "application/json" } : {}),
					...extraHeaders,
				},
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: controller.signal,
			});
			const text = await res.text();
			let parsed: Record<string, unknown> | null = null;
			try {
				parsed = JSON.parse(text) as Record<string, unknown>;
			} catch {
				parsed = null;
			}
			if (!res.ok || !parsed || parsed.ok !== true) {
				const err = (parsed?.error ?? {}) as { code?: string; message?: string };
				return {
					ok: false,
					status: res.status || 502,
					code: err.code ?? "cloud.request_failed",
					message: err.message ?? `云分享服务返回错误（HTTP ${res.status}）`,
				};
			}
			return { ok: true, data: parsed as T };
		} catch (error) {
			return { ok: false, status: 502, code: "cloud.unreachable", message: formatCloudFetchError(error) };
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		getConfig: () => ({ ...config }),
		getView,
		isReady,

		updateConfig(patch) {
			const nextBase = patch.baseUrl !== undefined ? normalizeCloudBaseUrl(patch.baseUrl) : config.baseUrl;
			const nextKey = patch.clearApiKey
				? ""
				: patch.apiKey !== undefined && patch.apiKey.trim() !== ""
					? patch.apiKey.trim()
					: config.apiKey;
			const nextEmail = patch.clearApiKey
				? ""
				: patch.email !== undefined
					? patch.email.trim().toLowerCase()
					: config.email;
			const nextEnabled =
				patch.enabled !== undefined
					? patch.enabled && nextKey !== ""
					: nextKey !== ""
						? config.enabled || Boolean(patch.apiKey?.trim())
						: false;
			config = { enabled: nextEnabled, baseUrl: nextBase, apiKey: nextKey, email: nextEmail };
			save();
			return getView();
		},

		async fetchAccount(opts) {
			const qs = opts?.verify ? "?verify=1" : "";
			const emailOverride = opts?.email !== undefined ? opts.email.trim().toLowerCase() : undefined;
			const res = await callApi<{ ok: true; activated?: boolean; account: CloudAccountStatus }>(
				"GET",
				`/api/v1/account${qs}`,
				undefined,
				emailOverride !== undefined ? { "x-pop-email": emailOverride } : undefined,
			);
			if (!res.ok) return res;
			const boundEmail = (res.data.account.email ?? "").trim().toLowerCase();
			if (boundEmail && boundEmail !== config.email) {
				config = { ...config, email: boundEmail };
				save();
			}
			return { ok: true, account: res.data.account, activated: res.data.activated === true };
		},

		async publish({ sessionId, snapshot, expiresInHours, replaceExisting }) {
			const hostId = currentHostId();
			const res = await callApi<{
				ok: true;
				replaced?: boolean;
				share: CloudShareItem;
				account?: CloudAccountStatus;
			}>("POST", "/api/v1/shares", {
				sessionId,
				snapshot,
				expiresInHours,
				replaceExisting: replaceExisting === true,
				...(hostId ? { hostId } : {}),
			});
			if (!res.ok) return res;
			return {
				ok: true,
				share: res.data.share,
				replaced: res.data.replaced === true,
				...(res.data.account ? { account: res.data.account } : {}),
			};
		},

		async list(sessionId) {
			const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
			const res = await callApi<{ ok: true; items: CloudShareItem[]; account?: CloudAccountStatus }>(
				"GET",
				`/api/v1/shares${qs}`,
			);
			if (!res.ok) return res;
			return { ok: true, items: res.data.items ?? [], ...(res.data.account ? { account: res.data.account } : {}) };
		},

		async revoke(slug) {
			const res = await callApi<{ ok: true; account?: CloudAccountStatus }>(
				"DELETE",
				`/api/v1/shares/${encodeURIComponent(slug)}`,
			);
			if (!res.ok) return res;
			return { ok: true, ...(res.data.account ? { account: res.data.account } : {}) };
		},
	};
}
