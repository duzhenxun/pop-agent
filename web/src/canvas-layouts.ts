import type { CanvasLayoutStyle, CanvasNode } from "./types.ts";

export type LayoutStyle = CanvasLayoutStyle;

export type LayoutPos = { x: number; y: number };

export type DiagramBand = {
	key: string;
	x: number;
	y: number;
	w: number;
	h: number;
	label: string;
	variant: "swimlane" | "kanban" | "timeline" | "checklist" | "arch" | "radial" | "gantt" | "matrix" | "grouped";
	tone?: "todo" | "doing" | "blocked" | "done" | "accent" | "milestone" | "decision" | "risk" | "doc" | "task";
	count?: number;
	total?: number;
	stepNum?: number;
};

/** 不同视图下主图节点的真实宽度（与 canvas.css 中 `.style-*` 宽度严格一致） */
export function mainNodeWidthOf(style: LayoutStyle): number {
	switch (style) {
		case "checklist":
			return 440;
		case "mindmap":
			return 212;
		case "radial":
			return 216;
		case "flowchart":
		case "arch":
			return 220;
		case "kanban":
		case "matrix":
		case "grouped":
			return 232;
		case "gantt":
			return 236;
		default:
			return 240;
	}
}

/** 按依赖算每个节点的拓扑深度（最长前置链） */
export function computeNodeDepths(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
): Map<string, number> {
	const incoming = new Map<string, string[]>();
	for (const node of nodes) incoming.set(node.id, []);
	for (const edge of edges) incoming.get(edge.to)?.push(edge.from);
	const cache = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (id: string): number => {
		const hit = cache.get(id);
		if (hit !== undefined) return hit;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let depth = 0;
		for (const parent of incoming.get(id) ?? []) depth = Math.max(depth, depthOf(parent) + 1);
		visiting.delete(id);
		cache.set(id, depth);
		return depth;
	};
	const out = new Map<string, number>();
	for (const node of nodes) out.set(node.id, depthOf(node.id));
	return out;
}

/**
 * 最小二乘保序分块对齐（Pool-Adjacent-Violators）：
 * 在严格保证同列卡片间距 `>= gap` 的前提下，让每张卡尽量贴近上下游邻居的目标中线。
 */
function placeColumnAtTargets(
	ids: readonly string[],
	heightOf: (id: string) => number,
	wantTops: readonly number[],
	gap: number,
	minTop: number,
): Map<string, number> {
	type Block = { ids: string[]; offsets: number[]; span: number; topSum: number };
	const blocks: Block[] = ids.map((id, idx) => {
		const h = heightOf(id);
		return { ids: [id], offsets: [0], span: h, topSum: wantTops[idx] ?? minTop };
	});

	let i = 0;
	while (i < blocks.length - 1) {
		const curr = blocks[i]!;
		const next = blocks[i + 1]!;
		const currTop = Math.max(minTop, curr.topSum / curr.ids.length);
		const nextTop = Math.max(minTop, next.topSum / next.ids.length);
		if (currTop + curr.span + gap <= nextTop) {
			i += 1;
			continue;
		}
		const shift = curr.span + gap;
		let mergedTopSum = curr.topSum;
		const mergedOffsets = [...curr.offsets];
		next.ids.forEach((_id, k) => {
			const rel = shift + next.offsets[k]!;
			mergedOffsets.push(rel);
			const nextIdx = blocks.slice(0, i + 1).reduce((s, b) => s + b.ids.length, 0) + k;
			mergedTopSum += (wantTops[nextIdx] ?? minTop) - rel;
		});
		blocks.splice(i, 2, {
			ids: [...curr.ids, ...next.ids],
			offsets: mergedOffsets,
			span: shift + next.span,
			topSum: mergedTopSum,
		});
		if (i > 0) i -= 1;
	}

	const out = new Map<string, number>();
	for (const block of blocks) {
		const baseTop = Math.max(minTop, block.topSum / block.ids.length);
		block.ids.forEach((id, k) => {
			out.set(id, Math.round(baseTop + block.offsets[k]!));
		});
	}
	return out;
}

/**
 * 0. 卡片画布的对称规整排布（`tidyCardLayout`）：
 *   - 无依赖的多卡片池（≥4 张且 0 连线）：排成整齐的 2~3 列网格，不再堆成细长高塔；
 *   - 有依赖的 DAG：同列按上下游重心排序减少交叉，长跨度边自动挪到列顶外侧走廊，
 *     列内做正反三轮上下游中线对齐，使主链路平直、分支对称展开。
 */
