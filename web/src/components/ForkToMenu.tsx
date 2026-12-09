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
 * 气泡尾注上的「分叉到…」下拉。
 * `withLabel`：原生分叉按钮不在时（引擎不支持 / 临时对话）自己带上「分叉到」三个字，否则只是一颗 ▾。
 */
export function ForkToButton({
	targets,
	onPick,
	withLabel = false,
}: {
	targets: readonly ForkTarget[];
	onPick: (engine: string) => void;
	withLabel?: boolean;
}) {
	const t = useT();
	const ref = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	if (targets.length === 0) return null;
	return (
		<>
			<button
				ref={ref}
				type="button"
				className="msg-foot-copy msg-foot-fork msg-foot-fork-to"
				aria-haspopup="menu"
				aria-expanded={open}
				title={t(
					"分叉到其它引擎（带上到这里为止的全部文字记录）",
					"Fork to another engine (carries all text up to here)",
				)}
				aria-label={t("分叉到其它引擎", "Fork to another engine")}
				onClick={() => setOpen((value) => !value)}
			>
				{withLabel ? <span>{t("分叉到", "Fork to")}</span> : null}
				<span aria-hidden="true">▾</span>
			</button>
			{open ? (
				<ProjectMenuPopover anchor={ref.current} className="pi-menu" align="center" onClose={() => setOpen(false)}>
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
							<EngineLogo engine={target.name} size={14} />
							<span>{target.label}</span>
						</button>
					))}
				</ProjectMenuPopover>
			) : null}
		</>
	);
}
