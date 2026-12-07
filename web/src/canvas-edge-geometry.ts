/**
 * 画布连线的四边路由、法线贝塞尔曲线与端点磁吸几何（纯函数，无 DOM 依赖，可单测）。
 *
 * 解决三件事：
 *   1. **智能默认选边**：综合两张卡的相对位置与重叠关系，从 `top / right / bottom / left`
 *      里挑出最短不绕路的进出边，杜绝「左上→右下却从右边绕回头顶再进右边」的回环；
 *   2. **四边法线曲线**：起止控制臂严格沿各自边的外法线伸出，箭头永远干净垂直贴合目标边；
 *      手动拖弧度时也保留温和的外法线约束，不向卡片内部倒插；
 *   3. **端点磁吸**：拖起点/箭头时自动贴合卡片四条边，经过中点（50%）有轻微磁吸停顿，
 *      继续沿边滑可在 12%~88% 自由错开，按住 Shift 锁定边中点。
 */
import type { CanvasEdgeSide } from "./types.ts";
import { shapeInsetAtEdge, type CanvasNodeShapeKind } from "./canvas-node-shapes.ts";

export type EdgeRect = { left: number; top: number; right: number; bottom: number };
export type EdgeBox = EdgeRect & { id: string };
export type EdgePoint = { x: number; y: number };

const ALL_SIDES: readonly CanvasEdgeSide[] = ["top", "right", "bottom", "left"];

const MIN_OFFSET = 0.06;
const MAX_OFFSET = 0.94;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

export function normalizeOffset(offset: number | undefined): number {
	if (typeof offset !== "number" || !Number.isFinite(offset)) return 0.5;
	return clamp(offset, MIN_OFFSET, MAX_OFFSET);
}

/** 卡片每条边的单位外法线向量 */
export function sideNormal(side: CanvasEdgeSide): EdgePoint {
	switch (side) {
		case "top":
			return { x: 0, y: -1 };
		case "bottom":
			return { x: 0, y: 1 };
		case "left":
			return { x: -1, y: 0 };
		case "right":
			return { x: 1, y: 0 };
	}
}

/** 计算卡片某条边上指定偏移处的世界坐标（支持异形轮廓内缩与沿外法线外推 `gap`） */
export function anchorPoint(
	rect: EdgeRect,
	side: CanvasEdgeSide,
	offset = 0.5,
	gap = 0,
	shapeKind?: CanvasNodeShapeKind,
): EdgePoint {
	const t = normalizeOffset(offset);
	const w = rect.right - rect.left;
	const h = rect.bottom - rect.top;
	const inset = shapeKind ? shapeInsetAtEdge(shapeKind, w, h, side, t) : 0;
	switch (side) {
		case "top":
			return { x: rect.left + w * t, y: rect.top + inset - gap };
		case "bottom":
			return { x: rect.left + w * t, y: rect.bottom - inset + gap };
		case "left":
			return { x: rect.left + inset - gap, y: rect.top + h * t };
		case "right":
			return { x: rect.right - inset + gap, y: rect.top + h * t };
	}
}

/** 卡片某条边在世界坐标下的线段（拖动端点磁吸时绘制高亮边用） */
export function edgeSegmentOfRect(rect: EdgeRect, side: CanvasEdgeSide): { x1: number; y1: number; x2: number; y2: number } {
	switch (side) {
		case "top":
			return { x1: rect.left + 8, y1: rect.top, x2: rect.right - 8, y2: rect.top };
		case "bottom":
			return { x1: rect.left + 8, y1: rect.bottom, x2: rect.right - 8, y2: rect.bottom };
		case "left":
			return { x1: rect.left, y1: rect.top + 8, x2: rect.left, y2: rect.bottom - 8 };
		case "right":
			return { x1: rect.right, y1: rect.top + 8, x2: rect.right, y2: rect.bottom - 8 };
	}
}

