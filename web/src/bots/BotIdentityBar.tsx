/**
 * 单 Bot 与多 Bot 群聊活跃会话的身份条（**顶栏内联胶囊**，不再是浮窗）：
 *   - `BotBarShell`：渲染在 `.appbar` 右侧入口排里的一颗「胶囊 + 点击弹出的下拉浮层」；
 *     没有绝对定位、没有拖拽把手、没有位置持久化（2026-12-16 改版：用户「这个浮窗巨丑，
 *     可以放标题栏一样的位置，放在最右边」）；
 *   - `BotIdentityBar`：单 Bot 头像、常驻/子话题徽标、工作目录、新话题与调教按钮；
 *   - `BotGroupIdentityBar`：群名称、可点击 `@` 的成员头像排、调度模式快切下拉框、
 *     运行中实时发言队列与「停止全部」刹车按钮。
 *
 * 常驻只留「谁在跑 + 一键停」——其余信息（成员排、调度模式、队列进度）都收进浮层，
 * 不给顶栏增加宽度。
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type {
	BotGroupDispatchMode,
	BotGroupRelayMode,
	BotGroupSpec,
	GroupTurnQueueView,
	SubagentProfileView,
} from "../types.ts";
import { useT } from "../use-language.ts";
import { useWorktrees } from "../use-worktrees.ts";
import { saveBotGroup } from "../ws.ts";
import { BotAvatarBadge, BotGroupAvatar } from "./SidebarBots.tsx";

function shortFolder(path: string | null | undefined): string {
	if (!path) return "";
	const clean = path.replace(/[\\/]+$/, "");
	const parts = clean.split(/[\\/]/);
	return parts[parts.length - 1] || clean;
}

function CaretIcon({ open }: { open: boolean }) {
	return (
		<svg
			className={`bot-bar-caret-svg${open ? " is-open" : ""}`}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			aria-hidden="true"
		>
			<path d="M4.2 6.4 8 10.2l3.8-3.8" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

/**
 * 顶栏里的那颗胶囊 + 它自己的下拉浮层（锚点定位：`position: relative` 在这层，
 * 浮层 `absolute; right: 0; top: 100%+6px`，完全跟着顶栏布局走，不需要 JS 量坐标）。
 */
