/**
 * 手机端只读任务画布查看页：
 *   - 展示当前会话的 `snapshot.canvas`（目标、进度统计、节点类型图标、状态胶囊、依赖关系与产出列表）；
 *   - 支持点击带 `sub` 子计划的节点钻进去看细化步骤，并提供面包屑一键返回主图。
 */
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { LIGHT_THEME, type AppTheme } from "../theme";
import type { CanvasDoc, CanvasEdge, CanvasNode, CanvasNodeKind, CanvasNodeStatus } from "../types";

const KIND_ICON: Record<CanvasNodeKind, string> = {
	task: "▸",
	milestone: "★",
	risk: "!",
	decision: "◆",
	doc: "≡",
};

const STATUS_META: Record<CanvasNodeStatus, { label: string; bg: string; color: string }> = {
	todo: { label: "待办", bg: "#1e293b", color: "#94a3b8" },
	doing: { label: "进行中", bg: "#1d4ed8", color: "#dbeafe" },
	done: { label: "已完成", bg: "#15803d", color: "#dcfce7" },
	blocked: { label: "阻塞", bg: "#b91c1c", color: "#fee2e2" },
};

function sortNodes(nodes: CanvasNode[], edges: CanvasEdge[]): CanvasNode[] {
	const inDegree = new Map<string, number>();
	for (const node of nodes) inDegree.set(node.id, 0);
	for (const edge of edges) {
		if (inDegree.has(edge.to)) inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
	}
	return [...nodes].sort((a, b) => {
		const oa = a.order ?? Number.MAX_SAFE_INTEGER;
		const ob = b.order ?? Number.MAX_SAFE_INTEGER;
		if (oa !== ob) return oa - ob;
		return (inDegree.get(a.id) ?? 0) - (inDegree.get(b.id) ?? 0);
	});
}