/** 给定一个外部点（例如已固定的另一端锚点），挑选面向它的最自然那条边 */
export function pickAutoSideForPoint(point: EdgePoint, rect: EdgeRect): CanvasEdgeSide {
	const cx = (rect.left + rect.right) / 2;
	const cy = (rect.top + rect.bottom) / 2;
	const leftDist = rect.left - point.x;
	const rightDist = point.x - rect.right;
	const topDist = rect.top - point.y;
	const bottomDist = point.y - rect.bottom;

	if (leftDist > 12) {
		if (topDist > 24 && topDist > leftDist * 1.15) return "top";
		if (bottomDist > 24 && bottomDist > leftDist * 1.15) return "bottom";
		return "left";
	}
	if (rightDist > 12) {
		if (topDist > 24 && topDist > rightDist * 1.15) return "top";
		if (bottomDist > 24 && bottomDist > rightDist * 1.15) return "bottom";
		return "right";
	}
	if (topDist > 4) return "top";
	if (bottomDist > 4) return "bottom";

	// 点落在卡片内部附近：按中心偏移选最近边
	const dx = (point.x - cx) / Math.max(1, (rect.right - rect.left) / 2);
	const dy = (point.y - cy) / Math.max(1, (rect.bottom - rect.top) / 2);
	if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
	return dy >= 0 ? "bottom" : "top";
}

/**
 * 智能默认选边：未手动指定时，按两张卡片相对位置选最短且不绕回的进出边。
 * 只指定其中一端时，另一端按已固定端点的真实坐标自动匹配面向边。
 */
export function pickAutoSides(
	fromRect: EdgeRect,
	toRect: EdgeRect,
	options: {
		preferVertical?: boolean;
		fromSide?: CanvasEdgeSide;
		toSide?: CanvasEdgeSide;
		fromOffset?: number;
		toOffset?: number;
	} = {},
): { fromSide: CanvasEdgeSide; toSide: CanvasEdgeSide } {
	if (options.fromSide && options.toSide) {
		return { fromSide: options.fromSide, toSide: options.toSide };
	}
	if (options.fromSide) {
		const start = anchorPoint(fromRect, options.fromSide, options.fromOffset ?? 0.5);
		return { fromSide: options.fromSide, toSide: pickAutoSideForPoint(start, toRect) };
	}
	if (options.toSide) {
		const end = anchorPoint(toRect, options.toSide, options.toOffset ?? 0.5);
		return { fromSide: pickAutoSideForPoint(end, fromRect), toSide: options.toSide };
	}

	const rightGap = toRect.left - fromRect.right;
	const leftGap = fromRect.left - toRect.right;
	const bottomGap = toRect.top - fromRect.bottom;
	const topGap = fromRect.top - toRect.bottom;
	const dx = (toRect.left + toRect.right) / 2 - (fromRect.left + fromRect.right) / 2;
	const dy = (toRect.top + toRect.bottom) / 2 - (fromRect.top + fromRect.bottom) / 2;

	if (options.preferVertical) {
		if (bottomGap >= -12) return { fromSide: "bottom", toSide: "top" };
		if (topGap >= -12) {
			if (rightGap > 24) return { fromSide: "right", toSide: "left" };
			if (leftGap > 24) return { fromSide: "left", toSide: "right" };
			// 同列向上回跳：走右侧外弧，和纵向流程主线区分开
			return { fromSide: "right", toSide: "right" };
		}
		return dx >= 0 ? { fromSide: "right", toSide: "left" } : { fromSide: "left", toSide: "right" };
	}

	// 横向有重叠（同列或上下交错）：优先走垂直方向，不再硬绕右侧弧线
	if (rightGap <= 16 && leftGap <= 16) {
		if (bottomGap > 8) return { fromSide: "bottom", toSide: "top" };
		if (topGap > 8) return { fromSide: "top", toSide: "bottom" };
		if (Math.abs(dy) >= Math.abs(dx)) {
			return dy >= 0 ? { fromSide: "bottom", toSide: "top" } : { fromSide: "top", toSide: "bottom" };
		}
		return dx >= 0 ? { fromSide: "right", toSide: "left" } : { fromSide: "left", toSide: "right" };
	}

	// 目标在右侧
	if (rightGap > 16) {
		if (bottomGap > 24) {
			if (rightGap < 64) return { fromSide: "bottom", toSide: "top" };
			if (bottomGap > rightGap * 1.1) return { fromSide: "bottom", toSide: "left" };
		}
		if (topGap > 24) {
			if (rightGap < 64) return { fromSide: "top", toSide: "bottom" };
			if (topGap > rightGap * 1.1) return { fromSide: "top", toSide: "left" };
		}
		return { fromSide: "right", toSide: "left" };
	}

	// 目标在左侧（leftGap > 16）
	if (bottomGap > 24) {
		if (leftGap < 64) return { fromSide: "bottom", toSide: "top" };
		if (bottomGap > leftGap * 1.1) return { fromSide: "bottom", toSide: "right" };
	}
	if (topGap > 24) {
		if (leftGap < 64) return { fromSide: "top", toSide: "bottom" };
		if (topGap > leftGap * 1.1) return { fromSide: "top", toSide: "right" };
	}
	return { fromSide: "left", toSide: "right" };
}

