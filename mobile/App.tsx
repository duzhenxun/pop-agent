import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { PopAgentClient, type ConnectionState } from "./src/api/client";
import { exchangePairingCode, parsePairingUri } from "./src/api/pairing";
import { handleNotificationResponse, registerHostPushTokens } from "./src/notifications/push";
import { ChatScreen } from "./src/screens/ChatScreen";
import { PairingScreen } from "./src/screens/PairingScreen";
import { ProjectsScreen } from "./src/screens/ProjectsScreen";
import { SettingsScreen } from "./src/screens/SettingsScreen";
import {
	loadActiveHostId,
	loadPairedHosts,
	loadThemeMode,
	removePairedHost,
	saveActiveHostId,
	saveThemeMode,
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

/** 底部 tab。顺序就是使用频率：对话 → 项目 → 设置 */
const TABS: { key: AppTab; label: string }[] = [
	{ key: "chat", label: "对话" },
	{ key: "projects", label: "项目" },
	{ key: "settings", label: "设置" },
];

type AppTab = "chat" | "projects" | "settings";

export default function App() {
	const [ready, setReady] = useState(false);
	const [hosts, setHosts] = useState<PairedHost[]>([]);
	const [activeHostId, setActiveHostId] = useState<string | null>(null);
	const [showPairing, setShowPairing] = useState(false);
	/** 底部三个 tab：对话 / 项目 / 设置（2026-12-05 起不再有「原生 / 完整 H5」双模式） */
	const [tab, setTab] = useState<AppTab>("chat");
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

	// 1. 启动时从 Keychain / Keystore 恢复已配对主机与亮暗主题（默认清亮白 + 对话页）
	useEffect(() => {
		void (async () => {
			const [savedHosts, savedActive, savedTheme] = await Promise.all([
				loadPairedHosts(),
				loadActiveHostId(),
				loadThemeMode(),
			]);
			setHosts(savedHosts);
			setActiveHostId(savedActive ?? savedHosts[0]?.id ?? null);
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

	const handleToggleTheme = () => {
		const next: ThemeMode = themeMode === "light" ? "dark" : "light";
		setThemeMode(next);
		void saveThemeMode(next);
	};

	if (!ready) return null;

	const theme = getTheme(themeMode);

	return (
		<SafeAreaProvider>
			<SafeAreaView
				style={[styles.safe, { backgroundColor: !activeHost || showPairing ? "#0b1120" : theme.bg }]}
				edges={["top", "bottom"]}
			>
				<StatusBar style={!activeHost || showPairing ? "light" : theme.statusBar} />
				{!activeHost || showPairing || !clientRef.current ? (
					<PairingScreen
						hosts={hosts}
						onPaired={(h) => void handlePaired(h)}
						onSelectHost={(h) => void handleSelectHost(h)}
						onDeleteHost={(id) => void handleDeleteHost(id)}
						onCancel={activeHost ? () => setShowPairing(false) : undefined}
					/>
				) : (
					<View style={styles.shell}>
						{/*
						 * 三屏**同时挂载**、只切可见性（display:none）：对话页里有草稿、附件、
						 * 滚动位置和语音/画布弹层，切到「项目」看一眼再回来不能变成空白页。
						 * 卸载重挂会把这些状态全丢掉，而它们都不在服务端快照里。
						 */}
						<View style={styles.screenArea}>
							<View style={[styles.screen, tab !== "chat" && styles.screenHidden]}>
								<ChatScreen
									host={activeHost}
									client={clientRef.current}
									connection={connection}
									connectionDetail={connectionDetail}
									snapshot={snapshot}
									streamingExtra={streamingExtra}
									theme={theme}
									onOpenHosts={() => setShowPairing(true)}
									onToggleTheme={handleToggleTheme}
								/>
							</View>
							<View style={[styles.screen, tab !== "projects" && styles.screenHidden]}>
								<ProjectsScreen
									client={clientRef.current}
									snapshot={snapshot}
									theme={theme}
									onOpenChat={() => setTab("chat")}
								/>
							</View>
							<View style={[styles.screen, tab !== "settings" && styles.screenHidden]}>
								<SettingsScreen
									host={activeHost}
									client={clientRef.current}
									connection={connection}
									connectionDetail={connectionDetail}
									snapshot={snapshot}
									theme={theme}
									onOpenHosts={() => setShowPairing(true)}
									onToggleTheme={handleToggleTheme}
								/>
							</View>
						</View>
						<View style={[styles.tabbar, { backgroundColor: theme.bg, borderTopColor: theme.border }]}>
							{TABS.map((item) => {
								const active = tab === item.key;
								return (
									<Pressable
										key={item.key}
										style={styles.tabItem}
										onPress={() => setTab(item.key)}
										accessibilityRole="tab"
										accessibilityState={{ selected: active }}
									>
										<View style={[styles.tabIndicator, { backgroundColor: active ? theme.accent : "transparent" }]} />
										<Text
											style={[
												styles.tabLabel,
												{ color: active ? theme.accent : theme.textFaint },
												active && styles.tabLabelActive,
											]}
										>
											{item.label}
										</Text>
									</Pressable>
								);
							})}
						</View>
					</View>
				)}
			</SafeAreaView>
		</SafeAreaProvider>
	);
}

const styles = StyleSheet.create({
	safe: { flex: 1, backgroundColor: "#0b1120" },
	shell: { flex: 1 },
	/** 三屏共用的舞台：tab 条之外的那一整块，绝对定位的子屏都落在这里 */
	screenArea: { flex: 1 },
	screen: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
	screenHidden: { display: "none" },
	/**
	 * 底部 tab 条：与 web 手机壳的顶栏同一套规矩 —— 只隔一条 hairline 边、选中态用 accent 说话，
	 * 不做「一块色块托底」那种重样式（web 那边也没有）。
	 */
	tabbar: {
		flexDirection: "row",
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingBottom: 2,
	},
	tabItem: { flex: 1, alignItems: "center", justifyContent: "center", paddingTop: 6, paddingBottom: 4, gap: 3 },
	tabIndicator: { width: 22, height: 3, borderRadius: 2 },
	tabLabel: { fontSize: 12.5, letterSpacing: 0.2 },
	tabLabelActive: { fontWeight: "600" },
});