export function tidyCardLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
): Map<string, LayoutPos> {
	const positions = new Map<string, LayoutPos>();
	if (nodes.length === 0) return positions;

	const CARD_W = mainNodeWidthOf("card");
	const COL_STEP = 312;
	const ROW_GAP = 24;
	const ORIGIN_X = 40;
	const ORIGIN_Y = 64;

	const validEdges = edges.filter(
		(e) => e.from !== e.to && nodes.some((n) => n.id === e.from) && nodes.some((n) => n.id === e.to),
	);

	// 纯平铺卡片（无任何依赖线且 ≥ 4 张）：按 2~3 列整齐网格排布
	if (validEdges.length === 0 && nodes.length >= 4) {
		const cols = nodes.length <= 6 ? 2 : 3;
		const ordered = [...nodes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
		const colHeights = Array.from({ length: cols }, () => ORIGIN_Y);
		ordered.forEach((node, idx) => {
			const col = idx % cols;
			const y = colHeights[col]!;
			positions.set(node.id, { x: ORIGIN_X + col * (CARD_W + 44), y });
			colHeights[col] = y + heightOf(node.id) + ROW_GAP;
		});
		return positions;
	}

	const depths = computeNodeDepths(nodes, validEdges);
	const parentsOf = new Map<string, string[]>();
	const childrenOf = new Map<string, string[]>();
	for (const node of nodes) {
		parentsOf.set(node.id, []);
		childrenOf.set(node.id, []);
	}
	for (const edge of validEdges) {
		parentsOf.get(edge.to)!.push(edge.from);
		childrenOf.get(edge.from)!.push(edge.to);
	}

	const byDepth = new Map<number, CanvasNode[]>();
	let maxDepth = 0;
	nodes.forEach((node, idx) => {
		const d = depths.get(node.id) ?? 0;
		maxDepth = Math.max(maxDepth, d);
		const list = byDepth.get(d) ?? [];
		list.push({ ...node, order: node.order ?? idx });
		byDepth.set(d, list);
	});
	const depthKeys = [...byDepth.keys()].sort((a, b) => a - b);

	// 识别跨越多列的长边起点（如第 0 列直连第 3 列），优先排在列顶外侧走廊，不横穿中间卡片
	const isLongCorridorSource = (id: string): boolean => {
		const d = depths.get(id) ?? 0;
		const kids = childrenOf.get(id) ?? [];
		if (kids.length === 0) return false;
		const minKidD = Math.min(...kids.map((k) => depths.get(k) ?? d));
		return minKidD >= d + 2;
	};

	for (const d of depthKeys) {
		byDepth.get(d)!.sort((a, b) => {
			const la = isLongCorridorSource(a.id) ? 0 : 1;
			const lb = isLongCorridorSource(b.id) ? 0 : 1;
			if (la !== lb) return la - lb;
			return (a.order ?? 0) - (b.order ?? 0);
		});
	}

	// 正反两轮重心排序减少连线交叉
	const rankOf = new Map<string, number>();
	const refreshRanks = () => {
		for (const d of depthKeys) {
			byDepth.get(d)!.forEach((n, idx) => rankOf.set(n.id, idx));
		}
	};
	refreshRanks();
	for (const d of depthKeys) {
		if (d === 0) continue;
		byDepth.get(d)!.sort((a, b) => {
			const pa = parentsOf.get(a.id) ?? [];
			const pb = parentsOf.get(b.id) ?? [];
			const avgA =
				pa.length > 0 ? pa.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / pa.length : (rankOf.get(a.id) ?? 0);
			const avgB =
				pb.length > 0 ? pb.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / pb.length : (rankOf.get(b.id) ?? 0);
			return avgA - avgB || (a.order ?? 0) - (b.order ?? 0);
		});
		refreshRanks();
	}
	for (let k = depthKeys.length - 2; k >= 0; k -= 1) {
		const d = depthKeys[k]!;
		byDepth.get(d)!.sort((a, b) => {
			const la = isLongCorridorSource(a.id) ? 0 : 1;
			const lb = isLongCorridorSource(b.id) ? 0 : 1;
			if (la !== lb) return la - lb;
			const ca = childrenOf.get(a.id) ?? [];
			const cb = childrenOf.get(b.id) ?? [];
			const avgA =
				ca.length > 0 ? ca.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / ca.length : (rankOf.get(a.id) ?? 0);
			const avgB =
				cb.length > 0 ? cb.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / cb.length : (rankOf.get(b.id) ?? 0);
			return avgA - avgB || (a.order ?? 0) - (b.order ?? 0);
		});
		refreshRanks();
	}

	// 先算最高一列作为水平中轴基准
	let maxStackH = 0;
	const stackHeightOf = new Map<number, number>();
	for (const d of depthKeys) {
		const col = byDepth.get(d)!;
		const h = col.reduce((s, n) => s + heightOf(n.id), 0) + Math.max(0, col.length - 1) * ROW_GAP;
		stackHeightOf.set(d, h);
		maxStackH = Math.max(maxStackH, h);
	}
	const spineCenterY = ORIGIN_Y + maxStackH / 2;

	const yOf = new Map<string, number>();
	for (const d of depthKeys) {
		const col = byDepth.get(d)!;
		let y = Math.max(ORIGIN_Y, Math.round(spineCenterY - (stackHeightOf.get(d) ?? 0) / 2));
		for (const n of col) {
			yOf.set(n.id, y);
			y += heightOf(n.id) + ROW_GAP;
		}
	}

	const centerOf = (id: string) => (yOf.get(id) ?? ORIGIN_Y) + heightOf(id) / 2;

	// 正向、反向、再正向三轮中线对齐，既让下游对准父卡中点，又让起点对准分支扇面中点
	const alignColumn = (d: number, useParents: boolean, useChildren: boolean) => {
		const col = byDepth.get(d)!;
		const ids = col.map((n) => n.id);
		const wantTops = col.map((n) => {
			if (isLongCorridorSource(n.id) && (parentsOf.get(n.id)?.length ?? 0) === 0) {
				return ORIGIN_Y;
			}
			const refs: number[] = [];
			if (useParents) {
				for (const p of parentsOf.get(n.id) ?? []) refs.push(centerOf(p));
			}
			if (useChildren) {
				for (const c of childrenOf.get(n.id) ?? []) refs.push(centerOf(c));
			}
			if (refs.length === 0) return yOf.get(n.id) ?? ORIGIN_Y;
			const targetMid = refs.reduce((s, v) => s + v, 0) / refs.length;
			return targetMid - heightOf(n.id) / 2;
		});
		const solved = placeColumnAtTargets(ids, heightOf, wantTops, ROW_GAP, ORIGIN_Y);
		for (const [id, y] of solved) yOf.set(id, y);
	};

	for (let k = 1; k < depthKeys.length; k += 1) alignColumn(depthKeys[k]!, true, false);
	for (let k = depthKeys.length - 2; k >= 0; k -= 1) alignColumn(depthKeys[k]!, true, true);
	for (let k = 1; k < depthKeys.length; k += 1) alignColumn(depthKeys[k]!, true, true);

	// 整体平移使最高点贴回 ORIGIN_Y，避免上方留白过大
	let minY = Number.POSITIVE_INFINITY;
	for (const y of yOf.values()) minY = Math.min(minY, y);
	const shiftY = Number.isFinite(minY) ? ORIGIN_Y - minY : 0;

	for (const d of depthKeys) {
		const x = ORIGIN_X + d * COL_STEP;
		for (const node of byDepth.get(d)!) {
			positions.set(node.id, { x, y: Math.max(ORIGIN_Y, (yOf.get(node.id) ?? ORIGIN_Y) + shiftY) });
		}
	}
	return positions;
}

/**
 * 判断当前卡片坐标是否仍是旧版服务端「每列无脑顶边对齐（y=64, x=40+320*d）」的未经手拖状态。
 * 若命中，则前端直接采用 `tidyCardLayout` 对称规整坐标（且首次手拖时整批固化），无需用户手动点整理。
 */
export function isLegacyCeilingCardLayout(nodes: readonly CanvasNode[]): boolean {
	if (nodes.length < 2) return false;
	const minYByX = new Map<number, number>();
	for (const node of nodes) {
		if ((node.x - 40) % 320 !== 0 || node.x < 40) return false;
		const prev = minYByX.get(node.x);
		minYByX.set(node.x, prev === undefined ? node.y : Math.min(prev, node.y));
	}
	if (minYByX.size < 2) return nodes.length >= 4;
	for (const topY of minYByX.values()) {
		if (topY !== 64) return false;
	}
	return true;
}

/**
 * 1. 纵向流程图（`flowchart`）：自上而下分层，适合看代码调用链、分支决策、接口与测试链路。
 * 同层节点按父节点横坐标均值排序并居中对齐，层间预留充足纵向连线通道。
 */
export function flowchartLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	if (nodes.length === 0) return { positions, bands: [] };

	const NODE_W = mainNodeWidthOf("flowchart");
	const COL_GAP = 42;
	const ROW_GAP = 64;
	const TOP = 64;

	const depths = computeNodeDepths(nodes, edges);
	const parentsOf = new Map<string, string[]>();
	for (const node of nodes) parentsOf.set(node.id, []);
	for (const edge of edges) {
		if (parentsOf.has(edge.to) && edge.from !== edge.to) {
			parentsOf.get(edge.to)!.push(edge.from);
		}
	}

	const rows = new Map<number, CanvasNode[]>();
	let maxRowCount = 1;
	for (const node of nodes) {
		const d = depths.get(node.id) ?? 0;
		const list = rows.get(d) ?? [];
		list.push(node);
		rows.set(d, list);
		maxRowCount = Math.max(maxRowCount, list.length);
	}

	const sortedDepths = [...rows.keys()].sort((a, b) => a - b);
	const totalSpanW = maxRowCount * NODE_W + (maxRowCount - 1) * COL_GAP;
	const axisCenterX = 40 + Math.max(NODE_W, totalSpanW) / 2;

	let cursorY = TOP;
	for (const depth of sortedDepths) {
		const group = rows.get(depth)!;
		// 按上游父节点的横坐标均值排序，显著减少纵向跨层连线交叉
		group.sort((a, b) => {
			const pa = (parentsOf.get(a.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const pb = (parentsOf.get(b.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const avgA = pa.length > 0 ? pa.reduce((s, v) => s + v, 0) / pa.length : Number.POSITIVE_INFINITY;
			const avgB = pb.length > 0 ? pb.reduce((s, v) => s + v, 0) / pb.length : Number.POSITIVE_INFINITY;
			if (avgA !== avgB) return avgA - avgB;
			return (a.order ?? 0) - (b.order ?? 0);
		});

		const rowW = group.length * NODE_W + (group.length - 1) * COL_GAP;
		const startX = Math.round(axisCenterX - rowW / 2);
		let maxH = 0;
		group.forEach((node, idx) => {
			const h = heightOf(node.id);
			maxH = Math.max(maxH, h);
			positions.set(node.id, { x: startX + idx * (NODE_W + COL_GAP), y: cursorY });
		});
		cursorY += maxH + ROW_GAP;
	}

	return { positions, bands: [] };
}

/**
 * 2. 状态看板（`kanban`）：按 待办 / 进行中 / 卡住 / 已完成 分四列，适合日常开发推进与测试跟进。
 */
export function kanbanLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	labels: { todo: string; doing: string; blocked: string; done: string },
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	const CARD_W = mainNodeWidthOf("kanban");
	const PAD_X = 12;
	const COL_W = CARD_W + PAD_X * 2;
	const COL_GAP = 16;
	const HEAD_H = 42;
	const CARD_GAP = 12;
	const PAD_BOTTOM = 16;
	const LEFT = 40;
	const TOP = 64;

	const columns: { status: "todo" | "doing" | "blocked" | "done"; label: string }[] = [
		{ status: "todo", label: labels.todo },
		{ status: "doing", label: labels.doing },
		{ status: "blocked", label: labels.blocked },
		{ status: "done", label: labels.done },
	];

	// 先算每列高度，让四列看板底边保持统一最低高度、视觉整齐
	const colItems = columns.map((col) => ordered.filter((n) => n.status === col.status));
	let maxColH = 220;
	colItems.forEach((items, colIdx) => {
		const colX = LEFT + colIdx * (COL_W + COL_GAP);
		let y = TOP + HEAD_H;
		for (const item of items) {
			positions.set(item.id, { x: colX + PAD_X, y });
			y += heightOf(item.id) + CARD_GAP;
		}
		const h = Math.max(180, y - TOP - (items.length > 0 ? CARD_GAP : 0) + PAD_BOTTOM);
		maxColH = Math.max(maxColH, h);
	});

	columns.forEach((col, colIdx) => {
		const items = colItems[colIdx]!;
		bands.push({
			key: `kanban-${col.status}`,
			x: LEFT + colIdx * (COL_W + COL_GAP),
			y: TOP,
			w: COL_W,
			h: maxColH,
			label: col.label,
			variant: "kanban",
			tone: col.status,
			count: items.length,
		});
	});

	return { positions, bands };
}

/**
 * 3. 阶段时间线（`timeline`）：按依赖阶段从左往右推进，顶部带连续时间轴与阶段编号列。
 */
export function timelineLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	stagePrefix: string,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	const CARD_W = mainNodeWidthOf("timeline");
	const COL_STEP = 304;
	const TOP = 64;
	const HEAD_SPACE = 46;
	const GAP = 18;
	const LEFT = 40;

	const cursor = new Map<number, number>();
	const countByDepth = new Map<number, number>();
	const doneByDepth = new Map<number, number>();
	let maxBottom = TOP + HEAD_SPACE + 120;

	for (const node of ordered) {
		const depth = depths.get(node.id) ?? 0;
		const y = cursor.get(depth) ?? TOP + HEAD_SPACE;
		positions.set(node.id, { x: LEFT + depth * COL_STEP, y });
		const nextY = y + heightOf(node.id) + GAP;
		cursor.set(depth, nextY);
		maxBottom = Math.max(maxBottom, nextY);
		countByDepth.set(depth, (countByDepth.get(depth) ?? 0) + 1);
		if (node.status === "done") doneByDepth.set(depth, (doneByDepth.get(depth) ?? 0) + 1);
	}

	const allDepths = [...countByDepth.keys()].sort((a, b) => a - b);
	allDepths.forEach((depth, idx) => {
		const total = countByDepth.get(depth) ?? 0;
		const done = doneByDepth.get(depth) ?? 0;
		bands.push({
			key: `timeline-stage-${depth}`,
			x: LEFT + depth * COL_STEP - 10,
			y: TOP,
			w: CARD_W + 20,
			h: maxBottom - TOP + 6,
			label: `${stagePrefix} ${idx + 1}`,
			variant: "timeline",
			tone: total > 0 && done === total ? "done" : done > 0 ? "doing" : "todo",
			count: done,
			total,
			stepNum: idx + 1,
		});
	});

	return { positions, bands };
}

/**
 * 4. 待办核对单（`checklist`）：宽幅单列清单纸，顶部带总体完成进度，每行带可直接点击勾选的复选框。
 */
export function checklistLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	sheetLabel: string,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	if (nodes.length === 0) return { positions, bands: [] };

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	const ROW_W = mainNodeWidthOf("checklist");
	const LEFT = 56;
	const TOP = 64;
	const HEAD_H = 48;
	const GAP = 10;
	const PAD_X = 16;
	const PAD_BOTTOM = 16;

	let y = TOP + HEAD_H;
	for (const node of ordered) {
		positions.set(node.id, { x: LEFT, y });
		y += heightOf(node.id) + GAP;
	}

	const done = nodes.filter((n) => n.status === "done").length;
	const bands: DiagramBand[] = [
		{
			key: "checklist-sheet",
			x: LEFT - PAD_X,
			y: TOP,
			w: ROW_W + PAD_X * 2,
			h: y - TOP - GAP + PAD_BOTTOM,
			label: sheetLabel,
			variant: "checklist",
			tone: done === nodes.length ? "done" : "accent",
			count: done,
			total: nodes.length,
		},
	];

	return { positions, bands };
}

/**
 * 5. 架构分层图（`arch`）：自上而下按依赖层级铺开为清晰水平分层框（Layer 01 / 02 / ...），
 * 每层内卡片居中对齐，层间预留垂直连线通道，适合系统架构、技术方案与模块分层评审。
 */
export function archLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	layerPrefix: string,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const NODE_W = mainNodeWidthOf("arch");
	const COL_GAP = 32;
	const BAND_PAD_X = 24;
	const BAND_HEAD_H = 38;
	const BAND_PAD_BOTTOM = 18;
	const LAYER_GAP = 42;
	const LEFT = 40;
	const TOP = 64;

	const depths = computeNodeDepths(nodes, edges);
	const parentsOf = new Map<string, string[]>();
	for (const node of nodes) parentsOf.set(node.id, []);
	for (const edge of edges) {
		if (parentsOf.has(edge.to) && edge.from !== edge.to) parentsOf.get(edge.to)!.push(edge.from);
	}

	const rows = new Map<number, CanvasNode[]>();
	let maxRowCount = 1;
	for (const node of nodes) {
		const d = depths.get(node.id) ?? 0;
		const list = rows.get(d) ?? [];
		list.push(node);
		rows.set(d, list);
		maxRowCount = Math.max(maxRowCount, list.length);
	}

	const sortedDepths = [...rows.keys()].sort((a, b) => a - b);
	const bandW = Math.max(NODE_W + BAND_PAD_X * 2, maxRowCount * NODE_W + (maxRowCount - 1) * COL_GAP + BAND_PAD_X * 2);
	const centerX = LEFT + bandW / 2;

	let cursorY = TOP;
	sortedDepths.forEach((depth, layerIdx) => {
		const group = rows.get(depth)!;
		group.sort((a, b) => {
			const pa = (parentsOf.get(a.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const pb = (parentsOf.get(b.id) ?? [])
				.map((id) => positions.get(id)?.x)
				.filter((v): v is number => v !== undefined);
			const avgA = pa.length > 0 ? pa.reduce((s, v) => s + v, 0) / pa.length : Number.POSITIVE_INFINITY;
			const avgB = pb.length > 0 ? pb.reduce((s, v) => s + v, 0) / pb.length : Number.POSITIVE_INFINITY;
			return avgA - avgB || (a.order ?? 0) - (b.order ?? 0);
		});

		const rowW = group.length * NODE_W + (group.length - 1) * COL_GAP;
		const startX = Math.round(centerX - rowW / 2);
		let maxH = 0;
		let done = 0;
		group.forEach((node, idx) => {
			const h = heightOf(node.id);
			maxH = Math.max(maxH, h);
			if (node.status === "done") done += 1;
			positions.set(node.id, { x: startX + idx * (NODE_W + COL_GAP), y: cursorY + BAND_HEAD_H });
		});

		const bandH = BAND_HEAD_H + maxH + BAND_PAD_BOTTOM;
		bands.push({
			key: `arch-layer-${depth}`,
			x: LEFT,
			y: cursorY,
			w: bandW,
			h: bandH,
			label: `${layerPrefix} ${layerIdx + 1}`,
			variant: "arch",
			tone: done === group.length ? "done" : done > 0 ? "doing" : "accent",
			count: done,
			total: group.length,
			stepNum: layerIdx + 1,
		});
		cursorY += bandH + LAYER_GAP;
	});

	return { positions, bands };
}

/**
 * 6. 星系辐射图（`radial`）：核心节点居圆心，下游按依赖层级沿同心圆轨道向四周放射展开，
 * 彻底打破横平竖直网格，适合架构全景、发散脑暴与汇报展示。
 */
export function radialLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	ringPrefix: string,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const NODE_W = mainNodeWidthOf("radial");
	const depths = computeNodeDepths(nodes, edges);
	const parentsOf = new Map<string, string[]>();
	for (const node of nodes) parentsOf.set(node.id, []);
	for (const edge of edges) {
		if (parentsOf.has(edge.to) && edge.from !== edge.to) parentsOf.get(edge.to)!.push(edge.from);
	}

	const rings = new Map<number, CanvasNode[]>();
	for (const node of nodes) {
		const d = depths.get(node.id) ?? 0;
		const list = rings.get(d) ?? [];
		list.push(node);
		rings.set(d, list);
	}
	const sortedDepths = [...rings.keys()].sort((a, b) => a - b);

	// 估算每圈半径：保证同圈相邻节点弧长充足不互压
	const ringRadii = new Map<number, number>();
	let prevR = 0;
	for (const depth of sortedDepths) {
		const group = rings.get(depth)!;
		if (depth === 0 && group.length === 1) {
			ringRadii.set(depth, 0);
			prevR = 0;
			continue;
		}
		const maxH = group.reduce((m, n) => Math.max(m, heightOf(n.id)), 92);
		const slotArc = Math.hypot(NODE_W * 0.85, maxH * 0.9) + 34;
		const minByCircumference = group.length > 1 ? (group.length * slotArc) / (2 * Math.PI) : 0;
		const minStep = prevR === 0 ? 270 : prevR + 245;
		const r = Math.round(Math.max(minStep, minByCircumference));
		ringRadii.set(depth, r);
		prevR = r;
	}

	const maxR = Math.max(260, prevR);
	const cx = maxR + NODE_W / 2 + 72;
	const cy = maxR + 120;
	const angleOf = new Map<string, number>();

	for (const depth of sortedDepths) {
		const group = rings.get(depth)!;
		const r = ringRadii.get(depth) ?? 0;
		if (r === 0) {
			const node = group[0]!;
			const h = heightOf(node.id);
			positions.set(node.id, { x: Math.round(cx - NODE_W / 2), y: Math.round(cy - h / 2) });
			angleOf.set(node.id, -Math.PI / 2);
			continue;
		}

		// 按上游父节点角度均值排序，显著减少辐射连线交叉
		group.sort((a, b) => {
			const pa = (parentsOf.get(a.id) ?? [])
				.map((id) => angleOf.get(id))
				.filter((v): v is number => v !== undefined);
			const pb = (parentsOf.get(b.id) ?? [])
				.map((id) => angleOf.get(id))
				.filter((v): v is number => v !== undefined);
			const avgA = pa.length > 0 ? pa.reduce((s, v) => s + v, 0) / pa.length : Number.POSITIVE_INFINITY;
			const avgB = pb.length > 0 ? pb.reduce((s, v) => s + v, 0) / pb.length : Number.POSITIVE_INFINITY;
			return avgA - avgB || (a.order ?? 0) - (b.order ?? 0);
		});

		const baseAngle = -Math.PI / 2 + (depth % 2 === 0 ? 0.14 : 0);
		const step = (2 * Math.PI) / group.length;
		group.forEach((node, idx) => {
			const angle = baseAngle + idx * step;
			angleOf.set(node.id, angle);
			const h = heightOf(node.id);
			positions.set(node.id, {
				x: Math.round(cx + Math.cos(angle) * r - NODE_W / 2),
				y: Math.round(cy + Math.sin(angle) * r - h / 2),
			});
		});

		bands.push({
			key: `radial-ring-${depth}`,
			x: Math.round(cx - r),
			y: Math.round(cy - r),
			w: r * 2,
			h: r * 2,
			label: `${ringPrefix} ${depth}`,
			variant: "radial",
			stepNum: depth,
		});
	}

	return { positions, bands };
}

/**
 * 7. 甘特图（`gantt`）：每项任务独占一行，按依赖拓扑阶梯从左向右展开，
 * 顶部带阶段标尺列与进度统计，清晰呈现关键路径、先后跨度与并行窗口。
 */
export function ganttLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	phasePrefix: string,
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const CARD_W = mainNodeWidthOf("gantt");
	const COL_STEP = 264;
	const ROW_GAP = 16;
	const HEAD_H = 44;
	const PAD_BOTTOM = 20;
	const LEFT = 40;
	const TOP = 64;

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	let maxDepth = 0;
	const totalByDepth = new Map<number, number>();
	const doneByDepth = new Map<number, number>();
	let y = TOP + HEAD_H;
	for (const node of ordered) {
		const d = depths.get(node.id) ?? 0;
		maxDepth = Math.max(maxDepth, d);
		positions.set(node.id, { x: LEFT + d * COL_STEP + 10, y });
		y += heightOf(node.id) + ROW_GAP;
		totalByDepth.set(d, (totalByDepth.get(d) ?? 0) + 1);
		if (node.status === "done") doneByDepth.set(d, (doneByDepth.get(d) ?? 0) + 1);
	}

	const totalH = Math.max(200, y - TOP - ROW_GAP + PAD_BOTTOM);
	for (let d = 0; d <= maxDepth; d += 1) {
		const total = totalByDepth.get(d) ?? 0;
		const done = doneByDepth.get(d) ?? 0;
		bands.push({
			key: `gantt-phase-${d}`,
			x: LEFT + d * COL_STEP,
			y: TOP,
			w: CARD_W + 20,
			h: totalH,
			label: `${phasePrefix} ${d + 1}`,
			variant: "gantt",
			tone: total > 0 && done === total ? "done" : done > 0 ? "doing" : "todo",
			count: done,
			total,
			stepNum: d + 1,
		});
	}

	return { positions, bands };
}

