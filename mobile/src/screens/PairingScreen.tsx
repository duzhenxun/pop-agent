import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import {
	ActivityIndicator,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { exchangePairingCode, parsePairingUri } from "../api/pairing";
import type { PairedHost } from "../types";

export function PairingScreen({
	hosts,
	onPaired,
	onSelectHost,
	onDeleteHost,
	onCancel,
}: {
	hosts: PairedHost[];
	onPaired: (host: PairedHost) => void;
	onSelectHost: (host: PairedHost) => void;
	onDeleteHost: (id: string) => void;
	onCancel?: () => void;
}) {
	const [permission, requestPermission] = useCameraPermissions();
	const [scanning, setScanning] = useState(false);
	const [manualInput, setManualInput] = useState("");
	const [deviceName, setDeviceName] = useState(Platform.OS === "ios" ? "我的 iPhone" : "我的安卓手机");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const handlePairingString = async (raw: string) => {
		if (busy) return;
		const parsed = parsePairingUri(raw);
		if (!parsed) {
			setError("无效的配对二维码或链接，请确认扫描的是电脑端「设置 → 远程」里的配对码");
			return;
		}
		setScanning(false);
		setBusy(true);
		setError("");
		const platform = Platform.OS === "ios" ? "ios" : "android";
		const res = await exchangePairingCode({
			baseUrl: parsed.url,
			code: parsed.code,
			deviceName: deviceName.trim() || (platform === "ios" ? "我的 iPhone" : "我的安卓手机"),
			platform,
		});
		setBusy(false);
		if (!res.ok) {
			setError(res.error);
			return;
		}
		void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
		const paired: PairedHost = {
			id: `host_${Date.now()}`,
			name: parsed.host || res.device.name || "我的电脑",
			baseUrl: parsed.url,
			token: res.token,
			deviceId: res.device.id,
			...(parsed.host ? { hostLabel: parsed.host } : {}),
			addedAt: Date.now(),
		};
		onPaired(paired);
	};

	const startScan = async () => {
		setError("");
		if (!permission?.granted) {
			const next = await requestPermission();
			if (!next.granted) {
				setError("未授予相机权限，可在下方直接粘贴电脑端复制的配对链接");
				return;
			}
		}
		setScanning(true);
	};

	if (scanning) {
		return (
			<View style={styles.scannerWrap}>
				<CameraView
					style={StyleSheet.absoluteFill}
					barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
					onBarcodeScanned={(event) => {
						if (event.data) void handlePairingString(event.data);
					}}
				/>
				<View style={styles.scannerOverlay}>
					<Text style={styles.scannerHint}>对准电脑「设置 → 远程」中的手机配对二维码</Text>
					<View style={styles.scannerFrame} />
					<Pressable style={styles.cancelScanBtn} onPress={() => setScanning(false)}>
						<Text style={styles.cancelScanText}>取消扫码</Text>
					</Pressable>
				</View>
			</View>
		);
	}

	return (
		<ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
			<View style={styles.headerRow}>
				<Text style={styles.title}>连接你的电脑</Text>
				{onCancel ? (
					<Pressable onPress={onCancel}>
						<Text style={styles.linkText}>返回</Text>
					</Pressable>
				) : null}
			</View>
			<Text style={styles.subtitle}>
				在电脑上打开 PopAgent → 设置 → 远程 → 点击「生成手机配对二维码」，扫码即可通过官方中继加密直连。
			</Text>

			<View style={styles.card}>
				<Text style={styles.label}>本机设备名（显示在电脑端设备列表里）</Text>
				<TextInput
					style={styles.input}
					value={deviceName}
					onChangeText={setDeviceName}
					placeholder="例如：我的 iPhone 16 Pro"
					placeholderTextColor="#64748b"
				/>

				<Pressable style={styles.primaryBtn} onPress={() => void startScan()} disabled={busy}>
					{busy ? (
						<ActivityIndicator color="#ffffff" />
					) : (
						<Text style={styles.primaryBtnText}>扫描电脑端配对二维码</Text>
					)}
				</Pressable>

				<Text style={[styles.label, { marginTop: 18 }]}>或手动粘贴配对链接（popagent://pair?...）</Text>
				<TextInput
					style={[styles.input, { minHeight: 68, textAlignVertical: "top" }]}
					value={manualInput}
					onChangeText={setManualInput}
					multiline
					autoCapitalize="none"
					autoCorrect={false}
					placeholder="popagent://pair?v=1&url=https%3A%2F%2Frelay.xs25.cn%2Fh%2F..."
					placeholderTextColor="#64748b"
				/>
				<Pressable
					style={[styles.secondaryBtn, (!manualInput.trim() || busy) && styles.disabledBtn]}
					onPress={() => void handlePairingString(manualInput)}
					disabled={!manualInput.trim() || busy}
				>
					<Text style={styles.secondaryBtnText}>使用配对链接连接</Text>
				</Pressable>

				{error !== "" ? <Text style={styles.errorText}>{error}</Text> : null}
			</View>

			{hosts.length > 0 ? (
				<View style={styles.card}>
					<Text style={styles.sectionTitle}>已配对电脑（{hosts.length}）</Text>
					{hosts.map((host) => (
						<View key={host.id} style={styles.hostRow}>
							<Pressable style={{ flex: 1 }} onPress={() => onSelectHost(host)}>
								<Text style={styles.hostName}>{host.name}</Text>
								<Text style={styles.hostUrl} numberOfLines={1}>
									{host.baseUrl}
								</Text>
							</Pressable>
							<Pressable style={styles.deleteBtn} onPress={() => onDeleteHost(host.id)}>
								<Text style={styles.deleteBtnText}>移除</Text>
							</Pressable>
						</View>
					))}
				</View>
			) : null}
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	container: { padding: 20, gap: 16, backgroundColor: "#0b1120", flexGrow: 1 },
	headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 8 },
	title: { fontSize: 24, fontWeight: "700", color: "#f8fafc" },
	subtitle: { fontSize: 14, lineHeight: 20, color: "#94a3b8" },
	linkText: { color: "#60a5fa", fontSize: 15, fontWeight: "600" },
	card: {
		backgroundColor: "#111827",
		borderRadius: 16,
		padding: 16,
		borderWidth: 1,
		borderColor: "#1f2937",
		gap: 10,
	},
	sectionTitle: { fontSize: 16, fontWeight: "600", color: "#e2e8f0", marginBottom: 4 },
	label: { fontSize: 13, color: "#94a3b8" },
	input: {
		backgroundColor: "#0f172a",
		borderWidth: 1,
		borderColor: "#334155",
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		color: "#f8fafc",
		fontSize: 15,
	},
	primaryBtn: {
		backgroundColor: "#3b82f6",
		borderRadius: 12,
		paddingVertical: 14,
		alignItems: "center",
		marginTop: 4,
	},
	primaryBtnText: { color: "#ffffff", fontSize: 16, fontWeight: "700" },
	secondaryBtn: {
		backgroundColor: "#1e293b",
		borderRadius: 10,
		paddingVertical: 12,
		alignItems: "center",
		borderWidth: 1,
		borderColor: "#334155",
	},
	secondaryBtnText: { color: "#e2e8f0", fontSize: 15, fontWeight: "600" },
	disabledBtn: { opacity: 0.45 },
	errorText: { color: "#f87171", fontSize: 13, lineHeight: 18, marginTop: 4 },
	hostRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingVertical: 10,
		borderTopWidth: 1,
		borderTopColor: "#1f2937",
	},
	hostName: { color: "#f8fafc", fontSize: 15, fontWeight: "600" },
	hostUrl: { color: "#64748b", fontSize: 12, marginTop: 2 },
	deleteBtn: {
		paddingHorizontal: 10,
		paddingVertical: 6,
		borderRadius: 8,
		backgroundColor: "#3f1d24",
	},
	deleteBtnText: { color: "#fda4af", fontSize: 12, fontWeight: "600" },
	scannerWrap: { flex: 1, backgroundColor: "#000000" },
	scannerOverlay: {
		flex: 1,
		justifyContent: "space-between",
		alignItems: "center",
		paddingVertical: 72,
		paddingHorizontal: 24,
	},
	scannerHint: {
		color: "#ffffff",
		fontSize: 15,
		textAlign: "center",
		backgroundColor: "rgba(0,0,0,0.6)",
		paddingHorizontal: 14,
		paddingVertical: 8,
		borderRadius: 10,
	},
	scannerFrame: {
		width: 240,
		height: 240,
		borderWidth: 2,
		borderColor: "#60a5fa",
		borderRadius: 20,
	},
	cancelScanBtn: {
		backgroundColor: "rgba(15,23,42,0.85)",
		paddingHorizontal: 24,
		paddingVertical: 12,
		borderRadius: 999,
		borderWidth: 1,
		borderColor: "#475569",
	},
	cancelScanText: { color: "#f8fafc", fontSize: 15, fontWeight: "600" },
});
