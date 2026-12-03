import type { CanvasNode } from "./types.ts";

/** 就地展开的子卡片宽度（紧凑轻巧，纵向排列不撑宽占道） */
export const SUB_NODE_WIDTH = 198;
/** 子计划并列分支时的横向列距（198 卡宽 + 18 间距） */
export const SUB_COL_GAP = 216;
/** 子计划上下步骤之间的纵向间距（留给细短虚线箭头） */
export const SUB_ROW_GAP = 28;
/** 父卡片与子步骤底框之间的默认引出间距 */
export const SUB_ANCHOR_GAP = 38;
/** 子分组底框的四周内边距（顶部留给可拖拽标题栏） */
export const SUB_GROUP_PAD_X = 14;
export const SUB_GROUP_PAD_TOP = 32;
export const SUB_GROUP_PAD_BOTTOM = 14;

export type InlinePos = { x: number; y: number };

export type InlineSubItem = {
	/** 组合键 `${hostId}::${sub.id}`，彻底避免与主图同名 n1/n2 冲突 */
	key: string;
	hostId: string;
	node: CanvasNode;
	index: number;
	pos: InlinePos;
	height: number;
};

export type InlineBranchEdge = {
	key: string;
	hostId: string;
	fromKey: string;
	toKey: string;
	d: string;
	tone: "idle" | "active" | "done" | "blocked";
};

/** 父卡片到子步骤分组底框的专属层级引出线（`○ ╌╌╌ ●`） */
export type InlineSubTether = {
	key: string;
	hostId: string;
	d: string;
	start: InlinePos;
	end: InlinePos;
	tone: "idle" | "active" | "done" | "blocked";
};

export type InlineSubGroup = {
	host: CanvasNode;
	hostPos: InlinePos;
	hostHeight: number;
	box: { x: number; y: number; w: number; h: number };
	done: number;
	total: number;
	allDone: boolean;
	hasCustomOffset: boolean;
	items: InlineSubItem[];
	tether: InlineSubTether;
	branchEdges: InlineBranchEdge[];
};

export type InlineSubLayoutResult = {
	/** 主图节点计入避让偏移后的最终世界坐标 */
	positions: Map<string, InlinePos>;
	/** 每个主图节点因为展开子任务产生的临时位移（拖拽落盘时需扣除，不污染原坐标） */
	offsets: Map<string, InlinePos>;
	/** 已展开的子任务分组 */
	groups: InlineSubGroup[];
};

/** 构造就地子卡的全局唯一键 */
export function subNodeKey(hostId: string, subId: string): string {
	return `${hostId}::${subId}`;
}

/** 估算紧凑子卡高度（首帧未量到实测高度时的兜底） */
export function estimateSubNodeHeight(node: CanvasNode): number {
	const titleLines = Math.max(1, Math.ceil(node.title.length / 12));
	const detailLines = node.detail
		? node.detail
				.split(/\r?\n/)
				.filter((line) => line.trim() !== "")
				.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.trim().length / 14)), 0)
		: 0;
	return 38 + titleLines * 17 + detailLines * 16;
}

type LocalTree = {
	positions: Map<string, InlinePos>;
	width: number;
	height: number;
};

/**
 * 把子计划排成紧凑的**自上而下纵向小树**（原点 0,0）：
 * 串联步骤竖着往下走，只有真正并行的子步骤才横向并排，宽度仅为原横向树的 1/2~1/3，不侵占主流程通道。
 */
