/**
 * 本机公网 Relay 隧道配置与身份落盘：`<dataDir>/relay.json`（权限 0600）。
 *
 * 身份由本机首次生成并长期复用：
 *   - `hostId`    ：128-bit 随机路由标识（22 位 base64url），防公网枚举；
 *   - `hostSecret`：256-bit 随机密钥，向公网中继证明本机身份并用于推送转发鉴权。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_FILE_MODE = 0o600;

/** 官方默认公网中继地址：用户点击手机扫码配对时默认连向此处，也可在设置里替换为自建中继 */
export const DEFAULT_OFFICIAL_RELAY_URL = "https://relay.xs25.cn";

export type RelayConfig = {
	enabled: boolean;
	/** 公网中继根地址，如 `https://relay.example.com` */
	relayUrl: string | null;
	hostId: string;
	hostSecret: string;
};

export type NormalizedRelayUrl = {
	/** 规范化后的 HTTP(S) 根地址（无末尾斜杠），用于拼 `/h/<hostId>` 和 `/push/send` */
	httpBase: string;
	/** 出站建连的 WebSocket 地址（`ws://.../tunnel/connect` 或 `wss://.../tunnel/connect`） */
	wsConnectUrl: string;
	/** 公网中继域名（含非默认端口），用于覆写转发给本机的 Host 头 */
	publicHost: string;
	/** 公网协议（`https` 或 `http`） */
	proto: "https" | "http";
};

export function normalizeRelayUrl(raw: string): NormalizedRelayUrl | null {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	let proto: "https" | "http";
	let wsProto: "wss:" | "ws:";
	if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
		proto = "https";
		wsProto = "wss:";
	} else if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
		proto = "http";
		wsProto = "ws:";
	} else {
		return null;
	}
	const basePath = parsed.pathname.replace(/\/+$/, "").replace(/\/tunnel\/connect$/, "");
	const httpBase = `${proto}://${parsed.host}${basePath}`;
	const wsConnectUrl = `${wsProto}//${parsed.host}${basePath}/tunnel/connect`;
	return {
		httpBase,
		wsConnectUrl,
		publicHost: parsed.host,
		proto,
	};
}

function generateIdentity(): { hostId: string; hostSecret: string } {
	return {
		hostId: randomBytes(16).toString("base64url"),
		hostSecret: randomBytes(32).toString("hex"),
	};
}

export function saveRelayConfig(file: string, config: RelayConfig): void {
	try {
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: "utf8", mode: SECRET_FILE_MODE });
		if (process.platform !== "win32") chmodSync(tmp, SECRET_FILE_MODE);
		renameSync(tmp, file);
	} catch {
		// 落盘失败不阻断内存运行
	}
}

export function loadOrCreateRelayConfig(file?: string, envRelayUrl?: string): RelayConfig {
	let stored: Partial<RelayConfig> = {};
	if (file) {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				stored = raw as Partial<RelayConfig>;
			}
		} catch {
			// 首次启动文件不存在时走默认生成
		}
	}

	const identity = generateIdentity();
	const hostId =
		typeof stored.hostId === "string" && /^[A-Za-z0-9_-]{12,64}$/.test(stored.hostId)
			? stored.hostId
			: identity.hostId;
	const hostSecret =
		typeof stored.hostSecret === "string" && stored.hostSecret.length >= 24
			? stored.hostSecret
			: identity.hostSecret;

	const envNormalized = typeof envRelayUrl === "string" ? normalizeRelayUrl(envRelayUrl) : null;
	const storedNormalized = typeof stored.relayUrl === "string" ? normalizeRelayUrl(stored.relayUrl) : null;

	const relayUrl = envNormalized?.httpBase ?? storedNormalized?.httpBase ?? DEFAULT_OFFICIAL_RELAY_URL;
	const enabled = envNormalized !== null ? true : stored.enabled === true && relayUrl !== null;

	const config: RelayConfig = { enabled, relayUrl, hostId, hostSecret };
	if (file && (stored.hostId !== hostId || stored.hostSecret !== hostSecret)) {
		saveRelayConfig(file, config);
	}
	return config;
}