/**
 * 8. 四象限矩阵（`matrix`）：2×2 决策与风险矩阵，自动归类到
 * 「核心拍板与里程碑 / 重点推进执行 / 风险与阻塞防线 / 参考与待办沉淀」四个象限。
 */
export function matrixLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	labels: { q1: string; q2: string; q3: string; q4: string },
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	const CARD_W = mainNodeWidthOf("matrix");
	const CARD_GAP_X = 14;
	const CARD_GAP_Y = 12;
	const PAD_X = 16;
	const HEAD_H = 42;
	const PAD_BOTTOM = 16;
	const QUAD_GAP = 18;
	const LEFT = 40;
	const TOP = 64;

	const buckets: [CanvasNode[], CanvasNode[], CanvasNode[], CanvasNode[]] = [[], [], [], []];
	for (const node of ordered) {
		const kind = node.kind ?? "task";
		if (kind === "risk" || node.status === "blocked") {
			buckets[2].push(node);
		} else if (kind === "decision" || kind === "milestone") {
			buckets[0].push(node);
		} else if (node.status === "doing" || (kind === "task" && node.status === "todo")) {
			buckets[1].push(node);
		} else {
			buckets[3].push(node);
		}
	}

	const quadW = CARD_W * 2 + CARD_GAP_X + PAD_X * 2;
	const placeQuad = (items: readonly CanvasNode[], originX: number, originY: number): number => {
		const colY = [originY + HEAD_H, originY + HEAD_H];
		for (const node of items) {
			const col = colY[0]! <= colY[1]! ? 0 : 1;
			positions.set(node.id, {
				x: originX + PAD_X + col * (CARD_W + CARD_GAP_X),
				y: colY[col]!,
			});
			colY[col] = colY[col]! + heightOf(node.id) + CARD_GAP_Y;
		}
		const maxBottom = Math.max(colY[0]!, colY[1]!);
		return Math.max(196, maxBottom - originY - (items.length > 0 ? CARD_GAP_Y : 0) + PAD_BOTTOM);
	};

	const h0 = placeQuad(buckets[0], LEFT, TOP);
	const h1 = placeQuad(buckets[1], LEFT + quadW + QUAD_GAP, TOP);
	const topRowH = Math.max(h0, h1);

	const row2Y = TOP + topRowH + QUAD_GAP;
	const h2 = placeQuad(buckets[2], LEFT, row2Y);
	const h3 = placeQuad(buckets[3], LEFT + quadW + QUAD_GAP, row2Y);
	const botRowH = Math.max(h2, h3);

	const specs: {
		key: string;
		x: number;
		y: number;
		h: number;
		label: string;
		tone: DiagramBand["tone"];
		count: number;
	}[] = [
		{ key: "matrix-q1", x: LEFT, y: TOP, h: topRowH, label: labels.q1, tone: "decision", count: buckets[0].length },
		{
			key: "matrix-q2",
			x: LEFT + quadW + QUAD_GAP,
			y: TOP,
			h: topRowH,
			label: labels.q2,
			tone: "doing",
			count: buckets[1].length,
		},
		{ key: "matrix-q3", x: LEFT, y: row2Y, h: botRowH, label: labels.q3, tone: "risk", count: buckets[2].length },
		{
			key: "matrix-q4",
			x: LEFT + quadW + QUAD_GAP,
			y: row2Y,
			h: botRowH,
			label: labels.q4,
			tone: "doc",
			count: buckets[3].length,
		},
	];

	for (const spec of specs) {
		bands.push({
			key: spec.key,
			x: spec.x,
			y: spec.y,
			w: quadW,
			h: spec.h,
			label: spec.label,
			variant: "matrix",
			tone: spec.tone,
			count: spec.count,
		});
	}

	return { positions, bands };
}

