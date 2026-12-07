/**
 * 画布：agent 把「接下来要做什么」画成一张图（纯函数 + 窄端口）。
 *
 * 分层和 `session/appearance.ts`、`cron/tool.ts` 一样：**排布、校验、文档操作都留在宿主**，
 * 引擎层只负责把模型的参数递进来（见 `engine/pi-canvas-tool.ts`）。
 * 这样"节点怎么排、什么算合法"能单测，也不让引擎认识快照和文件。
 *
 * 三条硬规则（都是为了让图"能用"而不是"能看"）：
 *   1. **坐标是服务端算的**：模型只给 title / 依赖，不给 x/y —— 让它摆位置必然摆成一片乱码；
 *   2. **按依赖分层**：没有前置的排最左，每条依赖往右推一层（最长路径），同层竖着排；
 *   3. **有上限**：40 个节点 / 80 条边。超出就截断并如实告诉模型，而不是画一张看不清的图。
 */
import type {
	CanvasArtifact,
	CanvasDoc,
	CanvasEdge,
	CanvasEdgeSide,
	CanvasLayoutStyle,
	CanvasNode,
	CanvasNodeKind,
	CanvasNodeStatus,
} from "../protocol.js";

/** 图上最多这么多节点（再多就不是"一眼看全"，而是又一棵树） */
export const CANVAS_MAX_NODES = 40;
/** 最多这么多条依赖线 */
export const CANVAS_MAX_EDGES = 80;
const TITLE_MAX = 80;
const DETAIL_MAX = 200;
const GOAL_MAX = 120;
/**
 * 节点在世界坐标里的排布间距。
 * 行列间距（世界坐标）。
 *
 * `ROW_HEIGHT` 给的是「一张普通卡片 + 一点余量」：卡片高度是自适应的，服务端不知道它到底多高，
 * 所以这里只能给个偏宽松的值，剩下的由前端按实测高度做防叠（见 `CanvasView.tsx` 的 `cardRelief`）。
 */
const COLUMN_WIDTH = 320;
/** 卡片的世界宽度（与前端 `CanvasView.tsx` 的 `NODE_WIDTH` 一致，追加节点算同列防压时用） */
const CARD_WIDTH = 240;
/** 同一列里两张卡之间留的缝 */
const ROW_GAP = 22;
const ORIGIN_X = 40;
const ORIGIN_Y = 64;

/**
 * 服务端按字数估一下卡片高度。
 *
 * 为什么要估：以前同列固定 156 一行，而一张带三行说明的卡就有 200 多高，
 * 默认打开时整列卡片直接摞在一起（用户 2026-11-26 报的「默认卡牌片堆积在一块」）。
 * 前端拿到实测高度后会再防一次叠（`CanvasView.tsx` 的 `cardRelief`），
 * 这里只要别差太远，第一帧就不难看。
 */
function estimateCardHeight(node: CanvasNode): number {
	const titleLines = Math.max(1, Math.ceil(node.title.length / 14));
	const detailLines = node.detail
		? node.detail
				.split(/\r?\n/)
				.filter((line) => line.trim() !== "")
				.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.trim().length / 16)), 0)
		: 0;
	return 50 + titleLines * 19 + detailLines * 19;
}

const STATUSES: readonly CanvasNodeStatus[] = ["todo", "doing", "done", "blocked"];
const KINDS: readonly CanvasNodeKind[] = ["task", "milestone", "risk", "doc", "decision"];

/** 宿主端口：读某条会话的画布 / 写回一份（写的人负责落盘 + 推快照） */
export type CanvasPort = {
	read(conversationId: string): CanvasDoc | null;
	write(conversationId: string, doc: CanvasDoc): Promise<CanvasDoc>;
};

function text(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	return value.trim().slice(0, max);
}

function statusOf(value: unknown): CanvasNodeStatus {
	return STATUSES.includes(value as CanvasNodeStatus) ? (value as CanvasNodeStatus) : "todo";
}

function kindOf(value: unknown): CanvasNodeKind {
	return KINDS.includes(value as CanvasNodeKind) ? (value as CanvasNodeKind) : "task";
}

/** 模型给的 id 只接受安全字符；不合法的丢掉（后面按顺序补 n1/n2…） */
function idOf(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return /^[A-Za-z0-9_-]{1,32}$/.test(trimmed) ? trimmed : null;
}

/** 去重用的 id 表：已经占用的就往后顺延，避免模型两次都给 `n1` 撞在一起 */
function uniqueId(used: Set<string>, base: string): string {
	if (!used.has(base)) {
		used.add(base);
		return base;
	}
	let index = 2;
	while (used.has(`${base}-${index}`)) index += 1;
	const next = `${base}-${index}`;
	used.add(next);
	return next;
}

export type NodeInput = {
	id?: unknown;
	title?: unknown;
	detail?: unknown;
	status?: unknown;
	kind?: unknown;
	order?: unknown;
};
export type EdgeInput = {
	from?: unknown;
	to?: unknown;
	label?: unknown;
	curve?: unknown;
	fromSide?: unknown;
	toSide?: unknown;
	fromOffset?: unknown;
	toOffset?: unknown;
};

