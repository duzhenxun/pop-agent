/**
 * 左侧 Bots 行（单 Bot / 多 Bot 群聊共用）的右键 / `⋯` 菜单：
 *   - 新开子话题 / 新开议题（原常驻保持不变）
 *   - 新建常驻对话（旧常驻沉入历史）
 *   - 编辑配置
 *   - 置顶 / 取消置顶
 *   - 删除（两下确认；仅删配置，不删历史记录文件）
 */
import { ProjectMenuPopover, type MenuPoint } from "../components/ProjectMenuPopover.tsx";
import { useArmed } from "../use-armed.ts";
import { useT } from "../use-language.ts";

export function BotMenu({
	kind = "bot",
	point,
	anchor,
	pinned,
	builtin,
	onNewTopic,
	onNewPrimary,
	onEdit,
	onTogglePin,
	onDelete,
	onClose,
}: {
	kind?: "bot" | "group";
	point?: MenuPoint | null;
	anchor?: HTMLElement | null;
	pinned: boolean;
	builtin: boolean;
	onNewTopic: () => void;
	onNewPrimary: () => void;
	onEdit: () => void;
	onTogglePin: () => void;
	onDelete: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const del = useArmed();
	const isGroup = kind === "group";
	const act = (run: () => void) => () => {
		onClose();
		run();
	};

	return (
		<ProjectMenuPopover point={point} anchor={anchor} className="pi-menu" closeOnLeave onClose={onClose}>
			<button
				type="button"
				className="proj-menu-item"
				title={
					isGroup
						? t("在群里新开一个独立群议题（原主群聊不变）", "Start a new group topic (keeps main group)")
						: t("用该角色配置新开一条独立子话题（原主对话不变）", "Start a new topic with these Role settings (keeps main chat)")
				}
				onClick={act(onNewTopic)}
			>
				＋ {isGroup ? t("新开群议题", "New group topic") : t("新开子话题", "New topic")}
			</button>
			<button
				type="button"
				className="proj-menu-item"
				title={
					isGroup
						? t("开启一条新的主群聊（旧主群聊归入历史）", "Start a fresh main group (moves old one to history)")
						: t("开启一条新的主对话（旧主对话归入历史）", "Start a fresh main chat (moves old one to history)")
				}
				onClick={act(onNewPrimary)}
			>
				★ {isGroup ? t("新建主群聊", "New main group") : t("新建主对话", "New main chat")}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onEdit)}>
				✎ {isGroup ? t("编辑群聊", "Edit group") : t("编辑角色", "Edit Role")}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onTogglePin)}>
				📌 {pinned ? t("取消置顶", "Unpin") : isGroup ? t("置顶群聊", "Pin group") : t("置顶角色", "Pin Role")}
			</button>
			{!builtin ? (
				<button
					type="button"
					className={`proj-menu-item proj-menu-danger${del.armed ? " proj-menu-armed" : ""}`}
					onClick={() =>
						del.run(() => {
							onClose();
							onDelete();
						})
					}
				>
					🗑{" "}
					{del.armed
						? isGroup
							? t("再次点击确认删除群聊", "Click again to delete group")
							: t("再次点击确认删除角色", "Click again to delete Role")
						: isGroup
							? t("删除群聊", "Delete group")
							: t("删除角色", "Delete Role")}
				</button>
			) : null}
		</ProjectMenuPopover>
	);
}
