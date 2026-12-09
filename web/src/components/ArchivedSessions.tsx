/**
 * 「已归档」清单：**就地展开在侧栏列表的最后一行下面**（入口见 ArchivedEntryRow）。
 *
 * 以前点「已归档 · N」是切到一张独立视图：整个项目列表让位、左上角一颗 ‹ 返回，
 * 进来还得分组一个个点开才看得见会话 —— 用户嫌太麻烦，要「点一下直接展开」。
 * 所以现在分组**默认全展开**（想省地方再点组标题收起）。
 *
 * 多选方式**跟项目管理那一栏完全一致**（用户 2026-11-03）：
 *   - 点一下 = 打开这条会话；
 *   - **Shift** = 从锚点连选一段；
 *   - **Ctrl / ⌘** = 这一条加减选。
 * 所以每行不再挂勾选框、也不再挂「恢复」按钮 —— 勾选框和「全选 / 恢复」两排按钮
 * 把本来就不宽的行挤成三块，反而看不出会话名（用户 2026-11-03 的原话：全不要）。
 * 选中之后，顶部那条「已选 N 条 · 恢复 · 彻底删除 · ✕」才是批量操作的入口。
 *
 * 归档只是从主列表隐藏（settings.sessionPrefs.archived），数据仍在磁盘 —— 所以这里
 * 既能「恢复」，也能**批量选中后批量删除**（删除 = 真删会话文件，不可恢复）。
 */
import { useEffect, useRef, useState } from "react";
import type { ArchivedGroup } from "../archived-groups.ts";
import { deleteSession, deleteSessions } from "../delete-session.ts";
import { PLAIN_TEXT_INPUT } from "../plain-text-input.ts";
import { useArmed } from "../use-armed.ts";
import { rangeSelection, toggleSelection } from "../session-selection.ts";
import { ProjectFolderIcon } from "./ProjectFolderIcon.tsx";
import type { MenuPoint } from "./ProjectMenuPopover.tsx";
import { ArchivedBatchMenu, ArchivedProjectMenu, ArchivedSessionMenu } from "./ArchivedMenus.tsx";
import { useT } from "../use-language.ts";

type ArchivedMenuState =
	| { kind: "project"; group: ArchivedGroup; anchor: HTMLElement | null }
	| { kind: "session"; item: { id: string; title: string }; anchor: HTMLElement | null }
	| { kind: "batch"; point: MenuPoint };

