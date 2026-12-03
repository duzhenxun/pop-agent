import type { CanvasNode } from "./types.ts";

export type LayoutStyle = "card" | "flowchart" | "kanban" | "mindmap" | "timeline" | "checklist" | "swimlane";

export type LayoutPos = { x: number; y: number };

export type DiagramBand = {
	key: string;
	x: number;
	y: number;
	w: number;
	h: number;
	label: string;
	variant: "swimlane" | "kanban" | "timeline" | "checklist";
	tone?: "todo" | "doing" | "blocked" | "done" | "accent";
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
		case "flowchart":
			return 220;
		case "kanban":
			return 232;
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