function BotBarShell({
	className,
	capsule,
	brake,
	tip,
	children,
}: {
	className?: string;
	capsule: ReactNode;
	/** 常驻的那颗刹车（「谁在跑 + 一键停」），必须放在胶囊按钮**外面**（button 不能嵌套） */
	brake?: ReactNode;
	tip: string;
	children: (close: () => void) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const close = useCallback(() => setOpen(false), []);

	useEffect(() => {
		if (!open) return;
		// 点外部 / 按 Esc 关闭
		const onPointerDown = (event: PointerEvent) => {
			if (!rootRef.current?.contains(event.target as Node | null)) setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);

	return (
		<div ref={rootRef} className={`bot-bar-anchor${open ? " is-open" : ""}${className ? ` ${className}` : ""}`}>
			<button
				type="button"
				className="bot-bar-capsule"
				title={tip}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => setOpen((prev) => !prev)}
			>
				{capsule}
				<CaretIcon open={open} />
			</button>
			{brake}
			{open ? (
				<div className="bot-bar-pop" role="dialog" aria-label={tip}>
					{children(close)}
				</div>
			) : null}
		</div>
	);
}

export function BotIdentityBar({
	profile,
	isPrimary,
	workspace,
	onNewTopic,
	onInviteGroup,
	onEdit,
}: {
	profile: SubagentProfileView;
	isPrimary: boolean;
	workspace?: string | null;
	onNewTopic: () => void;
	onInviteGroup?: () => void;
	onEdit: () => void;
}) {
	const t = useT();
	const wt = useWorktrees(workspace);
	const wtBranch = wt.currentWorktree?.detached ? "detached" : (wt.currentWorktree?.branch ?? "");

	return (
		<BotBarShell
			tip={t("点击展开角色操作", "Click to open Role actions")}
			capsule={
				<>
					<BotAvatarBadge profile={profile} size={16} />
					<span className="bot-bar-name">{profile.label}</span>
				</>
			}
		>
			{(close) => (
				<>
					<div className="bot-pop-head">
						<BotAvatarBadge profile={profile} size={20} />
						<span className="bot-pop-name">{profile.label}</span>
						<span className={`bot-identity-tag${isPrimary ? " is-primary" : ""}`}>
							{isPrimary ? t("主对话", "Main chat") : t("子话题", "Topic")}
						</span>
						{workspace ? (
							<span className="bot-identity-cwd" title={workspace}>
								📁 {shortFolder(workspace)}
							</span>
						) : null}
						{wt.isLinkedWorktree ? (
							<span
								className="wt-bot-pill"
								title={t(
									`隔离 Worktree：${wtBranch || shortFolder(workspace)}（${workspace ?? ""}）`,
									`Isolated worktree: ${wtBranch || shortFolder(workspace)} (${workspace ?? ""})`,
								)}
							>
								<span className="wt-bot-pill-tag">WT</span>
								{wtBranch ? <span className="wt-bot-pill-branch">{wtBranch}</span> : null}
							</span>
						) : null}
					</div>
					<div className="bot-pop-actions">
						{onInviteGroup ? (
							<button
								type="button"
								className="bot-identity-btn"
								title={t(
									"以当前角色为首位成员，拉其他角色组建协作群",
									"Start a Group with this Role as the first member",
								)}
								onClick={() => {
									close();
									onInviteGroup();
								}}
							>
								＋{t("拉人建群", "Start group")}
							</button>
						) : null}
						<button
							type="button"
							className="bot-identity-btn"
							title={t("用该角色新开独立子话题（原主对话不变）", "Start a new topic with this Role (keeps main chat)")}
							onClick={() => {
								close();
								onNewTopic();
							}}
						>
							＋ {t("新话题", "New topic")}
						</button>
						<button
							type="button"
							className="bot-identity-btn"
							onClick={() => {
								close();
								onEdit();
							}}
						>
							✎ {t("编辑角色", "Edit Role")}
						</button>
					</div>
				</>
			)}
		</BotBarShell>
	);
}

export function BotGroupIdentityBar({
	group,
	members,
	isPrimary,
	workspace,
	queueView,
	onMentionMember,
	onStopAll,
	onNewTopic,
	onEdit,
}: {
	group: BotGroupSpec;
	members: SubagentProfileView[];
	isPrimary: boolean;
	workspace?: string | null;
	queueView: GroupTurnQueueView | null;
	onMentionMember: (name: string) => void;
	onStopAll: () => void;
	onNewTopic: () => void;
	onEdit: () => void;
}) {
	const t = useT();
	const wt = useWorktrees(workspace);
	const wtBranch = wt.currentWorktree?.detached ? "detached" : (wt.currentWorktree?.branch ?? "");
	const labelOf = (id: string) => members.find((m) => m.id === id)?.label ?? id;
	const isRunning = queueView !== null && (!queueView.state || queueView.state === "running");
	const activeQueue = isRunning ? queueView : null;

	return (
		<BotBarShell
			className="bot-group-identity-bar"
			tip={t("点击展开群聊操作", "Click to open group actions")}
			brake={
				activeQueue ? (
					<button
						type="button"
						className="bot-stop-all-btn bot-stop-mini bot-bar-brake"
						title={t("停止全部", "Stop all")}
						aria-label={t("停止全部", "Stop all")}
						onClick={onStopAll}
					>
						<svg className="bot-stop-svg" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true">
							<rect x="1.5" y="1.5" width="7" height="7" rx="1.4" />
						</svg>
					</button>
				) : null
			}
			capsule={
				<>
					<BotGroupAvatar members={members} size={16} running={isRunning} />
					<span className="bot-bar-name">{group.name}</span>
					{activeQueue ? (
						<>
							<span className="bot-status-dot is-running" aria-hidden="true" />
							<span className="bot-bar-speaking">{labelOf(activeQueue.currentBotId)}</span>
						</>
					) : null}
				</>
			}
		>
			{(close) => (
				<>
					<div className="bot-pop-head">
						<BotGroupAvatar members={members} size={20} running={isRunning} />
						<span className="bot-pop-name">{group.name}</span>
						<span className={`bot-identity-tag${isPrimary ? " is-primary" : ""}`}>
							{isPrimary ? t("主群聊", "Main group") : t("群议题", "Group topic")}
						</span>
						{workspace ? (
							<span className="bot-identity-cwd" title={workspace}>
								📁 {shortFolder(workspace)}
							</span>
						) : null}
						{wt.isLinkedWorktree ? (
							<span
								className="wt-bot-pill"
								title={t(
									`隔离 Worktree：${wtBranch || shortFolder(workspace)}（${workspace ?? ""}）`,
									`Isolated worktree: ${wtBranch || shortFolder(workspace)} (${workspace ?? ""})`,
								)}
							>
								<span className="wt-bot-pill-tag">WT</span>
								{wtBranch ? <span className="wt-bot-pill-branch">{wtBranch}</span> : null}
							</span>
						) : null}
					</div>

					<div className="bot-group-members-strip" aria-label={t("点击成员 @ 提及", "Click member to @mention")}>
						{members.map((member) => {
							const speaking = activeQueue?.currentBotId === member.id;
							return (
								<button
									key={member.id}
									type="button"
									className={`bot-member-chip${speaking ? " is-speaking" : ""}`}
									title={t(`点击 @${member.label}`, `Click to @${member.label}`)}
									onClick={() => {
										close();
										onMentionMember(member.label || member.id);
									}}
								>
									<BotAvatarBadge profile={member} size={16} running={speaking} />
									<span>{member.label}</span>
								</button>
							);
						})}
					</div>

					<div className="bot-pop-actions">
						<select
							className="bot-mode-select"
							value={group.dispatchMode}
							title={t("未 @ 成员时的默认发言调度模式", "Default dispatch mode when no @mention")}
							onChange={(event) => {
								saveBotGroup({ ...group, dispatchMode: event.target.value as BotGroupDispatchMode });
							}}
						>
							<option value="router">{t("智能路由", "Smart router")}</option>
							<option value="mention">{t("仅 @ 点名", "@Mention only")}</option>
							<option value="all">{t("全员表态", "All members")}</option>
							<option value="relay">{t("流水线接力", "Relay")}</option>
						</select>
						<select
							className="bot-mode-select"
							value={group.relayMode ?? "auto"}
							title={t(
								"交棒执行方式：运行中切换将在当前 Bot 结束后生效",
								"Handoff mode: switching mid-turn applies after the current bot finishes",
							)}
							onChange={(event) => {
								saveBotGroup({ ...group, relayMode: event.target.value as BotGroupRelayMode });
							}}
						>
							<option value="auto">{t("自动接力", "Auto relay")}</option>
							<option value="step">{t("单步确认", "Step confirm")}</option>
						</select>
						<button
							type="button"
							className="bot-identity-btn"
							onClick={() => {
								close();
								onNewTopic();
							}}
						>
							＋ {t("新群议题", "New group topic")}
						</button>
						<button
							type="button"
							className="bot-identity-btn"
							onClick={() => {
								close();
								onEdit();
							}}
						>
							✎ {t("群设置", "Settings")}
						</button>
					</div>

					{activeQueue ? (
						<div className="bot-group-queue-bar">
							<span className="bot-status-dot is-running" aria-hidden="true" />
							<span className="bot-queue-text">
								<strong>{labelOf(activeQueue.currentBotId)}</strong> {t("回复中…", "replying…")}
								{activeQueue.queuedBotIds.length > 0
									? ` · ${t("待发言", "Next")}: ${activeQueue.queuedBotIds.map(labelOf).join(" → ")}`
									: ""}
								{activeQueue.maxHops > 0 && activeQueue.hop > 0
									? ` · ${t(`接力 ${activeQueue.hop}/${activeQueue.maxHops}`, `Hop ${activeQueue.hop}/${activeQueue.maxHops}`)}`
									: ""}
							</span>
							<button
								type="button"
								className="bot-stop-all-btn"
								onClick={() => {
									close();
									onStopAll();
								}}
							>
								■ {t("停止全部", "Stop all")}
							</button>
						</div>
					) : null}
				</>
			)}
		</BotBarShell>
	);
}
