/**
 * 左侧「Bots」可折叠区块（统一承载单聊常驻 Bots 与多 Bot 协作群聊）：
 *   - 置于「置顶会话」下方、「项目」上方，独立于顶栏主引擎；
 *   - 标题行：`▸ Bots` + `[＋ 新建 Bot]` + `[👥 新建群聊]`；
 *   - 单击行本体：直接进入该 Bot / 群聊的新建对话迎宾页（不默认跳进第一条历史会话）；
 *   - 点右侧「＋」：新开独立子话题/议题，原常驻保持不变；
 *   - 点行首小三角 `▸`：就地展开该 Bot / 群聊名下的历史会话；
 *   - 支持统一拖拽排序与置顶。
 */
import { useState, type DragEvent } from "react";
import { BotFace } from "../botface/BotFace.tsx";
import { hueForBotIdentity } from "../botface/agent.ts";
import { shapeForBotIdentity } from "../botface/shapes.ts";
import type { MenuPoint } from "../components/ProjectMenuPopover.tsx";
import { startBotChat, startBotGroupChat, useAppSelector } from "../store.ts";
import type { BotGroupSpec, PiSessionSummary, SubagentProfileView } from "../types.ts";
import { useT } from "../use-language.ts";
import { deleteBotGroup, deleteSubagentProfile, patchBotPrefs } from "../ws.ts";
import { BotMenu } from "./BotMenu.tsx";
import { engineBadgeLabel } from "./engine-models.ts";
import { reorderBotIds, type BotSidebarEntry } from "./groups.ts";

const BOTS_OPEN_KEY = "pop-agent:sidebar-bots-open";
const BOTS_EXPANDED_KEY = "pop-agent:sidebar-bots-expanded";

function readBotsOpen(): boolean {
	try {
		return localStorage.getItem(BOTS_OPEN_KEY) !== "0";
	} catch {
		return true;
	}
}

function readBotsExpanded(): Record<string, boolean> {
	try {
		const raw = localStorage.getItem(BOTS_EXPANDED_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, boolean> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === "boolean") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

export function BotAvatarBadge({
	profile,
	size = 20,
	running = false,
}: {
	profile: SubagentProfileView;
	size?: number;
	running?: boolean;
}) {
	if (profile.avatar?.kind === "emoji" && profile.avatar.value) {
		return (
			<span
				className={`bot-avatar-emoji${running ? " is-running" : ""}`}
				style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.72)) }}
				aria-hidden="true"
			>
				{profile.avatar.value}
			</span>
		);
	}
	const shape = shapeForBotIdentity(
		profile.id,
		profile.label,
		profile.avatar?.kind === "botface" ? profile.avatar.shape : profile.shape,
	);
	const hue = hueForBotIdentity(profile.id || profile.label);
	return (
		<span className="bot-avatar-face" style={{ width: size, height: size }} aria-hidden="true">
			<BotFace
				state={running ? "working" : "idle"}
				hue={hue}
				shape={shape}
				sigilSeed={profile.label || profile.id}
				size={size}
				trackPointer={false}
				clickable={false}
			/>
		</span>
	);
}

/** 群聊拼贴头像（最多 4 格微缩成员徽章） */
export function BotGroupAvatar({
	members,
	size = 22,
	running = false,
}: {
	members: SubagentProfileView[];
	size?: number;
	running?: boolean;
}) {
	const shown = members.slice(0, 4);
	const cellSize = Math.max(9, Math.floor((size - 4) / 2));
	return (
		<span
			className={`bot-group-avatar${running ? " is-running" : ""}`}
			style={{ width: size, height: size }}
			aria-hidden="true"
		>
			{shown.length > 0 ? (
				shown.map((member) => (
					<span key={member.id} className="bot-group-avatar-cell">
						{member.avatar?.kind === "emoji" && member.avatar.value ? (
							<span style={{ fontSize: Math.max(8, Math.round(cellSize * 0.85)) }}>{member.avatar.value}</span>
						) : (
							<span
								className="bot-group-avatar-dot"
								style={{ background: `hsl(${hueForBotIdentity(member.id || member.label)} 78% 58%)` }}
							/>
						)}
					</span>
				))
			) : (
				<span className="bot-group-avatar-fallback">👥</span>
			)}
		</span>
	);
}

