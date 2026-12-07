/**
 * 画布节点的语义几何异形轮廓与边缘内缩计算（纯函数，无 DOM 依赖，可单测）。
 *
 * 设计目标：
 *   1. 彻底打破「所有节点都是千篇一律长方形」的刻板观感，让 5 种语义类型自带可一眼识别的现代几何轮廓：
 *      - task：现代斜切有机卡（左上柔和圆角 + 右下 45° 建筑感斜切角 + 左侧弧形状态光条）；
 *      - milestone：体育场勋章胶囊（左右饱满半圆弧 + 对称菱星徽记）；
 *      - decision：精致六边形棱镜（左右对称尖角斜切 + 柔化微圆倒角 + 同心内描边）；
 *      - risk：警示盾牌八边形（上稳下敛四角斜切 + 内部虚线护盾框）；
 *      - doc：折角手账纸页（右上真实 45° 切角 + 立体翻折三角折页）。
 *   2. 所有路径均基于节点实测像素宽高 (w, h) 动态生成，绝不依赖 preserveAspectRatio="none"，
 *      保证斜角角度、倒角半径与描边粗细在任意高度下始终锐利等比、不拉伸变形。
 *   3. 五种异形的四边中点（top/right/bottom/left 的 50% 处）全部精确落在外接矩形边缘上，
 *      同时提供 `shapeInsetAtEdge` 计算偏离中点时的真实轮廓内缩，确保连线箭头与磁吸点不悬空不穿模。
 */
import type { CanvasEdgeSide } from "./types.ts";

export type CanvasNodeShapeKind = "task" | "milestone" | "decision" | "risk" | "doc";

export type ShapePoint = { x: number; y: number };

export type NodeShapeGeometry = {
	/** 外轮廓闭合路径（同时用于主体填色、主描边、悬停/选中光环、doing 流光描边与完成涟漪） */
	outline: string;
	/** 顶部柔和内高光路径（提升现代玻璃/微浮雕质感） */
	topHighlight: string;
	/** task 左侧柔和状态光条路径（替代死板直角左边框） */
	accentBar?: string;
	/** decision / risk 的同心细线内框 */
	innerOutline?: string;
	/** doc 右上立体折页三角路径 */
	foldFlap?: string;
	/** task 右下斜切角微光装饰线 */
	chamferAccent?: string;
	/** milestone 左右对称菱星徽记路径 */
	emblems?: string[];
};

const STROKE_PAD = 0.75;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function fmt(n: number): string {
	return (Math.round(n * 100) / 100).toString();
}

/**
 * 把任意凸多边形顶点序列渲染为带光滑二次贝塞尔圆角的闭合 SVG 路径。
 * 每个顶点的圆角半径自动受相邻两条边半长约束，避免在极矮或极窄卡片上出现路径自交。
 */
export function roundedPolygonPath(points: readonly ShapePoint[], radii: number | readonly number[]): string {
	const count = points.length;
	if (count < 3) return "";
	const parts: string[] = [];
	for (let i = 0; i < count; i += 1) {
		const prev = points[(i - 1 + count) % count]!;
		const curr = points[i]!;
		const next = points[(i + 1) % count]!;

		const v1x = prev.x - curr.x;
		const v1y = prev.y - curr.y;
		const v2x = next.x - curr.x;
		const v2y = next.y - curr.y;
		const len1 = Math.hypot(v1x, v1y);
		const len2 = Math.hypot(v2x, v2y);

		const wanted = typeof radii === "number" ? radii : (radii[i] ?? 0);
		const r = Math.min(wanted, len1 * 0.45, len2 * 0.45);

		if (r <= 0.1 || len1 < 0.01 || len2 < 0.01) {
			parts.push(`${i === 0 ? "M" : "L"} ${fmt(curr.x)} ${fmt(curr.y)}`);
			continue;
		}
		const p1x = curr.x + (v1x / len1) * r;
		const p1y = curr.y + (v1y / len1) * r;
		const p2x = curr.x + (v2x / len2) * r;
		const p2y = curr.y + (v2y / len2) * r;
		parts.push(`${i === 0 ? "M" : "L"} ${fmt(p1x)} ${fmt(p1y)}`);
		parts.push(`Q ${fmt(curr.x)} ${fmt(curr.y)} ${fmt(p2x)} ${fmt(p2y)}`);
	}
	parts.push("Z");
	return parts.join(" ");
}