export type SnappedEdgeAnchor = {
	side: CanvasEdgeSide;
	offset: number;
	snappedToMid: boolean;
	point: EdgePoint;
	distance: number;
};

/**
 * 把指针世界坐标磁吸到目标卡片最近的边上：
 * - 四条边统一竞争最小距离；
 * - 距中点 `midSnapWorld` 内自动吸到 0.5（方便居中对齐）；
 * - `lockMidpoint = true`（按住 Shift）时只切换四边中点。
 */
export function snapPointToRectEdge(
	point: EdgePoint,
	rect: EdgeRect,
	options: { lockMidpoint?: boolean; midSnapWorld?: number; shapeKind?: CanvasNodeShapeKind } = {},
): SnappedEdgeAnchor {
	const w = Math.max(1, rect.right - rect.left);
	const h = Math.max(1, rect.bottom - rect.top);
	const midSnapWorld = options.midSnapWorld ?? 5;

	let best: SnappedEdgeAnchor | null = null;
	for (const side of ALL_SIDES) {
		const isHorizontal = side === "top" || side === "bottom";
		const span = isHorizontal ? w : h;
		const exactT = clamp(isHorizontal ? (point.x - rect.left) / w : (point.y - rect.top) / h, 0, 1);
		const rawOffset = clamp(exactT, MIN_OFFSET, MAX_OFFSET);

		let offset = rawOffset;
		if (options.lockMidpoint) {
			offset = 0.5;
		} else if (Math.abs(rawOffset - 0.5) * span <= midSnapWorld) {
			offset = 0.5;
		} else {
			offset = Math.round(rawOffset * 1000) / 1000;
		}

		const candidatePoint = anchorPoint(rect, side, offset, 0, options.shapeKind);
		// 判定哪条边最近时用整条真实边段（0~1）的垂足距离，避免宽/扁卡片在圆角附近受 12% 边距偏移影响
		const projPoint: EdgePoint =
			side === "top"
				? { x: rect.left + w * exactT, y: rect.top }
				: side === "bottom"
					? { x: rect.left + w * exactT, y: rect.bottom }
					: side === "left"
						? { x: rect.left, y: rect.top + h * exactT }
						: { x: rect.right, y: rect.top + h * exactT };
		const distance = Math.hypot(point.x - projPoint.x, point.y - projPoint.y);
		if (best === null || distance < best.distance) {
			best = {
				side,
				offset,
				snappedToMid: Math.abs(offset - 0.5) < 0.005,
				point: candidatePoint,
				distance,
			};
		}
	}
	return best!;
}

/** 点到矩形的最短距离（点在矩形内部时为 0） */
export function distanceToRect(point: EdgePoint, rect: EdgeRect): number {
	const dx = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0;
	const dy = point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0;
	return Math.hypot(dx, dy);
}

export type ComputedEdgeGeometry = {
	d: string;
	fromSide: CanvasEdgeSide;
	toSide: CanvasEdgeSide;
	fromOffset: number;
	toOffset: number;
	mid: EdgePoint;
	kill: EdgePoint;
	ends: { sx: number; sy: number; ex: number; ey: number };
	joint: { x: number; y: number; side: CanvasEdgeSide };
};

/**
 * 统一四边法线三次贝塞尔路径计算（支持全部 16 种进出边组合 + 手动弧度 + 长跨度障碍绕行）。
 */
