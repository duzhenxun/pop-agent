/**
 * 手机 App 设备 Bearer Token 与一次性扫码配对存储：`<dataDir>/device-tokens.json`（权限 0600）。
 *
 * 安全设计：
 *   1. **只存哈希，不存明文**：磁盘与内存中只保存 `sha256(token)`，明文 Token 只在扫码换取的
 *      那一瞬间返回给手机 App 一次，后续无法再次查看；
 *   2. **单端可踢下线**：每台手机有独立的 `id`，丢了手机可在桌面端单独吊销，不影响其他设备或主密码；
 *   3. **一次性短时配对码**：配对码仅存于内存（默认 2 分钟过期、用完即毁），只能由本机桌面端生成，
 *      手机 App 扫码后用它换取长期设备 Token。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_FILE_MODE = 0o600;
const STORE_VERSION = 1;
const DEVICE_TOKEN_PREFIX = "pop_dev_";
const DEFAULT_PAIR_TTL_MS = 2 * 60_000;
const MAX_PENDING_PAIRS = 10;
const MAX_DEVICES = 64;
const LAST_USED_FLUSH_INTERVAL_MS = 60_000;
const MAX_DEVICE_NAME_CHARS = 60;
const MAX_PLATFORM_CHARS = 24;

type StoredDeviceRecord = {
	id: string;
	name: string;
	platform?: string;
	tokenHash: string;
	createdAt: number;
	lastUsedAt: number;
	lastAddress?: string;
};

type StoredFileShape = {
	version: number;
	devices: StoredDeviceRecord[];
};

export type DeviceTokenView = {
	id: string;
	name: string;
	platform?: string;
	createdAt: number;
	lastUsedAt: number;
	lastAddress?: string;
};

type PendingPairRecord = {
	id: string;
	codeHash: string;
	createdAt: number;
	expiresAt: number;
};

export type PairingTicket = {
	id: string;
	code: string;
	createdAt: number;
	expiresAt: number;
	expiresInSeconds: number;
	/** 给手机 App 扫描的 `popagent://pair?...` 载荷 */
	payload: string;
	serverUrl?: string;
};

export type ExchangePairingResult =
	| { ok: true; token: string; device: DeviceTokenView }
	| { ok: false; error: string };

export type DeviceTokenStore = {
	list(): DeviceTokenView[];
	count(): number;
	/** 校验 Bearer Token；命中返回设备视图并更新最近活跃时间，未命中返回 null */
	verifyToken(rawToken: string, address?: string): DeviceTokenView | null;
	/** 生成一个一次性短时扫码配对码（仅存内存） */
	createPairingCode(options?: { ttlMs?: number; serverUrl?: string; hostLabel?: string }): PairingTicket;
	/** 手机 App 用一次性配对码换取长期设备 Token（成功即作废该配对码） */
	exchangePairingCode(input: {
		code: string;
		deviceName?: string;
		platform?: string;
		address?: string;
	}): ExchangePairingResult;
	/** 直接签发一个设备 Token（内部/单测使用） */
	issueDevice(input: { name?: string; platform?: string; address?: string }): {
		token: string;
		device: DeviceTokenView;
	};
	/** 吊销单个设备 */
	revoke(id: string): boolean;
	/** 吊销全部设备，返回被吊销的数量 */
	revokeAll(): number;
};

function sha256Hex(domain: string, value: string): string {
	return createHash("sha256").update(`${domain}:${value}`).digest("hex");
}

function hashDeviceToken(rawToken: string): string {
	return sha256Hex("pop-agent-device", rawToken);
}

function hashPairCode(rawCode: string): string {
	return sha256Hex("pop-agent-pair", rawCode);
}

function constantTimeHexEqual(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function sanitizeLabel(raw: string | undefined, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxChars);
	return cleaned === "" ? undefined : cleaned;
}

function toView(record: StoredDeviceRecord): DeviceTokenView {
	return {
		id: record.id,
		name: record.name,
		...(record.platform ? { platform: record.platform } : {}),
		createdAt: record.createdAt,
		lastUsedAt: record.lastUsedAt,
		...(record.lastAddress ? { lastAddress: record.lastAddress } : {}),
	};
}

