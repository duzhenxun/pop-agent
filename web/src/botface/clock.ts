/**
 * botface/clock.ts —— 全局唯一休眠时钟 + IntersectionObserver 视口裁剪调度器。
 *
 * 性能设计：
 *   - 全局只维护一条 `requestAnimationFrame` 主循环，无论列表里挂多少个 `BotFace`，
 *     都不会创建彼此独立的 rAF 定时器；
 *   - 使用单个共享 `IntersectionObserver`（`threshold: 0.01`）追踪视口内可见的画布；
 *     滚动出视口即零计算、零重绘（在不支持 IO 的测试环境中自动回退为可见）；
 *   - 监听 `document.visibilitychange`：页面切后台或可见画布集合为空时完全停掉 rAF
 *     （dormant 休眠态，0 CPU 占用）；一旦有画布进入视口或页面恢复可见立即 `wake()`；
 *   - 智能帧率预算：主大核心或处于活跃动效/悬停的画布跑平滑 ~50–60fps，
 *     列表中静止的小头像自动降频至 ~22fps 省电丝滑；每次回调均对 `dt` 做 `Math.min(0.05, dt)` 限幅，
 *     确保休眠唤醒后弹簧物理与粒子系统不会炸飞。
 */

export type BotFaceFrameCallback = (dt: number, nowSec: number) => void;

export type BotFaceClockOptions = {
	/**
	 * 是否启用高帧率预算（~50–60fps）；默认 `false`（~22fps）。
	 * 支持传静态布尔值，或每帧动态求值的函数（便于在悬停、活跃状态、超新星迸发时瞬时升频）。
	 */
	highFps?: boolean | (() => boolean);
};

type ClockEntry = {
	el: HTMLElement;
	onFrame: BotFaceFrameCallback;
	highFps: boolean | (() => boolean);
	visible: boolean;
	lastFrameMs: number;
	disposed: boolean;
};

/** 约 58–60fps（兼容 60Hz 屏不掉帧、120Hz 屏不空转） */
const HIGH_FPS_INTERVAL_MS = 1000 / 60 - 1.5;
/** 约 22fps（列表小头像 / 静止态省电丝滑预算） */
const LOW_FPS_INTERVAL_MS = 1000 / 22;
/** 唤醒或切后台恢复后的单帧 dt 上限（50ms），防止弹簧炸飞 */
const MAX_DT_SEC = 0.05;
const FALLBACK_FIRST_DT_SEC = 1 / 60;

const entriesByElement = new Map<HTMLElement, Set<ClockEntry>>();
const allEntries = new Set<ClockEntry>();
const visibleEntries = new Set<ClockEntry>();

let observer: IntersectionObserver | null = null;
let visibilityBound = false;
let rafId = 0;

function isPageHidden(): boolean {
	return typeof document !== "undefined" && document.hidden === true;
}

function isRectRoughlyInViewport(el: HTMLElement): boolean {
	if (typeof window === "undefined") return true;
	const rect = el.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return false;
	const vw = window.innerWidth || document.documentElement.clientWidth || 0;
	const vh = window.innerHeight || document.documentElement.clientHeight || 0;
	return rect.bottom >= 0 && rect.top <= vh && rect.right >= 0 && rect.left <= vw;
}

function setEntryVisibility(entry: ClockEntry, visible: boolean): void {
	if (entry.disposed || entry.visible === visible) return;
	entry.visible = visible;
	if (visible) {
		visibleEntries.add(entry);
		// 重置时间戳，让唤醒首帧立刻以安全小步长渲染，避免跳变
		entry.lastFrameMs = 0;
		wake();
	} else {
		visibleEntries.delete(entry);
		entry.lastFrameMs = 0;
		if (visibleEntries.size === 0) {
			sleep();
		}
	}
}

function ensureObserver(): IntersectionObserver | null {
	if (observer) return observer;
	if (typeof IntersectionObserver === "undefined") return null;
	observer = new IntersectionObserver(
		(records) => {
			for (const record of records) {
				const group = entriesByElement.get(record.target as HTMLElement);
				if (!group) continue;
				const isVisible = record.isIntersecting && record.intersectionRatio > 0;
				for (const entry of group) {
					setEntryVisibility(entry, isVisible);
				}
			}
		},
		{ threshold: 0.01 },
	);
	return observer;
}

