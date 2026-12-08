import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LayoutStyle } from "../canvas-layouts.ts";

export type StylePickerGroup = "flow" | "schedule" | "board";

export type StylePickerSpec = {
	value: LayoutStyle;
	group: StylePickerGroup;
	zh: string;
	en: string;
	shortZh: string;
	shortEn: string;
	hintZh: string;
	hintEn: string;
};

export type StylePickerGroupDef = {
	id: StylePickerGroup;
	zh: string;
	en: string;
};

export type CanvasStylePickerProps = {
	style: LayoutStyle;
	manualStyle: LayoutStyle | null;
	effectiveAutoStyle: LayoutStyle;
	autoReason: string;
	isPlannerSuggested: boolean;
	specs: readonly StylePickerSpec[];
	groups: readonly StylePickerGroupDef[];
	onSelect: (next: LayoutStyle | "auto") => void;
	t: (zh: string, en: string) => string;
};

/** 12 种画布视图各自的 16×16 精致线性矢量图标 */
function LayoutStyleIcon({ style }: { style: LayoutStyle }): ReactNode {
	switch (style) {
		case "card":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="1.8" y="2.4" width="5.2" height="4.4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<rect x="9" y="2.4" width="5.2" height="4.4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<rect x="1.8" y="9.2" width="5.2" height="4.4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<path d="M9 10.4a1.2 1.2 0 0 1 1.2-1.2h4v2.6l-1.8 1.8h-2.2A1.2 1.2 0 0 1 9 12.4Z" fill="none" stroke="currentColor" strokeWidth="1.3" />
				</svg>
			);
		case "flowchart":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="5" y="1.6" width="6" height="3.2" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<path d="M8 4.8v2.2m0 0-3.4 2.2M8 7l3.4 2.2" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
					<rect x="2" y="9.6" width="4.8" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<rect x="9.2" y="9.6" width="4.8" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
				</svg>
			);
		case "arch":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="2" y="2" width="12" height="3" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<rect x="2" y="6.5" width="12" height="3" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<rect x="2" y="11" width="12" height="3" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
				</svg>
			);
		case "radial":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" strokeWidth="1.35" />
					<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.15" strokeDasharray="2 2" />
					<circle cx="8" cy="2.3" r="1.1" fill="currentColor" />
					<circle cx="13.2" cy="10.4" r="1.1" fill="currentColor" />
					<circle cx="2.8" cy="10.4" r="1.1" fill="currentColor" />
				</svg>
			);
		case "mindmap":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="1.6" y="6" width="4.2" height="4" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<path d="M5.8 8h2c1 0 1.4-4 2.8-4H11m-5.2 4h5.2m-5.2 0h2c1 0 1.4 4 2.8 4H11" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
					<circle cx="12.8" cy="4" r="1.3" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<circle cx="12.8" cy="8" r="1.3" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<circle cx="12.8" cy="12" r="1.3" fill="none" stroke="currentColor" strokeWidth="1.25" />
				</svg>
			);
		case "swimlane":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="1.8" y="2.2" width="12.4" height="11.6" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<path d="M1.8 8h12.4" stroke="currentColor" strokeWidth="1.15" strokeDasharray="2 1.5" />
					<rect x="3.4" y="4" width="3.8" height="2.2" rx="0.7" fill="currentColor" opacity="0.75" />
					<rect x="8.8" y="4" width="3.8" height="2.2" rx="0.7" fill="currentColor" opacity="0.45" />
					<rect x="5" y="9.8" width="5.8" height="2.2" rx="0.7" fill="currentColor" opacity="0.75" />
				</svg>
			);
		case "gantt":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<path d="M2 2.4v11.2M6 2.4v11.2M10 2.4v11.2" stroke="currentColor" strokeWidth="1" opacity="0.32" />
					<rect x="2.2" y="3" width="5.2" height="2.3" rx="1.1" fill="currentColor" opacity="0.85" />
					<rect x="5.4" y="6.85" width="5.8" height="2.3" rx="1.1" fill="currentColor" opacity="0.72" />
					<rect x="9" y="10.7" width="5" height="2.3" rx="1.1" fill="currentColor" opacity="0.85" />
				</svg>
			);
		case "timeline":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<path d="M2 4.5h12" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
					<circle cx="4" cy="4.5" r="1.4" fill="currentColor" />
					<circle cx="8" cy="4.5" r="1.4" fill="currentColor" />
					<circle cx="12" cy="4.5" r="1.4" fill="currentColor" />
					<rect x="2.4" y="8" width="3.2" height="5" rx="0.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
					<rect x="6.4" y="8" width="3.2" height="3.8" rx="0.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
					<rect x="10.4" y="8" width="3.2" height="5" rx="0.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
				</svg>
			);
		case "kanban":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="1.8" y="2.2" width="3.4" height="11.6" rx="1" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<rect x="6.3" y="2.2" width="3.4" height="8.6" rx="1" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<rect x="10.8" y="2.2" width="3.4" height="10.2" rx="1" fill="none" stroke="currentColor" strokeWidth="1.25" />
				</svg>
			);
		case "matrix":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<rect x="2" y="2" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<rect x="8.8" y="2" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<rect x="2" y="8.8" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<rect x="8.8" y="8.8" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
				</svg>
			);
		case "grouped":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<path d="M4.5 2.4 6.7 5H2.3Z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
					<path d="M11.5 2.2 13.7 4.4 11.5 6.6 9.3 4.4Z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
					<rect x="2.2" y="8.6" width="4.6" height="4.6" rx="1.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
					<path d="M9.4 8.8h3.1l1.4 1.4v3H9.4Z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
				</svg>
			);
		case "checklist":
			return (
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<path d="m2.2 4.5 1.3 1.3 2.3-2.5" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
					<path d="M7.5 4.5h6.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
					<path d="m2.2 8.5 1.3 1.3 2.3-2.5" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
					<path d="M7.5 8.5h6.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
					<rect x="2.4" y="11.3" width="2.6" height="2.6" rx="0.6" fill="none" stroke="currentColor" strokeWidth="1.25" />
					<path d="M7.5 12.6h4.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
				</svg>
			);
	}
}

