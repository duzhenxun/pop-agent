import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Platform, StyleSheet } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { PopAgentClient, type ConnectionState } from "./src/api/client";
import { exchangePairingCode, parsePairingUri } from "./src/api/pairing";
import { handleNotificationResponse, registerHostPushTokens } from "./src/notifications/push";
import { ChatScreen } from "./src/screens/ChatScreen";
import { PairingScreen } from "./src/screens/PairingScreen";
import { WebWorkspaceScreen } from "./src/screens/WebWorkspaceScreen";
import {
	loadActiveHostId,
	loadPairedHosts,
	loadThemeMode,
	loadUiMode,
	removePairedHost,
	saveActiveHostId,
	saveThemeMode,
	saveUiMode,
	type UiMode,
	upsertPairedHost,
} from "./src/storage/hosts";
import { getTheme, type ThemeMode } from "./src/theme";
import type { PairedHost, Snapshot } from "./src/types";

Notifications.setNotificationHandler({
	handleNotification: async () => ({
		shouldPlaySound: true,
		shouldSetBadge: false,
		shouldShowBanner: true,
		shouldShowList: true,
	}),
});

export default function App() {
	const [ready, setReady] = useState(false);
	const [hosts, setHosts] = useState<PairedHost[]>([]);
	const [activeHostId, setActiveHostId] = useState<string | null>(null);
	const [showPairing, setShowPairing] = useState(false);
	const [uiMode, setUiMode] = useState<UiMode>("web");
	const [themeMode, setThemeMode] = useState<ThemeMode>("light");

	const [connection, setConnection] = useState<ConnectionState>("disconnected");
	const [connectionDetail, setConnectionDetail] = useState("");
	const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
	const [streamingExtra, setStreamingExtra] = useState("");
	const clientRef = useRef<PopAgentClient | null>(null);

	const activeHost = useMemo(
		() => hosts.find((item) => item.id === activeHostId) ?? hosts[0] ?? null,
		[hosts, activeHostId],
	);

	// 1. 启动时从 Keychain / Keystore 恢复已配对主机、界面模式与亮暗主题（默认清亮白 + 完整 H5）
	useEffect(() => {
		void (async () => {
			const [savedHosts, savedActive, savedMode, savedTheme] = await Promise.all([
				loadPairedHosts(),
				loadActiveHostId(),
				loadUiMode(),
				loadThemeMode(),
			]);
			setHosts(savedHosts);
			setActiveHostId(savedActive ?? savedHosts[0]?.id ?? null);
			setUiMode(savedMode);
			setThemeMode(savedTheme);
			setReady(true);
		})();
	}, []);

	// 2. 监听 `popagent://pair?...` 深度链接（系统相机直接扫二维码唤起 App）
	useEffect(() => {
		const handleUrl = async (url: string | null) => {
			if (!url) return;
			const parsed = parsePairingUri(url);
			if (!parsed) return;
			const platform = Platform.OS === "ios" ? "ios" : "android";
			const res = await exchangePairingCode({
				baseUrl: parsed.url,
				code: parsed.code,
				deviceName: platform === "ios" ? "我的 iPhone" : "我的安卓手机",
				platform,
			});
			if (!res.ok) {
				Alert.alert("配对失败", res.error);
				return;
			}
			const paired: PairedHost = {
				id: `host_${Date.now()}`,
				name: parsed.host || res.device.name || "我的电脑",
				baseUrl: parsed.url,
				token: res.token,
				deviceId: res.device.id,
				...(parsed.host ? { hostLabel: parsed.host } : {}),
				addedAt: Date.now(),
			};
			const next = await upsertPairedHost(paired);
			setHosts(next);
			setActiveHostId(paired.id);
			setShowPairing(false);
		};
		void Linking.getInitialURL().then((u) => void handleUrl(u));
		const sub = Linking.addEventListener("url", (event) => void handleUrl(event.url));
		return () => sub.remove();
	}, []);

	// 3. 建立当前主机的 WebSocket 实时连接 + 切回前台自动重连对账
	useEffect(() => {
		if (!activeHost) {
			clientRef.current?.disconnect();
			clientRef.current = null;
			setSnapshot(null);
			setConnection("disconnected");
			return;
		}
		setSnapshot(null);
		setStreamingExtra("");
		const client = new PopAgentClient(activeHost, {
			onConnection: (state, detail) => {
				setConnection(state);
				setConnectionDetail(detail ?? "");
			},
			onSnapshot: (next) => {
				setSnapshot(next);
				setStreamingExtra("");
			},
			onDelta: (delta) => {
				setStreamingExtra((prev) => prev + delta);
			},
			onRevoked: () => {
				Alert.alert("设备已被移除", "电脑端已将此设备踢下线，请重新扫码配对。", [
					{
						text: "重新配对",
						onPress: () => {
							void removePairedHost(activeHost.id).then((next) => {
								setHosts(next);
								setActiveHostId(next[0]?.id ?? null);
								setShowPairing(true);
							});
						},
					},
				]);
			},
		});
		clientRef.current = client;
		client.connect();
		void registerHostPushTokens(activeHost);

		const appSub = AppState.addEventListener("change", (nextState) => {
			if (nextState === "active") client.resync();
		});
		const notifSub = Notifications.addNotificationResponseReceivedListener((response) => {
			void handleNotificationResponse(client, response);
		});

		return () => {
			appSub.remove();
			notifSub.remove();
			client.disconnect();
			if (clientRef.current === client) clientRef.current = null;
		};
	}, [activeHost]);

	const handlePaired = async (host: PairedHost) => {
		const next = await upsertPairedHost(host);
		setHosts(next);
		setActiveHostId(host.id);
		setShowPairing(false);
	};

	const handleSelectHost = async (host: PairedHost) => {
		await saveActiveHostId(host.id);
		setActiveHostId(host.id);
		setShowPairing(false);
	};

	const handleDeleteHost = async (id: string) => {
		const next = await removePairedHost(id);
		setHosts(next);
		if (activeHostId === id) setActiveHostId(next[0]?.id ?? null);
	};

	const handleChangeUiMode = (mode: UiMode) => {
		setUiMode(mode);
		void saveUiMode(mode);
	};

	const handleToggleTheme = () => {
		const next: ThemeMode = themeMode === "light" ? "dark" : "light";
		setThemeMode(next);
		void saveThemeMode(next);
	};

	if (!ready) return null;

	const theme = getTheme(themeMode);

	return (
		<SafeAreaProvider>
			<SafeAreaView style={[styles.safe, { backgroundColor: !activeHost || showPairing ? "#0b1120" : theme.bg }]} edges={["top", "bottom"]}>
				<StatusBar style={!activeHost || showPairing ? "light" : theme.statusBar} />
				{!activeHost || showPairing || !clientRef.current ? (
					<PairingScreen
						hosts={hosts}
						onPaired={(h) => void handlePaired(h)}
						onSelectHost={(h) => void handleSelectHost(h)}
						onDeleteHost={(id) => void handleDeleteHost(id)}
						onCancel={activeHost ? () => setShowPairing(false) : undefined}
					/>
				) : uiMode === "web" ? (
					<WebWorkspaceScreen
						host={activeHost}
						client={clientRef.current}
						connection={connection}
						connectionDetail={connectionDetail}
						snapshot={snapshot}
						theme={theme}
						onOpenHosts={() => setShowPairing(true)}
						onSwitchToNative={() => handleChangeUiMode("native")}
					/>
				) : (
					<ChatScreen
						host={activeHost}
						client={clientRef.current}
						connection={connection}
						connectionDetail={connectionDetail}
						snapshot={snapshot}
						streamingExtra={streamingExtra}
						theme={theme}
						onOpenHosts={() => setShowPairing(true)}
						onSwitchToFullWeb={() => handleChangeUiMode("web")}
						onToggleTheme={handleToggleTheme}
					/>
				)}
			</SafeAreaView>
		</SafeAreaProvider>
	);
}

const styles = StyleSheet.create({
	safe: { flex: 1, backgroundColor: "#0b1120" },
});
