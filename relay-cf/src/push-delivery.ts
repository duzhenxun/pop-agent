/**
 * Cloudflare Workers 零依赖原生推送分发器（纯 WebCrypto `crypto.subtle`）：
 *   1. Expo Push API（零配置，开发/Expo Go/EAS 直接可用）；
 *   2. Apple APNs（ES256 `.p8` JWT，`time-sensitive` + `category: "approval"` 支持 iOS 锁屏直接交互）；
 *   3. Firebase FCM HTTP v1（Service Account RS256 JWT 换取 Google OAuth2 Access Token，高优先级唤醒 Android）。
 */
export type PushDeliverySecrets = {
	/** Apple APNs .p8 私钥（PEM 原文或去掉头尾的 base64） */
	APNS_KEY_P8?: string;
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	APNS_BUNDLE_ID?: string;
	/** `"sandbox"` 使用开发网关 `api.sandbox.push.apple.com`，默认生产 `api.push.apple.com` */
	APNS_ENV?: string;
	/** Firebase Service Account JSON 字符串（含 `project_id`、`client_email`、`private_key`） */
	FCM_SERVICE_ACCOUNT_JSON?: string;
};

export type PushNotificationInput = {
	platform: "expo" | "ios" | "android";
	pushToken: string;
	notification: {
		title: string;
		body: string;
		priority?: "default" | "high";
		sound?: "default" | null;
		categoryId?: string;
		data?: Record<string, unknown>;
	};
};

export type PushDeliveryResult = { ok: true } | { ok: false; status: number; error: string };

const EXPO_PUSH_API = "https://exp.host/--/api/v2/push/send";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlJson(obj: unknown): string {
	return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

function pemToDer(pem: string): ArrayBuffer {
	const cleaned = pem
		.replace(/-----BEGIN [A-Z ]+-----/g, "")
		.replace(/-----END [A-Z ]+-----/g, "")
		.replace(/\s+/g, "");
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes.buffer;
}

async function signApnsJwt(secrets: PushDeliverySecrets): Promise<string> {
	const keyDer = pemToDer(secrets.APNS_KEY_P8 ?? "");
	const cryptoKey = await crypto.subtle.importKey(
		"pkcs8",
		keyDer,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const header = base64UrlJson({ alg: "ES256", kid: secrets.APNS_KEY_ID });
	const payload = base64UrlJson({
		iss: secrets.APNS_TEAM_ID,
		iat: Math.floor(Date.now() / 1000),
	});
	const signingInput = `${header}.${payload}`;
	const sig = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		cryptoKey,
		new TextEncoder().encode(signingInput),
	);
	return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function deliverApns(input: PushNotificationInput, secrets: PushDeliverySecrets): Promise<PushDeliveryResult> {
	if (!secrets.APNS_KEY_P8 || !secrets.APNS_KEY_ID || !secrets.APNS_TEAM_ID || !secrets.APNS_BUNDLE_ID) {
		return {
			ok: false,
			status: 501,
			error: "未配置 Apple APNs 密钥（需设置 APNS_KEY_P8 / APNS_KEY_ID / APNS_TEAM_ID / APNS_BUNDLE_ID）",
		};
	}
	const jwt = await signApnsJwt(secrets);
	const host = secrets.APNS_ENV === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
	const isHigh = input.notification.priority === "high" || input.notification.categoryId === "approval";

	const apnsPayload: Record<string, unknown> = {
		aps: {
			alert: {
				title: input.notification.title,
				body: input.notification.body,
			},
			sound: input.notification.sound === null ? undefined : "default",
			...(input.notification.categoryId ? { category: input.notification.categoryId } : {}),
			"interruption-level": isHigh ? "time-sensitive" : "active",
		},
		...(input.notification.data ?? {}),
	};

	const res = await fetch(`${host}/3/device/${encodeURIComponent(input.pushToken)}`, {
		method: "POST",
		headers: {
			authorization: `bearer ${jwt}`,
			"apns-topic": secrets.APNS_BUNDLE_ID,
			"apns-push-type": "alert",
			"apns-priority": isHigh ? "10" : "5",
			"content-type": "application/json",
		},
		body: JSON.stringify(apnsPayload),
	});
	if (res.ok) return { ok: true };
	const text = await res.text().catch(() => "");
	const dead = res.status === 410 || (res.status === 400 && text.includes("BadDeviceToken"));
	return {
		ok: false,
		status: dead ? 410 : 502,
		error: `APNs 推送失败 HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`,
	};
}

async function fetchFcmAccessToken(sa: { client_email: string; private_key: string }): Promise<string> {
	const keyDer = pemToDer(sa.private_key);
	const cryptoKey = await crypto.subtle.importKey(
		"pkcs8",
		keyDer,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const now = Math.floor(Date.now() / 1000);
	const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
	const claim = base64UrlJson({
		iss: sa.client_email,
		scope: "https://www.googleapis.com/auth/firebase.messaging",
		aud: GOOGLE_TOKEN_URL,
		iat: now,
		exp: now + 3600,
	});
	const signingInput = `${header}.${claim}`;
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(signingInput));
	const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;

	const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
	});
	if (!tokenRes.ok) {
		throw new Error(`FCM OAuth 失败 HTTP ${tokenRes.status}`);
	}
	const body = (await tokenRes.json()) as { access_token?: string };
	if (!body.access_token) throw new Error("FCM OAuth 未返回 access_token");
	return body.access_token;
}

