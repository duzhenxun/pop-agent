/**
 * 原生手机 App 推送通道（Expo Push / APNs / FCM 经 Relay 转发）：
 * 落盘在 `<dataDir>/mobile-push-devices.json`（权限 0600）。
 *
 * 与 Web Push（`push.ts`）互补：
 *   - Web Push 面向浏览器 / PWA（VAPID）；
 *   - Mobile Push 面向 React Native / iOS / Android 原生 App，支持高优先级审批强提醒
 *     （`categoryId: "approval"`, `priority: "high"`），让锁屏通知可直接展示审批摘要并直达审批页。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BRAND_NAME } from "../brand.js";
import { projectNameOf, type ApprovalPushInfo } from "./push.js";

const SECRET_FILE_MODE = 0o600;
const STORE_VERSION = 1;
const MAX_MOBILE_PUSH_DEVICES = 64;
const EXPO_PUSH_API = "https://exp.host/--/api/v2/push/send";
const PUSH_TIMEOUT_MS = 10_000;

export type MobilePushPlatform = "expo" | "ios" | "android";

export type StoredMobilePushDevice = {
	id: string;
	pushToken: string;
	platform: MobilePushPlatform;
	deviceId?: string;
	name?: string;
	enabled: boolean;
	/** 可选：Relay 中继的推送转发端点（用于托管 APNs/FCM 密钥） */
	relayUrl?: string;
	createdAt: number;
	updatedAt: number;
	lastSentAt?: number;
	lastStatus?: string;
};

export type MobilePushDeviceView = Omit<StoredMobilePushDevice, "pushToken"> & {
	pushTokenMasked: string;
};

export type MobilePushMessage = {
	title: string;
	body: string;
	priority?: "default" | "high";
	sound?: "default" | null;
	categoryId?: string;
	data?: Record<string, unknown>;
};

export type MobilePushDeliverResult = { ok: true } | { ok: false; status: string; dead?: boolean };

export type MobilePushDeliver = (
	device: StoredMobilePushDevice,
	message: MobilePushMessage,
) => Promise<MobilePushDeliverResult>;

export type MobilePushStore = {
	list(): MobilePushDeviceView[];
	count(): number;
	register(input: {
		pushToken: string;
		platform: MobilePushPlatform;
		deviceId?: string;
		name?: string;
		enabled?: boolean;
		relayUrl?: string;
	}): { ok: true; device: MobilePushDeviceView; total: number };
	unregister(input: { pushToken?: string; deviceId?: string; id?: string }): { ok: true; removed: number; total: number };
	removeByDeviceId(deviceId: string): number;
	send(message: MobilePushMessage, targetIds?: string[]): Promise<{ sent: number; failed: number }>;
	notifyTurnFinished(info: {
		conversationId: string;
		title: string;
		workspace?: string;
		failed?: boolean;
		interrupted?: boolean;
	}): void;
	notifyApprovalRequired(info: ApprovalPushInfo): void;
};

function sanitizeText(raw: string | undefined, max: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
	return clean === "" ? undefined : clean;
}

export function maskPushToken(token: string): string {
	const trimmed = token.trim();
	if (trimmed.length <= 10) return "***";
	const head = trimmed.slice(0, Math.min(12, Math.floor(trimmed.length / 3)));
	const tail = trimmed.slice(-4);
	return `${head}…${tail}`;
}

function toView(device: StoredMobilePushDevice): MobilePushDeviceView {
	const { pushToken, ...rest } = device;
	return { ...rest, pushTokenMasked: maskPushToken(pushToken) };
}

function normalizeRelayUrl(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.toString();
	} catch {
		return undefined;
	}
}