export function ArchivedSessions({
	groups,
	expanded,
	onChangeExpanded,
	onOpen,
	onOpenInNewTab,
	onRestore,
	onRestoreMany,
	onRename,
	onAiRename,
	onShare,
	onOpenFiles,
	onOpenTerminal,
}: {
	groups: ArchivedGroup[];
	/** 展开的项目分组 cwd 集合（默认不展开，也由外层「已归档」右键菜单一键展开/收起） */
	expanded: Set<string>;
	onChangeExpanded: (updater: (current: Set<string>) => Set<string>) => void;
	onOpen: (id: string) => void;
	onOpenInNewTab: (id: string) => void;
	/** 恢复一条 */
	onRestore: (id: string) => void;
	/**
	 * 批量恢复：**一次请求**改整份 archived 列表。
	 * 以前是 for 循环调 onRestore，每条请求都基于同一份旧 archived 计算，
	 * 服务端又是整表覆盖 → 只有最后一条生效（选 5 条只回来 1 条）。
	 */
	onRestoreMany: (ids: string[]) => void;
	onRename: (id: string, title: string) => void;
	onAiRename?: (id: string) => Promise<unknown> | void;
	onShare?: (id: string, title: string) => void;
	onOpenFiles?: (cwd: string) => void;
	onOpenTerminal?: (cwd: string) => void;
}) {
	const t = useT();
	const total = groups.reduce((sum, group) => sum + group.items.length, 0);
	/** 选中的会话 id（顺序 = 点选的先后；只在「看得见的行」上结算，见 `visibleIds`） */
	const [selected, setSelected] = useState<string[]>([]);
	/** Shift 连选的锚点：最后一次**不带修饰键**或 Ctrl 点中的那一条 */
	const anchor = useRef<string | null>(null);
	/** 当前打开的右键菜单（归档项目 / 单条归档会话 / 多选批量菜单三者互斥） */
	const [menu, setMenu] = useState<ArchivedMenuState | null>(null);
	/** 正在就地改名的归档会话 */
	const [editing, setEditing] = useState<{ id: string; original: string; draft: string } | null>(null);
	const editInputRef = useRef<HTMLInputElement>(null);
	/** 正在跑 AI 起名的会话 id */
	const [aiRenamingId, setAiRenamingId] = useState<string | null>(null);

	useEffect(() => {
		if (!editing) return;
		requestAnimationFrame(() => {
			editInputRef.current?.focus();
			editInputRef.current?.select();
		});
	}, [editing?.id]);

	const commitRename = () => {
		if (!editing) return;
		const next = editing.draft.replace(/\s+/g, " ").trim().slice(0, 60);
		const { id, original } = editing;
		setEditing(null);
		if (next !== "" && next !== original) onRename(id, next);
	};

	const isExpanded = (cwd: string) => expanded.has(cwd);
	/**
	 * 收起一个组时，把它底下的选中项一起剔掉。
	 *
	 * 不剔的话「已选 3 条」里可能有两条已经收进看不见的组里了 ——
	 * 那时候点「彻底删除」就删掉了眼睛没看着的东西（跟主列表的 pruneSelection 同一个道理）。
	 */
	const toggleExpanded = (cwd: string, ids: string[]) =>
		onChangeExpanded((current) => {
			const next = new Set(current);
			if (next.has(cwd)) {
				next.delete(cwd);
				const drop = new Set(ids);
				setSelected((currentSelected) => currentSelected.filter((id) => !drop.has(id)));
			} else {
				next.add(cwd);
			}
			return next;
		});

	/** 眼睛看得见的行（从上到下）：Shift 连选只在这条序列上切一段 */
	const visibleIds = groups.flatMap((group) => (isExpanded(group.cwd) ? group.items.map((item) => item.id) : []));

	// 外层「全部收起项目」或条目被恢复/删除后，同步剔掉不可见的旧选区
	useEffect(() => {
		const visibleSet = new Set(visibleIds);
		setSelected((current) => {
			const next = current.filter((id) => visibleSet.has(id));
			return next.length === current.length ? current : next;
		});
	}, [visibleIds.join("\0")]);

	/**
	 * 删除选中 = **两下**：第一下上膛（按钮变红底、文案换成「再点一次」），第二下才删。
	 * 不用 `window.confirm`（能被浏览器整页屏蔽，点了等于没点，见 delete-session.ts）。
	 */
	const del = useArmed();
	const purgeSelectedNow = () => {
		const ids = [...selected];
		if (ids.length === 0) return;
		deleteSessions(ids, t("选中的归档会话", "selected archived sessions"));
		setSelected([]);
		anchor.current = null;
	};
	const removeSelected = () => {
		if (selected.length === 0) return;
		del.run(purgeSelectedNow);
	};

	const restoreSelected = () => {
		const ids = [...selected];
		if (ids.length === 0) return;
		if (ids.length === 1) onRestore(ids[0] as string);
		else onRestoreMany(ids);
		setSelected([]);
		anchor.current = null;
	};

	const selectProjectAll = (group: ArchivedGroup) => {
		onChangeExpanded((current) => {
			if (current.has(group.cwd)) return current;
			const next = new Set(current);
			next.add(group.cwd);
			return next;
		});
		const ids = group.items.map((item) => item.id);
		setSelected(ids);
		anchor.current = ids[0] ?? null;
	};

	const revealFolder = (cwd: string) => {
		void fetch("/api/projects/reveal", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd }),
		});
	};

	return (
		<div className="archived-inline">
			{/*
			 * 批量操作条：**只在选着东西时出现**，样式跟「项目管理」抬头那条选择条同一套
			 * （同一件事在两处不该长两个样）。没有「全选」了 —— 要全选用 Shift 从第一行拉到最末一行。
			 */}
			{selected.length > 0 ? (
				<div className="archived-inline-bar sidebar-selection">
					<span className="sidebar-selection-count" aria-live="polite">
						{t(`已选 ${selected.length} 条`, `${selected.length} selected`)}
					</span>
					<button
						type="button"
						className="sidebar-selbtn"
						title={t("把这些恢复回主列表", "Restore these back to the main list")}
						onClick={restoreSelected}
					>
						{t("恢复", "Restore")}
					</button>
					<button
						type="button"
						className={`sidebar-selbtn sidebar-selbtn-danger${del.armed ? " sidebar-selbtn-armed" : ""}`}
						title={
							del.armed
								? t("再点一次就真删这些会话文件：不可恢复", "Click again to permanently delete these session files")
								: t(
										"把选中的这些连同磁盘上的文件一起删掉（不可恢复）；第一下只是确认",
										"Permanently delete the selected sessions including their files — first click only arms it",
									)
						}
						onClick={removeSelected}
					>
						{del.armed ? t("确认彻底删除", "Confirm purge") : t("彻底删除", "Purge")}
					</button>
					<button
						type="button"
						className="sidebar-icon"
						title={t("取消选择", "Clear selection")}
						aria-label={t("取消选择", "Clear selection")}
						onClick={() => {
							setSelected([]);
							anchor.current = null;
						}}
					>
						✕
					</button>
				</div>
			) : null}

			<div className="archived-view-list archived-inline-list">
				{groups.map((group) => {
					const groupExpanded = isExpanded(group.cwd);
					const projectMenuActive = menu?.kind === "project" && menu.group.cwd === group.cwd;
					return (
						<div className="archived-group" key={group.cwd}>
							<div className="archived-group-title">
								{/* 整行可点：收起 / 展开这个项目的归档；右键可对该项目的归档做恢复/定位/清空 */}
								<button
									type="button"
									className={`archived-group-toggle${projectMenuActive ? " archived-menu-open" : ""}`}
									onClick={() =>
										toggleExpanded(
											group.cwd,
											group.items.map((item) => item.id),
										)
									}
									onContextMenu={(event) => {
										event.preventDefault();
										setMenu({ kind: "project", group, anchor: event.currentTarget });
									}}
									aria-expanded={groupExpanded}
									title={
										groupExpanded
											? t("收起这个项目的归档（右键更多操作）", "Collapse this project's archive (right-click for more)")
											: t("展开这个项目的归档（右键更多操作）", "Expand this project's archive (right-click for more)")
									}
								>
									<span
										className={`sidebar-title-caret${groupExpanded ? " sidebar-title-caret-open" : ""}`}
										aria-hidden="true"
									/>
									{/* 和主列表项目行同一个图标（归档组是「收起来」的项目，所以用合着的文件夹） */}
									<ProjectFolderIcon open={false} />
									<span className="archived-group-name">
										{group.name} · {group.items.length}
									</span>
								</button>
							</div>
							{(groupExpanded ? group.items : []).map((item) => {
								const isEditingItem = editing?.id === item.id;
								const sessionMenuActive = menu?.kind === "session" && menu.item.id === item.id;
								if (isEditingItem) {
									return (
										<div className="archived-open archived-open-editing" key={item.id}>
											<input
												ref={editInputRef}
												className="pi-row-title pi-row-title-input"
												{...PLAIN_TEXT_INPUT}
												value={editing.draft}
												onChange={(event) =>
													setEditing((current) => (current ? { ...current, draft: event.target.value } : null))
												}
												onKeyDown={(event) => {
													if (event.key === "Enter") {
														event.preventDefault();
														commitRename();
													} else if (event.key === "Escape") {
														event.preventDefault();
														setEditing(null);
													}
												}}
												onBlur={commitRename}
											/>
										</div>
									);
								}
								return (
									<button
										type="button"
										// 选中态直接挂在行上：不再有勾选框，整行底色就是「这条选上了」
										className={`archived-open${selected.includes(item.id) ? " archived-row-on" : ""}${sessionMenuActive ? " archived-menu-open" : ""}`}
										key={item.id}
										title={t(
											`点一下选中 · Shift 连选 · Ctrl/⌘ 加减选 · 双击打开 · 右键菜单\n${item.id}`,
											`Click to select · Shift for range · Ctrl/⌘ toggle · Double-click to open · Right-click menu\n${item.id}`,
										)}
										onClick={(event) => {
											// Shift：从锚点连选一段
											if (event.shiftKey) {
												setSelected(rangeSelection(visibleIds, anchor.current, item.id));
												return;
											}
											// Ctrl / ⌘：这一条加减选
											if (event.ctrlKey || event.metaKey) {
												setSelected(toggleSelection(selected, item.id));
												anchor.current = item.id;
												return;
											}
											// 普通点击 = **只选中这一条**（用户 2026-11-03：“点一下会话标题的时候就是选中”）。
											setSelected([item.id]);
											anchor.current = item.id;
										}}
										onDoubleClick={() => onOpen(item.id)}
										onContextMenu={(event) => {
											event.preventDefault();
											// macOS 上 Ctrl+左键会发 contextmenu：按加减选处理，不弹菜单
											if (event.ctrlKey) {
												setSelected((current) => toggleSelection(current, item.id));
												anchor.current = item.id;
												return;
											}
											// 多选且右键落在已选中的行上 → 批量菜单
											if (selected.length > 1 && selected.includes(item.id)) {
												setMenu({ kind: "batch", point: { x: event.clientX, y: event.clientY } });
												return;
											}
											setMenu({ kind: "session", item, anchor: event.currentTarget });
										}}
									>
										<span className="archived-title">{item.title}</span>
									</button>
								);
							})}
						</div>
					);
				})}
				{total === 0 ? <div className="side-panel-hint">{t("没有归档的会话")}</div> : null}
			</div>

			{menu?.kind === "project" ? (
				<ArchivedProjectMenu
					anchor={menu.anchor}
					name={menu.group.name}
					count={menu.group.items.length}
					expanded={isExpanded(menu.group.cwd)}
					onToggleExpand={() =>
						toggleExpanded(
							menu.group.cwd,
							menu.group.items.map((item) => item.id),
						)
					}
					onSelectAll={() => selectProjectAll(menu.group)}
					onRestoreAll={() => {
						const ids = menu.group.items.map((item) => item.id);
						if (ids.length === 1) onRestore(ids[0] as string);
						else if (ids.length > 1) onRestoreMany(ids);
					}}
					onOpenFiles={onOpenFiles ? () => onOpenFiles(menu.group.cwd) : undefined}
					onOpenTerminal={onOpenTerminal ? () => onOpenTerminal(menu.group.cwd) : undefined}
					onReveal={() => revealFolder(menu.group.cwd)}
					onDeleteAll={() =>
						deleteSessions(
							menu.group.items.map((item) => item.id),
							t(`「${menu.group.name}」的已归档会话`, `archived sessions under "${menu.group.name}"`),
						)
					}
					onClose={() => setMenu(null)}
				/>
			) : null}

			{menu?.kind === "session" ? (
				<ArchivedSessionMenu
					anchor={menu.anchor}
					title={menu.item.title}
					onOpen={() => onOpen(menu.item.id)}
					onOpenInNewTab={() => onOpenInNewTab(menu.item.id)}
					onRestore={() => onRestore(menu.item.id)}
					onRename={() => setEditing({ id: menu.item.id, original: menu.item.title, draft: menu.item.title })}
					onAiRename={
						onAiRename
							? () => {
									if (aiRenamingId === menu.item.id) return;
									setAiRenamingId(menu.item.id);
									void Promise.resolve(onAiRename(menu.item.id)).finally(() =>
										setAiRenamingId((current) => (current === menu.item.id ? null : current)),
									);
								}
							: undefined
					}
					aiRenaming={aiRenamingId === menu.item.id}
					onShare={onShare ? () => onShare(menu.item.id, menu.item.title) : undefined}
					onDelete={() => deleteSession(menu.item.id, menu.item.title)}
					onClose={() => setMenu(null)}
				/>
			) : null}

			{menu?.kind === "batch" ? (
				<ArchivedBatchMenu
					point={menu.point}
					count={selected.length}
					onRestore={restoreSelected}
					onDelete={purgeSelectedNow}
					onClear={() => {
						setSelected([]);
						anchor.current = null;
					}}
					onClose={() => setMenu(null)}
				/>
			) : null}
		</div>
	);
}
