/**
 * 扫码配对 URI 解析与一次性配对码换取长期设备 Bearer Token。
 */
import type { PairingPayload } from "../types";

/**
 * 解析桌面端生成的二维码或深度链接：`popagent://pair?v=1&url=https%3A%2F%2Frelay.xs25.cn%2Fh%2F...&code=...&host=...`
 */
export function parsePairingUri(raw: string): PairingPayload | null {
	const trimmed = raw.trim();
	if (!trimmed.toLowerCase().startsWith("popagent://pair")) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	const urlParam = parsed.searchParams.get("url")?.trim() ?? "";
	const code = parsed.searchParams.get("code")?.trim() ?? "";
	const host = parsed.searchParams.get("host")?.trim() || undefined;
	if (!urlParam || !code) return null;
	let serverUrl: URL;
	try {
		serverUrl = new URL(urlParam);
	} catch {
		return null;
	}
	if (serverUrl.protocol !== "http:" && serverUrl.protocol !== "https:") return null;
	const cleanUrl = serverUrl.origin + (serverUrl.pathname === "/" ? "" : serverUrl.pathname.replace(/\/+$/, ""));
	return { url: cleanUrl, code, ...(host ? { host } : {}) };
}

/** 若该主机经由公网 Relay（`/h/<hostId>`）接入，推导对应的中继推送网关 `/push/send` */
export function deriveRelayPushUrl(baseUrl: string): string | undefined {
	try {
		const parsed = new URL(baseUrl);
		if (/^\/h\/[A-Za-z0-9_-]{12,64}(\/|$)/.test(parsed.pathname)) {
			return `${parsed.origin}/push/send`;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export async function exchangePairingCode(input: {
	baseUrl: string;
	code: string;
	deviceName: string;
	platform: "ios" | "android";
}): Promise<
	| { ok: true; token: string; device: { id: string; name: string; platform?: string } }
	| { ok: false; error: string }
> {
	try {
		const response = await fetch(`${input.baseUrl}/api/auth/pair/exchange`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				code: input.code,
				deviceName: input.deviceName,
				platform: input.platform,
			}),
		});
		const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (!response.ok || body?.ok !== true || typeof body.token !== "string") {
			const err =
				typeof body?.error === "string" && body.error !== ""
					? body.error
					: `配对失败（HTTP ${response.status}）`;
			return { ok: false, error: err };
		}
		const dev = (body.device ?? {}) as { id?: string; name?: string; platform?: string };
		return {
			ok: true,
			token: body.token,
			device: {
				id: typeof dev.id === "string" ? dev.id : `dev_${Date.now()}`,
				name: typeof dev.name === "string" ? dev.name : input.deviceName,
				...(typeof dev.platform === "string" ? { platform: dev.platform } : {}),
			},
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? `网络异常：${error.message}` : "网络异常，请检查中继地址",
		};
	}
}

export async function registerMobilePushToken(input: {
	baseUrl: string;
	token: string;
	pushToken: string;
	platform: "expo" | "ios" | "android";
	deviceId: string;
	name: string;
}): Promise<boolean> {
	try {
		const relayUrl = deriveRelayPushUrl(input.baseUrl);
		const response = await fetch(`${input.baseUrl}/api/push/mobile/register`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${input.token}`,
			},
			body: JSON.stringify({
				pushToken: input.pushToken,
				platform: input.platform,
				deviceId: input.deviceId,
				name: input.name,
				...(relayUrl ? { relayUrl } : {}),
			}),
		});
		return response.ok;
	} catch {
		return false;
	}
}
