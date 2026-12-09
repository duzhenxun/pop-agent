/**
 * 「已归档」区域的三层右键菜单（入口行 / 归档项目 / 归档会话与批量选中）。
 *
 * 与主列表的 ProjectMenu / SessionMenu / SessionBatchMenu 共用同一套浮层（ProjectMenuPopover）
 * 和破坏性操作纪律（彻底删除必须点两下，`useArmed` 上膛确认，不弹原生 confirm）。
 */
import { ProjectMenuPopover, type MenuPoint } from "./ProjectMenuPopover.tsx";
import { useArmed } from "../use-armed.ts";
import { useT } from "../use-language.ts";

/** 侧栏末尾「已归档 · N」入口行的右键菜单 */
export function ArchivedEntryMenu({
	anchor,
	total,
	open,
	hasProjects,
	allProjectsExpanded,
	onToggle,
	onToggleAllProjects,
	onRestoreAll,
	onDeleteAll,
	onClose,
}: {
	anchor: HTMLElement | null;
	total: number;
	open: boolean;
	hasProjects?: boolean;
	allProjectsExpanded?: boolean;
	onToggle: () => void;
	onToggleAllProjects?: () => void;
	onRestoreAll: () => void;
	onDeleteAll: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const wipe = useArmed();
	const act = (fn: () => void) => () => {
		onClose();
		fn();
	};

	return (
		<ProjectMenuPopover anchor={anchor} className="pi-menu" closeOnLeave onClose={onClose}>
			<button type="button" className="proj-menu-item" onClick={act(onToggle)}>
				{open ? `📁 ${t("收起已归档", "Collapse archived")}` : `📂 ${t("展开已归档", "Expand archived")}`}
			</button>
			{open && hasProjects && onToggleAllProjects ? (
				<button type="button" className="proj-menu-item" onClick={act(onToggleAllProjects)}>
					{allProjectsExpanded
						? `▴ ${t("收起全部项目", "Collapse all projects")}`
						: `▾ ${t("展开全部项目", "Expand all projects")}`}
				</button>
			) : null}
			<button
				type="button"
				className="proj-menu-item"
				title={t(
					`把已归档的 ${total} 条会话全部放回主列表`,
					`Restore all ${total} archived session(s) back to the main list`,
				)}
				onClick={act(onRestoreAll)}
			>
				↩️ {t(`全部恢复 · ${total}`, `Restore all · ${total}`)}
			</button>
			<button
				type="button"
				className={`proj-menu-item proj-menu-danger${wipe.armed ? " proj-menu-item-armed" : ""}`}
				title={
					wipe.armed
						? t(
								`再点一次就真删全部 ${total} 个已归档会话文件：不可恢复`,
								`Click again to permanently delete all ${total} archived session file(s)`,
							)
						: t(
								`彻底删除全部 ${total} 条已归档会话及磁盘文件（不可恢复）；第一下只是确认`,
								`Permanently delete all ${total} archived sessions including files — first click only arms it`,
							)
				}
				onClick={() =>
					wipe.run(() => {
						onClose();
						onDeleteAll();
					})
				}
			>
				{wipe.armed
					? t(`🧨 再点一次彻底删除全部 · ${total}`, `🧨 Click again to purge all · ${total}`)
					: t(`🧨 彻底删除全部 · ${total}`, `🧨 Purge all · ${total}`)}
			</button>
		</ProjectMenuPopover>
	);
}

/** 「已归档」内部单个项目分组（如 `pop-agent · 24`）的右键菜单 */
export function ArchivedProjectMenu({
	anchor,
	name,
	count,
	expanded,
	onToggleExpand,
	onSelectAll,
	onRestoreAll,
	onOpenFiles,
	onOpenTerminal,
	onReveal,
	onDeleteAll,
	onClose,
}: {
	anchor: HTMLElement | null;
	name: string;
	count: number;
	expanded: boolean;
	onToggleExpand: () => void;
	onSelectAll: () => void;
	onRestoreAll: () => void;
	onOpenFiles?: () => void;
	onOpenTerminal?: () => void;
	onReveal: () => void;
	onDeleteAll: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const wipe = useArmed();
	const act = (fn: () => void) => () => {
		onClose();
		fn();
	};

	return (
		<ProjectMenuPopover anchor={anchor} className="pi-menu" closeOnLeave onClose={onClose}>
			<button type="button" className="proj-menu-item" onClick={act(onToggleExpand)}>
				{expanded ? `📁 ${t("收起归档会话", "Collapse sessions")}` : `📂 ${t("展开归档会话", "Expand sessions")}`}
			</button>
			<button
				type="button"
				className="proj-menu-item"
				title={t(
					`把「${name}」下的 ${count} 条归档会话全部恢复回主列表`,
					`Restore all ${count} archived session(s) under "${name}"`,
				)}
				onClick={act(onRestoreAll)}
			>
				↩️ {t(`恢复该项目全部 · ${count}`, `Restore all · ${count}`)}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onSelectAll)}>
				☑ {t("选中该项目全部", "Select all in project")}
			</button>
			{onOpenFiles ? (
				<button type="button" className="proj-menu-item" onClick={act(onOpenFiles)}>
					📁 {t("在文件列表中定位", "Reveal in the file list")}
				</button>
			) : null}
			{onOpenTerminal ? (
				<button type="button" className="proj-menu-item" onClick={act(onOpenTerminal)}>
					⌨ {t("在终端中打开", "Open in terminal")}
				</button>
			) : null}
			<button
				type="button"
				className="proj-menu-item"
				title={t("在系统文件管理器里定位这个目录（只定位，不执行任何文件）")}
				onClick={act(onReveal)}
			>
				🔍 {t("在文件夹中打开", "Open in folder")}
			</button>
			<button
				type="button"
				className={`proj-menu-item proj-menu-danger${wipe.armed ? " proj-menu-item-armed" : ""}`}
				title={
					wipe.armed
						? t(
								`再点一次就真删「${name}」下这 ${count} 个已归档会话文件：不可恢复`,
								`Click again to permanently delete these ${count} archived session file(s) under "${name}"`,
							)
						: t(
								`彻底删除「${name}」下这 ${count} 条已归档会话（不影响未归档会话，不可恢复）；第一下只是确认`,
								`Permanently delete the ${count} archived session(s) under "${name}" (active sessions untouched) — first click only arms it`,
							)
				}
				onClick={() =>
					wipe.run(() => {
						onClose();
						onDeleteAll();
					})
				}
			>
				{wipe.armed
					? t(`🧨 再点一次彻底删除 · ${count}`, `🧨 Click again to purge · ${count}`)
					: t(`🧨 彻底删除该项目归档 · ${count}`, `🧨 Purge project archive · ${count}`)}
			</button>
		</ProjectMenuPopover>
	);
}

