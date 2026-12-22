import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
	buildWrappedInstallCommand,
	cancelQueuedInstall,
	closeAgentInstallModal,
	confirmAgentInstall,
	dismissAgentInstallConfirm,
	dismissFinishedInstalls,
	finishRunningInstall,
	getAgentInstallState,
	getQueuedInstalls,
	getRunningInstall,
	setAgentInstallMinimized,
	setAgentInstallQueueOpen,
	stopRunningInstall,
	subscribeAgentInstall,
	type AgentInstallItem,
	type AgentInstallState,
} from "../agent-install.ts";
import { useAppSelector } from "../store.ts";
import { useT } from "../use-language.ts";
import { EngineLogo } from "./EngineLogo.tsx";
import { TerminalPanel } from "./TerminalPanel.tsx";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(`${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`, "g");

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

type DragOffset = { x: number; y: number };
type DialogSize = { width: number; height: number };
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

const DOCK_OFFSET_STORAGE_KEY = "pop-agent:agent-install-dock-offset";
const TERM_SIZE_STORAGE_KEY = "pop-agent:agent-install-term-size:v1";

function readStoredSize(storageKey: string): DialogSize | null {
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as { width?: unknown; height?: unknown };
		if (
			typeof parsed.width === "number" &&
			Number.isFinite(parsed.width) &&
			typeof parsed.height === "number" &&
			Number.isFinite(parsed.height)
		) {
			return { width: Math.round(parsed.width), height: Math.round(parsed.height) };
		}
	} catch {
		// ignore
	}
	return null;
}

function saveStoredSize(storageKey: string, size: DialogSize | null): void {
	try {
		if (!size) localStorage.removeItem(storageKey);
		else localStorage.setItem(storageKey, JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }));
	} catch {
		// ignore
	}
}

function clampTermSize(size: DialogSize): DialogSize {
	const vw = typeof window === "undefined" ? 1280 : window.innerWidth;
	const vh = typeof window === "undefined" ? 800 : window.innerHeight;
	const maxW = Math.max(320, vw - 24);
	const maxH = Math.max(260, vh - 24);
	const minW = Math.min(420, maxW);
	const minH = Math.min(320, maxH);
	return {
		width: Math.round(Math.min(maxW, Math.max(minW, size.width))),
		height: Math.round(Math.min(maxH, Math.max(minH, size.height))),
	};
}

function readStoredOffset(storageKey?: string): DragOffset {
	if (!storageKey) return { x: 0, y: 0 };
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) return { x: 0, y: 0 };
		const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
		if (typeof parsed.x === "number" && Number.isFinite(parsed.x) && typeof parsed.y === "number" && Number.isFinite(parsed.y)) {
			return { x: parsed.x, y: parsed.y };
		}
	} catch {
		// ignore
	}
	return { x: 0, y: 0 };
}

/**
 * 轻量视口内拖动钩子：
 *   - 移动 < 4px 视作普通点击（不干扰按钮 click）；≥ 4px 才进入拖动并在松手后吞掉紧随其后的 click；
 *   - 自动限制在视口内（8px 安全边距），窗口缩放或内容高度变化时也会自动回夹，不会拖丢；
 *   - 可选持久化到 localStorage（给右下角悬浮胶囊用，移开后不再挡住底部停止/排队按钮）。
 */