export function CanvasModal({
	visible,
	canvas,
	theme = LIGHT_THEME,
	onClose,
}: {
	visible: boolean;
	canvas: CanvasDoc | null | undefined;
	theme?: AppTheme;
	onClose: () => void;
}) {
	const [drillNodeId, setDrillNodeId] = useState<string | null>(null);

	const rootNodes = canvas?.nodes ?? [];
	const rootEdges = canvas?.edges ?? [];
	const drillParent = drillNodeId ? rootNodes.find((n) => n.id === drillNodeId) ?? null : null;

	const currentNodes = drillParent?.sub ? drillParent.sub.nodes : rootNodes;
	const currentEdges = drillParent?.sub ? drillParent.sub.edges : rootEdges;
	const orderedNodes = sortNodes(currentNodes, currentEdges);

	const doneCount = currentNodes.filter((n) => n.status === "done").length;
	const doingCount = currentNodes.filter((n) => n.status === "doing").length;
	const titleById = new Map(currentNodes.map((n) => [n.id, n.title]));

	return (
		<Modal
			visible={visible}
			animationType="slide"
			presentationStyle="pageSheet"
			onRequestClose={() => {
				if (drillNodeId) {
					setDrillNodeId(null);
				} else {
					onClose();
				}
			}}
		>
			<View style={[styles.root, { backgroundColor: theme.bg }]}>
				<View style={[styles.header, { borderBottomColor: theme.border, backgroundColor: theme.bg }]}>
					<View style={{ flex: 1 }}>
						<Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
							{drillParent ? `子计划 · ${drillParent.title}` : "任务画布（只读）"}
						</Text>
						{canvas?.goal && !drillParent ? (
							<Text style={[styles.goalText, { color: theme.textFaint }]} numberOfLines={2}>
								{canvas.goal}
							</Text>
						) : null}
					</View>
					<View style={styles.headerActions}>
						{drillParent ? (
							<Pressable
								style={[styles.backBtn, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
								onPress={() => setDrillNodeId(null)}
							>
								<Text style={[styles.backBtnText, { color: theme.accent }]}>← 返回主图</Text>
							</Pressable>
						) : null}
						<Pressable
							onPress={() => {
								setDrillNodeId(null);
								onClose();
							}}
						>
							<Text style={[styles.closeText, { color: theme.accent }]}>完成</Text>
						</Pressable>
					</View>
				</View>

				<View style={[styles.summaryBar, { backgroundColor: theme.bgElev, borderBottomColor: theme.border }]}>
					<Text style={[styles.summaryText, { color: theme.textFaint }]}>
						共 {currentNodes.length} 步 · 已完成 {doneCount} · 进行中 {doingCount}
					</Text>
				</View>

				<ScrollView contentContainerStyle={styles.list}>
					{orderedNodes.length === 0 ? (
						<View style={styles.emptyWrap}>
							<Text style={[styles.emptyText, { color: theme.text }]}>当前会话还没有画布计划。</Text>
							<Text style={[styles.emptySub, { color: theme.textFaint }]}>
								在对话里让 Agent 把步骤画到画布上，这里会自动同步。
							</Text>
						</View>
					) : (
						orderedNodes.map((node) => {
							const kind: CanvasNodeKind = node.kind ?? "task";
							const st = STATUS_META[node.status] ?? STATUS_META.todo;
							const deps = currentEdges
								.filter((e) => e.to === node.id)
								.map((e) => titleById.get(e.from) ?? e.from);
							const subCount = node.sub?.nodes.length ?? 0;

							return (
								<Pressable
									key={node.id}
									style={[
										styles.card,
										{ backgroundColor: theme.bgElev, borderColor: theme.border },
										kind === "risk" && { borderColor: theme.amber },
										kind === "milestone" && { borderColor: theme.accent },
									]}
									onPress={() => {
										if (subCount > 0 && !drillParent) setDrillNodeId(node.id);
									}}
								>
									<View style={styles.cardTop}>
										<Text style={[styles.nodeTitle, { color: theme.text }]} numberOfLines={2}>
											{KIND_ICON[kind]} {node.title}
										</Text>
										<View style={[styles.pill, { backgroundColor: st.bg }]}>
											<Text style={[styles.pillText, { color: st.color }]}>{st.label}</Text>
										</View>
									</View>

									{node.detail ? (
										<Text style={[styles.detail, { color: theme.textDim }]}>{node.detail}</Text>
									) : null}

									{deps.length > 0 ? (
										<Text style={[styles.deps, { color: theme.textFaint }]} numberOfLines={2}>
											前置依赖：{deps.join(" · ")}
										</Text>
									) : null}

									{node.artifacts && node.artifacts.length > 0 ? (
										<View style={[styles.artifactList, { backgroundColor: theme.bg }]}>
											{node.artifacts.slice(0, 4).map((art, i) => (
												<Text
													key={`${node.id}-art-${i}`}
													style={[styles.artifactText, { color: theme.accent }]}
													numberOfLines={1}
												>
													• [{art.kind}] {art.label}
												</Text>
											))}
										</View>
									) : null}

									{subCount > 0 && !drillParent ? (
										<Text style={[styles.subHint, { color: theme.accent }]}>
											包含 {subCount} 个子步骤 · 点击钻入查看 →
										</Text>
									) : null}
								</Pressable>
							);
						})
					)}
				</ScrollView>
			</View>
		</Modal>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: "#0b1120" },
	header: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 18,
		paddingVertical: 14,
		borderBottomWidth: 1,
		borderBottomColor: "#1f2937",
	},
	title: { fontSize: 18, fontWeight: "700", color: "#f8fafc" },
	goalText: { fontSize: 12, color: "#94a3b8", marginTop: 3 },
	headerActions: { flexDirection: "row", alignItems: "center", gap: 12 },
	backBtn: {
		backgroundColor: "#1e293b",
		paddingHorizontal: 10,
		paddingVertical: 6,
		borderRadius: 8,
	},
	backBtnText: { color: "#93c5fd", fontSize: 13, fontWeight: "600" },
	closeText: { color: "#60a5fa", fontSize: 15, fontWeight: "600" },
	summaryBar: {
		paddingHorizontal: 18,
		paddingVertical: 8,
		backgroundColor: "#0f172a",
		borderBottomWidth: 1,
		borderBottomColor: "#1f2937",
	},
	summaryText: { color: "#94a3b8", fontSize: 12, fontWeight: "600" },
	list: { padding: 16, gap: 12 },
	emptyWrap: { paddingVertical: 60, alignItems: "center", gap: 8 },
	emptyText: { color: "#e2e8f0", fontSize: 16, fontWeight: "600" },
	emptySub: { color: "#64748b", fontSize: 13, textAlign: "center" },
	card: {
		backgroundColor: "#111827",
		borderRadius: 14,
		padding: 14,
		borderWidth: 1,
		borderColor: "#1f2937",
		gap: 8,
	},
	riskCard: { borderColor: "#b45309" },
	milestoneCard: { borderColor: "#2563eb" },
	cardTop: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
	nodeTitle: { flex: 1, color: "#f8fafc", fontSize: 15, fontWeight: "700", lineHeight: 21 },
	pill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
	pillText: { fontSize: 11, fontWeight: "700" },
	detail: { color: "#cbd5e1", fontSize: 13, lineHeight: 19 },
	deps: { color: "#64748b", fontSize: 12 },
	artifactList: { gap: 3, backgroundColor: "#0f172a", padding: 8, borderRadius: 8 },
	artifactText: { color: "#93c5fd", fontSize: 12 },
	subHint: { color: "#60a5fa", fontSize: 12, fontWeight: "600", marginTop: 2 },
});