function readStoredDevices(file: string): StoredMobilePushDevice[] {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return [];
		const list = (raw as { devices?: unknown }).devices;
		if (!Array.isArray(list)) return [];
		const out: StoredMobilePushDevice[] = [];
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Partial<StoredMobilePushDevice>;
			if (
				typeof rec.id !== "string" ||
				rec.id === "" ||
				typeof rec.pushToken !== "string" ||
				rec.pushToken === "" ||
				(rec.platform !== "expo" && rec.platform !== "ios" && rec.platform !== "android") ||
				typeof rec.createdAt !== "number" ||
				typeof rec.updatedAt !== "number"
			) {
				continue;
			}
			out.push({
				id: rec.id,
				pushToken: rec.pushToken,
				platform: rec.platform,
				...(typeof rec.deviceId === "string" && rec.deviceId !== "" ? { deviceId: rec.deviceId } : {}),
				...(typeof rec.name === "string" && rec.name !== "" ? { name: rec.name } : {}),
				enabled: rec.enabled !== false,
				...(typeof rec.relayUrl === "string" && rec.relayUrl !== "" ? { relayUrl: rec.relayUrl } : {}),
				createdAt: rec.createdAt,
				updatedAt: rec.updatedAt,
				...(typeof rec.lastSentAt === "number" ? { lastSentAt: rec.lastSentAt } : {}),
				...(typeof rec.lastStatus === "string" ? { lastStatus: rec.lastStatus } : {}),
			});
		}
		return out;
	} catch {
		return [];
	}
}

async function defaultDeliver(
	device: StoredMobilePushDevice,
	message: MobilePushMessage,
	extraRelayHeaders?: () => Record<string, string>,
): Promise<MobilePushDeliverResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
	try {
		if (device.relayUrl) {
			const response = await fetch(device.relayUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(extraRelayHeaders?.() ?? {}),
				},
				body: JSON.stringify({
					platform: device.platform,
					pushToken: device.pushToken,
					deviceId: device.deviceId,
					notification: message,
				}),
				signal: controller.signal,
			});
			if (response.ok) return { ok: true };
			return {
				ok: false,
				status: `中继失败 ${response.status}`,
				dead: response.status === 404 || response.status === 410,
			};
		}
		if (device.platform === "expo") {
			const response = await fetch(EXPO_PUSH_API, {
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					to: device.pushToken,
					title: message.title,
					body: message.body,
					sound: message.sound ?? "default",
					priority: message.priority ?? "default",
					...(message.categoryId ? { categoryId: message.categoryId } : {}),
					...(message.data ? { data: message.data } : {}),
				}),
				signal: controller.signal,
			});
			if (!response.ok) return { ok: false, status: `Expo 失败 ${response.status}` };
			const body = (await response.json().catch(() => null)) as {
				data?: { status?: string; details?: { error?: string } };
			} | null;
			if (body?.data?.status === "error") {
				const errCode = body.data.details?.error ?? "unknown";
				return {
					ok: false,
					status: `Expo 错误 ${errCode}`,
					dead: errCode === "DeviceNotRegistered",
				};
			}
			return { ok: true };
		}
		return { ok: false, status: "未配置 relayUrl（原生 APNs/FCM 需经中继转发）" };
	} catch (error) {
		return { ok: false, status: error instanceof Error ? error.message.slice(0, 80) : "网络异常" };
	} finally {
		clearTimeout(timer);
	}
}

