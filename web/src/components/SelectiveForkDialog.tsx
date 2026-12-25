/**
 * 「挑选轮次分叉」对话框（全引擎通用，2026-12-09）：
 *   - 按「一问一答（Turn）」列出当前会话的全部轮次，勾选想保留的轮次新建一条干净会话（原会话不动）；
 *   - 顶部与底部尽量紧凑，把主要面积留给中间的问答轮次列表，支持多行预览与单轮/全部展开全文；
 *   - 工具条内置可修改的「第 N 轮」输入框，一键执行「往后 / 往前 / 剔除 / 仅选」；
 *   - 支持按住标题栏拖动位置、拖右侧/底边/右下角手柄自由调整大小（双击标题栏或手柄恢复默认居中与尺寸）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UiMessage } from "../types.ts";
import type { ForkTarget } from "../fork-targets.ts";
import {
	clearSavedDialogSize,
	estimateSelectiveForkMode,
	formatApproxChars,
	groupUiTurns,
	readSavedDialogSize,
	saveDialogSize,
	SELECTIVE_FORK_MIN_HEIGHT,
	SELECTIVE_FORK_MIN_WIDTH,
	type DialogSize,
} from "../selective-fork.ts";
import { useLanguage, useT } from "../use-language.ts";
import { EngineLogo } from "./EngineLogo.tsx";
import { Markdown } from "./Markdown.tsx";

type ResizeAxis = "right" | "bottom" | "corner";

export function SelectiveForkDialog({
	conversationId,
	title,
	loading = false,
	messages,
	running,
	ephemeral,
	canNativeFork,
	currentEngine,
	currentEngineLabel,
	forkTargets,
	focusMessageId,
	onConfirm,
	onClose,
}: {
	conversationId: string;
	title: string;
	/** 从侧栏右键了未打开的会话：等切会话快照到达 */
	loading?: boolean;
	messages: readonly UiMessage[];
	running: boolean;
	ephemeral: boolean;
	canNativeFork: boolean;
	currentEngine: string;
	currentEngineLabel: string;
	forkTargets: readonly ForkTarget[];
	/** 从某条气泡点进来时带上它的消息 id：弹窗高亮并滚到对应轮次，并把数字框默认值设为该轮 */
	focusMessageId?: string;
	onConfirm: (selectedTurns: number[], targetEngine?: string) => void;
	onClose: () => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	const turns = useMemo(() => (loading ? [] : groupUiTurns(messages, running)), [loading, messages, running]);
	const focusTurnIndex = useMemo(() => {
		if (!focusMessageId) return undefined;
		const hit = turns.find((turn) => turn.messageIds.includes(focusMessageId));
		return hit?.index;
	}, [turns, focusMessageId]);

	const selectableIndices = useMemo(
		() => turns.filter((turn) => !turn.live).map((turn) => turn.index),
		[turns],
	);

	// 默认勾选全部已完成轮次；从侧栏切会话加载完毕后自动全选一次
	const [selected, setSelected] = useState<Set<number>>(() => new Set(selectableIndices));
	const [expandedTurns, setExpandedTurns] = useState<Set<number>>(() => new Set());
	const initializedKeyRef = useRef<string | null>(loading ? null : conversationId);
	const [targetEngine, setTargetEngine] = useState<string>(currentEngine);
	// 可修改的 1-based 目标轮次号（从某条气泡打开时默认指向该轮，否则默认 1）
	const [pivotInput, setPivotInput] = useState<string>(() =>
		String(focusTurnIndex !== undefined ? focusTurnIndex + 1 : 1),
	);
	const focusRowRef = useRef<HTMLLabelElement | null>(null);

	// 当异步加载完会话或 focusTurnIndex 变化时同步默认轮次号
	useEffect(() => {
		if (focusTurnIndex !== undefined) {
			setPivotInput(String(focusTurnIndex + 1));
		} else if (turns.length > 0) {
			setPivotInput((prev) => {
				const parsed = Number.parseInt(prev, 10);
				if (!Number.isFinite(parsed) || parsed < 1) return "1";
				if (parsed > turns.length) return String(turns.length);
				return prev;
			});
		}
	}, [focusTurnIndex, turns.length]);

	const parsedPivotIndex = useMemo(() => {
		if (turns.length === 0) return null;
		const n = Number.parseInt(pivotInput, 10);
		if (!Number.isFinite(n)) return null;
		const clamped = Math.min(Math.max(n, 1), turns.length);
		return clamped - 1;
	}, [pivotInput, turns.length]);

	// 弹窗拖动偏移 + 自定义尺寸（支持移动与缩放，宽高持久化到 localStorage 下次自动沿用）
	const dialogRef = useRef<HTMLDivElement | null>(null);
	const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
	const [dialogSize, setDialogSize] = useState<DialogSize | null>(() =>
		typeof window === "undefined" ? null : readSavedDialogSize(window.innerWidth, window.innerHeight),
	);
	const latestResizedSizeRef = useRef<DialogSize | null>(null);
	const dragStateRef = useRef<{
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
		axis: ResizeAxis;
		startX: number;
		startY: number;
		originW: number;
		originH: number;
		originX: number;
		originY: number;
		maxW: number;
		maxH: number;
	} | null>(null);

	const startDrag = useCallback(
		(event: React.PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			const target = event.target as HTMLElement | null;
			if (target?.closest("button, a, input, select, textarea")) return;
			const el = dialogRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const baseLeft = rect.left - dragOffset.x;
			const baseTop = rect.top - dragOffset.y;
			const margin = 48;
			dragStateRef.current = {
				startX: event.clientX,
				startY: event.clientY,
				originX: dragOffset.x,
				originY: dragOffset.y,
				minX: -baseLeft - rect.width + margin,
				maxX: window.innerWidth - baseLeft - margin,
				minY: -baseTop + 8,
				maxY: window.innerHeight - baseTop - margin,
			};
			document.documentElement.classList.add("is-modal-moving");
			event.preventDefault();
		},
		[dragOffset.x, dragOffset.y],
	);

	const startResize = useCallback(
		(axis: ResizeAxis) => (event: React.PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			const el = dialogRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			resizeStateRef.current = {
				axis,
				startX: event.clientX,
				startY: event.clientY,
				originW: rect.width,
				originH: rect.height,
				originX: dragOffset.x,
				originY: dragOffset.y,
				maxW: Math.max(SELECTIVE_FORK_MIN_WIDTH, window.innerWidth - 24),
				maxH: Math.max(SELECTIVE_FORK_MIN_HEIGHT, window.innerHeight - 24),
			};
			latestResizedSizeRef.current = null;
			document.documentElement.classList.add("is-modal-moving");
			event.preventDefault();
			event.stopPropagation();
		},
		[dragOffset.x, dragOffset.y],
	);

	useEffect(() => {
		const onMove = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (drag) {
				const nextX = Math.min(drag.maxX, Math.max(drag.minX, drag.originX + (event.clientX - drag.startX)));
				const nextY = Math.min(drag.maxY, Math.max(drag.minY, drag.originY + (event.clientY - drag.startY)));
				setDragOffset({ x: Math.round(nextX), y: Math.round(nextY) });
				return;
			}
			const resize = resizeStateRef.current;
			if (resize) {
				const dx = resize.axis === "bottom" ? 0 : event.clientX - resize.startX;
				const dy = resize.axis === "right" ? 0 : event.clientY - resize.startY;
				const nextW = Math.round(Math.min(resize.maxW, Math.max(SELECTIVE_FORK_MIN_WIDTH, resize.originW + dx)));
				const nextH = Math.round(Math.min(resize.maxH, Math.max(SELECTIVE_FORK_MIN_HEIGHT, resize.originH + dy)));
				// flex 居中布局下同步补偿一半宽高差，保持弹窗左上角纹丝不动、右下角跟手缩放
				const actualDw = nextW - resize.originW;
				const actualDh = nextH - resize.originH;
				const nextSize: DialogSize = { width: nextW, height: nextH };
				latestResizedSizeRef.current = nextSize;
				setDialogSize(nextSize);
				setDragOffset({
					x: Math.round(resize.originX + actualDw / 2),
					y: Math.round(resize.originY + actualDh / 2),
				});
			}
		};
		const onUp = () => {
			if (!dragStateRef.current && !resizeStateRef.current) return;
			if (resizeStateRef.current && latestResizedSizeRef.current) {
				saveDialogSize(latestResizedSizeRef.current);
				latestResizedSizeRef.current = null;
			}
			dragStateRef.current = null;
			resizeStateRef.current = null;
			document.documentElement.classList.remove("is-modal-moving");
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			document.documentElement.classList.remove("is-modal-moving");
		};
	}, []);

	const resetLayout = () => {
		setDragOffset({ x: 0, y: 0 });
		setDialogSize(null);
		clearSavedDialogSize();
	};

	// 会话加载完成后初始化默认全选；已初始化时只剔除新进入 live 状态的轮次
	useEffect(() => {
		if (loading) return;
		if (initializedKeyRef.current !== conversationId) {
			initializedKeyRef.current = conversationId;
			setSelected(new Set(selectableIndices));
			return;
		}
		setSelected((prev) => {
			const allowed = new Set(selectableIndices);
			let changed = false;
			const next = new Set<number>();
			for (const idx of prev) {
				if (allowed.has(idx)) next.add(idx);
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [loading, conversationId, selectableIndices]);

	// 从某条气泡点进来时自动滚到对应轮次
	useEffect(() => {
		focusRowRef.current?.scrollIntoView({ block: "center" });
	}, [loading, focusTurnIndex]);

	const selectedList = useMemo(() => [...selected].sort((a, b) => a - b), [selected]);
	const selectedChars = useMemo(
		() => selectedList.reduce((sum, idx) => sum + (turns[idx]?.estimatedChars ?? 0), 0),
		[selectedList, turns],
	);
	const forkMode = useMemo(
		() =>
			estimateSelectiveForkMode({
				selectedIndices: selectedList,
				turns,
				sourceEngine: currentEngine,
				targetEngine,
				ephemeral,
				canNativeFork,
			}),
		[selectedList, turns, currentEngine, targetEngine, ephemeral, canNativeFork],
	);

	const submit = () => {
		if (loading || selectedList.length === 0) return;
		onConfirm(selectedList, targetEngine === currentEngine ? undefined : targetEngine);
		onClose();
	};

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				onClose();
			} else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
				event.preventDefault();
				submit();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const toggleTurn = (index: number) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(index)) next.delete(index);
			else next.add(index);
			return next;
		});
	};

	const toggleExpandTurn = (index: number) => {
		setExpandedTurns((prev) => {
			const next = new Set(prev);
			if (next.has(index)) next.delete(index);
			else next.add(index);
			return next;
		});
	};

	const allExpanded = turns.length > 0 && expandedTurns.size >= turns.length;
	const toggleExpandAll = () => {
		if (allExpanded) setExpandedTurns(new Set());
		else setExpandedTurns(new Set(turns.map((turn) => turn.index)));
	};

	const selectAll = () => setSelected(new Set(selectableIndices));
	const selectNone = () => setSelected(new Set());
	const invertSelection = () =>
		setSelected((prev) => new Set(selectableIndices.filter((idx) => !prev.has(idx))));
	const fromPivotOnward = () => {
		if (parsedPivotIndex === null) return;
		setSelected(new Set(selectableIndices.filter((idx) => idx >= parsedPivotIndex)));
	};
	const upToPivot = () => {
		if (parsedPivotIndex === null) return;
		setSelected(new Set(selectableIndices.filter((idx) => idx <= parsedPivotIndex)));
	};
	const excludePivot = () => {
		if (parsedPivotIndex === null) return;
		setSelected((prev) => {
			const next = new Set(prev);
			next.delete(parsedPivotIndex);
			return next;
		});
	};
	const onlyPivot = () => {
		if (parsedPivotIndex === null || !selectableIndices.includes(parsedPivotIndex)) return;
		setSelected(new Set([parsedPivotIndex]));
	};

	const allTargets: Array<{ name: string; label: string; isCurrent?: boolean }> = [
		{ name: currentEngine, label: currentEngineLabel, isCurrent: true },
		...forkTargets.map((item) => ({ name: item.name, label: item.label })),
	];

	const dialogStyle: React.CSSProperties = {
		...(dragOffset.x !== 0 || dragOffset.y !== 0
			? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
			: {}),
		...(dialogSize
			? {
					width: `${dialogSize.width}px`,
					height: `${dialogSize.height}px`,
					maxWidth: "calc(100vw - 24px)",
					maxHeight: "calc(100vh - 24px)",
				}
			: {}),
	};

	return (
		<div
			className="modal-backdrop selective-fork-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={t("挑选轮次分叉", "Select turns to fork")}
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div ref={dialogRef} className="modal selective-fork-dialog" style={dialogStyle}>
				<div
					className="selective-fork-head"
					onPointerDown={startDrag}
					onDoubleClick={resetLayout}
					title={t("按住拖动位置，双击恢复居中与默认大小", "Drag to move, double-click to reset position and size")}
				>
					<div className="selective-fork-title-wrap">
						<span className="selective-fork-title">🌿 {t("挑选轮次分叉", "Select turns to fork")}</span>
						<span className="selective-fork-subtitle" title={title}>
							{title}
						</span>
					</div>
					<button
						type="button"
						className="btn btn-ghost selective-fork-close"
						onClick={onClose}
						aria-label={t("关闭", "Close")}
					>
						✕
					</button>
				</div>

				{/* 目标引擎选择（紧凑一行） */}
				{allTargets.length > 1 ? (
					<div className="selective-fork-engines" role="radiogroup" aria-label={t("目标引擎", "Target engine")}>
						<span className="selective-fork-label">{t("引擎", "Engine")}</span>
						<div className="selective-fork-engine-pills">
							{allTargets.map((item) => {
								const active = targetEngine === item.name;
								return (
									<button
										key={item.name}
										type="button"
										role="radio"
										aria-checked={active}
										className={`selective-fork-engine-pill${active ? " active" : ""}`}
										onClick={() => setTargetEngine(item.name)}
									>
										<EngineLogo engine={item.name} size={12} />
										<span>{item.label}</span>
										{item.isCurrent ? (
											<span className="selective-fork-current-tag">{t("当前", "Now")}</span>
										) : null}
									</button>
								);
							})}
						</div>
					</div>
				) : null}

				{/* 紧凑快捷筛选条：含可修改的「第 N 轮」定位输入 */}
				<div className="selective-fork-toolbar">
					<div className="selective-fork-quick">
						<button type="button" className="btn btn-ghost" disabled={loading} onClick={selectAll}>
							{t("全选", "All")}
						</button>
						<button type="button" className="btn btn-ghost" disabled={loading} onClick={selectNone}>
							{t("清空", "None")}
						</button>
						<button type="button" className="btn btn-ghost" disabled={loading} onClick={invertSelection}>
							{t("反选", "Invert")}
						</button>
						{turns.length > 0 ? (
							<>
								<span className="selective-fork-sep" aria-hidden="true" />
								<span className="selective-fork-pivot">
									<span>{t("第", "#")}</span>
									<input
										type="number"
										className="selective-fork-pivot-input mono"
										min={1}
										max={turns.length}
										value={pivotInput}
										aria-label={t("指定轮次号", "Turn number")}
										onChange={(event) => setPivotInput(event.target.value)}
										onBlur={() => {
											if (parsedPivotIndex !== null) setPivotInput(String(parsedPivotIndex + 1));
											else setPivotInput("1");
										}}
									/>
									{language === "zh" ? <span>轮</span> : null}
								</span>
								<button
									type="button"
									className="btn btn-ghost"
									disabled={loading || parsedPivotIndex === null}
									title={t("选中该轮及之后的所有轮次", "Select this turn and all later turns")}
									onClick={fromPivotOnward}
								>
									{t("往后", "From")}
								</button>
								<button
									type="button"
									className="btn btn-ghost"
									disabled={loading || parsedPivotIndex === null}
									title={t("选中第 1 轮到该轮", "Select from #1 up to this turn")}
									onClick={upToPivot}
								>
									{t("往前", "Up to")}
								</button>
								<button
									type="button"
									className="btn btn-ghost"
									disabled={loading || parsedPivotIndex === null}
									title={t("从当前勾选中移除这一轮", "Uncheck this turn")}
									onClick={excludePivot}
								>
									{t("剔除", "Drop")}
								</button>
								<button
									type="button"
									className="btn btn-ghost"
									disabled={
										loading ||
										parsedPivotIndex === null ||
										!selectableIndices.includes(parsedPivotIndex)
									}
									title={t("只保留这一轮", "Keep only this turn")}
									onClick={onlyPivot}
								>
									{t("仅选", "Only")}
								</button>
								<span className="selective-fork-sep" aria-hidden="true" />
								<button type="button" className="btn btn-ghost" disabled={loading} onClick={toggleExpandAll}>
									{allExpanded ? t("全部收起", "Collapse all") : t("全部展开", "Expand all")}
								</button>
							</>
						) : null}
					</div>
					<span className="selective-fork-count mono">
						{loading
							? t("读取中…", "Loading…")
							: t(
									`${selectedList.length}/${turns.length} 轮 · ${formatApproxChars(selectedChars)} 字`,
									`${selectedList.length}/${turns.length} · ~${formatApproxChars(selectedChars)} chars`,
								)}
					</span>
				</div>

				{/* 轮次列表（占据弹窗主要视觉空间） */}
				<div className="selective-fork-list" role="list">
					{loading ? (
						<div className="selective-fork-empty">
							{t("正在加载会话轮次…", "Loading conversation turns…")}
						</div>
					) : turns.length === 0 ? (
						<div className="selective-fork-empty">
							{t("当前会话还没有可挑选的问答轮次", "No Q&A turns to select yet")}
						</div>
					) : (
						turns.map((turn) => {
							const checked = selected.has(turn.index);
							const expanded = expandedTurns.has(turn.index);
							const isFocus = (parsedPivotIndex ?? focusTurnIndex) === turn.index;
							const canExpand =
								turn.assistantFull.length > 140 ||
								turn.assistantFull.includes("\n") ||
								turn.userFull.length > 100 ||
								turn.toolSummaries.length > 0;
							return (
								<label
									key={turn.index}
									ref={focusTurnIndex === turn.index ? focusRowRef : undefined}
									role="listitem"
									className={`selective-fork-row${checked ? " checked" : ""}${expanded ? " expanded" : ""}${isFocus ? " focused" : ""}${turn.live ? " disabled" : ""}`}
								>
									<div className="selective-fork-row-top">
										<input
											type="checkbox"
											className="selective-fork-check"
											checked={checked}
											disabled={turn.live}
											onChange={() => toggleTurn(turn.index)}
										/>
										<span className="selective-fork-num mono">#{turn.index + 1}</span>
										<span className={`selective-fork-user${expanded ? " expanded" : ""}`}>
											{expanded
												? turn.userFull || t("（无提问正文）", "(No prompt text)")
												: turn.userPreview || t("（无提问正文）", "(No prompt text)")}
										</span>
										<div className="selective-fork-badges">
											{turn.live ? (
												<span className="selective-fork-badge badge-live">{t("生成中", "Live")}</span>
											) : null}
											{turn.hasError ? (
												<span className="selective-fork-badge badge-error">{t("报错", "Error")}</span>
											) : null}
											{turn.stopped ? (
												<span className="selective-fork-badge badge-warn">{t("已停", "Stopped")}</span>
											) : null}
											{turn.toolCount > 0 ? (
												<span className="selective-fork-badge">
													{t(`${turn.toolCount} 工具`, `${turn.toolCount} tools`)}
												</span>
											) : null}
											{turn.steerCount > 0 ? (
												<span className="selective-fork-badge">
													{t(`+${turn.steerCount} 插话`, `+${turn.steerCount} steer`)}
												</span>
											) : null}
											{turn.hasCarried ? (
												<span className="selective-fork-badge badge-carried">{t("带入", "Carried")}</span>
											) : null}
											{canExpand ? (
												<button
													type="button"
													className="selective-fork-expand-btn"
													onClick={(event) => {
														event.preventDefault();
														event.stopPropagation();
														toggleExpandTurn(turn.index);
													}}
												>
													{expanded ? t("收起 ▴", "Less ▴") : t("展开 ▾", "More ▾")}
												</button>
											) : null}
										</div>
									</div>
									{expanded && turn.toolSummaries.length > 0 ? (
										<div
											className="selective-fork-tools mono"
											onClick={(event) => {
												event.preventDefault();
												event.stopPropagation();
											}}
										>
											{turn.toolSummaries.map((line, i) => (
												<span key={i} className="selective-fork-tool-chip" title={line}>
													{line}
												</span>
											))}
										</div>
									) : null}
									{expanded ? (
										<div
											className="selective-fork-assistant expanded"
											onClick={(event) => {
												event.preventDefault();
												event.stopPropagation();
											}}
										>
											{turn.hasAssistant && turn.assistantFull ? (
												<Markdown text={turn.assistantFull} className="selective-fork-md" />
											) : (
												<span className="selective-fork-assistant-empty">
													{turn.hasAssistant
														? turn.toolCount > 0
															? t(`仅执行了 ${turn.toolCount} 次工具调用`, `${turn.toolCount} tool call(s) only`)
															: t("无回复正文", "No reply text")
														: t("尚未有回复", "No reply yet")}
												</span>
											)}
										</div>
									) : (
										<div className="selective-fork-assistant">
											{turn.hasAssistant
												? turn.assistantPreview ||
													(turn.toolCount > 0
														? t(`仅执行了 ${turn.toolCount} 次工具调用`, `${turn.toolCount} tool call(s) only`)
														: t("无回复正文", "No reply text"))
												: t("尚未有回复", "No reply yet")}
										</div>
									)}
								</label>
							);
						})
					)}
				</div>

				{/* 底部：左侧紧凑合并显示分叉方式（原会话不变），右侧操作按钮 */}
				<div className="selective-fork-foot">
					<span
						className={`selective-fork-mode-inline mode-${forkMode}`}
						title={
							forkMode === "native"
								? t(
										"原生会话分叉：完整保留所选轮次的结构化工具调用与上下文，原会话保持不变。",
										"Native session fork: preserves full structured tool calls and context; original stays untouched.",
									)
								: t(
										"干净上下文交接：仅带入所选轮次的问答正文与工具摘要（不含思考过程），发首句时同步，原会话保持不变。",
										"Clean context handoff: carries selected Q&A text and tool summaries (no reasoning) on first message; original stays untouched.",
									)
						}
					>
						{forkMode === "native"
							? t("🌿 原生分叉 · 保留工具与上下文，原会话不变", "🌿 Native fork · keeps tools & context, original untouched")
							: t(
									"📎 干净交接 · 带入所选正文与工具摘要，原会话不变",
									"📎 Clean handoff · carries selected text & tool summary, original untouched",
								)}
					</span>
					<div className="selective-fork-foot-actions">
						<button type="button" className="btn btn-ghost" onClick={onClose}>
							{t("取消", "Cancel")}
						</button>
						<button
							type="button"
							className="btn btn-primary"
							disabled={loading || selectedList.length === 0}
							onClick={submit}
						>
							{t(
								`创建分支（${selectedList.length} 轮）`,
								`Fork (${selectedList.length})`,
							)}
						</button>
					</div>
				</div>

				{/* 边缘与右下角缩放手柄：按住可调大小，双击恢复默认尺寸与居中 */}
				<div
					className="selective-fork-resize-right"
					onPointerDown={startResize("right")}
					onDoubleClick={resetLayout}
					aria-hidden="true"
				/>
				<div
					className="selective-fork-resize-bottom"
					onPointerDown={startResize("bottom")}
					onDoubleClick={resetLayout}
					aria-hidden="true"
				/>
				<div
					className="selective-fork-resize-corner"
					onPointerDown={startResize("corner")}
					onDoubleClick={resetLayout}
					title={t("拖动调整窗口大小，双击恢复默认", "Drag to resize, double-click to reset")}
					aria-hidden="true"
				/>
			</div>
		</div>
	);
}