/** 「已归档」内部单条会话的右键菜单 */
export function ArchivedSessionMenu({
	anchor,
	title,
	onOpen,
	onOpenInNewTab,
	onRestore,
	onRename,
	onAiRename,
	aiRenaming = false,
	onShare,
	onDelete,
	onClose,
}: {
	anchor: HTMLElement | null;
	title: string;
	onOpen: () => void;
	onOpenInNewTab: () => void;
	onRestore: () => void;
	onRename: () => void;
	onAiRename?: () => void;
	aiRenaming?: boolean;
	onShare?: () => void;
	onDelete: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const del = useArmed();
	const act = (fn: () => void) => () => {
		onClose();
		fn();
	};

	return (
		<ProjectMenuPopover anchor={anchor} className="pi-menu" closeOnLeave onClose={onClose}>
			<button type="button" className="proj-menu-item" onClick={act(onOpen)}>
				💬 {t("打开会话", "Open session")}
			</button>
			<button
				type="button"
				className="proj-menu-item"
				title={t("在新标签页打开这条会话（?session=…）", "Open this session in a new tab (?session=…)")}
				onClick={act(onOpenInNewTab)}
			>
				↗ {t("在新标签页打开", "Open in new tab")}
			</button>
			<button
				type="button"
				className="proj-menu-item"
				title={t("把这条会话放回主列表", "Restore this session back to the main list")}
				onClick={act(onRestore)}
			>
				↩️ {t("恢复到主列表", "Restore to list")}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onRename)}>
				✏️ {t("重命名", "Rename")}
			</button>
			{onAiRename ? (
				<button
					type="button"
					className="proj-menu-item"
					disabled={aiRenaming}
					title={t(
						"按这条会话的内容让 AI 起一个简洁的名字（会直接改会话名）",
						"Let AI name this session from its content (renames it directly)",
					)}
					onClick={act(onAiRename)}
				>
					💬 {aiRenaming ? t("AI 正在起名…", "AI is naming…") : t("AI 重命名", "AI rename")}
				</button>
			) : null}
			{onShare ? (
				<button
					type="button"
					className="proj-menu-item"
					title={t(
						"生成免密只读分享链接，或导出单文件 HTML 发给别人查看",
						"Create a read-only share link or download a standalone HTML file",
					)}
					onClick={act(onShare)}
				>
					🔗 {t("分享", "Share")}
				</button>
			) : null}
			<button
				type="button"
				className={`proj-menu-item proj-menu-danger${del.armed ? " proj-menu-item-armed" : ""}`}
				title={
					del.armed
						? t(
								`再点一次就真删「${title}」的会话文件：不可恢复`,
								`Click again to permanently delete the session file for "${title}"`,
							)
						: t(
								`把「${title}」连同磁盘上的会话文件一起删掉（不可恢复）；第一下只是确认`,
								`Delete "${title}" together with its session file on disk (cannot be undone); the first click only arms it`,
							)
				}
				onClick={() =>
					del.run(() => {
						onClose();
						onDelete();
					})
				}
			>
				{del.armed ? t("🧨 再点一次彻底删除", "🧨 Click again to purge") : `🧨 ${t("彻底删除", "Purge")}`}
			</button>
		</ProjectMenuPopover>
	);
}

