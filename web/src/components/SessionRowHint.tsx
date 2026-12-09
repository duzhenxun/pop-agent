/**
 * 会话行的悬停提示卡（**自己画的那一张**，不再用浏览器原生 `title`）。
 *
 * 为什么换掉原生 title（用户 2026-12-08）：
 *   ① 「鼠标放上后马上显示」—— 原生 title 有约 1 秒的固定延迟，改不了；
 *   ② 「字要变个颜色，可见性变强一些」—— 原生提示的系统灰字没法调；
 *   ③ 内容与位置都按用户后来的口径重排：**月日时分 + 周几 · 多久前**（一行），目录（第二行），
 *      并且**挂在行的右边**而不是压在行下面。
 *
 * 定位跟 `ProjectMenuPopover` 同一套纪律：**portal 到 body + `position: fixed`**。
 * 原因是侧栏列表是 `overflow: auto`，卡片留在行里长出去就会被裁掉。
 * 但它不是菜单：不接收指针（`pointer-events: none`）、没有小尾巴、鼠标一离开行就收。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { relativeTime } from "../subagent-view.tsx";
import { tNow, useT } from "../use-language.ts";

/** 卡片与行的间距（px） */
const GAP = 6;
/** 离视口边缘的最小距离（px） */
const MARGIN = 8;

const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const EN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 「12月8日 09:43 周一」（英文 `Dec 8 09:43 Mon`） */
function dateTimeText(ts: number): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const day = d.getDay();
	return tNow(
		`${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm} ${ZH_WEEKDAYS[day]}`,
		`${EN_MONTHS[d.getMonth()]} ${d.getDate()} ${hh}:${mm} ${EN_WEEKDAYS[day]}`,
	);
}

export function SessionRowHint({
	anchor,
	updatedAt,
	cwd,
	onHide,
}: {
	/** 这一行的 DOM：定位全靠它 */
	anchor: HTMLElement | null;
	/** 最后修改的时间戳（卡片自己算「月日时分 周几」和「多久前」） */
	updatedAt: number;
	cwd: string | null | undefined;
	/** 要求收起（列表滚动 / 窗口缩放时坐标就过期了） */
	onHide: () => void;
}) {
	const t = useT();
	const boxRef = useRef<HTMLDivElement>(null);
	/** 先量再摆：没量出来之前不显示，免得先出现在左上角再跳过去（闪一下） */
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

	useLayoutEffect(() => {
		if (!anchor || !boxRef.current) return;
		/* 挂载瞬间复核鼠标是不是还在这一行上（例如被弹窗遮住、或指针已移走）：不在就直接收起，不闪一帧 */
		if (!anchor.isConnected || !anchor.matches(":hover")) {
			onHide();
			return;
		}
		const row = anchor.getBoundingClientRect();
		const size = boxRef.current.getBoundingClientRect();
		/* 首选**挂在行的右边**（用户 2026-12-08）：提示不压住这一行自己的标题。
		 * 右边放不下（侧栏拉得很宽 / 窗口窄）时退回行下面，再不行翻到行上面。 */
		const beside = row.right + GAP;
		const fitsBeside = beside + size.width <= window.innerWidth - MARGIN;
		const below = row.bottom + GAP;
		const above = row.top - size.height - GAP;
		const top = fitsBeside
			? row.top + row.height / 2 - size.height / 2
			: below + size.height > window.innerHeight - MARGIN
				? above
				: below;
		const left = fitsBeside
			? beside
			: Math.min(Math.max(MARGIN, row.left + 2), Math.max(MARGIN, window.innerWidth - size.width - MARGIN));
		setPos({ left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) });
	}, [anchor, onHide]);

	/* 只要鼠标不在锚点行上就立刻收起：
	 * - 列表滚动 / 窗口缩放：坐标已过期；
	 * - 指针移到锚点之外（或落到盖在上面的弹窗/遮罩上）：即使漏了 mouseleave 也能立即关闭；
	 * - 任意点击 / 右键 / 按键 / 移出窗口 / 窗口失焦：交互或离开窗口时直接收起。 */
	useEffect(() => {
		const hide = () => onHide();
		const onPointerMove = (event: PointerEvent) => {
			if (!anchor || !anchor.isConnected) {
				onHide();
				return;
			}
			const target = event.target;
			if (!(target instanceof Node) || !anchor.contains(target)) {
				onHide();
				return;
			}
			const rect = anchor.getBoundingClientRect();
			if (
				event.clientX < rect.left ||
				event.clientX > rect.right ||
				event.clientY < rect.top ||
				event.clientY > rect.bottom
			) {
				onHide();
			}
		};
		const onVisibilityChange = () => {
			if (document.hidden) onHide();
		};
		window.addEventListener("pointermove", onPointerMove, true);
		window.addEventListener("pointerdown", hide, true);
		window.addEventListener("contextmenu", hide, true);
		window.addEventListener("keydown", hide, true);
		window.addEventListener("scroll", hide, true);
		window.addEventListener("resize", hide);
		window.addEventListener("blur", hide);
		document.documentElement.addEventListener("mouseleave", hide);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			window.removeEventListener("pointermove", onPointerMove, true);
			window.removeEventListener("pointerdown", hide, true);
			window.removeEventListener("contextmenu", hide, true);
			window.removeEventListener("keydown", hide, true);
			window.removeEventListener("scroll", hide, true);
			window.removeEventListener("resize", hide);
			window.removeEventListener("blur", hide);
			document.documentElement.removeEventListener("mouseleave", hide);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [anchor, onHide]);

	return createPortal(
		<div
			ref={boxRef}
			className="pi-hint"
			data-ready={pos ? "1" : "0"}
			style={pos ? { left: pos.left, top: pos.top } : undefined}
			role="tooltip"
		>
			<span className="pi-hint-line">
				<span className="pi-hint-value">{dateTimeText(updatedAt)}</span>
				<span className="pi-hint-ago">· {relativeTime(updatedAt, Date.now())}</span>
			</span>
			{cwd ? (
				<span className="pi-hint-line">
					<span className="pi-hint-cwd">{cwd}</span>
				</span>
			) : null}
		</div>,
		document.body,
	);
}