export function buildPairingPayload(options: {
	code: string;
	serverUrl?: string;
	hostLabel?: string;
}): string {
	const params = new URLSearchParams();
	params.set("v", "1");
	if (options.serverUrl) params.set("url", options.serverUrl);
	params.set("code", options.code);
	if (options.hostLabel) params.set("host", options.hostLabel);
	return `popagent://pair?${params.toString()}`;
}

function readDevicesFile(file: string): StoredDeviceRecord[] {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (raw === null || typeof raw !== "object") return [];
		const list = (raw as Partial<StoredFileShape>).devices;
		if (!Array.isArray(list)) return [];
		const out: StoredDeviceRecord[] = [];
		for (const item of list) {
			if (item === null || typeof item !== "object") continue;
			const rec = item as Partial<StoredDeviceRecord>;
			if (
				typeof rec.id !== "string" ||
				rec.id === "" ||
				typeof rec.name !== "string" ||
				typeof rec.tokenHash !== "string" ||
				rec.tokenHash === "" ||
				typeof rec.createdAt !== "number" ||
				!Number.isFinite(rec.createdAt) ||
				typeof rec.lastUsedAt !== "number" ||
				!Number.isFinite(rec.lastUsedAt)
			) {
				continue;
			}
			out.push({
				id: rec.id,
				name: rec.name,
				...(typeof rec.platform === "string" && rec.platform !== "" ? { platform: rec.platform } : {}),
				tokenHash: rec.tokenHash,
				createdAt: rec.createdAt,
				lastUsedAt: rec.lastUsedAt,
				...(typeof rec.lastAddress === "string" && rec.lastAddress !== "" ? { lastAddress: rec.lastAddress } : {}),
			});
		}
		return out;
	} catch {
		return [];
	}
}

