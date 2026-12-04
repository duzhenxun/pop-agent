/**
 * 原生推送初始化与锁屏交互式审批通知处理：
 *   1. 配置 Android 高优审批通知渠道（`pop_agent_approval`）与默认渠道；
 *   2. 注册 `"approval"` 通知交互分类，让用户在 iOS/Android 锁屏下拉通知直接点「允许本次」或「拒绝」；
 *   3. 自动向电脑端 `/api/push/mobile/register` 注册原生 APNs/FCM 令牌与 Expo Push 令牌。
 */
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import type { PopAgentClient } from "../api/client";
import { registerMobilePushToken } from "../api/pairing";
import type { PairedHost } from "../types";

export const APPROVAL_CATEGORY_ID = "approval";
export const ACTION_ALLOW_ONCE = "ALLOW_ONCE";
export const ACTION_DENY = "DENY";

let categoriesInitialized = false;

export async function initializeNotificationChannels(): Promise<void> {
	if (categoriesInitialized) return;
	categoriesInitialized = true;

	try {
		await Notifications.setNotificationCategoryAsync(APPROVAL_CATEGORY_ID, [
			{
				identifier: ACTION_ALLOW_ONCE,
				buttonTitle: "允许本次",
				options: { opensAppToForeground: false },
			},
			{
				identifier: ACTION_DENY,
				buttonTitle: "拒绝",
				options: { isDestructive: true, opensAppToForeground: false },
			},
		]);

		if (Platform.OS === "android") {
			await Notifications.setNotificationChannelAsync("pop_agent_approval", {
				name: "审批强提醒",
				importance: Notifications.AndroidImportance.MAX,
				vibrationPattern: [0, 250, 150, 250],
				sound: "default",
			});
			await Notifications.setNotificationChannelAsync("pop_agent_default", {
				name: "回合完成提醒",
				importance: Notifications.AndroidImportance.DEFAULT,
				sound: "default",
			});
		}
	} catch {
		// 模拟器或受限环境静默忽略
	}
}

export async function registerHostPushTokens(host: PairedHost): Promise<void> {
	await initializeNotificationChannels();
	try {
		const { status: existing } = await Notifications.getPermissionsAsync();
		const finalStatus = existing === "granted" ? existing : (await Notifications.requestPermissionsAsync()).status;
		if (finalStatus !== "granted") return;

		const deviceName = Platform.OS === "ios" ? "iPhone" : "Android";

		// 1. 注册原生设备推送令牌（iOS APNs / Android FCM），走官方 Relay 托管密钥直发
		try {
			const nativeToken = await Notifications.getDevicePushTokenAsync();
			if (typeof nativeToken.data === "string" && nativeToken.data.trim() !== "") {
				await registerMobilePushToken({
					baseUrl: host.baseUrl,
					token: host.token,
					pushToken: nativeToken.data,
					platform: Platform.OS === "ios" ? "ios" : "android",
					deviceId: host.deviceId,
					name: deviceName,
				});
			}
		} catch {
			// 模拟器或无签名证书时跳过原生令牌
		}

		// 2. 同时尝试注册 Expo Push 令牌（Expo Go / EAS 开发构建零配置可用）
		try {
			const expoToken = await Notifications.getExpoPushTokenAsync();
			if (expoToken.data) {
				await registerMobilePushToken({
					baseUrl: host.baseUrl,
					token: host.token,
					pushToken: expoToken.data,
					platform: "expo",
					deviceId: host.deviceId,
					name: `${deviceName} (Expo)`,
				});
			}
		} catch {
			// 未配置 EAS projectId 时静默跳过
		}
	} catch {
		// 推送注册失败不阻塞主会话
	}
}

/** 处理通知点击或锁屏快捷审批按钮（允许本次 / 拒绝） */
export async function handleNotificationResponse(
	client: PopAgentClient,
	response: Notifications.NotificationResponse,
): Promise<void> {
	const data = response.notification.request.content.data as
		| { kind?: string; conversationId?: string; requestId?: string }
		| undefined;
	if (!data) return;

	if (data.kind === "approval" && typeof data.requestId === "string" && data.requestId !== "") {
		if (response.actionIdentifier === ACTION_ALLOW_ONCE) {
			await client.approve(data.requestId, "once");
			return;
		}
		if (response.actionIdentifier === ACTION_DENY) {
			await client.approve(data.requestId, "deny");
			return;
		}
	}

	if (typeof data.conversationId === "string" && data.conversationId !== "") {
		await client.switchConversation(data.conversationId);
	}
}
