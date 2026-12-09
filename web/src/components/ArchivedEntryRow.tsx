import { useRef, useState } from "react";
import { ArchiveIcon } from "./ArchiveIcon.tsx";
import { ArchivedEntryMenu } from "./ArchivedMenus.tsx";
import { useT } from "../use-language.ts";

/**
 * 侧栏列表里的「已归档 · N」入口（列表最后一行，跟项目文件夹同一层）。
 *
 * 点它就是**就地展开 / 收起**归档的会话（清单直接画在这一行下面，见 ArchivedSessions）。
 * 右键可弹出归档总菜单（展开/收起、展开/收起全部项目、全部恢复、彻底删除全部）。
 */
export function ArchivedEntryRow({
	total,
	open,
	hasProjects = false,
	allProjectsExpanded = false,
	onToggle,
	onToggleAllProjects,
	onRestoreAll,
	onDeleteAll,
}: {
	total: number;
	/** 归档清单是否正展开着（只影响无障碍状态与提示文字） */
	open: boolean;
	hasProjects?: boolean;
	allProjectsExpanded?: boolean;
	onToggle: () => void;
	onToggleAllProjects?: () => void;
	onRestoreAll: () => void;
	onDeleteAll: () => void;
}) {
	const t = useT();
	const btnRef = useRef<HTMLButtonElement>(null);
	const [menuOpen, setMenuOpen] = useState(false);

	if (total <= 0) return null;
	return (
		<>
			<button
				ref={btnRef}
				type="button"
				className={`archived-row-entry${menuOpen ? " archived-menu-open" : ""}`}
				aria-expanded={open}
				title={
					open
						? t("收起归档的会话（右键更多操作）", "Collapse archived sessions (right-click for more)")
						: t(
								`已归档 · ${total}（点一下展开，右键可全部恢复 / 删除）`,
								`Archived · ${total} (click to expand; right-click to restore or purge all)`,
							)
				}
				onClick={onToggle}
				onContextMenu={(event) => {
					event.preventDefault();
					setMenuOpen(true);
				}}
			>
				{/* 这里**不画折叠三角**（用户 2026-11-03）：这一行是「另一块清单」的入口，
				 * 不是项目那种可折叠的文件夹；三角留在名字左边反而像个没对齐的子弹头。 */}
				{/* 跟项目行的 📁 同一个尺寸/位置；图标与「归档」按钮共用一份（ArchiveIcon） */}
				<span className="proj-chevron" aria-hidden="true">
					<ArchiveIcon className="archived-row-entry-icon" />
				</span>
				<span className="archived-row-entry-name">
					{t("已归档", "Archived")} · {total}
				</span>
			</button>
			{menuOpen ? (
				<ArchivedEntryMenu
					anchor={btnRef.current}
					total={total}
					open={open}
					hasProjects={hasProjects}
					allProjectsExpanded={allProjectsExpanded}
					onToggle={onToggle}
					onToggleAllProjects={onToggleAllProjects}
					onRestoreAll={onRestoreAll}
					onDeleteAll={onDeleteAll}
					onClose={() => setMenuOpen(false)}
				/>
			) : null}
		</>
	);
}