function layoutVerticalSubTree(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (node: CanvasNode) => number,
): LocalTree {
	const positions = new Map<string, InlinePos>();
	if (nodes.length === 0) return { positions, width: 0, height: 0 };

	const byId = new Map(nodes.map((node) => [node.id, node]));
	const incoming = new Map<string, string[]>();
	for (const node of nodes) incoming.set(node.id, []);
	for (const edge of edges) {
		if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue;
		incoming.get(edge.to)!.push(edge.from);
	}

	const depthCache = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (id: string): number => {
		const hit = depthCache.get(id);
		if (hit !== undefined) return hit;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let d = 0;
		for (const p of incoming.get(id) ?? []) d = Math.max(d, depthOf(p) + 1);
		visiting.delete(id);
		depthCache.set(id, d);
		return d;
	};

	const rows = new Map<number, CanvasNode[]>();
	let maxCols = 1;
	nodes.forEach((node) => {
		const d = depthOf(node.id);
		const list = rows.get(d) ?? [];
		list.push(node);
		rows.set(d, list);
		maxCols = Math.max(maxCols, list.length);
	});

	const sortedDepths = [...rows.keys()].sort((a, b) => a - b);
	const totalSpanW = maxCols * SUB_NODE_WIDTH + (maxCols - 1) * (SUB_COL_GAP - SUB_NODE_WIDTH);
	let cursorY = 0;

	for (const d of sortedDepths) {
		const row = rows.get(d)!;
		row.sort((a, b) => {
			const pa = (incoming.get(a.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const pb = (incoming.get(b.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const avgA = pa.length > 0 ? pa.reduce((s, v) => s + v, 0) / pa.length : Number.POSITIVE_INFINITY;
			const avgB = pb.length > 0 ? pb.reduce((s, v) => s + v, 0) / pb.length : Number.POSITIVE_INFINITY;
			return avgA - avgB || (a.order ?? 0) - (b.order ?? 0);
		});
		const rowW = row.length * SUB_NODE_WIDTH + (row.length - 1) * (SUB_COL_GAP - SUB_NODE_WIDTH);
		const startX = Math.round((totalSpanW - rowW) / 2);
		let maxH = 0;
		row.forEach((node, idx) => {
			const h = heightOf(node);
			maxH = Math.max(maxH, h);
			positions.set(node.id, { x: startX + idx * SUB_COL_GAP, y: cursorY });
		});
		cursorY += maxH + SUB_ROW_GAP;
	}

	return {
		positions,
		width: totalSpanW,
		height: Math.max(0, cursorY - SUB_ROW_GAP),
	};
}

/** 判断线段 (x1,y1)-(x2,y2) 是否穿过矩形 rect（带 padding） */
function segmentHitsBox(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	box: { x: number; y: number; w: number; h: number },
	pad = 8,
): boolean {
	const left = box.x - pad;
	const right = box.x + box.w + pad;
	const top = box.y - pad;
	const bottom = box.y + box.h + pad;
	if (Math.max(x1, x2) < left || Math.min(x1, x2) > right) return false;
	if (Math.max(y1, y2) < top || Math.min(y1, y2) > bottom) return false;
	// 采样 6 个分位点快速准确判定斜线段碰撞
	for (let step = 1; step <= 5; step += 1) {
		const t = step / 6;
		const px = x1 + (x2 - x1) * t;
		const py = y1 + (y2 - y1) * t;
		if (px >= left && px <= right && py >= top && py <= bottom) return true;
	}
	return false;
}

/** 计算父卡矩形与子分组矩形之间最顺手的四向引出虚线（上下优先，拖到左右时自动切左右边） */
function buildCalloutTether(
	hostId: string,
	hostRect: { x: number; y: number; w: number; h: number },
	box: { x: number; y: number; w: number; h: number },
	tone: InlineSubTether["tone"],
): InlineSubTether {
	const hostCx = hostRect.x + hostRect.w / 2;
	const hostCy = hostRect.y + hostRect.h / 2;
	const boxCx = box.x + box.w / 2;
	const dx = boxCx - hostCx;

	let start: InlinePos;
	let end: InlinePos;
	let d: string;

	if (box.y >= hostRect.y + hostRect.h - 4) {
		// 子框在父卡下方：从父卡底边引出 → 子框顶边
		const anchorX = Math.max(box.x + 24, Math.min(box.x + box.w - 24, hostCx));
		start = { x: hostCx, y: hostRect.y + hostRect.h };
		end = { x: anchorX, y: box.y };
		const bend = Math.max(18, Math.abs(end.y - start.y) * 0.48);
		d = `M ${start.x} ${start.y} C ${start.x} ${start.y + bend}, ${end.x} ${end.y - bend}, ${end.x} ${end.y}`;
	} else if (box.y + box.h <= hostRect.y + 4) {
		// 子框在父卡上方：从父卡顶边引出 → 子框底边
		const anchorX = Math.max(box.x + 24, Math.min(box.x + box.w - 24, hostCx));
		start = { x: hostCx, y: hostRect.y };
		end = { x: anchorX, y: box.y + box.h };
		const bend = Math.max(18, Math.abs(start.y - end.y) * 0.48);
		d = `M ${start.x} ${start.y} C ${start.x} ${start.y - bend}, ${end.x} ${end.y + bend}, ${end.x} ${end.y}`;
	} else if (dx >= 0) {
		// 子框被拖到父卡右侧：从父卡右边 → 子框左边
		const anchorY = Math.max(box.y + 24, Math.min(box.y + box.h - 24, hostCy));
		start = { x: hostRect.x + hostRect.w, y: hostCy };
		end = { x: box.x, y: anchorY };
		const bend = Math.max(22, Math.abs(end.x - start.x) * 0.46);
		d = `M ${start.x} ${start.y} C ${start.x + bend} ${start.y}, ${end.x - bend} ${end.y}, ${end.x} ${end.y}`;
	} else {
		// 子框被拖到父卡左侧：从父卡左边 → 子框右边
		const anchorY = Math.max(box.y + 24, Math.min(box.y + box.h - 24, hostCy));
		start = { x: hostRect.x, y: hostCy };
		end = { x: box.x + box.w, y: anchorY };
		const bend = Math.max(22, Math.abs(start.x - end.x) * 0.46);
		d = `M ${start.x} ${start.y} C ${start.x - bend} ${start.y}, ${end.x + bend} ${end.y}, ${end.x} ${end.y}`;
	}

	return { key: `tether:${hostId}`, hostId, d, start, end, tone };
}

export type ComputeInlineSubLayoutInput = {
	mainNodes: readonly CanvasNode[];
	mainEdges?: readonly { from: string; to: string }[];
	basePositions: ReadonlyMap<string, InlinePos>;
	expandedIds: ReadonlySet<string>;
	/** 用户手动拖动整个子分组底框的偏移（按 hostId 存） */
	groupOffsets?: ReadonlyMap<string, InlinePos>;
	/** 用户手动拖动单张子卡片的偏移（按 `${hostId}::${subId}` 存） */
	itemOffsets?: ReadonlyMap<string, InlinePos>;
	mainWidth: number;
	arrowGap: number;
	far: boolean;
	farNodeHeight: number;
	heightOfMain: (node: CanvasNode) => number;
	heightOfSub: (subKey: string, subNode: CanvasNode) => number;
};

/**
 * 计算主画布就地展开子任务后的最终位置：
 * - 默认沿**上下正交方向**挂在父卡片上方或下方（自动避开 `当前步 → 下一步` 的主连线走向！）；
 * - 支持对整个子分组框与单张子卡叠加用户手拖偏移，连接线自动四向贴边跟手。
 */
export function computeInlineSubLayout(input: ComputeInlineSubLayoutInput): InlineSubLayoutResult {
	const {
		mainNodes,
		mainEdges = [],
		basePositions,
		expandedIds,
		groupOffsets,
		itemOffsets,
		mainWidth,
		arrowGap,
		far,
		farNodeHeight,
		heightOfMain,
		heightOfSub,
	} = input;

	const shifted = new Map<string, InlinePos>();
	for (const node of mainNodes) {
		const base = basePositions.get(node.id) ?? { x: node.x, y: node.y };
		shifted.set(node.id, { x: base.x, y: base.y });
	}

	const hosts = mainNodes.filter(
		(node) => expandedIds.has(node.id) && node.sub !== undefined && node.sub.nodes.length > 0,
	);
	if (hosts.length === 0) {
		return { positions: shifted, offsets: new Map(), groups: [] };
	}

	const trees = new Map<string, LocalTree>();
	for (const host of hosts) {
		const sub = host.sub!;
		trees.set(
			host.id,
			layoutVerticalSubTree(sub.nodes, sub.edges, (subNode) =>
				far ? farNodeHeight : heightOfSub(subNodeKey(host.id, subNode.id), subNode),
			),
		);
	}

	const hostsOrdered = [...hosts].sort((a, b) => {
		const pa = shifted.get(a.id)!;
		const pb = shifted.get(b.id)!;
		return pa.x - pb.x || pa.y - pb.y;
	});

	const placedBoxes: { hostId: string; x: number; y: number; w: number; h: number }[] = [];
	const groups: InlineSubGroup[] = [];

	for (const host of hostsOrdered) {
		const sub = host.sub!;
		const tree = trees.get(host.id)!;
		const hostPos = shifted.get(host.id)!;
		const hostHeight = far ? farNodeHeight : heightOfMain(host);
		const hostMidY = hostPos.y + hostHeight / 2;

		const baseBoxW = tree.width + SUB_GROUP_PAD_X * 2;
		const baseBoxH = tree.height + SUB_GROUP_PAD_TOP + SUB_GROUP_PAD_BOTTOM;
		const customGroupDelta = groupOffsets?.get(host.id);
		const hasCustomGroup = customGroupDelta !== undefined && (customGroupDelta.x !== 0 || customGroupDelta.y !== 0);

		let defaultBoxX = Math.round(hostPos.x + (mainWidth - baseBoxW) / 2);
		let defaultBoxY: number;

		if (!hasCustomGroup) {
			// 看当前父节点连接的主流程线往哪边走：
			// 若主连线往下走（如 y2 > y1 + 24），优先把子框放在父卡**上方**，把下方通道完全让给「当前步 → 下一步」；
			// 否则默认放在父卡**正下方**，并把同列压在下面的主卡片顺势往下推开。
			const outTargets = mainEdges
				.filter((e) => e.from === host.id)
				.map((e) => {
					const peer = mainNodes.find((n) => n.id === e.to);
					if (!peer) return null;
					const p = shifted.get(peer.id)!;
					const ph = far ? farNodeHeight : heightOfMain(peer);
					return { x: p.x, y: p.y + ph / 2 };
				})
				.filter((v): v is InlinePos => v !== null);

			const avgOutDy =
				outTargets.length > 0 ? outTargets.reduce((s, p) => s + (p.y - hostMidY), 0) / outTargets.length : 0;

			const aboveBox = {
				x: defaultBoxX,
				y: hostPos.y - SUB_ANCHOR_GAP - baseBoxH,
				w: baseBoxW,
				h: baseBoxH,
			};
			const belowBox = {
				x: defaultBoxX,
				y: hostPos.y + hostHeight + SUB_ANCHOR_GAP,
				w: baseBoxW,
				h: baseBoxH,
			};

			const countNodeClashes = (cand: { x: number; y: number; w: number; h: number }) =>
				mainNodes.filter((other) => {
					if (other.id === host.id) return false;
					const p = shifted.get(other.id)!;
					const h = far ? farNodeHeight : heightOfMain(other);
					return (
						cand.x < p.x + mainWidth + 12 &&
						cand.x + cand.w + 12 > p.x &&
						cand.y < p.y + h + 12 &&
						cand.y + cand.h + 12 > p.y
					);
				}).length;

			const hitsOwnOutEdge = (cand: { x: number; y: number; w: number; h: number }) =>
				outTargets.some((pt) => segmentHitsBox(hostPos.x + mainWidth, hostMidY, pt.x, pt.y, cand, 10));

			const aboveClean = !hitsOwnOutEdge(aboveBox) && countNodeClashes(aboveBox) === 0;
			const belowHitsEdge = hitsOwnOutEdge(belowBox);

			const placeAbove =
				(avgOutDy > 20 || belowHitsEdge) && (aboveClean || countNodeClashes(aboveBox) <= countNodeClashes(belowBox));

			if (placeAbove) {
				defaultBoxY = aboveBox.y;
				// 若上方有同列其它主卡被压到，仅把正上方相交卡轻轻上移或把本框微调避开
				for (let guard = 0; guard <= placedBoxes.length; guard += 1) {
					const clash = placedBoxes.find(
						(b) =>
							defaultBoxX < b.x + b.w + 16 &&
							defaultBoxX + baseBoxW + 16 > b.x &&
							defaultBoxY < b.y + b.h + 16 &&
							defaultBoxY + baseBoxH + 16 > b.y,
					);
					if (!clash) break;
					defaultBoxY = clash.y - baseBoxH - 18;
				}
			} else {
				defaultBoxY = belowBox.y;
				// 放在下方时：把同列/重叠区间里位于父卡下方的其它主卡片往下顺推，绝不互压
				const neededClearBottom = defaultBoxY + baseBoxH + 22;
				const lowerClashes = mainNodes
					.filter((other) => {
						if (other.id === host.id) return false;
						const p = shifted.get(other.id)!;
						return (
							defaultBoxX < p.x + mainWidth + 10 &&
							defaultBoxX + baseBoxW + 10 > p.x &&
							p.y >= hostPos.y + 8 &&
							p.y < neededClearBottom
						);
					})
					.sort((a, b) => shifted.get(a.id)!.y - shifted.get(b.id)!.y);

				if (lowerClashes.length > 0) {
					const topClashY = shifted.get(lowerClashes[0]!.id)!.y;
					const pushDown = neededClearBottom - topClashY;
					if (pushDown > 0) {
						for (const node of mainNodes) {
							if (node.id === host.id) continue;
							const p = shifted.get(node.id)!;
							if (defaultBoxX < p.x + mainWidth + 10 && defaultBoxX + baseBoxW + 10 > p.x && p.y >= topClashY - 2) {
								shifted.set(node.id, { x: p.x, y: p.y + pushDown });
							}
						}
					}
				}

				for (let guard = 0; guard <= placedBoxes.length; guard += 1) {
					const clash = placedBoxes.find(
						(b) =>
							defaultBoxX < b.x + b.w + 16 &&
							defaultBoxX + baseBoxW + 16 > b.x &&
							defaultBoxY < b.y + b.h + 16 &&
							defaultBoxY + baseBoxH + 16 > b.y,
					);
					if (!clash) break;
					defaultBoxY = clash.y + clash.h + 18;
				}
			}
		} else {
			defaultBoxY = hostPos.y + hostHeight + SUB_ANCHOR_GAP;
		}

		const groupDx = customGroupDelta?.x ?? 0;
		const groupDy = customGroupDelta?.y ?? 0;
		const treeOriginX = defaultBoxX + SUB_GROUP_PAD_X + groupDx;
		const treeOriginY = defaultBoxY + SUB_GROUP_PAD_TOP + groupDy;

		let hasCustomItem = false;
		const items: InlineSubItem[] = sub.nodes.map((subNode, index) => {
			const local = tree.positions.get(subNode.id) ?? { x: 0, y: 0 };
			const key = subNodeKey(host.id, subNode.id);
			const itemDelta = itemOffsets?.get(key);
			if (itemDelta && (itemDelta.x !== 0 || itemDelta.y !== 0)) hasCustomItem = true;
			const height = far ? farNodeHeight : heightOfSub(key, subNode);
			return {
				key,
				hostId: host.id,
				node: subNode,
				index,
				pos: {
					x: treeOriginX + local.x + (itemDelta?.x ?? 0),
					y: treeOriginY + local.y + (itemDelta?.y ?? 0),
				},
				height,
			};
		});

		// 外框自适应包裹所有子卡片（即便单张子卡片被手动拖开，底框也会贴合包住它）
		let minItemX = Number.POSITIVE_INFINITY;
		let minItemY = Number.POSITIVE_INFINITY;
		let maxItemX = Number.NEGATIVE_INFINITY;
		let maxItemY = Number.NEGATIVE_INFINITY;
		for (const item of items) {
			minItemX = Math.min(minItemX, item.pos.x);
			minItemY = Math.min(minItemY, item.pos.y);
			maxItemX = Math.max(maxItemX, item.pos.x + SUB_NODE_WIDTH);
			maxItemY = Math.max(maxItemY, item.pos.y + item.height);
		}
		const box = {
			x: minItemX - SUB_GROUP_PAD_X,
			y: minItemY - SUB_GROUP_PAD_TOP,
			w: Math.max(220, maxItemX - minItemX + SUB_GROUP_PAD_X * 2),
			h: maxItemY - minItemY + SUB_GROUP_PAD_TOP + SUB_GROUP_PAD_BOTTOM,
		};
		placedBoxes.push({ hostId: host.id, ...box });

		const itemBySubId = new Map(items.map((item) => [item.node.id, item]));
		const branchEdges: InlineBranchEdge[] = [];

		// 子计划内部依赖线：走清爽的纵向顶底连线（同层或回跳走侧弧）
		for (const edge of sub.edges) {
			const from = itemBySubId.get(edge.from);
			const to = itemBySubId.get(edge.to);
			if (!from || !to) continue;
			const tone: InlineBranchEdge["tone"] =
				to.node.status === "done"
					? "done"
					: to.node.status === "blocked"
						? "blocked"
						: to.node.status === "doing" && from.node.status === "done"
							? "active"
							: "idle";
			const downward = to.pos.y >= from.pos.y + from.height - 10;
			let d: string;
			if (downward) {
				const sx = from.pos.x + SUB_NODE_WIDTH / 2;
				const sy = from.pos.y + from.height;
				const ex = to.pos.x + SUB_NODE_WIDTH / 2;
				const ey = to.pos.y - arrowGap;
				const bendY = Math.min(44, Math.max(14, (ey - sy) * 0.48));
				d = `M ${sx} ${sy} C ${sx} ${sy + bendY}, ${ex} ${ey - bendY}, ${ex} ${ey}`;
			} else {
				const rightwards = to.pos.x >= from.pos.x;
				const sx = rightwards ? from.pos.x + SUB_NODE_WIDTH : from.pos.x;
				const sy = from.pos.y + from.height / 2;
				const ex = rightwards ? to.pos.x - arrowGap : to.pos.x + SUB_NODE_WIDTH + arrowGap;
				const ey = to.pos.y + to.height / 2;
				const bendX = Math.min(48, Math.max(20, Math.abs(ex - sx) * 0.45));
				d = `M ${sx} ${sy} C ${sx + (rightwards ? bendX : -bendX)} ${sy}, ${ex + (rightwards ? -bendX : bendX)} ${ey}, ${ex} ${ey}`;
			}
			branchEdges.push({
				key: `sub-inner:${host.id}:${edge.from}->${edge.to}`,
				hostId: host.id,
				fromKey: from.key,
				toKey: to.key,
				d,
				tone,
			});
		}

		const total = sub.nodes.length;
		const done = sub.nodes.filter((each) => each.status === "done").length;
		const anyBlocked = sub.nodes.some((each) => each.status === "blocked");
		const anyDoing = sub.nodes.some((each) => each.status === "doing");
		const groupTone: InlineSubTether["tone"] =
			total > 0 && done === total ? "done" : anyBlocked ? "blocked" : anyDoing ? "active" : "idle";

		const finalHostPos = shifted.get(host.id)!;
		const tether = buildCalloutTether(
			host.id,
			{ x: finalHostPos.x, y: finalHostPos.y, w: mainWidth, h: hostHeight },
			box,
			groupTone,
		);

		groups.push({
			host,
			hostPos: finalHostPos,
			hostHeight,
			box,
			done,
			total,
			allDone: total > 0 && done === total,
			hasCustomOffset: hasCustomGroup || hasCustomItem,
			items,
			tether,
			branchEdges,
		});
	}

	const offsets = new Map<string, InlinePos>();
	for (const node of mainNodes) {
		const base = basePositions.get(node.id) ?? { x: node.x, y: node.y };
		const next = shifted.get(node.id) ?? base;
		if (next.x !== base.x || next.y !== base.y) {
			offsets.set(node.id, { x: next.x - base.x, y: next.y - base.y });
		}
	}

	return { positions: shifted, offsets, groups };
}