/** 根据节点语义类型与像素宽高计算关键几何参数（与轮廓生成及连线内缩严格共享同一口径） */
export function shapeMetricsOf(kind: CanvasNodeShapeKind, width: number, height: number) {
	const w = Math.max(40, width);
	const h = Math.max(28, height);
	const p = STROKE_PAD;
	const innerW = w - p * 2;
	const innerH = h - p * 2;
	return {
		w,
		h,
		p,
		/** task 右下斜切尺寸 */
		taskCut: clamp(Math.min(innerW, innerH) * 0.21, 12, 19),
		/** milestone 左右半圆弧半径 */
		pillRadius: Math.min(innerH / 2, 34),
		/** decision 六边形左右尖角水平伸展深度 */
		hexTip: clamp(Math.min(innerW * 0.082, innerH * 0.28), 13, 18),
		/** risk 盾牌顶角/底角斜切尺寸 */
		riskTopCut: clamp(innerH * 0.13, 8, 11),
		riskBotCut: clamp(innerH * 0.23, 13, 19),
		/** doc 右上翻折角尺寸 */
		docFold: clamp(Math.min(innerW, innerH) * 0.24, 16, 21),
		kind,
	};
}

/** 绘制一颗居中在 (cx, cy) 的精致小四角菱星 */
function diamondEmblemPath(cx: number, cy: number, rx: number, ry: number): string {
	return `M ${fmt(cx)} ${fmt(cy - ry)} L ${fmt(cx + rx)} ${fmt(cy)} L ${fmt(cx)} ${fmt(cy + ry)} L ${fmt(cx - rx)} ${fmt(cy)} Z`;
}

/**
 * 为指定节点类型与像素尺寸生成完整的 SVG 异形几何路径。
 */