export function createMobilePushStore(options: {
	file?: string;
	now?: () => number;
	deliver?: MobilePushDeliver;
	relayHeaders?: () => Record<string, string>;
	log?: (message: string, meta?: Record<string, unknown>) => void;
} = {}): MobilePushStore {
	const clock = options.now ?? (() => Date.now());
	const deliver: MobilePushDeliver =
		options.deliver ?? ((device, message) => defaultDeliver(device, message, options.relayHeaders));
	let devices: StoredMobilePushDevice[] = options.file ? readStoredDevices(options.file) : [];

	function persist(): void {
		if (!options.file) return;
		try {
			mkdirSync(dirname(options.file), { recursive: true });
			const tmp = `${options.file}.tmp`;
			writeFileSync(tmp, JSON.stringify({ version: STORE_VERSION, devices }, null, 2), {
				encoding: "utf8",
				mode: SECRET_FILE_MODE,
			});
			if (process.platform !== "win32") chmodSync(tmp, SECRET_FILE_MODE);
			renameSync(tmp, options.file);
		} catch {
			// 落盘失败不阻断内存态
		}
	}

	async function send(message: MobilePushMessage, targetIds?: string[]): Promise<{ sent: number; failed: number }> {
		const targets = targetIds
			? devices.filter((item) => targetIds.includes(item.id))
			: devices.filter((item) => item.enabled !== false);
		if (targets.length === 0) return { sent: 0, failed: 0 };

		let sent = 0;
		let failed = 0;
		const deadIds = new Set<string>();
		const now = clock();

		for (const device of targets) {
			const res = await deliver(device, message);
			device.lastSentAt = now;
			if (res.ok) {
				sent += 1;
				device.lastStatus = "成功";
			} else {
				failed += 1;
				device.lastStatus = res.status;
				if (res.dead) deadIds.add(device.id);
				options.log?.("原生移动推送失败", {
					id: device.id,
					platform: device.platform,
					status: res.status,
				});
			}
		}

		if (deadIds.size > 0) {
			devices = devices.filter((item) => !deadIds.has(item.id));
		}
		persist();
		return { sent, failed };
	}

	return {
		list: () => [...devices].sort((a, b) => b.updatedAt - a.updatedAt).map(toView),
		count: () => devices.length,

		register(input) {
			const now = clock();
			const pushToken = input.pushToken.trim();
			const name = sanitizeText(input.name, 60);
			const deviceId = sanitizeText(input.deviceId, 64);
			const relayUrl = normalizeRelayUrl(input.relayUrl);
			const existing = devices.find((item) => item.pushToken === pushToken);
			if (existing) {
				existing.platform = input.platform;
				if (deviceId !== undefined) existing.deviceId = deviceId;
				if (name !== undefined) existing.name = name;
				if (typeof input.enabled === "boolean") existing.enabled = input.enabled;
				if (relayUrl !== undefined) existing.relayUrl = relayUrl;
				existing.updatedAt = now;
				persist();
				return { ok: true, device: toView(existing), total: devices.length };
			}
			const created: StoredMobilePushDevice = {
				id: `mpush_${randomBytes(6).toString("hex")}`,
				pushToken,
				platform: input.platform,
				...(deviceId ? { deviceId } : {}),
				...(name ? { name } : {}),
				enabled: input.enabled !== false,
				...(relayUrl ? { relayUrl } : {}),
				createdAt: now,
				updatedAt: now,
			};
			devices.push(created);
			if (devices.length > MAX_MOBILE_PUSH_DEVICES) {
				devices.sort((a, b) => b.updatedAt - a.updatedAt);
				devices.splice(MAX_MOBILE_PUSH_DEVICES);
			}
			persist();
			return { ok: true, device: toView(created), total: devices.length };
		},

		unregister(input) {
			const before = devices.length;
			devices = devices.filter((item) => {
				if (input.id && item.id === input.id) return false;
				if (input.pushToken && item.pushToken === input.pushToken.trim()) return false;
				if (input.deviceId && item.deviceId === input.deviceId) return false;
				return true;
			});
			const removed = before - devices.length;
			if (removed > 0) persist();
			return { ok: true, removed, total: devices.length };
		},

		removeByDeviceId(deviceId) {
			const before = devices.length;
			devices = devices.filter((item) => item.deviceId !== deviceId);
			const removed = before - devices.length;
			if (removed > 0) persist();
			return removed;
		},

		send,

		notifyTurnFinished(info) {
			const mark = info.failed === true ? "❌ " : info.interrupted === true ? "⏹ " : "";
			void send({
				title: projectNameOf(info.workspace, BRAND_NAME),
				body: `${mark}${info.title.trim() || "会话"}`,
				priority: "default",
				sound: "default",
				categoryId: "turn_finished",
				data: {
					kind: "turn_finished",
					conversationId: info.conversationId,
					failed: info.failed === true,
					interrupted: info.interrupted === true,
				},
			}).catch(() => undefined);
		},

		notifyApprovalRequired(info) {
			const summary = info.approval.argsSummary.replace(/\s+/g, " ").trim().slice(0, 120);
			const body = summary ? `${info.approval.toolName}：${summary}` : `等待确认：${info.approval.toolName}`;
			void send({
				title: `⚠️ 需要审批 · ${projectNameOf(info.workspace, BRAND_NAME)}`,
				body,
				priority: "high",
				sound: "default",
				categoryId: "approval",
				data: {
					kind: "approval",
					conversationId: info.conversationId,
					requestId: info.approval.requestId,
					toolName: info.approval.toolName,
					argsSummary: summary,
					...(info.approval.riskNote ? { riskNote: info.approval.riskNote } : {}),
					...(info.approval.scopeHint ? { scopeHint: info.approval.scopeHint } : {}),
				},
			}).catch(() => undefined);
		},
	};
}
