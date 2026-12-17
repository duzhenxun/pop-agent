import * as Haptics from "expo-haptics";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { EngineLogo } from "../components/EngineLogo";
import { selectVisibleEngines } from "../engine-order";
import { LIGHT_THEME, type AppTheme } from "../theme";
import type { Snapshot } from "../types";

/** 复刻 Web 版 `FolderIcon`：收起为闭合文件夹，展开为带前盖倾斜与主题高亮的打开文件夹 */
function FolderIcon({ open, theme }: { open: boolean; theme: AppTheme }) {
	const stroke = open ? theme.accent : theme.textFaint;
	const fill = open ? theme.accentSoft : "transparent";
	return (
		<View style={styles.folderIconBox}>
			{/* 左上角文件夹小耳标 */}
			<View style={[styles.folderTab, { borderColor: stroke, backgroundColor: open ? fill : "transparent" }]} />
			{/* 文件夹主体背板 */}
			<View style={[styles.folderBody, { borderColor: stroke, backgroundColor: fill }]}>
				{/* 展开时多出一层倾斜翻开的前盖 */}
				{open ? <View style={[styles.folderFlapOpen, { borderColor: stroke, backgroundColor: theme.bg }]} /> : null}
			</View>
		</View>
	);
}

/**
 * 项目 + 会话 + Agent 的列表本体（**不含 Modal 外壳**）。
 *
 * 为什么拆出来：手机端的「项目」tab 要的就是这一整块（2026-12-05：原生要与 web 一致，
 * 核心是「对话 / 项目 / 设置」）。以前它只长在弹窗里，于是项目只能从对话页那颗按钮
 * 点开一层弹窗才看得到；拆出来之后，弹窗和整屏页面用的是**同一份实现**，
 * 不会出现「弹窗里改了、tab 里没跟上」两套视觉。
 *
 * `onDone`：选完会话 / 点了「完成」之后要做的事。弹窗里是关掉弹窗，整屏 tab 里不传。
 */
