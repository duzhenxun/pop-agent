/**
 * 「分叉到其它引擎」的两块共用 UI（跨引擎分叉，2026-12-09）：
 *
 *   - `ForkEngineItems`：一组「→ [logo] 分叉到 X」菜单项。会话菜单（侧栏行 / 顶栏标题）的「分叉」
 *     子菜单展开后挂在「在当前引擎分叉」下面；
 *   - `ForkToButton`：消息气泡尾注上「分叉」旁边那颗 ▾，点开同一组菜单项。
 *
 * 跨引擎分叉只带**文字记录**（工具细节、思考过程不带），所以每一项的 title 都如实写清楚，
 * 不让人以为和原生分叉一样完整。
 */
import { useRef, useState } from "react";
import type { ForkTarget } from "../fork-targets.ts";
import { useT } from "../use-language.ts";
import { EngineLogo } from "./EngineLogo.tsx";
import { ProjectMenuPopover } from "./ProjectMenuPopover.tsx";

/** 轻量线性「挑选轮次」图标：替代厚重的 ☑️ emoji，和引擎图标 / 分叉 SVG 保持统一纤细风格 */
export function SelectTurnsIcon({ size = 13 }: { size?: number }) {
	return (
		<svg
			className="fork-to-icon"
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.55}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M2.5 5.2 4 6.7 6.5 3.8" />
			<path d="M8.8 5.2h4.7" />
			<path d="M2.5 11.2 4 12.7 6.5 9.8" />
			<path d="M8.8 11.2h4.7" />
		</svg>
	);
}

export function ForkEngineItems({
	targets,
	onPick,
}: {
	targets: readonly ForkTarget[];
	onPick: (engine: string) => void;
}) {
	const t = useT();
	if (targets.length === 0) return null;
	return (
		<>
			<div className="proj-menu-sep" role="separator" />
			{targets.map((target) => (
				<button
					key={target.name}
					type="button"
					className="proj-menu-item fork-to-item"
					title={t(
						`在 ${target.label} 里新开一条会话，带上这条会话的全部文字记录接着聊（同一个工作目录；工具细节和思考过程不带过去，原会话不变）`,
						`Open a new session in ${target.label} carrying this conversation's full text (same folder; tool details and reasoning are not carried; the original stays unchanged)`,
					)}
					onClick={() => onPick(target.name)}
				>
					<EngineLogo engine={target.name} size={14} />
					<span>{t(`分叉到 ${target.label}`, `Fork to ${target.label}`)}</span>
				</button>
			))}
		</>
	);
}

/**
 * 气泡尾注上的「更多分叉选项」下拉（挑选轮次分叉 + 分叉到其它引擎）。
 * `withLabel`：原生分叉按钮不在时（引擎不支持 / 临时对话 / 带入的历史消息）自己带上「分叉」字样，否则只是一颗 ▾。
 */
export function ForkToButton({
	targets,
	onPick,
	onSelectiveFork,
	withLabel = false,
}: {
	targets: readonly ForkTarget[];
	onPick: (engine: string) => void;
	/** 打开「挑选轮次分叉」弹窗（可选：按整轮勾选保留哪些问答） */
	onSelectiveFork?: () => void;
	withLabel?: boolean;
}) {
	const t = useT();
	const ref = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	if (targets.length === 0 && !onSelectiveFork) return null;
	return (
		<>
			<button
				ref={ref}
				type="button"
				className="msg-foot-copy msg-foot-fork msg-foot-fork-to"
				aria-haspopup="menu"
				aria-expanded={open}
				title={
					onSelectiveFork && targets.length > 0
						? t("挑选轮次分叉，或分叉到其它引擎", "Select turns to fork, or fork to another engine")
						: onSelectiveFork
							? t("挑选轮次分叉（剔除跑偏对话或截取指定问答开新会话）", "Select turns to fork into a clean session")
							: t(
									"分叉到其它引擎（带上到这里为止的全部文字记录）",
									"Fork to another engine (carries all text up to here)",
								)
				}
				aria-label={t("更多分叉选项", "More fork options")}
				onClick={() => setOpen((value) => !value)}
			>
				{withLabel ? <span>{t("分叉", "Fork")}</span> : null}
				<span aria-hidden="true">▾</span>
			</button>
			{open ? (
				<ProjectMenuPopover
					anchor={ref.current}
					className="pi-menu fork-to-menu"
					align="center"
					onClose={() => setOpen(false)}
				>
					{onSelectiveFork ? (
						<button
							type="button"
							className="proj-menu-item fork-to-item"
							title={t(
								"按整轮勾选想保留的问答，剔除不需要的对话，生成干净新会话",
								"Pick specific Q&A turns to keep in a clean new session",
							)}
							onClick={() => {
								setOpen(false);
								onSelectiveFork();
							}}
						>
							<SelectTurnsIcon size={13} />
							<span>{t("挑选轮次分叉", "Select turns to fork")}</span>
						</button>
					) : null}
					{onSelectiveFork && targets.length > 0 ? <div className="proj-menu-sep" role="separator" /> : null}
					{targets.length > 0 ? (
						<>
							<div className="fork-to-heading">{t("分叉到其它引擎", "Fork to another engine")}</div>
							{targets.map((target) => (
								<button
									key={target.name}
									type="button"
									className="proj-menu-item fork-to-item"
									onClick={() => {
										setOpen(false);
										onPick(target.name);
									}}
								>
									<EngineLogo engine={target.name} size={13} />
									<span>{target.label}</span>
								</button>
							))}
						</>
					) : null}
				</ProjectMenuPopover>
			) : null}
		</>
	);
}