export function computeEdgeGeometry(input: {
	fromId: string;
	toId: string;
	fromRect: EdgeRect;
	toRect: EdgeRect;
	fromSide?: CanvasEdgeSide;
	toSide?: CanvasEdgeSide;
	fromOffset?: number;
	toOffset?: number;
	fromShapeKind?: CanvasNodeShapeKind;
	toShapeKind?: CanvasNodeShapeKind;
	curve?: { dx: number; dy: number };
	preferVertical?: boolean;
	arrowGap?: number;
	boxes?: readonly EdgeBox[];
	nodeWidth?: number;
}): ComputedEdgeGeometry {
	const arrowGap = input.arrowGap ?? 2.5;
	const fromOffset = normalizeOffset(input.fromOffset);
	const toOffset = normalizeOffset(input.toOffset);
	const { fromSide, toSide } = pickAutoSides(input.fromRect, input.toRect, {
		preferVertical: input.preferVertical,
		fromSide: input.fromSide,
		toSide: input.toSide,
		fromOffset,
		toOffset,
	});

	const s = anchorPoint(input.fromRect, fromSide, fromOffset, 0, input.fromShapeKind);
	const jointPt = anchorPoint(input.toRect, toSide, toOffset, 0, input.toShapeKind);
	const tip = anchorPoint(input.toRect, toSide, toOffset, arrowGap, input.toShapeKind);
	const n1 = sideNormal(fromSide);
	const n2 = sideNormal(toSide);

	const dx = tip.x - s.x;
	const dy = tip.y - s.y;
	const dist = Math.hypot(dx, dy);
	const chordMidX = (s.x + tip.x) / 2;
	const chordMidY = (s.y + tip.y) / 2;

	let c1x: number;
	let c1y: number;
	let c2x: number;
	let c2y: number;

	if (input.curve !== undefined) {
		// 二次升阶贝塞尔：手拖到哪，曲线中点就往哪走；同时保底控制臂朝边外侧伸出，避免箭头反向扎卡
		const qx = chordMidX + input.curve.dx;
		const qy = chordMidY + input.curve.dy;
		c1x = s.x + (2 / 3) * (qx - s.x);
		c1y = s.y + (2 / 3) * (qy - s.y);
		c2x = tip.x + (2 / 3) * (qx - tip.x);
		c2y = tip.y + (2 / 3) * (qy - tip.y);

		const minOut = 14;
		const dot1 = (c1x - s.x) * n1.x + (c1y - s.y) * n1.y;
		if (dot1 < minOut) {
			c1x += n1.x * (minOut - dot1);
			c1y += n1.y * (minOut - dot1);
		}
		const dot2 = (c2x - tip.x) * n2.x + (c2y - tip.y) * n2.y;
		if (dot2 < minOut) {
			c2x += n2.x * (minOut - dot2);
			c2y += n2.y * (minOut - dot2);
		}
	} else if (fromSide === toSide) {
		// 同侧进出（右→右 / 左→左 / 上→上 / 下→下）：贴着卡片外侧划一道利落圆弧
		const horizontal = fromSide === "left" || fromSide === "right";
		if (horizontal) {
			const arch = clamp(Math.abs(dy) * 0.28 + 20, 36, 88);
			const outerX = fromSide === "right" ? Math.max(s.x, tip.x) + arch : Math.min(s.x, tip.x) - arch;
			c1x = outerX;
			c1y = s.y;
			c2x = outerX;
			c2y = tip.y;
		} else {
			const arch = clamp(Math.abs(dx) * 0.28 + 20, 36, 88);
			const outerY = fromSide === "bottom" ? Math.max(s.y, tip.y) + arch : Math.min(s.y, tip.y) - arch;
			c1x = s.x;
			c1y = outerY;
			c2x = tip.x;
			c2y = outerY;
		}
	} else if (n1.x === -n2.x && n1.y === -n2.y) {
		// 相对边（右→左、左→右、下→上、上→下）
		const proj = dx * n1.x + dy * n1.y;
		if (proj >= 12) {
			const bend = clamp(proj * 0.46, 20, 120);
			c1x = s.x + n1.x * bend;
			c1y = s.y + n1.y * bend;
			c2x = tip.x + n2.x * bend;
			c2y = tip.y + n2.y * bend;

			// 横向长跨度（至少跨过一整列）避让中间障碍卡片
			const horizontal = fromSide === "left" || fromSide === "right";
			const minSpan = (input.nodeWidth ?? 240) + 32;
			if (horizontal && proj > minSpan && input.boxes && input.boxes.length > 0) {
				const minX = Math.min(s.x, tip.x) + 16;
				const maxX = Math.max(s.x, tip.x) - 16;
				const padY = 18;
				const blockers = input.boxes.filter((box) => {
					if (box.id === input.fromId || box.id === input.toId || box.id === `sub-group:${input.fromId}`) return false;
					if (box.right <= minX || box.left >= maxX) return false;
					const tAtBox = ((box.left + box.right) / 2 - s.x) / (tip.x - s.x || 1);
					const lineY = s.y + (tip.y - s.y) * clamp(tAtBox, 0, 1);
					return lineY >= box.top - padY && lineY <= box.bottom + padY;
				});
				if (blockers.length > 0) {
					const topClear = Math.min(...blockers.map((b) => b.top)) - 26;
					const bottomClear = Math.max(...blockers.map((b) => b.bottom)) + 26;
					const bypassY =
						Math.abs(topClear - chordMidY) <= Math.abs(bottomClear - chordMidY) ? topClear : bottomClear;
					c1y = bypassY;
					c2y = bypassY;
				}
			}
		} else {
			// 手动强制相对边但目标在背面：沿法线先外探一段再平滑绕弯，避免原地打结
			const stub = clamp(dist * 0.28 + 32, 48, 110);
			const horizontal = fromSide === "left" || fromSide === "right";
			if (horizontal) {
				const offsetY = Math.abs(dy) < 40 ? (dy >= 0 ? 72 : -72) : dy * 0.35;
				c1x = s.x + n1.x * stub;
				c1y = s.y + offsetY;
				c2x = tip.x + n2.x * stub;
				c2y = tip.y - offsetY;
			} else {
				const offsetX = Math.abs(dx) < 40 ? (dx >= 0 ? 72 : -72) : dx * 0.35;
				c1x = s.x + offsetX;
				c1y = s.y + n1.y * stub;
				c2x = tip.x - offsetX;
				c2y = tip.y + n2.y * stub;
			}
		}
	} else {
		// 垂直正交边（L 形转角，例如 下→左、右→上、下→右）：各沿自身外法线伸出，自然拐弯垂直入卡
		const d1 = dx * n1.x + dy * n1.y;
		const d2 = -dx * n2.x - dy * n2.y;
		const arm1 = d1 > 16 ? clamp(d1 * 0.65, 32, 140) : clamp(Math.abs(d1) * 0.4 + 44, 44, 110);
		const arm2 = d2 > 16 ? clamp(d2 * 0.65, 32, 140) : clamp(Math.abs(d2) * 0.4 + 44, 44, 110);
		c1x = s.x + n1.x * arm1;
		c1y = s.y + n1.y * arm1;
		c2x = tip.x + n2.x * arm2;
		c2y = tip.y + n2.y * arm2;
	}

	const at = (t: number): EdgePoint => {
		const u = 1 - t;
		return {
			x: u * u * u * s.x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * tip.x,
			y: u * u * u * s.y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * tip.y,
		};
	};

	return {
		d: `M ${s.x} ${s.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${tip.x} ${tip.y}`,
		fromSide,
		toSide,
		fromOffset,
		toOffset,
		mid: at(0.5),
		kill: at(0.32),
		ends: { sx: s.x, sy: s.y, ex: tip.x, ey: tip.y },
		joint: { x: jointPt.x, y: jointPt.y, side: toSide },
	};
}

