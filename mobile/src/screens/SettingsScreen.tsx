import * as Haptics from "expo-haptics";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ConnectionState, PopAgentClient } from "../api/client";
import { EngineLogo } from "../components/EngineLogo";
import { selectVisibleEngines } from "../engine-order";
import { LIGHT_THEME, type AppTheme } from "../theme";
import type { PairedHost, Snapshot } from "../types";
import { ModelPickerModal, ThinkingPickerModal } from "./ChatScreen";

/**
 * 「设置」tab（2026-12-05）。
 *
 * 定位：手机端**日常真正会改的几样东西**，不是 web 设置页的完整翻版。
 * web 那 11 个分组（技能 / 定时任务 / MCP / 子代理 / 推送 / 语音 / 插件 / 电脑控制 / 提 Bug）
 * 都是「坐在电脑前才配」的东西，搬到手机上只是把 30×30 的图标排挤成一列文字。
 * 所以这里只留：连的是哪台电脑、什么主题、用哪个 Agent / 模型 / 思考档、审批要不要问我。
 *
 * 三块核心里的「设置」就指这个（用户 2026-12-05：「对话，项目，设置 这些核心需求」）。
 *
 * 复用而不是重写：模型与思考档用的就是对话页那两个弹层
 * （`ModelPickerModal` / `ThinkingPickerModal`），改一处两边同时生效。
 */