function useDraggableOffset(
	targetRef: RefObject<HTMLDivElement | null>,
	options: { storageKey?: string; clampDeps?: unknown } = {},
) {
	const [offset, setOffset] = useState<DragOffset>(() => readStoredOffset(options.storageKey));
	const [dragging, setDragging] = useState(false);
	const offsetRef = useRef(offset);
	offsetRef.current = offset;
	const justDraggedRef = useRef(false);

	const clampCurrent = useCallback(() => {
		const el = targetRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return;
		const cur = offsetRef.current;
		const baseLeft = rect.left - cur.x;
		const baseTop = rect.top - cur.y;
		const minX = 8 - baseLeft;
		const maxX = Math.max(minX, window.innerWidth - rect.width - 8 - baseLeft);
		const minY = 8 - baseTop;
		const maxY = Math.max(minY, window.innerHeight - rect.height - 8 - baseTop);
		const nx = Math.min(maxX, Math.max(minX, cur.x));
		const ny = Math.min(maxY, Math.max(minY, cur.y));
		if (nx !== cur.x || ny !== cur.y) {
			const next = { x: Math.round(nx), y: Math.round(ny) };
			offsetRef.current = next;
			setOffset(next);
			if (options.storageKey) {
				try {
					localStorage.setItem(options.storageKey, JSON.stringify(next));
				} catch {
					// ignore
				}
			}
		}
	}, [targetRef, options.storageKey]);

	useEffect(() => {
		const id = window.requestAnimationFrame(clampCurrent);
		window.addEventListener("resize", clampCurrent);
		return () => {
			window.cancelAnimationFrame(id);
			window.removeEventListener("resize", clampCurrent);
		};
	}, [clampCurrent, options.clampDeps]);

	const startDrag = useCallback(
		(event: ReactPointerEvent<HTMLElement>, opts: { allowInteractive?: boolean } = {}) => {
			if (event.button !== 0) return;
			const target = event.target as HTMLElement | null;
			if (!opts.allowInteractive && target?.closest("button, a, input, select, textarea")) return;
			const el = targetRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const startX = event.clientX;
			const startY = event.clientY;
			const origin = offsetRef.current;
			const baseLeft = rect.left - origin.x;
			const baseTop = rect.top - origin.y;
			const minX = 8 - baseLeft;
			const maxX = Math.max(minX, window.innerWidth - rect.width - 8 - baseLeft);
			const minY = 8 - baseTop;
			const maxY = Math.max(minY, window.innerHeight - rect.height - 8 - baseTop);
			let moved = false;

			const onMove = (moveEvent: PointerEvent) => {
				const dx = moveEvent.clientX - startX;
				const dy = moveEvent.clientY - startY;
				if (!moved) {
					if (Math.hypot(dx, dy) < 4) return;
					moved = true;
					setDragging(true);
				}
				const nx = Math.round(Math.min(maxX, Math.max(minX, origin.x + dx)));
				const ny = Math.round(Math.min(maxY, Math.max(minY, origin.y + dy)));
				const next = { x: nx, y: ny };
				offsetRef.current = next;
				setOffset(next);
			};

			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onUp);
				if (moved) {
					setDragging(false);
					justDraggedRef.current = true;
					window.setTimeout(() => {
						justDraggedRef.current = false;
					}, 120);
					if (options.storageKey) {
						try {
							localStorage.setItem(options.storageKey, JSON.stringify(offsetRef.current));
						} catch {
							// ignore
						}
					}
				}
			};

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onUp);
		},
		[targetRef, options.storageKey],
	);

	const onClickCapture = useCallback((event: React.MouseEvent) => {
		if (!justDraggedRef.current) return;
		event.preventDefault();
		event.stopPropagation();
		justDraggedRef.current = false;
	}, []);

	const reset = useCallback(() => {
		const next = { x: 0, y: 0 };
		offsetRef.current = next;
		setOffset(next);
		if (options.storageKey) {
			try {
				localStorage.removeItem(options.storageKey);
			} catch {
				// ignore
			}
		}
	}, [options.storageKey]);

	const applyOffset = useCallback(
		(next: DragOffset) => {
			offsetRef.current = next;
			setOffset(next);
			if (options.storageKey) {
				try {
					localStorage.setItem(options.storageKey, JSON.stringify(next));
				} catch {
					// ignore
				}
			}
		},
		[options.storageKey],
	);

	return {
		offset,
		dragging,
		startDrag,
		onClickCapture,
		reset,
		applyOffset,
		style:
			offset.x !== 0 || offset.y !== 0
				? ({ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` } as React.CSSProperties)
				: undefined,
	};
}

/** 队列项列表（终端窗口内 & 右下角排队浮层复用） */
function QueueItemsList({
	items,
	onOpenTerminal,
	compact = false,
}: {
	items: AgentInstallItem[];
	onOpenTerminal?: () => void;
	compact?: boolean;
}) {
	const t = useT();
	let queuedOrder = 0;

	return (
		<div className={`agent-install-queue-list${compact ? " is-compact" : ""}`}>
			{items.map((item) => {
				const isUninstall = item.mode === "uninstall";
				const isLogin = item.mode === "login";
				const order = item.status === "queued" ? ++queuedOrder : 0;
				const statusLabel =
					item.status === "running"
						? isUninstall
							? t("卸载中", "Uninstalling")
							: isLogin
								? t("登录中", "Signing in")
								: t("安装中", "Installing")
						: item.status === "queued"
							? t(`排队 #${order}`, `Queued #${order}`)
							: item.status === "done"
								? t("已完成", "Done")
								: t(`失败 (${item.exitCode ?? 1})`, `Failed (${item.exitCode ?? 1})`);

				return (
					<div key={item.id} className={`agent-install-queue-row is-${item.status}`}>
						<span className={`agent-install-queue-dot is-${item.status}`} aria-hidden="true" />
						<EngineLogo engine={item.engine.name} size={15} />
						<span className="agent-install-queue-name">
							{isUninstall
								? t(`卸载 ${item.engine.label}`, `Uninstall ${item.engine.label}`)
								: isLogin
									? t(`登录 ${item.engine.label}`, `Login ${item.engine.label}`)
									: item.engine.label}
						</span>
						<span className={`agent-install-queue-badge is-${item.status}`}>{statusLabel}</span>
						<span className="agent-install-queue-row-actions">
							{item.status === "running" && onOpenTerminal ? (
								<button type="button" className="agent-install-queue-link" onClick={onOpenTerminal}>
									{t("查看", "View")}
								</button>
							) : null}
							{item.status === "running" ? (
								<button
									type="button"
									className="agent-install-queue-link is-danger"
									onClick={() => stopRunningInstall(item.id)}
								>
									{t("停止", "Stop")}
								</button>
							) : null}
							{item.status === "queued" ? (
								<button
									type="button"
									className="agent-install-queue-link is-danger"
									onClick={() => cancelQueuedInstall(item.id)}
								>
									{t("取消", "Cancel")}
								</button>
							) : null}
						</span>
					</div>
				);
			})}
		</div>
	);
}

