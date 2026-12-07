import { memo, useMemo } from "react";
import { buildNodeShapePaths, type CanvasNodeShapeKind } from "../canvas-node-shapes.ts";

export type CanvasNodeShellProps = {
	kind: CanvasNodeShapeKind;
	width: number;
	height: number;
	isDoing: boolean;
	isLive: boolean;
	isSelected: boolean;
	isJustDone: boolean;
	isLinkTarget: boolean;
};

/**
 * 节点异形矢量外壳层（定位在 `.canvas-node` 底层，pointer-events: none）。
 *
 * 与外层 DOM 交互壳解耦：
 * - 外层 `.canvas-node` 继续负责世界坐标、--card-dx/--card-dy 拖拽位移、四边外置连线圆点与文字排版；
 * - 本组件按实测像素宽高 (width, height) 生成等比几何轮廓，彻底避免 clip-path 裁掉外置锚点或拉伸斜角；
 * - 选中环、连线目标框、doing 巡航流光与 done 扩散涟漪全部沿真实异形路径贴合绘制。
 */
export const CanvasNodeShell = memo(function CanvasNodeShell({
	kind,
	width,
	height,
	isDoing,
	isLive,
	isSelected,
	isJustDone,
	isLinkTarget,
}: CanvasNodeShellProps) {
	const w = Math.max(40, Math.round(width));
	const h = Math.max(28, Math.round(height));
	const shape = useMemo(() => buildNodeShapePaths(kind, w, h), [kind, w, h]);

	return (
		<svg
			className={`canvas-node-shell kind-${kind}`}
			width={w}
			height={h}
			viewBox={`0 0 ${w} ${h}`}
			aria-hidden="true"
		>
			{/* 主体几何轮廓底色与柔光底纹 */}
			<path className="canvas-shell-fill" d={shape.outline} />
			{/* 顶部微妙高光丝线，营造现代微浮雕层次 */}
			<path className="canvas-shell-highlight" d={shape.topHighlight} />
			{/* 语义专属细部装饰 */}
			{shape.accentBar ? <path className="canvas-shell-accent-bar" d={shape.accentBar} /> : null}
			{shape.chamferAccent ? <path className="canvas-shell-chamfer" d={shape.chamferAccent} /> : null}
			{shape.innerOutline ? (
				<path className={`canvas-shell-inner${kind === "risk" ? " is-dashed" : ""}`} d={shape.innerOutline} />
			) : null}
			{shape.emblems
				? shape.emblems.map((d, idx) => <path key={idx} className="canvas-shell-emblem" d={d} />)
				: null}
			{shape.foldFlap ? <path className="canvas-shell-fold" d={shape.foldFlap} /> : null}
			{/* 异形外描边 */}
			<path className="canvas-shell-stroke" d={shape.outline} />
			{/* 进行中 / 实时运行态：沿异形轮廓循环巡航的克制流光 */}
			{isDoing || isLive ? (
				<path
					className={`canvas-shell-flow${isLive ? " is-live" : ""}`}
					d={shape.outline}
					pathLength={100}
				/>
			) : null}
			{/* 选中态：贴合异形外缘的柔和光环 */}
			{isSelected ? <path className="canvas-shell-select" d={shape.outline} /> : null}
			{/* 拖线吸附目标态：贴合异形外缘的虚线框 */}
			{isLinkTarget ? <path className="canvas-shell-link-target" d={shape.outline} /> : null}
			{/* 刚完成态：沿异形轮廓向外扩散的翠绿涟漪 */}
			{isJustDone ? <path className="canvas-shell-done-ring" d={shape.outline} /> : null}
		</svg>
	);
});
