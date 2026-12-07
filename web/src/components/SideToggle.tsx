import { useT } from "../use-language.ts";

/**
 * 「收起 / 展开项目列表」那颗方图标（用户 2026-12-05 手画的那枚：圆角方框 + 一道竖线）。
 *
 * 为什么从分割线中缝搬到顶部：原来那颗舌形箭头骑在侧栏右边缘的**正中间高度**
 * （`.side-collapse`），眼球和手指去那儿都得先离开顶部——用户原话「这个收起与展开放这个位置
 * 不太方便」，画了个方图标要求「还是放顶部吧」。
 *
 * 现在**只有一处常驻**：顶栏左段的最右端（`.appbar-side`，浏览器里贴着侧栏那条分割线的顶端；
 * 桌面壳里侧栏展开时顶栏左段不画，于是画在侧栏顶部那条 `.sidebar-brand` 的最右端）。
 * 两种壳、开合两态，这颗按钮始终在「左栏右上角」这一带，位置不跳。
 *
 * 旧的中缝箭头只在**顶栏被藏起来**时当兜底（`aria-expanded` 照旧给出开合状态）；
 * 手机上仍是抽屉边缘那只耳朵（`.side-collapse` / `.side-expand`），那里拇指够得着。
 */
export function SideToggle({
	collapsed,
	onToggle,
	className,
}: {
	/** 侧栏此刻是不是收起的（决定 tooltip 与图标朝向） */
	collapsed: boolean;
	onToggle: () => void;
	/** 额外的类（侧栏品牌行那份要靠它推到最右边） */
	className?: string;
}) {
	const t = useT();
	const label = collapsed ? t("展开项目列表", "Expand project list") : t("收起项目列表", "Collapse project list");
	return (
		<button
			type="button"
			className={`side-toggle${className ? ` ${className}` : ""}`}
			title={label}
			aria-label={label}
			aria-expanded={!collapsed}
			// 别让按下的这一帧被旁边的拖拽条接走（否则会变成一次 0 位移的拖动）
			onPointerDown={(event) => event.stopPropagation()}
			onClick={onToggle}
		>
			{/* 圆角方框 + 一道竖线（用户手画的那枚）；收起时竖线摆到右边去，一眼看出「左栏在不在」 */}
			<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
				<rect x="2.1" y="2.6" width="11.8" height="10.8" rx="2.8" />
				<path d={collapsed ? "M9.9 3v10" : "M6.1 3v10"} strokeLinecap="round" />
			</svg>
		</button>
	);
}