/** 连线端点可落在卡片的四条边上 */
export type EdgeSide = CanvasEdgeSide;

function sideOf(value: unknown): EdgeSide | null {
	return value === "top" || value === "right" || value === "bottom" || value === "left" ? value : null;
}

/** 沿边相对位置 [0.05, 0.95]；贴近中点 0.5 时归为 null（不落多余字段） */
function edgeOffsetOf(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	const clamped = Math.round(Math.max(0.05, Math.min(0.95, value)) * 1000) / 1000;
	return Math.abs(clamped - 0.5) < 0.005 ? null : clamped;
}

/** 线的弧度偏移上限（世界坐标）：超出这个量级的"弧度"只会把线甩出屏幕 */
const CURVE_LIMIT = 4000;

/** 只收有限的数值对；其它一律当成"没有手动形状" */
function curveOf(value: unknown): { dx: number; dy: number } | null {
	if (typeof value !== "object" || value === null) return null;
	const { dx, dy } = value as { dx?: unknown; dy?: unknown };
	if (typeof dx !== "number" || typeof dy !== "number") return null;
	if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
	const clamp = (v: number) => Math.max(-CURVE_LIMIT, Math.min(CURVE_LIMIT, v));
	return { dx: clamp(dx), dy: clamp(dy) };
}

/**
 * 模型给的节点清单 → 合法节点（先不排坐标）。
 * 没标题的节点直接丢：一个只有 id 的空框在图上没有任何用处。
 */
export function normalizeNodes(input: readonly NodeInput[]): CanvasNode[] {
	const used = new Set<string>();
	const nodes: CanvasNode[] = [];
	for (const [index, raw] of input.entries()) {
		const title = text(raw.title, TITLE_MAX);
		if (title === "") continue;
		const id = uniqueId(used, idOf(raw.id) ?? `n${index + 1}`);
		const detail = text(raw.detail, DETAIL_MAX);
		const orderRaw = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : index;
		const kind = kindOf(raw.kind);
		nodes.push({
			id,
			title,
			...(detail === "" ? {} : { detail }),
			// 只有非默认类型才落字段：老画布里没有 kind 是干净的
			...(kind === "task" ? {} : { kind }),
			status: statusOf(raw.status),
			x: 0,
			y: 0,
			order: orderRaw,
		});
		if (nodes.length >= CANVAS_MAX_NODES) break;
	}
	return nodes;
}