/** 「已归档」里多选后的右键菜单：批量恢复 / 批量彻底删除 / 取消选择 */
export function ArchivedBatchMenu({
	point,
	count,
	onRestore,
	onDelete,
	onClear,
	onClose,
}: {
	point: MenuPoint;
	count: number;
	onRestore: () => void;
	onDelete: () => void;
	onClear: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const del = useArmed();
	const act = (fn: () => void) => () => {
		onClose();
		fn();
	};

	return (
		<ProjectMenuPopover point={point} className="pi-menu" closeOnLeave onClose={onClose}>
			<button
				type="button"
				className="proj-menu-item"
				title={t(`把选中的 ${count} 条恢复回主列表`, `Restore all ${count} selected session(s) to the main list`)}
				onClick={act(onRestore)}
			>
				↩️ {t(`恢复这 ${count} 条`, `Restore ${count}`)}
			</button>
			<button
				type="button"
				className={`proj-menu-item proj-menu-danger${del.armed ? " proj-menu-item-armed" : ""}`}
				title={
					del.armed
						? t(
								`再点一次就真删这 ${count} 个会话文件：不可恢复`,
								`Click again to permanently delete these ${count} session file(s) — not recoverable`,
							)
						: t(
								`把选中的 ${count} 条连同磁盘上的文件一起删掉（不可恢复）；第一下只是确认`,
								`Permanently delete the selected ${count} including their files — first click only arms it`,
							)
				}
				onClick={() =>
					del.run(() => {
						onClose();
						onDelete();
					})
				}
			>
				{del.armed
					? t(`🧨 再点一次彻底删除这 ${count} 条`, `🧨 Click again to purge ${count}`)
					: t(`🧨 彻底删除这 ${count} 条`, `🧨 Purge ${count}`)}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onClear)}>
				✕ {t("取消选择", "Clear selection")}
			</button>
		</ProjectMenuPopover>
	);
}
