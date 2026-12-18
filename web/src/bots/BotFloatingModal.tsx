/**
 * 角色 / 群聊通用可拖拽、可缩放弹窗容器：
 *   - 电脑与手机均支持按住标题栏拖动位置、拖边/拖角自由放大缩小；
 *   - 标题栏提供「放大/还原（全屏切换）」「重置布局」「关闭」按钮（双击标题栏也可切换放大/还原，双击缩放手柄重置）；
 *   - 自动监听窗口与移动端 visualViewport（软键盘弹起）变化，实时夹紧尺寸与位置，防止弹窗跑出屏幕或被顶栏/键盘遮挡；
 *   - 位置与自定义尺寸按 storageKey 持久化到 localStorage。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useT } from "../use-language.ts";

type DialogSize = { width: number; height: number };
type DialogPos = { x: number; y: number };
type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const RESIZE_AXES: Record<ResizeDir, { x: -1 | 0 | 1; y: -1 | 0 | 1; cursor: string }> = {
	n: { x: 0, y: -1, cursor: "ns-resize" },
	s: { x: 0, y: 1, cursor: "ns-resize" },
	e: { x: 1, y: 0, cursor: "ew-resize" },
	w: { x: -1, y: 0, cursor: "ew-resize" },
	ne: { x: 1, y: -1, cursor: "nesw-resize" },
	nw: { x: -1, y: -1, cursor: "nwse-resize" },
	se: { x: 1, y: 1, cursor: "nwse-resize" },
	sw: { x: -1, y: 1, cursor: "nesw-resize" },
};

const STORAGE_PREFIX = "pop-agent:bot-modal";

type SafeArea = {
	left: number;
	top: number;
	width: number;
	height: number;
};

function readViewportSize(): { vw: number; vh: number } {
	if (typeof window === "undefined") return { vw: 1280, vh: 800 };
	const vv = window.visualViewport;
	return {
		vw: Math.round(vv?.width ?? window.innerWidth),
		vh: Math.round(vv?.height ?? window.innerHeight),
	};
}

function readSafeArea(backdrop: HTMLDivElement | null): SafeArea {
	const { vw, vh } = readViewportSize();
	if (!backdrop || typeof window === "undefined") {
		const pad = vw <= 520 ? 8 : 16;
		return {
			left: pad,
			top: pad,
			width: Math.max(240, vw - pad * 2),
			height: Math.max(220, vh - pad * 2),
		};
	}
	const rect = backdrop.getBoundingClientRect();
	const style = window.getComputedStyle(backdrop);
	const pl = parseFloat(style.paddingLeft) || 0;
	const pr = parseFloat(style.paddingRight) || 0;
	const pt = parseFloat(style.paddingTop) || 0;
	const pb = parseFloat(style.paddingBottom) || 0;
	return {
		left: rect.left + pl,
		top: rect.top + pt,
		width: Math.max(240, rect.width - pl - pr),
		height: Math.max(220, rect.height - pt - pb),
	};
}

function minDimensionsFor(area: SafeArea): { minW: number; minH: number } {
	const compact = area.width < 520;
	return {
		minW: Math.min(compact ? 292 : 360, area.width),
		minH: Math.min(compact ? 250 : 320, area.height),
	};
}

function clampSize(size: DialogSize, area: SafeArea): DialogSize {
	const { minW, minH } = minDimensionsFor(area);
	return {
		width: Math.round(Math.min(area.width, Math.max(minW, size.width))),
		height: Math.round(Math.min(area.height, Math.max(minH, size.height))),
	};
}

function clampPos(pos: DialogPos, width: number, height: number, area: SafeArea): DialogPos {
	const keepVisibleX = Math.min(96, Math.round(width * 0.45));
	const keepVisibleY = Math.min(56, Math.round(height * 0.35));
	const halfGapX = (area.width - width) / 2;
	const halfGapY = (area.height - height) / 2;
	const maxOffsetX = Math.max(0, halfGapX + Math.max(0, width - keepVisibleX));
	const minOffsetY = -Math.max(0, halfGapY);
	const maxOffsetY = Math.max(0, halfGapY + Math.max(0, height - keepVisibleY));
	return {
		x: Math.round(Math.min(maxOffsetX, Math.max(-maxOffsetX, pos.x))),
		y: Math.round(Math.min(maxOffsetY, Math.max(minOffsetY, pos.y))),
	};
}

function readSavedSize(key: string): DialogSize | null {
	try {
		const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}:${key}:size:v1`);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (
			typeof parsed?.width !== "number" ||
			typeof parsed?.height !== "number" ||
			!Number.isFinite(parsed.width) ||
			!Number.isFinite(parsed.height)
		) {
			return null;
		}
		return { width: Math.round(parsed.width), height: Math.round(parsed.height) };
	} catch {
		return null;
	}
}

function readSavedPos(key: string): DialogPos {
	try {
		const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}:${key}:pos:v1`);
		if (!raw) return { x: 0, y: 0 };
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const x = typeof parsed?.x === "number" && Number.isFinite(parsed.x) ? parsed.x : 0;
		const y = typeof parsed?.y === "number" && Number.isFinite(parsed.y) ? parsed.y : 0;
		return { x: Math.round(x), y: Math.round(y) };
	} catch {
		return { x: 0, y: 0 };
	}
}

function saveSize(key: string, size: DialogSize): void {
	try {
		globalThis.localStorage?.setItem(
			`${STORAGE_PREFIX}:${key}:size:v1`,
			JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }),
		);
	} catch {
		// 忽略存储受限
	}
}

function savePos(key: string, pos: DialogPos): void {
	try {
		globalThis.localStorage?.setItem(
			`${STORAGE_PREFIX}:${key}:pos:v1`,
			JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }),
		);
	} catch {
		// 忽略存储受限
	}
}

function clearSavedLayout(key: string): void {
	try {
		globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}:${key}:size:v1`);
		globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}:${key}:pos:v1`);
	} catch {
		// 忽略
	}
}

export function BotFloatingModal({
	storageKey,
	title,
	disableClose = false,
	headerExtra,
	backdropClassName,
	dialogClassName,
	bareBody = false,
	onClose,
	children,
}: {
	storageKey: string;
	title: string;
	disableClose?: boolean;
	headerExtra?: ReactNode;
	backdropClassName?: string;
	dialogClassName?: string;
	bareBody?: boolean;
	onClose: () => void;
	children: ReactNode;
}) {
	const t = useT();
	const backdropRef = useRef<HTMLDivElement | null>(null);
	const dialogRef = useRef<HTMLDivElement | null>(null);
	const backdropDownRef = useRef(false);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	const [maximized, setMaximized] = useState(false);
	const [dragOffset, setDragOffset] = useState<DialogPos>(() =>
		typeof window === "undefined" ? { x: 0, y: 0 } : readSavedPos(storageKey),
	);
	const [dialogSize, setDialogSize] = useState<DialogSize | null>(() =>
		typeof window === "undefined" ? null : readSavedSize(storageKey),
	);

	const latestPosRef = useRef<DialogPos>(dragOffset);
	latestPosRef.current = dragOffset;
	const latestSizeRef = useRef<DialogSize | null>(dialogSize);
	latestSizeRef.current = dialogSize;
	const maximizedRef = useRef(maximized);
	maximizedRef.current = maximized;

	const dragStateRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		minX: number;
		maxX: number;
		minY: number;
		maxY: number;
	} | null>(null);

	const resizeStateRef = useRef<{
		pointerId: number;
		dir: ResizeDir;
		startX: number;
		startY: number;
		originW: number;
		originH: number;
		originX: number;
		originY: number;
		minW: number;
		minH: number;
		maxW: number;
		maxH: number;
		area: SafeArea;
	} | null>(null);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				if (!disableClose) onCloseRef.current();
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [disableClose]);

	// 打开时及视口 / 软键盘变化时将尺寸与位置夹回安全区
	useEffect(() => {
		const clampToSafeArea = () => {
			if (maximizedRef.current) return;
			const area = readSafeArea(backdropRef.current);
			const currentSize = latestSizeRef.current;
			let effectiveW: number;
			let effectiveH: number;
			if (currentSize) {
				const clamped = clampSize(currentSize, area);
				effectiveW = clamped.width;
				effectiveH = clamped.height;
				if (clamped.width !== currentSize.width || clamped.height !== currentSize.height) {
					latestSizeRef.current = clamped;
					setDialogSize(clamped);
				}
			} else {
				const rect = dialogRef.current?.getBoundingClientRect();
				effectiveW = rect?.width ?? Math.min(700, area.width);
				effectiveH = rect?.height ?? Math.min(620, area.height);
			}
			setDragOffset((prev) => {
				const next = clampPos(prev, effectiveW, effectiveH, area);
				latestPosRef.current = next;
				return next.x === prev.x && next.y === prev.y ? prev : next;
			});
		};
		clampToSafeArea();
		const raf = window.requestAnimationFrame(clampToSafeArea);
		const vv = window.visualViewport;
		window.addEventListener("resize", clampToSafeArea);
		window.addEventListener("orientationchange", clampToSafeArea);
		vv?.addEventListener("resize", clampToSafeArea);
		return () => {
			window.cancelAnimationFrame(raf);
			window.removeEventListener("resize", clampToSafeArea);
			window.removeEventListener("orientationchange", clampToSafeArea);
			vv?.removeEventListener("resize", clampToSafeArea);
		};
	}, [maximized]);

	const startDrag = useCallback(
		(event: React.PointerEvent<HTMLElement>) => {
			if (maximizedRef.current) return;
			if (event.pointerType === "mouse" && event.button !== 0) return;
			const target = event.target as HTMLElement | null;
			if (target?.closest("button, a, input, select, textarea")) return;
			const el = dialogRef.current;
			if (!el) return;
			const area = readSafeArea(backdropRef.current);
			const rect = el.getBoundingClientRect();
			const baseLeft = rect.left - dragOffset.x;
			const baseTop = rect.top - dragOffset.y;
			const keepVisibleX = Math.min(96, Math.round(rect.width * 0.45));
			const keepVisibleY = Math.min(56, Math.round(rect.height * 0.35));
			const minX = area.left - baseLeft - rect.width + keepVisibleX;
			const maxX = area.left + area.width - baseLeft - keepVisibleX;
			const minY = area.top - baseTop;
			const maxY = area.top + area.height - baseTop - keepVisibleY;
			dragStateRef.current = {
				pointerId: event.pointerId,
				startX: event.clientX,
				startY: event.clientY,
				originX: dragOffset.x,
				originY: dragOffset.y,
				minX,
				maxX,
				minY,
				maxY,
			};
			try {
				event.currentTarget.setPointerCapture(event.pointerId);
			} catch {
				// 忽略不支持指针捕获的环境
			}
			document.documentElement.classList.add("is-modal-moving");
			event.preventDefault();
		},
		[dragOffset.x, dragOffset.y],
	);

	const startResize = useCallback(
		(dir: ResizeDir) => (event: React.PointerEvent<HTMLDivElement>) => {
			if (maximizedRef.current) return;
			if (event.pointerType === "mouse" && event.button !== 0) return;
			const el = dialogRef.current;
			if (!el) return;
			const area = readSafeArea(backdropRef.current);
			const rect = el.getBoundingClientRect();
			const { minW, minH } = minDimensionsFor(area);
			resizeStateRef.current = {
				pointerId: event.pointerId,
				dir,
				startX: event.clientX,
				startY: event.clientY,
				originW: rect.width,
				originH: rect.height,
				originX: dragOffset.x,
				originY: dragOffset.y,
				minW,
				minH,
				maxW: area.width,
				maxH: area.height,
				area,
			};
			try {
				event.currentTarget.setPointerCapture(event.pointerId);
			} catch {
				// 忽略不支持指针捕获的环境
			}
			document.body.style.userSelect = "none";
			document.documentElement.style.cursor = RESIZE_AXES[dir].cursor;
			event.preventDefault();
			event.stopPropagation();
		},
		[dragOffset.x, dragOffset.y],
	);

	const resetLayout = useCallback(() => {
		setMaximized(false);
		setDragOffset({ x: 0, y: 0 });
		setDialogSize(null);
		latestPosRef.current = { x: 0, y: 0 };
		latestSizeRef.current = null;
		clearSavedLayout(storageKey);
	}, [storageKey]);

	const toggleMaximize = useCallback(() => {
		setMaximized((prev) => !prev);
	}, []);

	useEffect(() => {
		const onMove = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (drag && event.pointerId === drag.pointerId) {
				const nextX = Math.min(drag.maxX, Math.max(drag.minX, drag.originX + (event.clientX - drag.startX)));
				const nextY = Math.min(drag.maxY, Math.max(drag.minY, drag.originY + (event.clientY - drag.startY)));
				const nextPos = { x: Math.round(nextX), y: Math.round(nextY) };
				latestPosRef.current = nextPos;
				setDragOffset(nextPos);
				return;
			}
			const resize = resizeStateRef.current;
			if (resize && event.pointerId === resize.pointerId) {
				const axis = RESIZE_AXES[resize.dir];
				const rawDw = axis.x * (event.clientX - resize.startX);
				const rawDh = axis.y * (event.clientY - resize.startY);
				const nextW =
					axis.x === 0
						? Math.round(resize.originW)
						: Math.round(Math.min(resize.maxW, Math.max(resize.minW, resize.originW + rawDw)));
				const nextH =
					axis.y === 0
						? Math.round(resize.originH)
						: Math.round(Math.min(resize.maxH, Math.max(resize.minH, resize.originH + rawDh)));
				const actualDw = nextW - resize.originW;
				const actualDh = nextH - resize.originH;
				// 居中 flex 布局下补偿一半宽高差，保持未拖动对侧边/角固定不动
				const candidatePos: DialogPos = {
					x: Math.round(resize.originX + (axis.x * actualDw) / 2),
					y: Math.round(resize.originY + (axis.y * actualDh) / 2),
				};
				const clampedPos = clampPos(candidatePos, nextW, nextH, resize.area);
				const nextSize: DialogSize = { width: nextW, height: nextH };
				latestSizeRef.current = nextSize;
				latestPosRef.current = clampedPos;
				setDialogSize(nextSize);
				setDragOffset(clampedPos);
			}
		};
		const onUp = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (drag && event.pointerId === drag.pointerId) {
				savePos(storageKey, latestPosRef.current);
				dragStateRef.current = null;
				document.documentElement.classList.remove("is-modal-moving");
			}
			const resize = resizeStateRef.current;
			if (resize && event.pointerId === resize.pointerId) {
				if (latestSizeRef.current) saveSize(storageKey, latestSizeRef.current);
				savePos(storageKey, latestPosRef.current);
				resizeStateRef.current = null;
				document.body.style.userSelect = "";
				document.documentElement.style.cursor = "";
			}
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			document.documentElement.classList.remove("is-modal-moving");
			document.body.style.userSelect = "";
			document.documentElement.style.cursor = "";
		};
	}, [storageKey]);

	const hasCustomLayout = !maximized && (dialogSize !== null || dragOffset.x !== 0 || dragOffset.y !== 0);

	const dialogStyle: React.CSSProperties | undefined = maximized
		? undefined
		: {
				...(dialogSize
					? {
							width: `${dialogSize.width}px`,
							height: `${dialogSize.height}px`,
							maxHeight: "100%",
						}
					: {}),
				...(dragOffset.x !== 0 || dragOffset.y !== 0
					? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
					: {}),
			};

	return createPortal(
		<div
			ref={backdropRef}
			className={`modal-backdrop bot-editor-backdrop${backdropClassName ? ` ${backdropClassName}` : ""}`}
			onPointerDown={(event) => {
				backdropDownRef.current = event.target === event.currentTarget;
			}}
			onClick={(event) => {
				if (!disableClose && backdropDownRef.current && event.target === event.currentTarget) onCloseRef.current();
				backdropDownRef.current = false;
			}}
		>
			<div
				ref={dialogRef}
				className={`modal bot-editor-modal${dialogClassName ? ` ${dialogClassName}` : ""}${maximized ? " is-maximized" : ""}`}
				style={dialogStyle}
				role="dialog"
				aria-modal="true"
				aria-label={title}
			>
				<header
					className="bot-editor-head"
					onPointerDown={startDrag}
					onDoubleClick={(event) => {
						if ((event.target as HTMLElement | null)?.closest("button, a, input, select, textarea")) return;
						toggleMaximize();
					}}
					title={
						maximized
							? t("双击还原窗口大小", "Double-click to restore window")
							: t("按住拖动移动位置，双击放大窗口", "Drag to move, double-click to maximize")
					}
				>
					<span className="bot-editor-drag-grip" aria-hidden="true">
						<svg viewBox="0 0 12 16" width="10" height="14" fill="currentColor">
							<circle cx="3" cy="3" r="1.2" />
							<circle cx="9" cy="3" r="1.2" />
							<circle cx="3" cy="8" r="1.2" />
							<circle cx="9" cy="8" r="1.2" />
							<circle cx="3" cy="13" r="1.2" />
							<circle cx="9" cy="13" r="1.2" />
						</svg>
					</span>
					<h3 className="bot-editor-title">{title}</h3>
					<div className="bot-editor-head-ops">
						{headerExtra}
						{hasCustomLayout ? (
							<button
								type="button"
								className="bot-modal-icon-btn"
								title={t("恢复默认大小与居中位置", "Reset default size & position")}
								aria-label={t("恢复默认位置和大小", "Reset layout")}
								onClick={resetLayout}
							>
								<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
									<path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4L3 6.2" />
									<path d="M3 3v3.2h3.2" />
								</svg>
							</button>
						) : null}
						<button
							type="button"
							className="bot-modal-icon-btn"
							title={maximized ? t("缩小还原窗口", "Restore window size") : t("放大铺满窗口", "Maximize window")}
							aria-label={maximized ? t("缩小还原", "Restore") : t("放大窗口", "Maximize")}
							onClick={toggleMaximize}
						>
							{maximized ? (
								<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
									<path d="M6 2.5V6H2.5" />
									<path d="M10 13.5V10h3.5" />
									<path d="M10 2.5V6h3.5" />
									<path d="M6 13.5V10H2.5" />
								</svg>
							) : (
								<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
									<path d="M9.5 2.5h4v4" />
									<path d="M13.5 2.5 8.8 7.2" />
									<path d="M6.5 13.5h-4v-4" />
									<path d="M2.5 13.5 7.2 8.8" />
								</svg>
							)}
						</button>
						<button
							type="button"
							className="bot-modal-icon-btn bot-modal-close-btn"
							disabled={disableClose}
							title={t("关闭 (Esc)", "Close (Esc)")}
							aria-label={t("关闭", "Close")}
							onClick={() => onCloseRef.current()}
						>
							<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
								<path d="M3.5 3.5 12.5 12.5" />
								<path d="M12.5 3.5 3.5 12.5" />
							</svg>
						</button>
					</div>
				</header>

				{bareBody ? children : <div className="bot-editor-body">{children}</div>}

				{!maximized ? (
					<>
						<div className="bot-resize-edge bot-resize-n" onPointerDown={startResize("n")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-edge bot-resize-s" onPointerDown={startResize("s")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-edge bot-resize-e" onPointerDown={startResize("e")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-edge bot-resize-w" onPointerDown={startResize("w")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-corner bot-resize-nw" onPointerDown={startResize("nw")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-corner bot-resize-ne" onPointerDown={startResize("ne")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div className="bot-resize-corner bot-resize-sw" onPointerDown={startResize("sw")} onDoubleClick={resetLayout} aria-hidden="true" />
						<div
							className="bot-resize-corner bot-resize-se"
							onPointerDown={startResize("se")}
							onDoubleClick={resetLayout}
							title={t("拖动放大或缩小弹窗，双击恢复默认", "Drag to resize, double-click to reset")}
							aria-hidden="true"
						/>
					</>
				) : null}
			</div>
		</div>,
		document.body,
	);
}