export function SettingsScreen({
	host,
	client,
	connection,
	connectionDetail,
	snapshot,
	theme = LIGHT_THEME,
	onOpenHosts,
	onToggleTheme,
}: {
	host: PairedHost;
	client: PopAgentClient;
	connection: ConnectionState;
	connectionDetail: string;
	snapshot: Snapshot | null;
	theme?: AppTheme;
	/** 打开主机管理（配对 / 切换 / 踢除设备） */
	onOpenHosts: () => void;
	onToggleTheme?: () => void;
}) {
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const [thinkingPickerOpen, setThinkingPickerOpen] = useState(false);
	const [enginesOpen, setEnginesOpen] = useState(false);
	const [pendingEngine, setPendingEngine] = useState<string | null>(null);
	const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const engines = useMemo(() => {
		const current = pendingEngine ?? snapshot?.engine ?? "";
		// 与 SessionsModal 同一条规则：按设置里的顺序与白名单过滤，但当前引擎永远留着
		return selectVisibleEngines(snapshot?.engines, {
			enabledEngines: snapshot?.settings?.enabledEngines,
			engineOrder: snapshot?.settings?.engineOrder,
			alwaysInclude: [current],
		});
	}, [
		snapshot?.engines,
		snapshot?.settings?.enabledEngines,
		snapshot?.settings?.engineOrder,
		snapshot?.engine,
		pendingEngine,
	]);

	const models = snapshot?.models ?? [];
	const thinkingLevels = snapshot?.thinkingLevels ?? [];
	const currentModel = snapshot?.model ?? "";
	const serverEngine = snapshot?.engine ?? "";
	const currentEngine = pendingEngine ?? serverEngine;

	useEffect(() => {
		if (pendingEngine && serverEngine === pendingEngine) {
			setPendingEngine(null);
			if (pendingTimerRef.current) {
				clearTimeout(pendingTimerRef.current);
				pendingTimerRef.current = null;
			}
		}
	}, [serverEngine, pendingEngine]);

	useEffect(() => {
		return () => {
			if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
		};
	}, []);
	const currentEngineLabel = engines.find((item) => item.name === currentEngine)?.label || currentEngine || "—";
	const currentModelLabel = models.find((item) => item.id === currentModel)?.label || currentModel || "—";
	const thinkingLevel = snapshot?.thinkingLevel ?? null;
	const approvalMode = snapshot?.approvalMode ?? "ask";

	const statusText = connection === "connected" ? "已连接" : connectionDetail || connection || "未连接";
	const statusColor = connection === "connected" ? theme.green : theme.red;

	const rowStyle = [styles.row, { backgroundColor: theme.bg, borderBottomColor: theme.border }];

	return (
		<>
			<ScrollView style={[styles.root, { backgroundColor: theme.bgElev }]} contentContainerStyle={styles.content}>
				{/* 1. 连接 */}
				<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>连接</Text>
				<View style={[styles.group, { borderColor: theme.border }]}>
					<Pressable style={rowStyle} onPress={onOpenHosts}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>当前电脑</Text>
						<View style={styles.rowValueWrap}>
							<Text style={[styles.rowValue, { color: theme.textDim }]} numberOfLines={1}>
								{host.name}
							</Text>
							<Text style={[styles.chevron, { color: theme.textFaint }]}>›</Text>
						</View>
					</Pressable>
					<View style={rowStyle}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>连接状态</Text>
						<Text style={[styles.rowValue, { color: statusColor }]} numberOfLines={1}>
							{statusText}
						</Text>
					</View>
					<View style={[styles.row, styles.rowLast]}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>服务地址</Text>
						<Text style={[styles.rowValue, styles.mono, { color: theme.textFaint }]} numberOfLines={1}>
							{host.baseUrl}
						</Text>
					</View>
				</View>
				<Text style={[styles.hint, { color: theme.textWhisper }]}>
					换电脑 / 重新扫码配对 / 移除设备，都在「当前电脑」里。
				</Text>

				{/* 2. 外观 */}
				<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>外观</Text>
				<View style={[styles.group, { borderColor: theme.border }]}>
					<Pressable style={[styles.row, styles.rowLast]} onPress={onToggleTheme} disabled={!onToggleTheme}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>主题</Text>
						<Text style={[styles.rowValue, { color: theme.textDim }]}>{theme.mode === "light" ? "浅色" : "深色"}</Text>
					</Pressable>
				</View>
				<Text style={[styles.hint, { color: theme.textWhisper }]}>与 web 版同一套色板（清亮白 / 东京夜）。</Text>

				{/* 3. 对话 */}
				<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>对话</Text>
				<View style={[styles.group, { borderColor: theme.border }]}>
					<Pressable style={rowStyle} onPress={() => setEnginesOpen((open) => !open)} disabled={engines.length === 0}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>Agent 引擎</Text>
						<View style={styles.rowValueWrap}>
							{pendingEngine ? (
								<ActivityIndicator size="small" color={theme.accent} style={{ transform: [{ scale: 0.72 }] }} />
							) : currentEngine ? (
								<EngineLogo engine={currentEngine} size={18} />
							) : null}
							<Text style={[styles.rowValue, { color: theme.textDim }]} numberOfLines={1}>
								{currentEngineLabel}
							</Text>
							<Text style={[styles.chevron, { color: theme.textFaint }]}>{enginesOpen ? "▴" : "›"}</Text>
						</View>
					</Pressable>
					{enginesOpen
						? engines.map((engine) => {
								const selected = engine.name === currentEngine;
								return (
									<Pressable
										key={engine.name}
										style={[
											styles.subRow,
											{ backgroundColor: selected ? theme.accentSoft : theme.bg, borderBottomColor: theme.border },
										]}
										onPress={() => {
											setEnginesOpen(false);
											if (engine.name === serverEngine) return;
											void Haptics.selectionAsync();
											setPendingEngine(engine.name);
											if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
											pendingTimerRef.current = setTimeout(() => setPendingEngine(null), 6000);
											void client.setEngine(engine.name);
										}}
									>
										<EngineLogo engine={engine.name} size={22} />
										<View style={styles.subRowText}>
											<Text
												style={[
													styles.subRowLabel,
													{
														color: selected ? theme.accent : theme.text,
														fontWeight: selected ? "600" : "400",
													},
												]}
												numberOfLines={1}
											>
												{engine.label || engine.name}
											</Text>
											{engine.description ? (
												<Text style={[styles.subRowDesc, { color: theme.textFaint }]} numberOfLines={2}>
													{engine.description}
												</Text>
											) : null}
										</View>
										{selected ? <Text style={[styles.check, { color: theme.accent }]}>✓</Text> : null}
									</Pressable>
								);
							})
						: null}
					<Pressable style={rowStyle} onPress={() => setModelPickerOpen(true)} disabled={models.length === 0}>
						<Text style={[styles.rowLabel, { color: theme.text }]}>模型</Text>
						<View style={styles.rowValueWrap}>
							<Text style={[styles.rowValue, { color: theme.textDim }]} numberOfLines={1}>
								{currentModelLabel}
							</Text>
							<Text style={[styles.chevron, { color: theme.textFaint }]}>›</Text>
						</View>
					</Pressable>
					{thinkingLevels.length > 0 ? (
						<Pressable style={rowStyle} onPress={() => setThinkingPickerOpen(true)}>
							<Text style={[styles.rowLabel, { color: theme.text }]}>思考强度</Text>
							<View style={styles.rowValueWrap}>
								<Text style={[styles.rowValue, { color: theme.textDim }]}>{thinkingLevel || "默认"}</Text>
								<Text style={[styles.chevron, { color: theme.textFaint }]}>›</Text>
							</View>
						</Pressable>
					) : null}
					<Pressable
						style={[styles.row, styles.rowLast]}
						onPress={() => void client.setApprovalMode(approvalMode === "allow" ? "ask" : "allow", undefined)}
					>
						<View style={styles.rowTextCol}>
							<Text style={[styles.rowLabel, { color: theme.text }]}>审批</Text>
							<Text style={[styles.rowDesc, { color: theme.textFaint }]}>
								{approvalMode === "ask" ? "执行敏感操作前问我一下" : "全部自动允许，不再打断"}
							</Text>
						</View>
						<Text style={[styles.rowValue, { color: approvalMode === "ask" ? theme.textDim : theme.amber }]}>
							{approvalMode === "ask" ? "每次询问" : "自动允许"}
						</Text>
					</Pressable>
				</View>
				<Text style={[styles.hint, { color: theme.textWhisper }]}>
					模型与思考强度只影响之后的回合；换 Agent 会开一个属于那个引擎的会话。
				</Text>
			</ScrollView>

			<ModelPickerModal
				visible={modelPickerOpen}
				models={models}
				currentModelId={snapshot?.model}
				theme={theme}
				onSelect={(modelId) => void client.setModel(modelId, undefined)}
				onClose={() => setModelPickerOpen(false)}
			/>
			<ThinkingPickerModal
				visible={thinkingPickerOpen}
				levels={thinkingLevels}
				currentLevel={thinkingLevel}
				theme={theme}
				onSelect={(level) => void client.setThinkingLevel(level)}
				onClose={() => setThinkingPickerOpen(false)}
			/>
		</>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1 },
	content: { paddingTop: 14, paddingBottom: 28 },
	sectionLabel: {
		fontSize: 12,
		fontWeight: "600",
		letterSpacing: 0.3,
		marginTop: 16,
		marginBottom: 6,
		marginHorizontal: 16,
	},
	group: {
		marginHorizontal: 12,
		borderWidth: 1,
		borderRadius: 10,
		overflow: "hidden",
	},
	row: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		gap: 12,
		minHeight: 46,
		paddingHorizontal: 14,
		paddingVertical: 10,
		borderBottomWidth: StyleSheet.hairlineWidth,
	},
	rowLast: { borderBottomWidth: 0 },
	rowLabel: { fontSize: 15 },
	rowTextCol: { flexShrink: 1, gap: 2 },
	rowDesc: { fontSize: 12, lineHeight: 16 },
	rowValueWrap: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 6 },
	rowValue: { flexShrink: 1, fontSize: 14, textAlign: "right" },
	mono: { fontFamily: "Menlo" },
	chevron: { fontSize: 16 },
	subRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		gap: 10,
		paddingHorizontal: 22,
		paddingVertical: 10,
		borderBottomWidth: StyleSheet.hairlineWidth,
	},
	subRowText: { flexShrink: 1, gap: 2 },
	subRowLabel: { fontSize: 14 },
	subRowDesc: { fontSize: 11.5, lineHeight: 15 },
	check: { fontSize: 14, fontWeight: "700" },
	hint: { fontSize: 12, lineHeight: 17, marginTop: 8, marginHorizontal: 16 },
});