/** 确认弹窗：独立于后台运行队列，有任务在跑时提示加入队列且绝不打断前一个 */
function AgentInstallConfirmModal({
	confirm,
	running,
	queuedCount,
}: {
	confirm: NonNullable<AgentInstallState["confirm"]>;
	running: AgentInstallItem | null;
	queuedCount: number;
}) {
	const t = useT();
	const isUninstall = confirm.mode === "uninstall";
	const isLogin = confirm.mode === "login";
	const modalRef = useRef<HTMLDivElement>(null);
	const drag = useDraggableOffset(modalRef);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") dismissAgentInstallConfirm();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const runningVerb = running?.mode === "uninstall" ? t("卸载", "uninstalling") : t("安装", "installing");
	const nextPosition = queuedCount + 1;

	return (
		<div
			className="modal-backdrop agent-install-confirm-backdrop"
			role="dialog"
			aria-modal="true"
			aria-labelledby="agent-install-confirm-title"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) dismissAgentInstallConfirm();
			}}
		>
			<div
				ref={modalRef}
				className={`modal agent-install-term-modal is-preview${drag.dragging ? " is-dragging" : ""}`}
				style={drag.style}
				onClickCapture={drag.onClickCapture}
			>
				<div
					className="agent-install-term-head is-draggable"
					title={t("按住拖动窗口，双击复位", "Drag to move, double-click to reset")}
					onPointerDown={(event) => drag.startDrag(event)}
					onDoubleClick={drag.reset}
				>
					<div className="agent-install-term-title-wrap">
						<EngineLogo engine={confirm.engine.name} size={18} />
						<h2 className="agent-install-term-title" id="agent-install-confirm-title">
							{isUninstall
								? t(`卸载 ${confirm.engine.label}`, `Uninstall ${confirm.engine.label}`)
								: isLogin
									? t(`登录 ${confirm.engine.label}`, `Login ${confirm.engine.label}`)
									: t(`安装 ${confirm.engine.label}`, `Install ${confirm.engine.label}`)}
						</h2>
					</div>
					<button
						type="button"
						className="agent-install-term-close"
						onClick={dismissAgentInstallConfirm}
						title={t("关闭", "Close")}
						aria-label={t("关闭", "Close")}
					>
						✕
					</button>
				</div>

				{running ? (
					<div className="agent-install-queue-notice" role="status">
						{queuedCount > 0
							? t(
									`当前正在后台${runningVerb} ${running.engine.label}（另有 ${queuedCount} 项排队中）。确认后将排在队列第 ${nextPosition} 位，等前面的任务完成后自动开始，不会影响正在进行的任务。`,
									`Currently ${runningVerb} ${running.engine.label} in the background (${queuedCount} more queued). Confirm to queue at #${nextPosition} — it will start automatically after previous tasks finish.`,
								)
							: t(
									`当前正在后台${runningVerb} ${running.engine.label}。确认后将加入队列（排第 1 位），等上一个完成后自动开始，不会影响正在进行的任务。`,
									`Currently ${runningVerb} ${running.engine.label} in the background. Confirm to join the queue (#1) — it will start automatically after the current task finishes.`,
								)}
					</div>
				) : null}

				<div className="agent-install-term-preview">
					<div className="agent-install-term-preview-label">
						{isUninstall
							? t("将在终端中执行以下卸载命令：", "Uninstall command to run in terminal:")
							: t("将在终端中执行以下全局安装命令：", "Global install command to run in terminal:")}
					</div>
					<code className="agent-install-term-preview-code">{confirm.command}</code>
				</div>

				<div className="agent-install-term-foot">
					<div className="agent-install-term-note">
						{!isUninstall && confirm.afterInstall ? (
							<>
								<strong>{t("安装后：", "Next: ")}</strong>
								{confirm.afterInstall}
							</>
						) : null}
					</div>
					<div className="agent-install-term-actions">
						{running ? (
							<button
								type="button"
								className="agent-install-term-btn"
								onClick={() => {
									dismissAgentInstallConfirm();
									setAgentInstallMinimized(false);
								}}
							>
								{t("查看当前进度", "View current")}
							</button>
						) : null}
						<button type="button" className="agent-install-term-btn" onClick={dismissAgentInstallConfirm}>
							{t("取消", "Cancel")}
						</button>
						<button
							type="button"
							className={`agent-install-term-btn${isUninstall ? " is-danger" : " is-primary"}`}
							onClick={confirmAgentInstall}
						>
							{running
								? t("加入队列", "Add to queue")
								: isUninstall
									? t("确认卸载", "Uninstall")
									: isLogin
										? t("打开终端登录", "Open terminal")
										: t("安装", "Install")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}