function onVisibilityChange(): void {
	if (isPageHidden()) {
		sleep();
		for (const entry of visibleEntries) {
			entry.lastFrameMs = 0;
		}
	} else {
		wake();
	}
}

function bindVisibilityListener(): void {
	if (visibilityBound || typeof document === "undefined") return;
	document.addEventListener("visibilitychange", onVisibilityChange);
	visibilityBound = true;
}

function unbindVisibilityListener(): void {
	if (!visibilityBound || typeof document === "undefined") return;
	document.removeEventListener("visibilitychange", onVisibilityChange);
	visibilityBound = false;
}

function sleep(): void {
	if (rafId !== 0) {
		cancelAnimationFrame(rafId);
		rafId = 0;
	}
}

function wake(): void {
	if (rafId !== 0) return;
	if (visibleEntries.size === 0 || isPageHidden()) return;
	if (typeof requestAnimationFrame === "undefined") return;
	rafId = requestAnimationFrame(tick);
}

function tick(nowMs: number): void {
	rafId = 0;
	if (visibleEntries.size === 0 || isPageHidden()) {
		return;
	}

	const nowSec = nowMs / 1000;
	// 拷贝快照遍历，防止回调内部触发退订或新订阅导致迭代异常
	const snapshot = Array.from(visibleEntries);
	for (const entry of snapshot) {
		if (entry.disposed || !entry.visible) continue;
		const wantHighFps =
			typeof entry.highFps === "function" ? entry.highFps() : entry.highFps;
		const intervalMs = wantHighFps ? HIGH_FPS_INTERVAL_MS : LOW_FPS_INTERVAL_MS;

		if (entry.lastFrameMs !== 0 && nowMs - entry.lastFrameMs < intervalMs) {
			continue;
		}

		const rawDt =
			entry.lastFrameMs === 0
				? FALLBACK_FIRST_DT_SEC
				: (nowMs - entry.lastFrameMs) / 1000;
		const dt = Math.min(MAX_DT_SEC, Math.max(0, rawDt));
		entry.lastFrameMs = nowMs;
		entry.onFrame(dt, nowSec);
	}

	if (visibleEntries.size > 0 && !isPageHidden()) {
		rafId = requestAnimationFrame(tick);
	}
}

/**
 * 将一个 BotFace DOM 元素接入全局单时钟调度器。
 * 返回取消订阅函数，组件卸载时必须调用。
 */
export function subscribeBotFaceClock(
	el: HTMLElement,
	onFrame: BotFaceFrameCallback,
	options?: BotFaceClockOptions,
): () => void {
	const io = ensureObserver();
	// 无 IO 环境优雅回退为可见；有 IO 环境用同步几何粗判消除首帧闪烁，随后交由 IO 精确接管
	const initialVisible = io === null ? true : isRectRoughlyInViewport(el);

	const entry: ClockEntry = {
		el,
		onFrame,
		highFps: options?.highFps ?? false,
		visible: initialVisible,
		lastFrameMs: 0,
		disposed: false,
	};

	allEntries.add(entry);
	let group = entriesByElement.get(el);
	if (!group) {
		group = new Set();
		entriesByElement.set(el, group);
		io?.observe(el);
	}
	group.add(entry);

	bindVisibilityListener();

	if (initialVisible) {
		visibleEntries.add(entry);
		wake();
	}

	return () => {
		if (entry.disposed) return;
		entry.disposed = true;
		allEntries.delete(entry);
		visibleEntries.delete(entry);

		const existing = entriesByElement.get(el);
		if (existing) {
			existing.delete(entry);
			if (existing.size === 0) {
				entriesByElement.delete(el);
				observer?.unobserve(el);
			}
		}

		if (visibleEntries.size === 0) {
			sleep();
		}
		if (allEntries.size === 0) {
			unbindVisibilityListener();
			if (observer) {
				observer.disconnect();
				observer = null;
			}
		}
	};
}

/** 调试与性能观测：返回当前活跃时钟状态 */
export function getBotFaceClockStats(): {
	running: boolean;
	total: number;
	visible: number;
} {
	return {
		running: rafId !== 0,
		total: allEntries.size,
		visible: visibleEntries.size,
	};
}