/**
 * 9. 按类型分组板（`grouped`）：按 决策 / 里程碑 / 风险 / 任务 / 参考 语义分栏归类，
 * 只渲染非空分组列，与按状态的「看板」形成互补。
 */
export function groupedByKindLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
	labels: { decision: string; milestone: string; risk: string; task: string; doc: string },
): { positions: Map<string, LayoutPos>; bands: DiagramBand[] } {
	const positions = new Map<string, LayoutPos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const depths = computeNodeDepths(nodes, edges);
	const ordered = [...nodes].sort(
		(a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0) || (a.order ?? 0) - (b.order ?? 0),
	);

	const CARD_W = mainNodeWidthOf("grouped");
	const PAD_X = 12;
	const COL_W = CARD_W + PAD_X * 2;
	const COL_GAP = 16;
	const HEAD_H = 42;
	const CARD_GAP = 12;
	const PAD_BOTTOM = 16;
	const LEFT = 40;
	const TOP = 64;

	const defs: { kind: "decision" | "milestone" | "risk" | "task" | "doc"; label: string }[] = [
		{ kind: "decision", label: labels.decision },
		{ kind: "milestone", label: labels.milestone },
		{ kind: "risk", label: labels.risk },
		{ kind: "task", label: labels.task },
		{ kind: "doc", label: labels.doc },
	];

	const activeCols = defs
		.map((def) => ({
			...def,
			items: ordered.filter((n) => (n.kind ?? "task") === def.kind),
		}))
		.filter((col) => col.items.length > 0);

	let maxColH = 220;
	activeCols.forEach((col, colIdx) => {
		const colX = LEFT + colIdx * (COL_W + COL_GAP);
		let y = TOP + HEAD_H;
		for (const item of col.items) {
			positions.set(item.id, { x: colX + PAD_X, y });
			y += heightOf(item.id) + CARD_GAP;
		}
		const h = Math.max(180, y - TOP - CARD_GAP + PAD_BOTTOM);
		maxColH = Math.max(maxColH, h);
	});

	activeCols.forEach((col, colIdx) => {
		bands.push({
			key: `grouped-${col.kind}`,
			x: LEFT + colIdx * (COL_W + COL_GAP),
			y: TOP,
			w: COL_W,
			h: maxColH,
			label: col.label,
			variant: "grouped",
			tone: col.kind,
			count: col.items.length,
		});
	});

	return { positions, bands };
}