/** 正在执行的终端窗口（最小化时只用 display:none 隐藏而不卸载，保证 PTY 后台持续运行） */
function AgentInstallTerminalWindow({
	item,
	allItems,
	minimized,
	hasConfirmOpen,
}: {
	item: AgentInstallItem;
	allItems: AgentInstallItem[];
	minimized: boolean;
	hasConfirmOpen: boolean;
}) {
	const t = useT();
	const workspaceRoot = useAppSelector((state) => state.snapshot?.files?.root ?? null);
	const [checking, setChecking] = useState(false);
	const [statusText, setStatusText] = useState<{ ok: boolean; text: string } | null>(null);
	const outputTailRef = useRef("");
	const finishedSentRef = useRef(false);
	const isUninstall = item.mode === "uninstall";
	const isLogin = item.mode === "login";
	const isRunning = item.status === "running";
	const queuedCount = allItems.filter((x) => x.status === "queued").length;
	const modalRef = useRef<HTMLDivElement>(null);
	const drag = useDraggableOffset(modalRef, { clampDeps: `${minimized}-${allItems.length}` });
	const [maximized, setMaximized] = useState(false);
	const [customSize, setCustomSize] = useState<DialogSize | null>(() => {
		const saved = readStoredSize(TERM_SIZE_STORAGE_KEY);
		return saved ? clampTermSize(saved) : null;
	});
	const latestSizeRef = useRef<DialogSize | null>(customSize);
	latestSizeRef.current = customSize;
	const latestOffsetRef = useRef<DragOffset>(drag.offset);
	latestOffsetRef.current = drag.offset;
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
	} | null>(null);

	// 视口变化时自动夹紧已保存的尺寸，避免窗口变小后弹窗溢出屏幕
	useEffect(() => {
		if (maximized) return;
		const clampCurrentSize = () => {
			const cur = latestSizeRef.current;
			if (!cur) return;
			const next = clampTermSize(cur);
			if (next.width !== cur.width || next.height !== cur.height) {
				latestSizeRef.current = next;
				setCustomSize(next);
			}
		};
		clampCurrentSize();
		window.addEventListener("resize", clampCurrentSize);
		return () => window.removeEventListener("resize", clampCurrentSize);
	}, [maximized]);

	const resetLayout = useCallback(() => {
		setMaximized(false);
		setCustomSize(null);
		latestSizeRef.current = null;
		saveStoredSize(TERM_SIZE_STORAGE_KEY, null);
		drag.reset();
	}, [drag]);

	const startResize = useCallback(
		(dir: ResizeDir) => (event: ReactPointerEvent<HTMLDivElement>) => {
			if (maximized) return;
			if (event.pointerType === "mouse" && event.button !== 0) return;
			const el = modalRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const maxW = Math.max(320, window.innerWidth - 24);
			const maxH = Math.max(260, window.innerHeight - 24);
			const minW = Math.min(420, maxW);
			const minH = Math.min(320, maxH);
			resizeStateRef.current = {
				pointerId: event.pointerId,
				dir,
				startX: event.clientX,
				startY: event.clientY,
				originW: rect.width,
				originH: rect.height,
				originX: latestOffsetRef.current.x,
				originY: latestOffsetRef.current.y,
				minW,
				minH,
				maxW,
				maxH,
			};
			try {
				event.currentTarget.setPointerCapture(event.pointerId);
			} catch {
				// ignore
			}
			document.body.style.userSelect = "none";
			document.documentElement.style.cursor = RESIZE_AXES[dir].cursor;
			event.preventDefault();
			event.stopPropagation();
		},
		[maximized],
	);

	useEffect(() => {
		const onMove = (event: PointerEvent) => {
			const resize = resizeStateRef.current;
			if (!resize || event.pointerId !== resize.pointerId) return;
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
			const nextOffset: DragOffset = {
				x: Math.round(resize.originX + (axis.x * actualDw) / 2),
				y: Math.round(resize.originY + (axis.y * actualDh) / 2),
			};
			const nextSize: DialogSize = { width: nextW, height: nextH };
			latestSizeRef.current = nextSize;
			setCustomSize(nextSize);
			drag.applyOffset(nextOffset);
		};
		const onUp = (event: PointerEvent) => {
			const resize = resizeStateRef.current;
			if (!resize || event.pointerId !== resize.pointerId) return;
			if (latestSizeRef.current) saveStoredSize(TERM_SIZE_STORAGE_KEY, latestSizeRef.current);
			resizeStateRef.current = null;
			document.body.style.userSelect = "";
			document.documentElement.style.cursor = "";
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			document.body.style.userSelect = "";
			document.documentElement.style.cursor = "";
		};
	}, [drag.applyOffset]);

	const modalStyle: React.CSSProperties | undefined = maximized
		? undefined
		: {
				...(customSize ? { width: `${customSize.width}px`, height: `${customSize.height}px` } : {}),
				...(drag.style ?? {}),
			};

	// 切换到队列下一项时重置输出缓冲与提示
	useEffect(() => {
		outputTailRef.current = "";
		finishedSentRef.current = false;
		setStatusText(null);
	}, [item.id]);

	useEffect(() => {
		if (minimized || hasConfirmOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (isRunning) setAgentInstallMinimized(true);
			else closeAgentInstallModal();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [minimized, hasConfirmOpen, isRunning]);

	const handleTerminalOutput = (chunk: string) => {
		if (!isRunning || finishedSentRef.current) return;
		const cleaned = stripAnsi(chunk);
		outputTailRef.current = (outputTailRef.current + cleaned).slice(-512);
		const match = new RegExp(`\\[pop-agent:${item.token}\\]\\s+exit=(\\d+)`).exec(outputTailRef.current);
		if (!match) return;
		finishedSentRef.current = true;
		const exitCode = Number(match[1] ?? "0");
		finishRunningInstall(item.id, Number.isFinite(exitCode) ? exitCode : 0);
	};

	const recheck = async () => {
		if (checking) return;
		setChecking(true);
		try {
			const res = await fetch("/api/engines");
			if (!res.ok) return;
			const body = (await res.json()) as { engines?: Array<{ name: string; installed: boolean; bins?: string[] }> };
			const found = body.engines?.find((eng) => eng.name === item.engine.name);
			if (isUninstall) {
				if (!found?.installed) {
					if (isRunning) finishRunningInstall(item.id, 0);
					else closeAgentInstallModal();
				} else {
					setStatusText({
						ok: false,
						text: t(
							`仍检测到 ${item.engine.label}，请等终端卸载完成（若通过 Homebrew 等方式安装，可直接在上边终端卸载）。`,
							`${item.engine.label} is still detected — wait for uninstall to finish or remove it directly above.`,
						),
					});
				}
				return;
			}
			if (found?.installed) {
				if (isRunning) finishRunningInstall(item.id, 0);
				else closeAgentInstallModal();
			} else {
				const hint = found?.bins?.length ? found.bins.join(" / ") : item.engine.name;
				setStatusText({
					ok: false,
					text: t(
						`暂未检测到 ${hint}，请等上方终端命令执行完毕后再检测。`,
						`${hint} not detected yet — wait for the command above to finish, then check again.`,
					),
				});
			}
		} finally {
			setChecking(false);
		}
	};

	const wrappedCommand = buildWrappedInstallCommand(item.command, item.token);

	return (
		<div
			className="modal-backdrop agent-install-term-backdrop"
			style={minimized ? { display: "none" } : undefined}
			role="dialog"
			aria-modal={!minimized}
			aria-labelledby="agent-install-term-title"
			onMouseDown={(event) => {
				if (event.target !== event.currentTarget) return;
				if (isRunning) setAgentInstallMinimized(true);
				else closeAgentInstallModal();
			}}
		>
			<div
				ref={modalRef}
				className={`modal agent-install-term-modal${drag.dragging ? " is-dragging" : ""}${maximized ? " is-maximized" : ""}${customSize ? " is-resized" : ""}`}
				style={modalStyle}
				onClickCapture={drag.onClickCapture}
			>
				<div
					className={`agent-install-term-head${maximized ? "" : " is-draggable"}`}
					title={
						maximized
							? t("双击还原窗口大小", "Double-click to restore window")
							: t("按住拖动窗口，双击放大/还原", "Drag to move, double-click to maximize/restore")
					}
					onPointerDown={(event) => {
						if (!maximized) drag.startDrag(event);
					}}
					onDoubleClick={(event) => {
						if ((event.target as HTMLElement | null)?.closest("button, a, input, select, textarea")) return;
						setMaximized((prev) => !prev);
					}}
				>
					<div className="agent-install-term-title-wrap">
						<EngineLogo engine={item.engine.name} size={18} />
						<h2 className="agent-install-term-title" id="agent-install-term-title">
							{isUninstall
								? t(`卸载 ${item.engine.label}`, `Uninstall ${item.engine.label}`)
								: isLogin
									? t(`登录 ${item.engine.label}`, `Login ${item.engine.label}`)
									: t(`安装 ${item.engine.label}`, `Install ${item.engine.label}`)}
						</h2>
						{item.status === "done" ? (
							<span className="agent-install-queue-badge is-done">{t("已完成", "Done")}</span>
						) : item.status === "failed" ? (
							<span className="agent-install-queue-badge is-failed">
								{t(`退出码 ${item.exitCode ?? 1}`, `Exit ${item.exitCode ?? 1}`)}
							</span>
						) : null}
						<code className="agent-install-term-inline-cmd" title={item.command}>
							{item.command}
						</code>
					</div>
					<div className="agent-install-term-head-btns">
						{!maximized && (customSize !== null || drag.offset.x !== 0 || drag.offset.y !== 0) ? (
							<button
								type="button"
								className="agent-install-term-close"
								onClick={resetLayout}
								title={t("恢复默认大小与位置", "Reset default size & position")}
								aria-label={t("恢复默认大小与位置", "Reset layout")}
							>
								↺
							</button>
						) : null}
						<button
							type="button"
							className="agent-install-term-close"
							onClick={() => setMaximized((prev) => !prev)}
							title={maximized ? t("还原窗口大小", "Restore window size") : t("放大铺满窗口", "Maximize window")}
							aria-label={maximized ? t("还原窗口", "Restore") : t("放大窗口", "Maximize")}
						>
							{maximized ? (
								<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
									<path d="M6 2.5V6H2.5" />
									<path d="M10 13.5V10h3.5" />
									<path d="M10 2.5V6h3.5" />
									<path d="M6 13.5V10H2.5" />
								</svg>
							) : (
								<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
									<path d="M9.5 2.5h4v4" />
									<path d="M13.5 2.5 8.8 7.2" />
									<path d="M6.5 13.5h-4v-4" />
									<path d="M2.5 13.5 7.2 8.8" />
								</svg>
							)}
						</button>
						{isRunning ? (
							<button
								type="button"
								className="agent-install-term-close"
								onClick={() => setAgentInstallMinimized(true)}
								title={t("最小化到后台运行", "Minimize to background")}
								aria-label={t("最小化", "Minimize")}
							>
								—
							</button>
						) : null}
						<button
							type="button"
							className="agent-install-term-close"
							onClick={() => {
								if (isRunning) setAgentInstallMinimized(true);
								else closeAgentInstallModal();
							}}
							title={isRunning ? t("收起到后台继续运行", "Hide to background") : t("关闭", "Close")}
							aria-label={t("关闭", "Close")}
						>
							✕
						</button>
					</div>
				</div>

				<div className="agent-install-term-box">
					<TerminalPanel
						key={item.id}
						termId={item.id}
						cwd={workspaceRoot}
						initialCommand={wrappedCommand}
						active={!minimized}
						onOutput={handleTerminalOutput}
						onClose={() => {
							if (isRunning) stopRunningInstall(item.id);
							else closeAgentInstallModal();
						}}
					/>
				</div>

				{allItems.length > 1 ? (
					<div className="agent-install-queue-strip">
						<div className="agent-install-queue-strip-head">
							<span>
								{queuedCount > 0
									? t(`安装队列（还有 ${queuedCount} 项排队中）`, `Queue (${queuedCount} waiting)`)
									: t(`本次队列（共 ${allItems.length} 项）`, `Queue (${allItems.length} total)`)}
							</span>
						</div>
						<QueueItemsList items={allItems} compact />
					</div>
				) : null}

				{statusText ? (
					<p className={`agent-install-term-msg${statusText.ok ? " is-ok" : " is-warn"}`}>{statusText.text}</p>
				) : null}

				<div className="agent-install-term-foot">
					<div className="agent-install-term-note">
						{!isUninstall && item.afterInstall ? (
							<>
								<strong>{t("安装后：", "Next: ")}</strong>
								{item.afterInstall}
							</>
						) : null}
					</div>
					<div className="agent-install-term-actions">
						{isRunning ? (
							<>
								<button
									type="button"
									className="agent-install-term-btn"
									onClick={() => setAgentInstallMinimized(true)}
								>
									{t("后台运行", "Minimize")}
								</button>
								<button
									type="button"
									className="agent-install-term-btn is-danger"
									onClick={() => stopRunningInstall(item.id)}
								>
									{queuedCount > 0 ? t("停止当前", "Stop current") : t("停止", "Stop")}
								</button>
								<button
									type="button"
									className={`agent-install-term-btn${isUninstall ? " is-danger" : " is-primary"}`}
									disabled={checking}
									onClick={() => void recheck()}
								>
									{checking ? t("检测中…", "Checking…") : t("完成，重新检测", "Done, re-check")}
								</button>
							</>
						) : (
							<>
								{item.status === "failed" ? (
									<button
										type="button"
										className="agent-install-term-btn"
										disabled={checking}
										onClick={() => void recheck()}
									>
										{checking ? t("检测中…", "Checking…") : t("重新检测", "Re-check")}
									</button>
								) : null}
								<button
									type="button"
									className="agent-install-term-btn is-primary"
									onClick={closeAgentInstallModal}
								>
									{t("完成，关闭", "Done")}
								</button>
							</>
						)}
					</div>
				</div>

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
		</div>
	);
}

/** 挂在 `App.tsx` 顶层一次：串行队列 + 最小化后台运行 + 排队列表浮层 */
export function AgentInstallHost() {
	const t = useT();
	const [state, setState] = useState<AgentInstallState>(() => getAgentInstallState());
	useEffect(() => subscribeAgentInstall(setState), []);

	const running = getRunningInstall(state);
	const queued = getQueuedInstalls(state);
	const activeItem =
		running ?? (state.viewingId ? state.items.find((item) => item.id === state.viewingId) ?? null : null);

	const showPill = state.items.length > 0 && (state.minimized || !activeItem);
	const doneCount = state.items.filter((item) => item.status === "done").length;
	const failedCount = state.items.filter((item) => item.status === "failed").length;
	const hasFinishedOnly = !running && queued.length === 0 && state.items.length > 0;
	const dockRef = useRef<HTMLDivElement>(null);
	const dockDrag = useDraggableOffset(dockRef, {
		storageKey: DOCK_OFFSET_STORAGE_KEY,
		clampDeps: `${showPill}-${state.queueOpen}-${state.items.length}`,
	});

	if (!state.confirm && !activeItem && !showPill) return null;

	return createPortal(
		<>
			{activeItem ? (
				<AgentInstallTerminalWindow
					item={activeItem}
					allItems={state.items}
					minimized={state.minimized}
					hasConfirmOpen={Boolean(state.confirm)}
				/>
			) : null}

			{state.confirm ? (
				<AgentInstallConfirmModal confirm={state.confirm} running={running} queuedCount={queued.length} />
			) : null}

			{showPill ? (
				<div
					ref={dockRef}
					className={`agent-install-dock${dockDrag.dragging ? " is-dragging" : ""}`}
					style={dockDrag.style}
					onClickCapture={dockDrag.onClickCapture}
				>
					{state.queueOpen ? (
						<div className="agent-install-queue-pop" role="region" aria-label={t("安装队列", "Install queue")}>
							<div
								className="agent-install-queue-pop-head is-draggable"
								title={t("按住拖动位置，双击复位", "Drag to move, double-click to reset")}
								onPointerDown={(event) => dockDrag.startDrag(event)}
								onDoubleClick={dockDrag.reset}
							>
								<span className="agent-install-queue-pop-title">
									{t(`安装队列 (${state.items.length})`, `Install queue (${state.items.length})`)}
								</span>
								<div className="agent-install-queue-pop-actions">
									{doneCount + failedCount > 0 ? (
										<button
											type="button"
											className="agent-install-queue-link"
											onClick={dismissFinishedInstalls}
										>
											{t("清除已结束", "Clear finished")}
										</button>
									) : null}
									<button
										type="button"
										className="agent-install-term-close"
										onClick={() => setAgentInstallQueueOpen(false)}
										aria-label={t("收起列表", "Collapse")}
									>
										✕
									</button>
								</div>
							</div>
							<QueueItemsList
								items={state.items}
								onOpenTerminal={
									running
										? () => {
												setAgentInstallMinimized(false);
											}
										: undefined
								}
							/>
						</div>
					) : null}

					<div
						className={`agent-install-pill is-draggable${hasFinishedOnly ? " is-finished" : ""}`}
						role="status"
						aria-live="polite"
						title={t("按住拖动位置，双击复位", "Drag to move, double-click to reset")}
						onPointerDown={(event) => dockDrag.startDrag(event, { allowInteractive: true })}
						onDoubleClick={dockDrag.reset}
					>
						<button
							type="button"
							className="agent-install-pill-main"
							onClick={() => {
								if (running) setAgentInstallMinimized(false);
								else setAgentInstallQueueOpen(!state.queueOpen);
							}}
							title={
								running
									? t("点击恢复安装终端窗口", "Click to restore terminal")
									: t("点击查看任务结果", "Click to view summary")
							}
						>
							{running ? (
								<>
									<span className="agent-install-pill-dot" aria-hidden="true" />
									<EngineLogo engine={running.engine.name} size={16} />
									<span className="agent-install-pill-text">
										{running.mode === "uninstall"
											? t(`后台卸载 ${running.engine.label}…`, `Uninstalling ${running.engine.label}…`)
											: running.mode === "login"
												? t(`终端登录 ${running.engine.label}…`, `Signing in ${running.engine.label}…`)
												: t(`后台安装 ${running.engine.label}…`, `Installing ${running.engine.label}…`)}
									</span>
								</>
							) : (
								<>
									<span className={`agent-install-queue-dot ${failedCount > 0 ? "is-failed" : "is-done"}`} aria-hidden="true" />
									<span className="agent-install-pill-text">
										{failedCount > 0
											? t(
													`完成 ${doneCount} 项，失败 ${failedCount} 项`,
													`${doneCount} done, ${failedCount} failed`,
												)
											: t(`已完成 ${doneCount} 项安装/卸载`, `${doneCount} task(s) finished`)}
									</span>
								</>
							)}
						</button>

						{queued.length > 0 || state.items.length > 1 ? (
							<button
								type="button"
								className={`agent-install-pill-queue-btn${state.queueOpen ? " is-open" : ""}`}
								onClick={() => setAgentInstallQueueOpen(!state.queueOpen)}
								title={t("查看或取消排队项", "View or cancel queued tasks")}
							>
								{queued.length > 0 ? t(`排队 ${queued.length}`, `Queue ${queued.length}`) : t(`列表 ${state.items.length}`, `List ${state.items.length}`)}
							</button>
						) : null}

						{hasFinishedOnly ? (
							<button
								type="button"
								className="agent-install-pill-close"
								onClick={dismissFinishedInstalls}
								title={t("关闭提示", "Dismiss")}
								aria-label={t("关闭", "Close")}
							>
								✕
							</button>
						) : null}
					</div>
				</div>
			) : null}
		</>,
		document.body,
	);
}