export function SessionsPanel({
	snapshot,
	theme = LIGHT_THEME,
	title = "项目与会话",
	onDone,
	onNewChat,
	onSelectConversation,
	onSelectEngine,
	onToggleTheme,
}: {
	snapshot: Snapshot | null;
	theme?: AppTheme;
	/** 顶栏标题：弹窗里叫「项目与会话」，项目 tab 里叫「项目」 */
	title?: string;
	onDone?: () => void;
	onNewChat: (workspace?: string) => void;
	onSelectConversation: (conversationId: string) => void;
	onSelectEngine?: (engine: string) => void;
	onToggleTheme?: () => void;
}) {
	// 项目会话默认全部收起，点击项目行手动展开/收起
	const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
	const [engineDropdownOpen, setEngineDropdownOpen] = useState(false);
	const [pendingEngine, setPendingEngine] = useState<string | null>(null);
	const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const activeId = snapshot?.active.conversationId ?? null;
	const runningIds = useMemo(() => {
		const ids = new Set<string>();
		if (snapshot?.running.status && snapshot.running.status !== "idle" && snapshot.running.conversationId) {
			ids.add(snapshot.running.conversationId);
		}
		for (const [id, state] of Object.entries(snapshot?.runningByConversation ?? {})) {
			if (state && state.status !== "idle") ids.add(id);
		}
		return ids;
	}, [snapshot?.running, snapshot?.runningByConversation]);
	const conversations = snapshot?.conversations ?? [];
	const projects = snapshot?.piProjects ?? [];
	const allEngines = snapshot?.engines ?? [];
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

	const handleSelectEngine = (engineName: string) => {
		setEngineDropdownOpen(false);
		if (!onSelectEngine || engineName === serverEngine) return;
		void Haptics.selectionAsync();
		setPendingEngine(engineName);
		if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
		pendingTimerRef.current = setTimeout(() => setPendingEngine(null), 6000);
		onSelectEngine(engineName);
	};
	const enabledEngines = snapshot?.settings?.enabledEngines ?? [];
	const engines = selectVisibleEngines(allEngines, {
		enabledEngines,
		engineOrder: snapshot?.settings?.engineOrder,
		alwaysInclude: [currentEngine],
	});
	const activeEngineObj = engines.find((eng) => eng.name === currentEngine) ?? engines[0];

	const finish = () => {
		setEngineDropdownOpen(false);
		onDone?.();
	};

	const toggleProject = (cwd: string) => {
		setExpandedProjects((prev) => ({ ...prev, [cwd]: !prev[cwd] }));
	};

	return (
		<View style={[styles.root, { backgroundColor: theme.bg }]}>
			<View style={[styles.header, { borderBottomColor: theme.border, backgroundColor: theme.bg }]}>
				<Text style={[styles.title, { color: theme.text }]}>{title}</Text>
				<View style={styles.headerActions}>
					{onToggleTheme ? (
						<Pressable
							style={[styles.themeBtn, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
							onPress={onToggleTheme}
						>
							<Text style={[styles.themeBtnText, { color: theme.textDim }]}>
								{theme.mode === "light" ? "深色" : "浅色"}
							</Text>
						</Pressable>
					) : null}
					<Pressable
						style={[styles.newBtn, { backgroundColor: theme.accent }]}
						onPress={() => {
							onNewChat();
							finish();
						}}
					>
						<Text style={[styles.newBtnText, { color: theme.onAccent }]}>+ 新会话</Text>
					</Pressable>
					{onDone ? (
						<Pressable onPress={finish}>
							<Text style={[styles.closeText, { color: theme.accent }]}>完成</Text>
						</Pressable>
					) : null}
				</View>
			</View>

			<ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
				{engines.length > 0 && onSelectEngine ? (
					<View style={styles.section}>
						<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>Agent</Text>
						<Pressable
							style={[
								styles.engineSelectTrigger,
								{
									backgroundColor: theme.bgElev,
									borderColor: engineDropdownOpen ? theme.accent : theme.border,
								},
							]}
							onPress={() => {
								void Haptics.selectionAsync();
								setEngineDropdownOpen((open) => !open);
							}}
						>
							<View style={styles.engineSelectLeft}>
								<EngineLogo engine={activeEngineObj?.name || currentEngine} size={18} />
								<Text style={[styles.engineSelectValue, { color: theme.text }]} numberOfLines={1}>
									{activeEngineObj?.label || activeEngineObj?.name || currentEngine || "选择 Agent"}
								</Text>
								{pendingEngine ? (
									<ActivityIndicator size="small" color={theme.accent} style={styles.runSpinner} />
								) : activeEngineObj?.runningCount && activeEngineObj.runningCount > 0 ? (
									<View
										style={[
											styles.engineRunBadge,
											{ backgroundColor: theme.accentSoft, borderColor: theme.accentBorder },
										]}
									>
										<Text style={[styles.engineRunBadgeText, { color: theme.accent }]}>
											{activeEngineObj.runningCount} 运行中
										</Text>
									</View>
								) : null}
							</View>
							<Text style={[styles.engineSelectChevron, { color: theme.textFaint }]}>
								{engineDropdownOpen ? "▴" : "▾"}
							</Text>
						</Pressable>
						{engineDropdownOpen ? (
							<View style={[styles.engineDropdownMenu, { backgroundColor: theme.bg, borderColor: theme.borderStrong }]}>
								{engines.map((eng, idx) => {
									const selected = eng.name === currentEngine;
									return (
										<Pressable
											key={eng.name}
											style={[
												styles.engineDropdownItem,
												idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
												selected && { backgroundColor: theme.accentSoft },
											]}
											onPress={() => handleSelectEngine(eng.name)}
										>
											<View style={styles.engineSelectLeft}>
												<EngineLogo engine={eng.name} size={18} />
												<Text
													style={[
														styles.engineDropdownItemText,
														{
															color: selected ? theme.accent : theme.text,
															fontWeight: selected ? "600" : "400",
														},
													]}
													numberOfLines={1}
												>
													{eng.label || eng.name}
												</Text>
												{eng.runningCount && eng.runningCount > 0 ? (
													<View
														style={[
															styles.engineRunBadge,
															{ backgroundColor: theme.accentSoft, borderColor: theme.accentBorder },
														]}
													>
														<Text style={[styles.engineRunBadgeText, { color: theme.accent }]}>
															{eng.runningCount} 运行中
														</Text>
													</View>
												) : null}
											</View>
											{selected ? <Text style={[styles.engineDropdownCheck, { color: theme.accent }]}>✓</Text> : null}
										</Pressable>
									);
								})}
							</View>
						) : null}
					</View>
				) : null}

				{conversations.length > 0 ? (
					<View style={styles.section}>
						<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>最近打开（{conversations.length}）</Text>
						<View style={styles.compactGroup}>
							{conversations.map((conv) => {
								const selected = conv.id === activeId;
								const running = runningIds.has(conv.id);
								return (
									<Pressable
										key={conv.id}
										style={[
											styles.sessionRow,
											selected && {
												backgroundColor: theme.accentSoft,
												borderColor: theme.accentBorder,
											},
										]}
										onPress={() => {
											onSelectConversation(conv.id);
											finish();
										}}
									>
										{running ? <ActivityIndicator size="small" color={theme.accent} style={styles.runSpinner} /> : null}
										<Text
											style={[
												styles.sessionTitle,
												{ color: selected ? theme.text : theme.textDim, fontWeight: selected ? "600" : "400" },
											]}
											numberOfLines={1}
										>
											{conv.title || "未命名会话"}
										</Text>
									</Pressable>
								);
							})}
						</View>
					</View>
				) : null}

				{projects.length > 0 ? (
					<View style={styles.section}>
						<Text style={[styles.sectionLabel, { color: theme.textFaint }]}>项目（{projects.length}）</Text>
						<View style={styles.projectsWrap}>
							{projects.map((project) => {
								const expanded = expandedProjects[project.cwd] === true;
								const hasActive = project.sessions.some((s) => s.id === activeId);
								const hasRunning = project.sessions.some((s) => runningIds.has(s.id));
								return (
									<View key={project.cwd} style={styles.projectGroup}>
										<View style={styles.projectHeader}>
											<Pressable style={styles.projectToggle} onPress={() => toggleProject(project.cwd)}>
												<FolderIcon open={expanded} theme={theme} />
												<Text style={[styles.projectName, { color: theme.text }]} numberOfLines={1}>
													{project.name || project.cwd}
												</Text>
												{hasRunning ? (
													<ActivityIndicator size="small" color={theme.accent} style={styles.runSpinner} />
												) : hasActive ? (
													<View style={[styles.activeDot, { backgroundColor: theme.accent }]} />
												) : null}
												<Text style={[styles.projectCount, { color: theme.textWhisper }]}>
													{project.sessions.length}
												</Text>
											</Pressable>
											<Pressable
												style={styles.projectNewBtn}
												onPress={() => {
													onNewChat(project.cwd);
													finish();
												}}
											>
												<Text style={[styles.projectNewText, { color: theme.textFaint }]}>+</Text>
											</Pressable>
										</View>

										{expanded ? (
											<View style={styles.projectSessions}>
												{project.sessions.slice(0, 25).map((session) => {
													const selected = session.id === activeId;
													const running = runningIds.has(session.id);
													return (
														<Pressable
															key={session.id}
															style={[
																styles.sessionRow,
																selected && {
																	backgroundColor: theme.accentSoft,
																	borderColor: theme.accentBorder,
																},
															]}
															onPress={() => {
																onSelectConversation(session.id);
																finish();
															}}
														>
															{running ? (
																<ActivityIndicator size="small" color={theme.accent} style={styles.runSpinner} />
															) : null}
															<Text
																style={[
																	styles.sessionTitle,
																	{
																		color: selected ? theme.text : theme.textDim,
																		fontWeight: selected ? "600" : "400",
																	},
																]}
																numberOfLines={1}
															>
																{session.title || "历史会话"}
															</Text>
														</Pressable>
													);
												})}
											</View>
										) : null}
									</View>
								);
							})}
						</View>
					</View>
				) : null}
			</ScrollView>
		</View>
	);
}

/**
 * 弹窗形态：对话页顶栏那颗按钮用它（沿用从下往上滑的 pageSheet）。
 * 除了外壳，内容全交给 `SessionsPanel`：一处改动，弹窗和「项目」tab 同时生效。
 */
export function SessionsModal({
	visible,
	onClose,
	...panel
}: { visible: boolean; onClose: () => void } & Omit<ComponentProps<typeof SessionsPanel>, "onDone">) {
	return (
		<Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
			<SessionsPanel {...panel} onDone={onClose} />
		</Modal>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1 },
	header: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		paddingHorizontal: 14,
		paddingVertical: 12,
		borderBottomWidth: 1,
	},
	title: { fontSize: 16, fontWeight: "700" },
	headerActions: { flexDirection: "row", alignItems: "center", gap: 10 },
	themeBtn: {
		borderWidth: 1,
		paddingHorizontal: 9,
		paddingVertical: 4,
		borderRadius: 999,
	},
	themeBtnText: { fontSize: 12, fontWeight: "600" },
	newBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
	newBtnText: { fontSize: 12.5, fontWeight: "600" },
	closeText: { fontSize: 14.5, fontWeight: "600" },
	list: { paddingHorizontal: 12, paddingVertical: 12, gap: 14, paddingBottom: 32 },
	section: { gap: 6 },
	sectionLabel: { fontSize: 11.5, fontWeight: "600", paddingHorizontal: 4 },
	engineSelectTrigger: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		borderWidth: 1,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		gap: 8,
	},
	engineSelectLeft: {
		flex: 1,
		flexDirection: "row",
		alignItems: "center",
		gap: 7,
		minWidth: 0,
	},
	engineSelectDot: { width: 7, height: 7, borderRadius: 3.5 },
	engineSelectValue: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
	engineSelectChevron: { fontSize: 13, fontWeight: "600" },
	engineRunBadge: {
		borderWidth: 1,
		borderRadius: 999,
		paddingHorizontal: 6,
		paddingVertical: 1.5,
	},
	engineRunBadgeText: { fontSize: 10.5, fontWeight: "600" },
	engineDropdownMenu: {
		borderWidth: 1,
		borderRadius: 10,
		overflow: "hidden",
		marginTop: 2,
	},
	engineDropdownItem: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 12,
		paddingVertical: 10.5,
		gap: 8,
	},
	engineDropdownItemText: { fontSize: 14, flexShrink: 1 },
	engineDropdownCheck: { fontSize: 14, fontWeight: "700" },
	compactGroup: { gap: 2 },
	projectsWrap: { gap: 2 },
	projectGroup: { gap: 1 },
	projectHeader: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 4,
		paddingVertical: 6,
		gap: 6,
	},
	projectToggle: {
		flex: 1,
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		minWidth: 0,
	},
	folderIconBox: {
		width: 17,
		height: 15,
		justifyContent: "flex-end",
		position: "relative",
	},
	folderTab: {
		position: "absolute",
		top: 1,
		left: 0.5,
		width: 7,
		height: 4,
		borderTopLeftRadius: 2,
		borderTopRightRadius: 2,
		borderWidth: 1.3,
		borderBottomWidth: 0,
	},
	folderBody: {
		width: 16,
		height: 11,
		borderRadius: 2.5,
		borderTopLeftRadius: 0.5,
		borderWidth: 1.3,
		overflow: "visible",
	},
	folderFlapOpen: {
		position: "absolute",
		left: 1,
		right: -1.5,
		bottom: -1.3,
		height: 7.5,
		borderRadius: 2,
		borderWidth: 1.3,
		transform: [{ skewX: "-14deg" }],
	},
	projectName: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
	activeDot: { width: 6, height: 6, borderRadius: 3 },
	projectCount: { fontSize: 11.5 },
	projectNewBtn: {
		width: 26,
		height: 24,
		alignItems: "center",
		justifyContent: "center",
		borderRadius: 6,
	},
	projectNewText: { fontSize: 17, fontWeight: "500", lineHeight: 19 },
	projectSessions: {
		paddingLeft: 16,
		gap: 1,
		marginBottom: 4,
	},
	sessionRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		paddingHorizontal: 9,
		paddingVertical: 6.5,
		borderRadius: 8,
		borderWidth: 1,
		borderColor: "transparent",
	},
	runSpinner: { transform: [{ scale: 0.68 }], marginLeft: -3, marginRight: -3 },
	runDot: { width: 6, height: 6, borderRadius: 3 },
	sessionTitle: { flex: 1, fontSize: 13.5, lineHeight: 18 },
});