/** 连线只保留两端都存在的（指向不存在的节点 = 图上一个悬空箭头，不能留） */
export function normalizeEdges(input: readonly EdgeInput[], nodes: readonly CanvasNode[]): CanvasEdge[] {
	const known = new Set(nodes.map((node) => node.id));
	const edges: CanvasEdge[] = [];
	const seen = new Set<string>();
	for (const raw of input) {
		const from = idOf(raw.from);
		const to = idOf(raw.to);
		if (from === null || to === null || from === to) continue;
		if (!known.has(from) || !known.has(to)) continue;
		const key = `${from}->${to}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const label = text(raw.label, 24);
		// 用户拖过的弧度与锚点要保住：agent 往同一层加节点时会带上旧边一起过一遍 normalizeEdges
		const curve = curveOf(raw.curve);
		const fromSide = sideOf(raw.fromSide);
		const toSide = sideOf(raw.toSide);
		const fromOffset = edgeOffsetOf(raw.fromOffset);
		const toOffset = edgeOffsetOf(raw.toOffset);
		edges.push({
			from,
			to,
			...(label === "" ? {} : { label }),
			...(fromSide === null ? {} : { fromSide }),
			...(toSide === null ? {} : { toSide }),
			...(fromOffset === null ? {} : { fromOffset }),
			...(toOffset === null ? {} : { toOffset }),
			...(curve === null ? {} : { curve }),
		});
		if (edges.length >= CANVAS_MAX_EDGES) break;
	}
	return edges;
}

/**
 * 按依赖分层排坐标。
 *
 * depth = 到它的**最长**前置链（不是最短）：一个节点要等两个前置都完事，
 * 它就该排在更靠右那一列，否则线会往回绕。
 * 有环时用访问中标记兜住（宁可排在同一列，也不能无限递归）。
 */
/**
 * 最小二乘保序分块对齐：保证同列卡片间距 `>= gap` 的前提下，让每张卡贴近上下游目标中线。
 */
function placeColumnAtTargets(
	ids: readonly string[],
	heightOf: (id: string) => number,
	wantTops: readonly number[],
	gap: number,
	minTop: number,
): Map<string, number> {
	type Block = { ids: string[]; offsets: number[]; span: number; topSum: number };
	const blocks: Block[] = ids.map((id, idx) => ({
		ids: [id],
		offsets: [0],
		span: heightOf(id),
		topSum: wantTops[idx] ?? minTop,
	}));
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
		block.ids.forEach((id, k) => out.set(id, Math.round(baseTop + block.offsets[k]!)));
	}
	return out;
}

/**
 * 按依赖分层并做上下游对称重心排布（替代原先每列硬顶 `ORIGIN_Y = 64` 的歪斜排法）。
 */
export function layout(nodes: readonly CanvasNode[], edges: readonly CanvasEdge[]): CanvasNode[] {
	if (nodes.length === 0) return [];

	// 纯无依赖的多张卡（≥ 4 张）：按 2~3 列网格摆开，不堆成单列长条
	if (edges.length === 0 && nodes.length >= 4) {
		const cols = nodes.length <= 6 ? 2 : 3;
		const ordered = nodes
			.map((node, index) => ({ node, index }))
			.sort((a, b) => (a.node.order ?? a.index) - (b.node.order ?? b.index));
		const colBottom = Array.from({ length: cols }, () => ORIGIN_Y);
		return ordered.map(({ node }, idx) => {
			const col = idx % cols;
			const y = colBottom[col]!;
			colBottom[col] = y + estimateCardHeight(node) + ROW_GAP;
			return { ...node, x: ORIGIN_X + col * (CARD_WIDTH + 44), y };
		});
	}

	const incoming = new Map<string, string[]>();
	const outgoing = new Map<string, string[]>();
	for (const node of nodes) {
		incoming.set(node.id, []);
		outgoing.set(node.id, []);
	}
	for (const edge of edges) {
		if (edge.from === edge.to) continue;
		incoming.get(edge.to)?.push(edge.from);
		outgoing.get(edge.from)?.push(edge.to);
	}

	const depthCache = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (id: string): number => {
		const cached = depthCache.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let depth = 0;
		for (const parent of incoming.get(id) ?? []) depth = Math.max(depth, depthOf(parent) + 1);
		visiting.delete(id);
		const capped = Math.min(depth, CANVAS_MAX_NODES);
		depthCache.set(id, capped);
		return capped;
	};

	const heightById = new Map<string, number>(nodes.map((n) => [n.id, estimateCardHeight(n)]));
	const heightOf = (id: string) => heightById.get(id) ?? 96;

	const isLongSource = (id: string): boolean => {
		const d = depthOf(id);
		const kids = outgoing.get(id) ?? [];
		if (kids.length === 0) return false;
		return Math.min(...kids.map((k) => depthOf(k))) >= d + 2;
	};

	const byDepth = new Map<number, { node: CanvasNode; index: number }[]>();
	nodes.forEach((node, index) => {
		const d = depthOf(node.id);
		const list = byDepth.get(d) ?? [];
		list.push({ node, index });
		byDepth.set(d, list);
	});
	const depthKeys = [...byDepth.keys()].sort((a, b) => a - b);

	const baseOrder = (a: { node: CanvasNode; index: number }, b: { node: CanvasNode; index: number }) =>
		(a.node.order ?? a.index) - (b.node.order ?? b.index);

	for (const d of depthKeys) {
		byDepth.get(d)!.sort((a, b) => {
			const la = isLongSource(a.node.id) ? 0 : 1;
			const lb = isLongSource(b.node.id) ? 0 : 1;
			return la - lb || baseOrder(a, b);
		});
	}

	const rankOf = new Map<string, number>();
	const refreshRanks = () => {
		for (const d of depthKeys) byDepth.get(d)!.forEach((item, idx) => rankOf.set(item.node.id, idx));
	};
	refreshRanks();
	for (const d of depthKeys) {
		if (d === 0) continue;
		byDepth.get(d)!.sort((a, b) => {
			const pa = incoming.get(a.node.id) ?? [];
			const pb = incoming.get(b.node.id) ?? [];
			const avgA =
				pa.length > 0 ? pa.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / pa.length : (rankOf.get(a.node.id) ?? 0);
			const avgB =
				pb.length > 0 ? pb.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / pb.length : (rankOf.get(b.node.id) ?? 0);
			return avgA - avgB || baseOrder(a, b);
		});
		refreshRanks();
	}
	for (let k = depthKeys.length - 2; k >= 0; k -= 1) {
		const d = depthKeys[k]!;
		byDepth.get(d)!.sort((a, b) => {
			const la = isLongSource(a.node.id) ? 0 : 1;
			const lb = isLongSource(b.node.id) ? 0 : 1;
			if (la !== lb) return la - lb;
			const ca = outgoing.get(a.node.id) ?? [];
			const cb = outgoing.get(b.node.id) ?? [];
			const avgA =
				ca.length > 0 ? ca.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / ca.length : (rankOf.get(a.node.id) ?? 0);
			const avgB =
				cb.length > 0 ? cb.reduce((s, id) => s + (rankOf.get(id) ?? 0), 0) / cb.length : (rankOf.get(b.node.id) ?? 0);
			return avgA - avgB || baseOrder(a, b);
		});
		refreshRanks();
	}

	let maxStackH = 0;
	const stackH = new Map<number, number>();
	for (const d of depthKeys) {
		const col = byDepth.get(d)!;
		const h = col.reduce((s, item) => s + heightOf(item.node.id), 0) + Math.max(0, col.length - 1) * ROW_GAP;
		stackH.set(d, h);
		maxStackH = Math.max(maxStackH, h);
	}
	const spineMid = ORIGIN_Y + maxStackH / 2;
	const yOf = new Map<string, number>();
	for (const d of depthKeys) {
		const col = byDepth.get(d)!;
		let y = Math.max(ORIGIN_Y, Math.round(spineMid - (stackH.get(d) ?? 0) / 2));
		for (const item of col) {
			yOf.set(item.node.id, y);
			y += heightOf(item.node.id) + ROW_GAP;
		}
	}

	const centerOf = (id: string) => (yOf.get(id) ?? ORIGIN_Y) + heightOf(id) / 2;
	const alignCol = (d: number, useIn: boolean, useOut: boolean) => {
		const col = byDepth.get(d)!;
		const ids = col.map((item) => item.node.id);
		const wantTops = col.map((item) => {
			const id = item.node.id;
			if (isLongSource(id) && (incoming.get(id)?.length ?? 0) === 0) return ORIGIN_Y;
			const refs: number[] = [];
			if (useIn) for (const p of incoming.get(id) ?? []) refs.push(centerOf(p));
			if (useOut) for (const c of outgoing.get(id) ?? []) refs.push(centerOf(c));
			if (refs.length === 0) return yOf.get(id) ?? ORIGIN_Y;
			return refs.reduce((s, v) => s + v, 0) / refs.length - heightOf(id) / 2;
		});
		for (const [id, y] of placeColumnAtTargets(ids, heightOf, wantTops, ROW_GAP, ORIGIN_Y)) {
			yOf.set(id, y);
		}
	};
	for (let k = 1; k < depthKeys.length; k += 1) alignCol(depthKeys[k]!, true, false);
	for (let k = depthKeys.length - 2; k >= 0; k -= 1) alignCol(depthKeys[k]!, true, true);
	for (let k = 1; k < depthKeys.length; k += 1) alignCol(depthKeys[k]!, true, true);

	let minY = Number.POSITIVE_INFINITY;
	for (const y of yOf.values()) minY = Math.min(minY, y);
	const shiftY = Number.isFinite(minY) ? ORIGIN_Y - minY : 0;

	const posMap = new Map<string, { x: number; y: number }>();
	for (const d of depthKeys) {
		const x = ORIGIN_X + d * COLUMN_WIDTH;
		for (const item of byDepth.get(d)!) {
			posMap.set(item.node.id, {
				x,
				y: Math.max(ORIGIN_Y, (yOf.get(item.node.id) ?? ORIGIN_Y) + shiftY),
			});
		}
	}

	return nodes
		.map((node, index) => ({ node, index }))
		.sort(baseOrder)
		.map(({ node }) => {
			const pos = posMap.get(node.id) ?? { x: ORIGIN_X, y: ORIGIN_Y };
			return { ...node, x: pos.x, y: pos.y };
		});
}

export const CANVAS_LAYOUT_STYLES: readonly CanvasLayoutStyle[] = [
	"card",
	"flowchart",
	"arch",
	"radial",
	"mindmap",
	"swimlane",
	"gantt",
	"timeline",
	"kanban",
	"matrix",
	"grouped",
	"checklist",
];

const VALID_LAYOUTS: ReadonlySet<string> = new Set(CANVAS_LAYOUT_STYLES);

export function normalizeCanvasLayout(raw: unknown): CanvasLayoutStyle | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim().toLowerCase();
	return VALID_LAYOUTS.has(trimmed) ? (trimmed as CanvasLayoutStyle) : undefined;
}

function nextRev(previous: CanvasDoc | null): number {
	return (previous?.rev ?? 0) + 1;
}

/** 一份新画布（整体替换）：给目标 + 节点 + 连线，可选建议默认视图 `preferredLayout`，坐标由 `layout()` 算 */
export function planDoc(
	previous: CanvasDoc | null,
	goal: unknown,
	nodes: readonly NodeInput[],
	edges: readonly EdgeInput[],
	preferredLayout?: unknown,
): CanvasDoc {
	const normalized = normalizeNodes(nodes);
	const normalizedEdges = normalizeEdges(edges, normalized);
	const resolvedLayout = normalizeCanvasLayout(preferredLayout);
	return {
		goal: text(goal, GOAL_MAX),
		nodes: layout(normalized, normalizedEdges),
		edges: normalizedEdges,
		...(resolvedLayout !== undefined ? { layout: resolvedLayout } : {}),
		rev: nextRev(previous),
		updatedAt: Date.now(),
	};
}

/** 空画布：没有任何节点时返回 null（快照里就是"还没有画布"） */
export function isEmptyDoc(doc: CanvasDoc | null): boolean {
	return doc === null || doc.nodes.length === 0;
}

/**
 * 定位一层节点和它的连线：`parent` 为空 = 主图，否则是那个节点的子计划。
 *
 * 所有写操作都走这里，就不用每个函数各写一遍"要不要钻进子层"。
 */
function levelOf(doc: CanvasDoc, parent: string | null): { nodes: CanvasNode[]; edges: CanvasEdge[] } | null {
	if (parent === null) return { nodes: [...doc.nodes], edges: [...doc.edges] };
	const host = doc.nodes.find((node) => node.id === parent);
	if (host === undefined || host.sub === undefined) return null;
	return { nodes: [...host.sub.nodes], edges: [...host.sub.edges] };
}

/**
 * 按子计划里各节点的状态推导父节点状态：
 *   - 全部 `done` → 父节点自动落成 `done`；
 *   - 任一 `blocked` → 父节点同步 `blocked`；
 *   - 任一 `doing` 或已有部分完成 → 父节点同步 `doing`；
 *   - 全部 `todo` → `todo`。
 */
export function deriveParentStatus(subNodes: readonly CanvasNode[]): CanvasNodeStatus | null {
	if (subNodes.length === 0) return null;
	let done = 0;
	let doing = 0;
	let blocked = 0;
	for (const node of subNodes) {
		if (node.status === "done") done += 1;
		else if (node.status === "doing") doing += 1;
		else if (node.status === "blocked") blocked += 1;
	}
	if (done === subNodes.length) return "done";
	if (blocked > 0) return "blocked";
	if (doing > 0 || done > 0) return "doing";
	return "todo";
}

/** 把改好的那一层写回去（返回新 doc；找不到 parent 就返回 null；改子层时同步汇总父节点状态） */
function withLevel(doc: CanvasDoc, parent: string | null, nodes: CanvasNode[], edges: CanvasEdge[]): CanvasDoc | null {
	const stamp = { rev: doc.rev + 1, updatedAt: Date.now() };
	if (parent === null) return { ...doc, nodes, edges, ...stamp };
	const host = doc.nodes.find((node) => node.id === parent);
	if (host === undefined || host.sub === undefined) return null;
	const derived = deriveParentStatus(nodes);
	return {
		...doc,
		nodes: doc.nodes.map((node) =>
			node.id === parent ? { ...node, ...(derived === null ? {} : { status: derived }), sub: { nodes, edges } } : node,
		),
		...stamp,
	};
}

/**
 * 给某个节点挂上一份子计划（会按依赖重新排坐标）。
 * 主图上这一个节点的坐标不动 —— 它还在原位，只是下面多了一层。
 */
export function planSub(
	doc: CanvasDoc,
	id: string,
	inputs: readonly NodeInput[],
	edges: readonly EdgeInput[],
): CanvasDoc | null {
	const host = doc.nodes.find((node) => node.id === id);
	if (host === undefined) return null;
	const nodes = normalizeNodes(inputs);
	if (nodes.length === 0) return null;
	const normalizedEdges = normalizeEdges(edges, nodes);
	const derived = deriveParentStatus(nodes);
	return {
		...doc,
		nodes: doc.nodes.map((node) =>
			node.id === id
				? {
						...node,
						...(derived === null ? {} : { status: derived }),
						sub: { nodes: layout(nodes, normalizedEdges), edges: normalizedEdges },
					}
				: node,
		),
		rev: doc.rev + 1,
		updatedAt: Date.now(),
	};
}

/** 子计划的进度汇总（主图上显示「3/5 步」） */
export function subProgressOf(node: CanvasNode): { done: number; total: number } | null {
	if (node.sub === undefined || node.sub.nodes.length === 0) return null;
	const total = node.sub.nodes.length;
	const done = node.sub.nodes.filter((each) => each.status === "done").length;
	return { done, total };
}

/** 改一个节点的状态（`parent` 为空 = 主图） */
export function setStatus(doc: CanvasDoc, id: string, status: unknown, parent: string | null = null): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const nodes = level.nodes.map((node) => (node.id === id ? { ...node, status: statusOf(status) } : node));
	return withLevel(doc, parent, nodes, level.edges) ?? doc;
}

/** 把这一轮的产出挂到节点上（和状态一起落） */
export function setArtifacts(
	doc: CanvasDoc,
	id: string,
	artifacts: readonly CanvasArtifact[],
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const nodes = level.nodes.map((node) => {
		if (node.id !== id) return node;
		const next: CanvasNode = { ...node };
		// 空数组就当没有：老画布不因为"跑了一次但什么都没产出"多出一个空字段
		if (artifacts.length === 0) delete next.artifacts;
		else next.artifacts = artifacts.map((each) => ({ ...each }));
		return next;
	});
	return withLevel(doc, parent, nodes, level.edges) ?? doc;
}

/** 改标题 / 说明（`parent` 为空 = 主图） */
/**
 * 改一个节点（标题 / 说明 / 类型）。
 *
 * `kind` 是 2026-12-02 加的：卡住在「风险」「决策」上的卡处理完了，人想把它换回普通任务，
 * 之前只能删了重画（类型是建节点时定死的）。和状态一样，类型也只是显示层的东西。
 */
export function updateNode(
	doc: CanvasDoc,
	id: string,
	patch: { title?: unknown; detail?: unknown; kind?: unknown },
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const title = patch.title === undefined ? null : text(patch.title, TITLE_MAX);
	const detail = patch.detail === undefined ? null : text(patch.detail, DETAIL_MAX);
	// 传了 kind 就按白名单归一（task 是默认值，落盘时不写这个字段）
	const kind = patch.kind === undefined ? null : kindOf(patch.kind);
	const nodes = level.nodes.map((node) => {
		if (node.id !== id) return node;
		const next: CanvasNode = { ...node };
		if (title !== null && title !== "") next.title = title;
		if (detail !== null) {
			if (detail === "") delete next.detail;
			else next.detail = detail;
		}
		if (kind !== null) {
			if (kind === "task") delete next.kind;
			else next.kind = kind;
		}
		return next;
	});
	return withLevel(doc, parent, nodes, level.edges) ?? doc;
}

/**
 * 追加若干节点（保留已有节点的用户手摆坐标，只给新节点算位置并排在对应列末尾）。
 *
 * 注意四件事：
 *   1. 总节点数受 `CANVAS_MAX_NODES` 封顶，不能靠反复 `add` 无限膨胀；
 *   2. 已有节点的 `x/y` 和 `order` 一律保留，不能调全量 `layout` 把用户拖好的位置抹掉；
 *   3. 新节点的 `order` 排在已有节点之后，自动 id 从现有数量往后排；
 *   4. 若模型显式传的 `id` 与旧节点撞名被自动改名，同批 `edges` 里指向它的引用同步改名。
 */
export function addNodes(
	doc: CanvasDoc,
	inputs: readonly NodeInput[],
	edges: readonly EdgeInput[],
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const room = Math.max(0, CANVAS_MAX_NODES - level.nodes.length);
	if (room === 0) return doc;

	const used = new Set(level.nodes.map((node) => node.id));
	const baseOrder = level.nodes.reduce((max, node, index) => Math.max(max, node.order ?? index), -1) + 1;
	const renamed = new Map<string, string>();
	const fresh: CanvasNode[] = [];

	for (const [index, raw] of inputs.entries()) {
		if (fresh.length >= room) break;
		const title = text(raw.title, TITLE_MAX);
		if (title === "") continue;
		const requestedId = idOf(raw.id);
		const assignedId = uniqueId(used, requestedId ?? `n${level.nodes.length + fresh.length + 1}`);
		if (requestedId !== null && requestedId !== assignedId) renamed.set(requestedId, assignedId);
		const detail = text(raw.detail, DETAIL_MAX);
		const orderRaw = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : baseOrder + index;
		const kind = kindOf(raw.kind);
		fresh.push({
			id: assignedId,
			title,
			...(detail === "" ? {} : { detail }),
			...(kind === "task" ? {} : { kind }),
			status: statusOf(raw.status),
			x: 0,
			y: 0,
			order: orderRaw,
		});
	}
	if (fresh.length === 0) return doc;

	const remappedEdges = edges.map((edge) => {
		const fromId = idOf(edge.from);
		const toId = idOf(edge.to);
		return {
			...edge,
			...(fromId !== null && renamed.has(fromId) ? { from: renamed.get(fromId) } : {}),
			...(toId !== null && renamed.has(toId) ? { to: renamed.get(toId) } : {}),
		};
	});
	const mergedEdges = normalizeEdges([...level.edges, ...remappedEdges], [...level.nodes, ...fresh]);

	const parentsOf = new Map<string, string[]>();
	for (const edge of mergedEdges) {
		const list = parentsOf.get(edge.to) ?? [];
		list.push(edge.from);
		parentsOf.set(edge.to, list);
	}

	const placed: CanvasNode[] = [...level.nodes];
	const byId = new Map<string, CanvasNode>(placed.map((node) => [node.id, node]));

	// 先对新节点按内部依赖做简单分层，保证同批有前后关系的新节点从左往右先算上游
	const freshIds = new Set(fresh.map((node) => node.id));
	const freshDepth = (id: string, visiting = new Set<string>()): number => {
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let depth = 0;
		for (const p of parentsOf.get(id) ?? []) {
			if (freshIds.has(p)) depth = Math.max(depth, freshDepth(p, visiting) + 1);
		}
		visiting.delete(id);
		return depth;
	};
	const orderedFresh = [...fresh].sort(
		(a, b) => freshDepth(a.id) - freshDepth(b.id) || (a.order ?? 0) - (b.order ?? 0),
	);

	for (const node of orderedFresh) {
		const parents = (parentsOf.get(node.id) ?? [])
			.map((pid) => byId.get(pid))
			.filter((item): item is CanvasNode => item !== undefined);
		const x = parents.length > 0 ? Math.max(...parents.map((p) => p.x)) + COLUMN_WIDTH : ORIGIN_X;
		let bottom = ORIGIN_Y - ROW_GAP;
		for (const existing of placed) {
			if (existing.x < x + CARD_WIDTH && existing.x + CARD_WIDTH > x) {
				bottom = Math.max(bottom, existing.y + estimateCardHeight(existing));
			}
		}
		const positioned: CanvasNode = { ...node, x, y: Math.max(ORIGIN_Y, bottom + ROW_GAP) };
		placed.push(positioned);
		byId.set(positioned.id, positioned);
	}

	const freshById = new Map(orderedFresh.map((node) => [node.id, byId.get(node.id) ?? node]));
	const finalNodes = [...level.nodes, ...fresh.map((node) => freshById.get(node.id) ?? node)];
	return withLevel(doc, parent, finalNodes, mergedEdges) ?? doc;
}

/** 删节点（连带删掉挂在它上面的线） */
export function removeNodes(doc: CanvasDoc, ids: readonly string[], parent: string | null = null): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const kill = new Set(ids);
	const nodes = level.nodes.filter((node) => !kill.has(node.id));
	const edges = level.edges.filter((edge) => !kill.has(edge.from) && !kill.has(edge.to));
	return withLevel(doc, parent, nodes, edges) ?? doc;
}

export type LinkEdgeOptions = {
	fromSide?: unknown;
	toSide?: unknown;
	fromOffset?: unknown;
	toOffset?: unknown;
	resetCurve?: boolean;
	replaceFrom?: unknown;
	replaceTo?: unknown;
};

/**
 * 用户手画或调整一条依赖线（支持四边锚点、沿边偏移、一键复位、以及拖端点换绑到另一张卡片）。
 *
 * 为什么不顺手重排坐标：手画/调整连线是为了「就按我调好的来」，一重排就把刚摆好的位置也抹了。
 * 坐标只在 agent 重画整张图（`planDoc`）时才由 `layout` 重算。
 */
export function linkNodes(
	doc: CanvasDoc,
	from: string,
	to: string,
	sides: LinkEdgeOptions = {},
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const known = new Set(level.nodes.map((node) => node.id));
	if (!known.has(from) || !known.has(to) || from === to) return doc;

	const replaceFrom = idOf(sides.replaceFrom);
	const replaceTo = idOf(sides.replaceTo);
	const isRebind =
		replaceFrom !== null && replaceTo !== null && (replaceFrom !== from || replaceTo !== to);

	const applyAnchorPatch = (base: CanvasEdge): CanvasEdge => {
		const copy: CanvasEdge = { ...base };
		if (sides.fromSide === null) delete copy.fromSide;
		else if (sides.fromSide !== undefined) {
			const next = sideOf(sides.fromSide);
			if (next !== null) copy.fromSide = next;
		}
		if (sides.toSide === null) delete copy.toSide;
		else if (sides.toSide !== undefined) {
			const next = sideOf(sides.toSide);
			if (next !== null) copy.toSide = next;
		}
		if (sides.fromOffset === null) delete copy.fromOffset;
		else if (sides.fromOffset !== undefined) {
			const next = edgeOffsetOf(sides.fromOffset);
			if (next === null) delete copy.fromOffset;
			else copy.fromOffset = next;
		}
		if (sides.toOffset === null) delete copy.toOffset;
		else if (sides.toOffset !== undefined) {
			const next = edgeOffsetOf(sides.toOffset);
			if (next === null) delete copy.toOffset;
			else copy.toOffset = next;
		}
		if (sides.resetCurve === true) delete copy.curve;
		return copy;
	};

	if (isRebind) {
		const oldEdge = level.edges.find((edge) => edge.from === replaceFrom && edge.to === replaceTo);
		if (!oldEdge) return doc;
		// 目标边已经存在另一条时拒绝覆盖，避免无声吞掉旧依赖
		if (level.edges.some((edge) => edge.from === from && edge.to === to)) return doc;
		const nextEdge = applyAnchorPatch({
			from,
			to,
			...(oldEdge.label ? { label: oldEdge.label } : {}),
			...(oldEdge.fromSide ? { fromSide: oldEdge.fromSide } : {}),
			...(oldEdge.toSide ? { toSide: oldEdge.toSide } : {}),
			...(oldEdge.fromOffset !== undefined ? { fromOffset: oldEdge.fromOffset } : {}),
			...(oldEdge.toOffset !== undefined ? { toOffset: oldEdge.toOffset } : {}),
		});
		const edges = level.edges.map((edge) =>
			edge.from === replaceFrom && edge.to === replaceTo ? nextEdge : edge,
		);
		return withLevel(doc, parent, level.nodes, edges) ?? doc;
	}

	const existing = level.edges.find((edge) => edge.from === from && edge.to === to);
	if (existing) {
		const hasPatch =
			sides.fromSide !== undefined ||
			sides.toSide !== undefined ||
			sides.fromOffset !== undefined ||
			sides.toOffset !== undefined ||
			sides.resetCurve === true;
		if (!hasPatch) return doc;
		const updated = applyAnchorPatch(existing);
		const same =
			updated.fromSide === existing.fromSide &&
			updated.toSide === existing.toSide &&
			updated.fromOffset === existing.fromOffset &&
			updated.toOffset === existing.toOffset &&
			updated.curve === existing.curve;
		if (same) return doc;
		const edges = level.edges.map((edge) => (edge.from === from && edge.to === to ? updated : edge));
		return withLevel(doc, parent, level.nodes, edges) ?? doc;
	}

	if (level.edges.length >= CANVAS_MAX_EDGES) return doc;
	const created = applyAnchorPatch({ from, to });
	return withLevel(doc, parent, level.nodes, [...level.edges, created]) ?? doc;
}

/**
 * 拖一条线的弧度（用户在线的把手上拖）。
 *
 * `curve === null` → 回到默认 S 形（把手拖回去就是"复位"）。
 * 存相对两端中点的偏移，所以节点之后被拖动/重排，弧线还跟着这两端走。
 */
export function setEdgeCurve(
	doc: CanvasDoc,
	from: string,
	to: string,
	curve: unknown,
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const next = curveOf(curve);
	let found = false;
	const edges = level.edges.map((edge) => {
		if (edge.from !== from || edge.to !== to) return edge;
		found = true;
		const copy: CanvasEdge = { ...edge };
		if (next === null) delete copy.curve;
		else copy.curve = next;
		return copy;
	});
	// 线已经不在了（被删/被重画）：原样返回，不升 rev
	if (!found) return doc;
	return withLevel(doc, parent, level.nodes, edges) ?? doc;
}

/** 删掉一条依赖线（用户在画布上点线上那个 ✕ 删的）。 */
export function unlinkEdge(doc: CanvasDoc, from: string, to: string, parent: string | null = null): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const edges = level.edges.filter((edge) => !(edge.from === from && edge.to === to));
	if (edges.length === level.edges.length) return doc;
	return withLevel(doc, parent, level.nodes, edges) ?? doc;
}

/** 用户在画布上拖动后回写坐标（只动位置，不改内容） */
export function moveNodes(
	doc: CanvasDoc,
	moves: readonly { id: string; x: number; y: number }[],
	parent: string | null = null,
): CanvasDoc {
	const level = levelOf(doc, parent);
	if (level === null) return doc;
	const byId = new Map(moves.map((move) => [move.id, move]));
	const nodes = level.nodes.map((node) => {
		const move = byId.get(node.id);
		if (!move) return node;
		return { ...node, x: Number.isFinite(move.x) ? move.x : node.x, y: Number.isFinite(move.y) ? move.y : node.y };
	});
	return withLevel(doc, parent, nodes, level.edges) ?? doc;
}

/**
 * 给模型看的紧凑描述：它下一轮要改图时先读这个。
 * 故意不带坐标 —— 坐标是宿主算的，模型知道顺序就够了。
 * 传了 `parent` 就读那个节点的子计划，方便模型按真实子步骤 id 修改。
 */
export function describe(doc: CanvasDoc | null, parent: string | null = null): string {
	if (isEmptyDoc(doc)) return "画布是空的（还没有任何节点）。用户还没让你画，或者你还没画。";
	const canvas = doc as CanvasDoc;
	if (parent !== null) {
		const host = canvas.nodes.find((node) => node.id === parent);
		if (host === undefined) return `没有这个节点：${parent}`;
		if (host.sub === undefined || host.sub.nodes.length === 0) {
			return `节点 ${host.id}（${host.title}）还没有子计划。`;
		}
		const lines = [
			`子计划所属节点：${host.id}（${host.title}）`,
			`子步骤 ${host.sub.nodes.length} 个，依赖 ${host.sub.edges.length} 条：`,
		];
		for (const node of host.sub.nodes) {
			const detail = node.detail ? ` —— ${node.detail}` : "";
			const kind = node.kind ? `(${node.kind}) ` : "";
			lines.push(`- [${node.status}] ${kind}${node.id}: ${node.title}${detail}`);
		}
		if (host.sub.edges.length > 0) {
			lines.push("依赖：");
			for (const edge of host.sub.edges) {
				lines.push(`- ${edge.from} → ${edge.to}${edge.label ? `（${edge.label}）` : ""}`);
			}
		}
		return lines.join("\n");
	}
	const lines = [
		`画布目标：${canvas.goal || "（没写）"}`,
		...(canvas.layout ? [`建议视图：${canvas.layout}`] : []),
		`节点 ${canvas.nodes.length} 个，依赖 ${canvas.edges.length} 条：`,
	];
	for (const node of canvas.nodes) {
		const detail = node.detail ? ` —— ${node.detail}` : "";
		const kind = node.kind ? `(${node.kind}) ` : "";
		const sub =
			node.sub === undefined
				? ""
				: ` 〔子计划 ${node.sub.nodes.filter((each) => each.status === "done").length}/${node.sub.nodes.length} 步，传 parent="${node.id}" 可读写子计划〕`;
		lines.push(`- [${node.status}] ${kind}${node.id}: ${node.title}${detail}${sub}`);
	}
	if (canvas.edges.length > 0) {
		lines.push("依赖：");
		for (const edge of canvas.edges) {
			lines.push(`- ${edge.from} → ${edge.to}${edge.label ? `（${edge.label}）` : ""}`);
		}
	}
	return lines.join("\n");
}