export function buildNodeShapePaths(kind: CanvasNodeShapeKind, width: number, height: number): NodeShapeGeometry {
	const m = shapeMetricsOf(kind, width, height);
	const { w, h, p } = m;
	const right = w - p;
	const bottom = h - p;

	switch (kind) {
		case "milestone": {
			const r = m.pillRadius;
			const outline = [
				`M ${fmt(p + r)} ${fmt(p)}`,
				`L ${fmt(right - r)} ${fmt(p)}`,
				`A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(right - r)} ${fmt(bottom)}`,
				`L ${fmt(p + r)} ${fmt(bottom)}`,
				`A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(p + r)} ${fmt(p)}`,
				"Z",
			].join(" ");
			const topHighlight = `M ${fmt(p + r + 2)} ${fmt(p + 1.25)} L ${fmt(right - r - 2)} ${fmt(p + 1.25)}`;
			const emblemInset = Math.max(10, Math.min(r * 0.42, 13));
			const cy = h / 2;
			return {
				outline,
				topHighlight,
				emblems: [
					diamondEmblemPath(p + emblemInset, cy, 3.2, 3.2),
					diamondEmblemPath(right - emblemInset, cy, 3.2, 3.2),
				],
			};
		}

		case "decision": {
			const tip = m.hexTip;
			const midY = h / 2;
			const pts: ShapePoint[] = [
				{ x: p + tip, y: p },
				{ x: right - tip, y: p },
				{ x: right, y: midY },
				{ x: right - tip, y: bottom },
				{ x: p + tip, y: bottom },
				{ x: p, y: midY },
			];
			const outline = roundedPolygonPath(pts, [5, 5, 4.5, 5, 5, 4.5]);
			const inset = 3.8;
			const innerPts: ShapePoint[] = [
				{ x: p + tip + inset * 0.65, y: p + inset },
				{ x: right - tip - inset * 0.65, y: p + inset },
				{ x: right - inset * 1.15, y: midY },
				{ x: right - tip - inset * 0.65, y: bottom - inset },
				{ x: p + tip + inset * 0.65, y: bottom - inset },
				{ x: p + inset * 1.15, y: midY },
			];
			const innerOutline = roundedPolygonPath(innerPts, [3.5, 3.5, 3, 3.5, 3.5, 3]);
			const topHighlight = `M ${fmt(p + tip + 6)} ${fmt(p + 1.25)} L ${fmt(right - tip - 6)} ${fmt(p + 1.25)}`;
			return { outline, innerOutline, topHighlight };
		}

		case "risk": {
			const tc = m.riskTopCut;
			const bc = m.riskBotCut;
			const pts: ShapePoint[] = [
				{ x: p + tc, y: p },
				{ x: right - tc, y: p },
				{ x: right, y: p + tc },
				{ x: right, y: bottom - bc },
				{ x: right - bc, y: bottom },
				{ x: p + bc, y: bottom },
				{ x: p, y: bottom - bc },
				{ x: p, y: p + tc },
			];
			const outline = roundedPolygonPath(pts, 3.5);
			const inset = 3.6;
			const innerPts: ShapePoint[] = [
				{ x: p + tc + inset * 0.45, y: p + inset },
				{ x: right - tc - inset * 0.45, y: p + inset },
				{ x: right - inset, y: p + tc + inset * 0.45 },
				{ x: right - inset, y: bottom - bc - inset * 0.45 },
				{ x: right - bc - inset * 0.45, y: bottom - inset },
				{ x: p + bc + inset * 0.45, y: bottom - inset },
				{ x: p + inset, y: bottom - bc - inset * 0.45 },
				{ x: p + inset, y: p + tc + inset * 0.45 },
			];
			const innerOutline = roundedPolygonPath(innerPts, 2.5);
			const topHighlight = `M ${fmt(p + tc + 4)} ${fmt(p + 1.25)} L ${fmt(right - tc - 4)} ${fmt(p + 1.25)}`;
			return { outline, innerOutline, topHighlight };
		}

		case "doc": {
			const fold = m.docFold;
			const pts: ShapePoint[] = [
				{ x: p, y: p },
				{ x: right - fold, y: p },
				{ x: right, y: p + fold },
				{ x: right, y: bottom },
				{ x: p, y: bottom },
			];
			const outline = roundedPolygonPath(pts, [11, 2, 2, 10, 10]);
			const fx = right - fold;
			const fy = p + fold;
			const fr = 4.5;
			const foldFlap = [
				`M ${fmt(fx)} ${fmt(p + 0.5)}`,
				`L ${fmt(fx)} ${fmt(fy - fr)}`,
				`Q ${fmt(fx)} ${fmt(fy)} ${fmt(fx + fr)} ${fmt(fy)}`,
				`L ${fmt(right - 0.5)} ${fmt(fy)}`,
				"Z",
			].join(" ");
			const topHighlight = `M ${fmt(p + 11)} ${fmt(p + 1.25)} L ${fmt(right - fold - 4)} ${fmt(p + 1.25)}`;
			return { outline, foldFlap, topHighlight };
		}

		case "task":
		default: {
			const cut = m.taskCut;
			const pts: ShapePoint[] = [
				{ x: p, y: p },
				{ x: right, y: p },
				{ x: right, y: bottom - cut },
				{ x: right - cut, y: bottom },
				{ x: p, y: bottom },
			];
			const outline = roundedPolygonPath(pts, [15, 9, 4, 4, 9]);
			const barX = p + 4.5;
			const barTop = p + 12;
			const barBot = Math.max(barTop + 10, bottom - 10);
			const accentBar = `M ${fmt(barX)} ${fmt(barTop)} L ${fmt(barX)} ${fmt(barBot)}`;
			const chamferAccent = `M ${fmt(right - 4.2)} ${fmt(bottom - cut + 1.5)} L ${fmt(right - cut + 1.5)} ${fmt(bottom - 4.2)}`;
			const topHighlight = `M ${fmt(p + 15)} ${fmt(p + 1.25)} L ${fmt(right - 10)} ${fmt(p + 1.25)}`;
			return { outline, accentBar, chamferAccent, topHighlight };
		}
	}
}