export function createDeviceTokenStore(options: {
	file?: string;
	now?: () => number;
	onRevoke?: (deviceId: string) => void;
} = {}): DeviceTokenStore {
	const clock = options.now ?? (() => Date.now());
	let devices: StoredDeviceRecord[] = options.file ? readDevicesFile(options.file) : [];
	const pendingPairs: PendingPairRecord[] = [];
	const lastFlushedAt = new Map<string, number>();

	function persist(): void {
		if (!options.file) return;
		try {
			mkdirSync(dirname(options.file), { recursive: true });
			const tmp = `${options.file}.tmp`;
			const shape: StoredFileShape = { version: STORE_VERSION, devices };
			writeFileSync(tmp, JSON.stringify(shape, null, 2), { encoding: "utf8", mode: SECRET_FILE_MODE });
			if (process.platform !== "win32") chmodSync(tmp, SECRET_FILE_MODE);
			renameSync(tmp, options.file);
		} catch {
			// 落盘失败不阻断内存态，确保当前会话仍可正常工作
		}
	}

	function prunePairs(now: number): void {
		for (let i = pendingPairs.length - 1; i >= 0; i -= 1) {
			if (pendingPairs[i].expiresAt <= now) pendingPairs.splice(i, 1);
		}
	}

	function issueDevice(input: { name?: string; platform?: string; address?: string }): {
		token: string;
		device: DeviceTokenView;
	} {
		const now = clock();
		const token = `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
		const id = `dev_${randomBytes(6).toString("hex")}`;
		const name = sanitizeLabel(input.name, MAX_DEVICE_NAME_CHARS) ?? "移动设备";
		const platform = sanitizeLabel(input.platform, MAX_PLATFORM_CHARS);
		const lastAddress = sanitizeLabel(input.address, 64);
		const record: StoredDeviceRecord = {
			id,
			name,
			...(platform ? { platform } : {}),
			tokenHash: hashDeviceToken(token),
			createdAt: now,
			lastUsedAt: now,
			...(lastAddress ? { lastAddress } : {}),
		};
		devices.push(record);
		// 超过设备上限时淘汰最久未活跃的一台，防止文件无限增长
		if (devices.length > MAX_DEVICES) {
			devices.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
			const dropped = devices.splice(MAX_DEVICES);
			for (const item of dropped) {
				lastFlushedAt.delete(item.id);
				options.onRevoke?.(item.id);
			}
		}
		lastFlushedAt.set(id, now);
		persist();
		return { token, device: toView(record) };
	}

	return {
		list: () =>
			[...devices]
				.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
				.map(toView),

		count: () => devices.length,

		verifyToken(rawToken, address) {
			const trimmed = rawToken.trim();
			if (trimmed === "" || !trimmed.startsWith(DEVICE_TOKEN_PREFIX)) return null;
			const candidateHash = hashDeviceToken(trimmed);
			let matched: StoredDeviceRecord | null = null;
			for (const record of devices) {
				if (constantTimeHexEqual(record.tokenHash, candidateHash) && matched === null) {
					matched = record;
				}
			}
			if (matched === null) return null;
			const now = clock();
			const cleanAddress = sanitizeLabel(address, 64);
			const addressChanged = cleanAddress !== undefined && cleanAddress !== matched.lastAddress;
			matched.lastUsedAt = now;
			if (cleanAddress !== undefined) matched.lastAddress = cleanAddress;
			const prevFlush = lastFlushedAt.get(matched.id) ?? 0;
			if (addressChanged || now - prevFlush >= LAST_USED_FLUSH_INTERVAL_MS) {
				lastFlushedAt.set(matched.id, now);
				persist();
			}
			return toView(matched);
		},

		createPairingCode(input = {}) {
			const now = clock();
			prunePairs(now);
			const ttlMs =
				typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs >= 10_000
					? Math.min(10 * 60_000, Math.round(input.ttlMs))
					: DEFAULT_PAIR_TTL_MS;
			const code = randomBytes(24).toString("base64url");
			const id = `pair_${randomBytes(4).toString("hex")}`;
			const expiresAt = now + ttlMs;
			pendingPairs.push({
				id,
				codeHash: hashPairCode(code),
				createdAt: now,
				expiresAt,
			});
			while (pendingPairs.length > MAX_PENDING_PAIRS) pendingPairs.shift();
			const serverUrl = sanitizeLabel(input.serverUrl, 240);
			const hostLabel = sanitizeLabel(input.hostLabel, 80);
			const payload = buildPairingPayload({
				code,
				...(serverUrl ? { serverUrl } : {}),
				...(hostLabel ? { hostLabel } : {}),
			});
			return {
				id,
				code,
				createdAt: now,
				expiresAt,
				expiresInSeconds: Math.ceil(ttlMs / 1000),
				payload,
				...(serverUrl ? { serverUrl } : {}),
			};
		},

		exchangePairingCode(input) {
			const now = clock();
			prunePairs(now);
			const rawCode = typeof input.code === "string" ? input.code.trim() : "";
			if (rawCode === "") return { ok: false, error: "配对码不能为空" };
			const candidateHash = hashPairCode(rawCode);
			let matchedIndex = -1;
			for (let i = 0; i < pendingPairs.length; i += 1) {
				if (constantTimeHexEqual(pendingPairs[i].codeHash, candidateHash) && matchedIndex < 0) {
					matchedIndex = i;
				}
			}
			if (matchedIndex < 0) {
				return { ok: false, error: "配对码无效或已过期，请在电脑端重新生成二维码" };
			}
			// 一次性消费：立即删除，避免被二次使用
			pendingPairs.splice(matchedIndex, 1);
			const issued = issueDevice({
				name: input.deviceName,
				platform: input.platform,
				address: input.address,
			});
			return { ok: true, token: issued.token, device: issued.device };
		},

		issueDevice,

		revoke(id) {
			const before = devices.length;
			devices = devices.filter((item) => item.id !== id);
			if (devices.length === before) return false;
			lastFlushedAt.delete(id);
			persist();
			options.onRevoke?.(id);
			return true;
		},

		revokeAll() {
			const removed = devices.map((item) => item.id);
			if (removed.length === 0) return 0;
			devices = [];
			lastFlushedAt.clear();
			persist();
			for (const id of removed) options.onRevoke?.(id);
			return removed.length;
		},
	};
}