export function CanvasStylePicker({
	style,
	manualStyle,
	effectiveAutoStyle,
	autoReason,
	isPlannerSuggested,
	specs,
	groups,
	onSelect,
	t,
}: CanvasStylePickerProps) {
	const [open, setOpen] = useState(false);
	const [shiftX, setShiftX] = useState(0);
	const wrapRef = useRef<HTMLDivElement | null>(null);
	const popRef = useRef<HTMLDivElement | null>(null);

	const activeSpec = specs.find((s) => s.value === style) ?? specs[0]!;
	const autoSpec = specs.find((s) => s.value === effectiveAutoStyle) ?? specs[0]!;
	const isAuto = manualStyle === null;

	// 点击浮层外部或按 Esc 立即关闭
	useEffect(() => {
		if (!open) return;
		const onDown = (event: PointerEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				setOpen(false);
			}
		};
		window.addEventListener("pointerdown", onDown, true);
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [open]);

	// 展开后自动检测是否贴近 `.canvas-view` 左右边界，平滑横向微调避免被裁剪
	useLayoutEffect(() => {
		if (!open) {
			setShiftX(0);
			return;
		}
		const pop = popRef.current;
		const host = wrapRef.current?.closest(".canvas-view") as HTMLElement | null;
		if (!pop || !host) return;
		const popRect = pop.getBoundingClientRect();
		const hostRect = host.getBoundingClientRect();
		const pad = 10;
		let dx = 0;
		if (popRect.right > hostRect.right - pad) {
			dx = hostRect.right - pad - popRect.right;
		}
		if (popRect.left + dx < hostRect.left + pad) {
			dx += hostRect.left + pad - (popRect.left + dx);
		}
		setShiftX(Math.round(dx));
	}, [open]);

	const triggerTitle = isAuto
		? isPlannerSuggested
			? t(
					`自动采用本次画图建议「${autoSpec.zh}」视图（点击可切换或锁定）`,
					`Using planner's suggested "${autoSpec.en}" view (click to switch)`,
				)
			: t(
					`自动按内容定位「${autoSpec.zh}」：${autoReason}`,
					`Auto-matched "${autoSpec.en}": ${autoReason}`,
				)
		: t(activeSpec.hintZh, activeSpec.hintEn);

	return (
		<div
			className={`canvas-style-picker${open ? " is-open" : ""}`}
			ref={wrapRef}
			onPointerDown={(event) => event.stopPropagation()}
		>
			<button
				type="button"
				className={`canvas-style-trigger${isAuto ? " is-auto" : ""}`}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={t("切换画布视图", "Switch canvas view")}
				title={triggerTitle}
				onClick={() => setOpen((prev) => !prev)}
			>
				<span className="canvas-style-trigger-ico">
					<LayoutStyleIcon style={style} />
				</span>
				<span className="canvas-style-trigger-label">{t(activeSpec.zh, activeSpec.en)}</span>
				{isAuto ? <span className="canvas-style-auto-tag">{t("自动", "Auto")}</span> : null}
				<svg
					className="canvas-style-chevron"
					viewBox="0 0 10 10"
					width="10"
					height="10"
					aria-hidden="true"
				>
					<path
						d="M2.2 3.7 5 6.5l2.8-2.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			</button>

			{open ? (
				<div
					className="canvas-style-popover"
					ref={popRef}
					role="listbox"
					aria-label={t("画布视图列表", "Canvas view options")}
					style={shiftX !== 0 ? { left: shiftX } : undefined}
					onWheel={(event) => event.stopPropagation()}
				>
					{/* 顶部：按内容自动定位推荐卡 */}
					<button
						type="button"
						role="option"
						aria-selected={isAuto}
						className={`canvas-style-auto-card${isAuto ? " is-active" : ""}`}
						onClick={() => {
							onSelect("auto");
							setOpen(false);
						}}
					>
						<div className="canvas-style-auto-head">
							<span className="canvas-style-auto-spark" aria-hidden="true">
								✦
							</span>
							<span className="canvas-style-auto-title">{t("按内容自动定位", "Auto by content")}</span>
							<span className="canvas-style-auto-pill">
								{isPlannerSuggested ? t("规划建议", "Planned") : t("推荐", "Matched")} ·{" "}
								{t(autoSpec.zh, autoSpec.en)}
							</span>
							{isAuto ? (
								<span className="canvas-style-check" aria-hidden="true">
									✓
								</span>
							) : null}
						</div>
						<div className="canvas-style-auto-reason">{autoReason}</div>
					</button>

					{/* 三大场景分组 */}
					<div className="canvas-style-groups">
						{groups.map((group) => {
							const groupSpecs = specs.filter((spec) => spec.group === group.id);
							return (
								<div className="canvas-style-group" key={group.id}>
									<div className="canvas-style-group-title">{t(group.zh, group.en)}</div>
									<div className="canvas-style-grid">
										{groupSpecs.map((spec) => {
											const isManualSelected = manualStyle === spec.value;
											const isAutoActive = isAuto && effectiveAutoStyle === spec.value;
											return (
												<button
													type="button"
													role="option"
													aria-selected={isManualSelected || isAutoActive}
													key={spec.value}
													className={`canvas-style-option${isManualSelected ? " is-selected" : ""}${isAutoActive ? " is-auto-hit" : ""}`}
													title={t(spec.hintZh, spec.hintEn)}
													onClick={() => {
														onSelect(spec.value);
														setOpen(false);
													}}
												>
													<span className="canvas-style-option-ico">
														<LayoutStyleIcon style={spec.value} />
													</span>
													<span className="canvas-style-option-body">
														<span className="canvas-style-option-name">
															<span>{t(spec.zh, spec.en)}</span>
															{isManualSelected ? (
																<span className="canvas-style-check" aria-hidden="true">
																	✓
																</span>
															) : isAutoActive ? (
																<span className="canvas-style-auto-dot" title={t("当前自动匹配", "Currently auto-matched")} />
															) : null}
														</span>
														<span className="canvas-style-option-desc">{t(spec.shortZh, spec.shortEn)}</span>
													</span>
												</button>
											);
										})}
									</div>
								</div>
							);
						})}
					</div>
				</div>
			) : null}
		</div>
	);
}