/** 新建连线拖动时的临时虚线路径（支持四边起手 + 悬停目标卡时四边磁吸预览） */
export function computeTempLinkPath(input: {
	fromRect: EdgeRect;
	fromSide: CanvasEdgeSide;
	fromOffset?: number;
	fromShapeKind?: CanvasNodeShapeKind;
	cursor: EdgePoint;
	targetSnap?: { side: CanvasEdgeSide; point: EdgePoint } | null;
}): string {
	const s = anchorPoint(input.fromRect, input.fromSide, input.fromOffset ?? 0.5, 0, input.fromShapeKind);
	const end = input.targetSnap ? input.targetSnap.point : input.cursor;
	const n1 = sideNormal(input.fromSide);
	const dx = end.x - s.x;
	const dy = end.y - s.y;
	const dist = Math.hypot(dx, dy);
	const arm1 = clamp(dist * 0.35, 36, 120);
	const c1x = s.x + n1.x * arm1;
	const c1y = s.y + n1.y * arm1;

	let c2x: number;
	let c2y: number;
	if (input.targetSnap) {
		const n2 = sideNormal(input.targetSnap.side);
		const arm2 = clamp(dist * 0.35, 36, 120);
		c2x = end.x + n2.x * arm2;
		c2y = end.y + n2.y * arm2;
	} else {
		const horizontal = Math.abs(dx) >= Math.abs(dy);
		const arm2 = clamp(dist * 0.35, 36, 100);
		c2x = horizontal ? end.x - Math.sign(dx || 1) * arm2 : end.x;
		c2y = horizontal ? end.y : end.y - Math.sign(dy || 1) * arm2;
	}
	return `M ${s.x} ${s.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${end.x} ${end.y}`;
}