export function SidebarBots({
	entries,
	activeId,
	onCreateBot,
	onCreateGroup,
	onEditBot,
	onEditGroup,
	renderBotSession,
	onClearUnseen: _onClearUnseen,
}: {
	entries: BotSidebarEntry[];
	activeId: string | null;
	onCreateBot: () => void;
	onCreateGroup?: () => void;
	onEditBot: (profile: SubagentProfileView) => void;
	onEditGroup?: (group: BotGroupSpec) => void;
	renderBotSession: (
		session: PiSessionSummary,
		options: { botId?: string; groupId?: string; isPrimary: boolean },
	) => React.ReactNode;
	onClearUnseen: (conversationId: string) => void;
}) {
	const t = useT();
	const activeNewBotId = useAppSelector((state) => state.newSession?.botId ?? null);
	const activeNewGroupId = useAppSelector((state) => state.newSession?.groupId ?? null);
	const [botsOpen, setBotsOpen] = useState<boolean>(readBotsOpen);
	const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>(readBotsExpanded);
	const [menu, setMenu] = useState<{ key: string; point: MenuPoint; anchor: HTMLElement | null } | null>(null);
	const [dragKey, setDragKey] = useState<string | null>(null);
	const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);

	const toggleSection = () => {
		setBotsOpen((prev) => {
			const next = !prev;
			try {
				localStorage.setItem(BOTS_OPEN_KEY, next ? "1" : "0");
			} catch {
				// ignore
			}
			return next;
		});
	};

	const toggleExpand = (key: string) => {
		setExpandedKeys((prev) => {
			const next = { ...prev, [key]: !prev[key] };
			try {
				localStorage.setItem(BOTS_EXPANDED_KEY, JSON.stringify(next));
			} catch {
				// ignore
			}
			return next;
		});
	};

	// 点击 Bot 行或群聊主题行默认打开新建对话页，不自动选中第一条历史会话
	const openNewPage = (entry: BotSidebarEntry) => {
		if (entry.kind === "bot") {
			startBotChat(entry.profile.id, { setAsPrimary: !entry.primarySession });
		} else {
			startBotGroupChat(entry.group.id, { setAsPrimary: !entry.primarySession });
		}
	};

	const togglePinKey = (orderKey: string) => {
		patchBotPrefs((current) => {
			const exists = current.pinned.includes(orderKey);
			return {
				...current,
				pinned: exists ? current.pinned.filter((id) => id !== orderKey) : [orderKey, ...current.pinned],
			};
		});
	};

	const handleDropOnEntry = (targetKey: string, after: boolean) => {
		if (!dragKey || dragKey === targetKey) return;
		const currentKeys = entries.map((e) => e.orderKey);
		const nextOrder = reorderBotIds(currentKeys, dragKey, targetKey, after);
		patchBotPrefs((current) => ({ ...current, order: nextOrder }));
	};

	const onRowDragOver = (event: DragEvent<HTMLDivElement>, key: string) => {
		if (!dragKey || dragKey === key) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		const rect = event.currentTarget.getBoundingClientRect();
		const after = event.clientY > rect.top + rect.height / 2;
		setDropTarget((prev) => (prev?.key === key && prev.after === after ? prev : { key, after }));
	};

	return (
		<section className="bots-section" aria-label="Bots">
			<div className="sidebar-head bots-section-head">
				<button
					type="button"
					className="sidebar-title"
					title={botsOpen ? t("收起 Bots", "Collapse Bots") : t("展开 Bots", "Expand Bots")}
					aria-expanded={botsOpen}
					onClick={toggleSection}
				>
					<span className={`sidebar-title-caret${botsOpen ? " sidebar-title-caret-open" : ""}`} aria-hidden="true" />
					<span className="sidebar-title-label">Bots</span>
				</button>
				<button
					type="button"
					className="sidebar-icon sidebar-icon-inline"
					title={t("新建 Bot（独立运行，切换引擎不受影响）", "New Bot (independent of Engine switching)")}
					aria-label={t("新建 Bot", "New Bot")}
					onClick={() => {
						if (!botsOpen) toggleSection();
						onCreateBot();
					}}
				>
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M8 3.2v9.6M3.2 8h9.6" />
					</svg>
				</button>
				{onCreateGroup ? (
					<button
						type="button"
						className="sidebar-icon sidebar-icon-inline"
						title={t("新建群聊（支持 @点名 / 智能路由 / 接力）", "New Group (@mention / router / relay)")}
						aria-label={t("新建群聊", "New Group")}
						onClick={() => {
							if (!botsOpen) toggleSection();
							onCreateGroup();
						}}
					>
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<circle cx="5.8" cy="5.8" r="2.2" />
							<circle cx="10.8" cy="6.2" r="1.9" />
							<path d="M2.4 12.6c.4-2 1.8-3 3.4-3s3 1 3.4 3" />
							<path d="M9.4 9.9c1.5.1 2.7 1 3.1 2.7" />
						</svg>
					</button>
				) : null}
				<button
					type="button"
					className="sidebar-row-fill"
					aria-hidden="true"
					tabIndex={-1}
					onClick={toggleSection}
				/>
			</div>

			{botsOpen && entries.length > 0 ? (
				<div className="bots-list" role="list">
					{entries.map((entry) => {
						const key = entry.orderKey;
						const expanded = Boolean(expandedKeys[key]);
						const hasHistory = entry.sessions.length > 0;
						const isNewPageActive =
							(entry.kind === "bot" && activeNewBotId === entry.profile.id) ||
							(entry.kind === "group" && activeNewGroupId === entry.group.id);
						const hasActiveChild =
							!isNewPageActive &&
							activeNewBotId === null &&
							activeNewGroupId === null &&
							entry.sessions.some((item) => item.id === activeId);
						const isDropBefore = dropTarget?.key === key && !dropTarget.after;
						const isDropAfter = dropTarget?.key === key && dropTarget.after;
						const displayName = entry.kind === "bot" ? entry.profile.label : entry.group.name;
						const rowTitle =
							entry.sessions.length > 0
								? t(
										`${displayName} · 点击新建对话（展开左侧三角可看 ${entry.sessions.length} 条历史）`,
										`${displayName} · Click for new chat (expand caret for ${entry.sessions.length} chats)`,
									)
								: t(`${displayName} · 点击新建对话`, `${displayName} · Click to start a new chat`);

						return (
							<div
								key={key}
								role="listitem"
								className={`bot-group${isDropBefore ? " is-drop-before" : ""}${isDropAfter ? " is-drop-after" : ""}`}
								draggable
								onDragStart={(event) => {
									setDragKey(key);
									event.dataTransfer.effectAllowed = "move";
									event.dataTransfer.setData("text/plain", key);
								}}
								onDragOver={(event) => onRowDragOver(event, key)}
								onDragLeave={(event) => {
									if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
										setDropTarget((prev) => (prev?.key === key ? null : prev));
									}
								}}
								onDrop={(event) => {
									event.preventDefault();
									const rect = event.currentTarget.getBoundingClientRect();
									handleDropOnEntry(key, event.clientY > rect.top + rect.height / 2);
									setDragKey(null);
									setDropTarget(null);
								}}
								onDragEnd={() => {
									setDragKey(null);
									setDropTarget(null);
								}}
							>
								<div
									className={`bot-row${isNewPageActive ? " is-active" : ""}${hasActiveChild ? " has-active-child" : ""}`}
									onContextMenu={(event) => {
										event.preventDefault();
										setMenu({
											key,
											point: { x: event.clientX, y: event.clientY },
											anchor: event.currentTarget,
										});
									}}
								>
									<button
										type="button"
										className={`bot-expand-btn${expanded ? " is-open" : ""}${hasHistory ? "" : " is-empty"}`}
										disabled={!hasHistory}
										title={
											hasHistory
												? expanded
													? t("收起历史会话", "Collapse sessions")
													: t(`展开历史会话（${entry.sessions.length}）`, `Expand sessions (${entry.sessions.length})`)
												: undefined
										}
										aria-label={t("展开或收起历史会话", "Toggle sessions")}
										aria-expanded={hasHistory ? expanded : undefined}
										onClick={(event) => {
											event.stopPropagation();
											if (hasHistory) toggleExpand(key);
										}}
									>
										<span className="bot-expand-caret" aria-hidden="true" />
									</button>

									<button
										type="button"
										className="bot-main-btn"
										title={rowTitle}
										onClick={() => openNewPage(entry)}
									>
										{entry.kind === "bot" ? (
											<BotAvatarBadge profile={entry.profile} size={20} running={entry.running} />
										) : (
											<BotGroupAvatar members={entry.members} size={20} running={entry.running} />
										)}
										<span className="bot-name">{displayName}</span>
										{entry.kind === "bot" && entry.profile.engine && entry.profile.engine !== "pi" ? (
											<span
												className="bot-engine-badge"
												title={t(`执行引擎：${engineBadgeLabel(entry.profile.engine)}`, `Engine: ${engineBadgeLabel(entry.profile.engine)}`)}
											>
												{engineBadgeLabel(entry.profile.engine)}
											</span>
										) : null}
										{entry.kind === "group" ? (
											<span className="bot-group-count" title={t(`${entry.members.length} 位成员`, `${entry.members.length} members`)}>
												{entry.members.length}
											</span>
										) : null}
										{entry.pinned ? (
											<span className="bot-pin-mark" title={t("已置顶", "Pinned")} aria-hidden="true">
												📌
											</span>
										) : null}
										{entry.running ? (
											<span className="bot-status-dot is-running" title={t("正在回复…", "Running…")} />
										) : entry.unseen ? (
											<span className="bot-status-dot is-unseen" title={t("有未读回复", "Unread reply")} />
										) : null}
									</button>

									<div className="bot-row-actions">
										<button
											type="button"
											className="bot-row-btn"
											title={
												entry.kind === "group"
													? t("新开群议题（原主群聊不变）", "New group topic (keeps main group)")
													: t("新开子话题（原主对话不变）", "New topic (keeps main chat)")
											}
											aria-label={entry.kind === "group" ? t("新开群议题", "New group topic") : t("新开子话题", "New topic")}
											onClick={(event) => {
												event.stopPropagation();
												if (entry.kind === "bot") startBotChat(entry.profile.id, { setAsPrimary: false });
												else startBotGroupChat(entry.group.id, { setAsPrimary: false });
											}}
										>
											＋
										</button>
										<button
											type="button"
											className="bot-row-btn"
											title={t("更多操作", "More actions")}
											aria-label={t("更多操作", "More actions")}
											onClick={(event) => {
												event.stopPropagation();
												const rect = event.currentTarget.getBoundingClientRect();
												setMenu({
													key,
													point: { x: rect.left, y: rect.bottom + 2 },
													anchor: event.currentTarget.closest(".bot-row") as HTMLElement | null,
												});
											}}
										>
											⋯
										</button>
									</div>
								</div>

								{menu?.key === key ? (
									<BotMenu
										kind={entry.kind}
										point={menu.point}
										anchor={menu.anchor}
										pinned={entry.pinned}
										builtin={entry.kind === "bot" ? entry.profile.builtin : false}
										onNewTopic={() => {
											if (entry.kind === "bot") startBotChat(entry.profile.id, { setAsPrimary: false });
											else startBotGroupChat(entry.group.id, { setAsPrimary: false });
										}}
										onNewPrimary={() => {
											if (entry.kind === "bot") startBotChat(entry.profile.id, { setAsPrimary: true });
											else startBotGroupChat(entry.group.id, { setAsPrimary: true });
										}}
										onEdit={() => {
											if (entry.kind === "bot") onEditBot(entry.profile);
											else onEditGroup?.(entry.group);
										}}
										onTogglePin={() => togglePinKey(key)}
										onDelete={() => {
											if (entry.kind === "bot") deleteSubagentProfile(entry.profile.id);
											else deleteBotGroup(entry.group.id);
										}}
										onClose={() => setMenu(null)}
									/>
								) : null}

								{expanded && hasHistory ? (
									<div className="bot-sessions">
										{entry.sessions.map((session) =>
											renderBotSession(session, {
												...(entry.kind === "bot" ? { botId: entry.profile.id } : { groupId: entry.group.id }),
												isPrimary: entry.primarySession?.id === session.id,
											}),
										)}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			) : null}
		</section>
	);
}