/**
 * 计算异形轮廓在某条外接矩形边、沿边比例 `offset` (0..1) 处向卡片内部缩进的像素距离。
 *
 * 约定：
 * - 返回值 >= 0，沿该边的内法线方向缩进（即 top 向下 +y，bottom 向上 -y，left 向右 +x，right 向左 -x）；
 * - 当 `offset === 0.5` 时，五种异形的四边中点全部精准贴合外接矩形（返回 0），
 *   只有当用户手动拖动连线端点落入斜切/尖角/圆弧区间时才产生平滑内缩，彻底杜绝箭头悬空。
 */
export function shapeInsetAtEdge(
	kind: CanvasNodeShapeKind | undefined,
	width: number,
	height: number,
	side: CanvasEdgeSide,
	offset = 0.5,
): number {
	if (!kind) return 0;
	const t = clamp(offset, 0, 1);
	const m = shapeMetricsOf(kind, width, height);
	const { w, h } = m;

	switch (kind) {
		case "milestone": {
			const r = m.pillRadius;
			if (side === "left" || side === "right") {
				const dy = Math.abs(t - 0.5) * h;
				const cy = h / 2;
				const flatHalf = Math.max(0, cy - r);
				if (dy <= flatHalf) return 0;
				const localY = Math.min(r, dy - flatHalf);
				return Math.max(0, r - Math.sqrt(Math.max(0, r * r - localY * localY)));
			}
			const x = t * w;
			if (x < r) {
				const dx = r - x;
				return Math.max(0, r - Math.sqrt(Math.max(0, r * r - dx * dx)));
			}
			if (x > w - r) {
				const dx = x - (w - r);
				return Math.max(0, r - Math.sqrt(Math.max(0, r * r - dx * dx)));
			}
			return 0;
		}

		case "decision": {
			const tip = m.hexTip;
			if (side === "left" || side === "right") {
				// 从中点 (y = h/2) 向上或向下到顶点线性内缩至 tip
				return Math.abs(t - 0.5) * 2 * tip;
			}
			const x = t * w;
			const halfH = h / 2;
			if (x < tip) return ((tip - x) / tip) * halfH;
			if (x > w - tip) return ((x - (w - tip)) / tip) * halfH;
			return 0;
		}

		case "risk": {
			const tc = m.riskTopCut;
			const bc = m.riskBotCut;
			if (side === "top") {
				const x = t * w;
				if (x < tc) return tc - x;
				if (x > w - tc) return x - (w - tc);
				return 0;
			}
			if (side === "bottom") {
				const x = t * w;
				if (x < bc) return bc - x;
				if (x > w - bc) return x - (w - bc);
				return 0;
			}
			const y = t * h;
			if (y < tc) return tc - y;
			if (y > h - bc) return y - (h - bc);
			return 0;
		}

		case "doc": {
			const fold = m.docFold;
			if (side === "top") {
				const x = t * w;
				return x > w - fold ? x - (w - fold) : 0;
			}
			if (side === "right") {
				const y = t * h;
				return y < fold ? fold - y : 0;
			}
			return 0;
		}

		case "task": {
			const cut = m.taskCut;
			if (side === "bottom") {
				const x = t * w;
				return x > w - cut ? x - (w - cut) : 0;
			}
			if (side === "right") {
				const y = t * h;
				return y > h - cut ? y - (h - cut) : 0;
			}
			return 0;
		}
	}
}