export type LayoutRecommendation = {
	style: LayoutStyle;
	reasonZh: string;
	reasonEn: string;
};

/**
 * 按画布内容（目标文案 + 节点语义分布 + 依赖拓扑结构）自动推荐最契合的默认视图。
 *
 * 刻意不依赖实时变化的 `node.status`（todo/doing/done），
 * 防止任务执行推进过程中画布突然自动切换布局打断视线。
 */
export function recommendLayoutStyle(input: {
	goal?: string;
	nodes: readonly CanvasNode[];
	edges: readonly { from: string; to: string }[];
}): LayoutRecommendation {
	const { nodes } = input;
	if (nodes.length === 0) {
		return { style: "card", reasonZh: "默认自由卡片画布", reasonEn: "Default freeform card canvas" };
	}

	const goalText = (input.goal ?? "").toLowerCase();
	const allText = `${goalText} ${nodes.map((n) => n.title).join(" ")}`.toLowerCase();
	const nodeIds = new Set(nodes.map((n) => n.id));
	const validEdges = input.edges.filter((e) => e.from !== e.to && nodeIds.has(e.from) && nodeIds.has(e.to));

	// 1. 优先识别目标语义中明确指向的图谱类型
	if (/(清单|核对|自测|检查项|验收项|cr\s*检查|上线检查|checklist|check\s*list)/i.test(goalText)) {
		return {
			style: "checklist",
			reasonZh: "目标偏向核对检查清单",
			reasonEn: "Goal describes a verification checklist",
		};
	}
	if (/(看板|kanban|sprint|迭代跟踪|状态跟踪|需求池)/i.test(goalText)) {
		return { style: "kanban", reasonZh: "目标偏向状态看板推进", reasonEn: "Goal describes status tracking board" };
	}
	if (/(四象限|象限|矩阵|优先级评审|重要紧急|matrix)/i.test(goalText)) {
		return { style: "matrix", reasonZh: "目标偏向四象限决策评估", reasonEn: "Goal describes a 2x2 priority matrix" };
	}
	if (/(甘特|gantt|工期|排期表|档期|关键路径)/i.test(goalText)) {
		return { style: "gantt", reasonZh: "目标偏向排期与关键路径", reasonEn: "Goal describes schedule & critical path" };
	}
	if (/(时间线|路线图|roadmap|灰度发布|发布节奏|阶段推进|timeline)/i.test(goalText)) {
		return { style: "timeline", reasonZh: "目标偏向阶段时间线推进", reasonEn: "Goal describes phased timeline rollout" };
	}
	if (/(架构|分层|系统设计|技术方案|模块分层|architecture|layered)/i.test(goalText)) {
		return { style: "arch", reasonZh: "目标偏向系统分层架构", reasonEn: "Goal describes layered architecture" };
	}
	if (/(辐射|星图|全景图|中心发散|radial)/i.test(goalText)) {
		return { style: "radial", reasonZh: "目标偏向中心辐射全景", reasonEn: "Goal describes a radial overview" };
	}
	if (/(思维导图|脑图|脑暴|头脑风暴|模块梳理|知识树|mind\s*map|brainstorm)/i.test(goalText)) {
		return { style: "mindmap", reasonZh: "目标偏向主题拆解导图", reasonEn: "Goal describes brainstorming mind map" };
	}
	if (/(泳道|联调|多端|跨端|前后端|协作分工|swimlane)/i.test(goalText)) {
		return { style: "swimlane", reasonZh: "目标偏向多轨并行协作", reasonEn: "Goal describes multi-track swimlanes" };
	}
	if (/(流程图|调用链|状态机|审批流|主链路|测试链路|flowchart|workflow)/i.test(goalText)) {
		return { style: "flowchart", reasonZh: "目标偏向流程与调用链路", reasonEn: "Goal describes a workflow or call flow" };
	}
	if (/(按类型|分类盘点|归类整理|语义分类)/i.test(goalText)) {
		return { style: "grouped", reasonZh: "目标偏向按节点类型归类", reasonEn: "Goal describes grouping by node kind" };
	}

	// 2. 无显式指定时，根据节点语义分布与依赖图拓扑自动推断
	const kindCounts = new Map<string, number>();
	for (const node of nodes) {
		const k = node.kind ?? "task";
		kindCounts.set(k, (kindCounts.get(k) ?? 0) + 1);
	}
	const nonTaskKinds = [...kindCounts.keys()].filter((k) => k !== "task").length;
	const hasDecision = (kindCounts.get("decision") ?? 0) > 0;
	const hasMilestone = (kindCounts.get("milestone") ?? 0) > 0;
	const hasRisk = (kindCounts.get("risk") ?? 0) > 0;

	// 无依赖连线：区分核对单 / 按类型盘点 / 网格卡片
	if (validEdges.length === 0) {
		if (nonTaskKinds >= 3 && nodes.length >= 4) {
			return {
				style: "grouped",
				reasonZh: "无连线且包含多种语义类型，适合按类型分栏盘点",
				reasonEn: "Unlinked nodes across multiple kinds fit kind columns",
			};
		}
		if (
			nodes.length >= 4 &&
			((kindCounts.get("task") ?? 0) / nodes.length >= 0.8 || /(检查|核对|清单|验证|确认|回归)/.test(allText))
		) {
			return {
				style: "checklist",
				reasonZh: "平铺待办项无依赖连线，适合清单逐项核对",
				reasonEn: "Flat list of tasks fits an interactive checklist",
			};
		}
		return {
			style: "card",
			reasonZh: "自由平铺节点，适合卡片画布",
			reasonEn: "Freeform unlinked items fit the card grid",
		};
	}

	// 计算图拓扑指标
	const inDeg = new Map<string, number>();
	const outDeg = new Map<string, number>();
	const adj = new Map<string, Set<string>>();
	for (const node of nodes) {
		inDeg.set(node.id, 0);
		outDeg.set(node.id, 0);
		adj.set(node.id, new Set());
	}
	for (const edge of validEdges) {
		outDeg.set(edge.from, (outDeg.get(edge.from) ?? 0) + 1);
		inDeg.set(edge.to, (inDeg.get(edge.to) ?? 0) + 1);
		adj.get(edge.from)!.add(edge.to);
		adj.get(edge.to)!.add(edge.from);
	}

	const depths = computeNodeDepths(nodes, validEdges);
	let maxDepth = 0;
	const depthCounts = new Map<number, number>();
	for (const d of depths.values()) {
		maxDepth = Math.max(maxDepth, d);
		depthCounts.set(d, (depthCounts.get(d) ?? 0) + 1);
	}
	const maxWidthAtDepth = Math.max(1, ...depthCounts.values());

	let rootCount = 0;
	let maxIn = 0;
	let maxOut = 0;
	for (const node of nodes) {
		const ind = inDeg.get(node.id) ?? 0;
		const outd = outDeg.get(node.id) ?? 0;
		if (ind === 0) rootCount += 1;
		maxIn = Math.max(maxIn, ind);
		maxOut = Math.max(maxOut, outd);
	}

	// 无向连通分量统计（判断是否存在多条独立并行轨道）
	const visited = new Set<string>();
	const compSizes: number[] = [];
	for (const node of nodes) {
		if (visited.has(node.id)) continue;
		const queue = [node.id];
		visited.add(node.id);
		let size = 0;
		while (queue.length > 0) {
			const cur = queue.shift()!;
			size += 1;
			for (const nb of adj.get(cur) ?? []) {
				if (!visited.has(nb)) {
					visited.add(nb);
					queue.push(nb);
				}
			}
		}
		compSizes.push(size);
	}
	const multiNodeTracks = compSizes.filter((s) => s >= 2).length;

	// A) 多条独立并行链路 → 泳道
	if (multiNodeTracks >= 2) {
		return {
			style: "swimlane",
			reasonZh: `检测到 ${multiNodeTracks} 条独立并行链路，适合泳道分轨展示`,
			reasonEn: `Detected ${multiNodeTracks} parallel tracks — swimlanes fit best`,
		};
	}

	// B) 纯单根发散树（无汇聚）：浅层星型 → 辐射图；多级分支 → 导图
	const isSingleRootTree = rootCount === 1 && maxIn <= 1;
	if (isSingleRootTree && maxOut >= 3) {
		if (maxDepth === 1 || (maxDepth === 2 && nodes.length >= 6 && maxOut >= 4)) {
			return {
				style: "radial",
				reasonZh: "单核心多方向辐射结构，适合星系辐射图",
				reasonEn: "Hub-and-spoke structure fits a radial map",
			};
		}
		return {
			style: "mindmap",
			reasonZh: "单根多级树状拆解，适合思维导图",
			reasonEn: "Multi-level topic tree fits a mind map",
		};
	}

	// C) 带决策或风险防线的分叉汇聚 DAG → 流程图
	const hasForkMerge = maxOut >= 2 && maxIn >= 2;
	if (hasDecision || (hasForkMerge && hasRisk)) {
		return {
			style: "flowchart",
			reasonZh: "包含决策/分叉汇聚流程，适合纵向流程图展示",
			reasonEn: "Branching & decision DAG fits a top-down flowchart",
		};
	}

	// D) 多阶段推进且含里程碑或深链：多并行节点 → 时间线；阶梯推进 → 甘特图
	if (maxDepth >= 3 && (hasMilestone || nodes.length >= 5)) {
		if (maxWidthAtDepth >= 3) {
			return {
				style: "timeline",
				reasonZh: "多阶段并行推进结构，适合阶段时间线",
				reasonEn: "Multi-phase parallel milestones fit a timeline",
			};
		}
		return {
			style: "gantt",
			reasonZh: "存在明确先后阶段跨度，适合甘特阶梯图",
			reasonEn: "Sequential phased steps fit a stepped Gantt view",
		};
	}

	// E) 一般分叉汇聚流程 → 流程图
	if (hasForkMerge) {
		return {
			style: "flowchart",
			reasonZh: "存在分叉与汇聚依赖，适合流程图",
			reasonEn: "Fork-join dependencies fit a flowchart",
		};
	}

	// F) 默认自由卡片画布
	return {
		style: "card",
		reasonZh: "通用依赖规划，使用自由卡片画布",
		reasonEn: "General plan fits the freeform card canvas",
	};
}