async function deliverFcm(input: PushNotificationInput, secrets: PushDeliverySecrets): Promise<PushDeliveryResult> {
	if (!secrets.FCM_SERVICE_ACCOUNT_JSON) {
		return {
			ok: false,
			status: 501,
			error: "未配置 Firebase FCM 凭证（需设置 FCM_SERVICE_ACCOUNT_JSON）",
		};
	}
	let sa: { project_id?: string; client_email?: string; private_key?: string };
	try {
		sa = JSON.parse(secrets.FCM_SERVICE_ACCOUNT_JSON) as typeof sa;
	} catch {
		return { ok: false, status: 500, error: "FCM_SERVICE_ACCOUNT_JSON 格式无效" };
	}
	if (!sa.project_id || !sa.client_email || !sa.private_key) {
		return { ok: false, status: 500, error: "FCM_SERVICE_ACCOUNT_JSON 缺少 project_id / client_email / private_key" };
	}
	const accessToken = await fetchFcmAccessToken({
		client_email: sa.client_email,
		private_key: sa.private_key,
	});
	const dataStrings: Record<string, string> = {};
	for (const [k, v] of Object.entries(input.notification.data ?? {})) {
		dataStrings[k] = typeof v === "string" ? v : JSON.stringify(v);
	}
	const isHigh = input.notification.priority === "high" || input.notification.categoryId === "approval";
	const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${accessToken}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			message: {
				token: input.pushToken,
				notification: {
					title: input.notification.title,
					body: input.notification.body,
				},
				data: dataStrings,
				android: {
					priority: isHigh ? "HIGH" : "NORMAL",
					notification: {
						channel_id: isHigh ? "pop_agent_approval" : "pop_agent_default",
					},
				},
			},
		}),
	});
	if (res.ok) return { ok: true };
	const text = await res.text().catch(() => "");
	const dead = res.status === 404 || text.includes("UNREGISTERED");
	return {
		ok: false,
		status: dead ? 410 : 502,
		error: `FCM 推送失败 HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`,
	};
}

export async function deliverPushNotification(
	input: PushNotificationInput,
	secrets: PushDeliverySecrets,
): Promise<PushDeliveryResult> {
	if (input.platform === "ios") return deliverApns(input, secrets);
	if (input.platform === "android") return deliverFcm(input, secrets);

	const expoRes = await fetch(EXPO_PUSH_API, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		body: JSON.stringify({
			to: input.pushToken,
			title: input.notification.title,
			body: input.notification.body,
			sound: input.notification.sound ?? "default",
			priority: input.notification.priority ?? "default",
			...(input.notification.categoryId ? { categoryId: input.notification.categoryId } : {}),
			...(input.notification.data ? { data: input.notification.data } : {}),
		}),
	});
	if (!expoRes.ok) {
		return { ok: false, status: 502, error: `Expo 推送失败 HTTP ${expoRes.status}` };
	}
	return { ok: true };
}
