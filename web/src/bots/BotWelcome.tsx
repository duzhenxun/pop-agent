/**
 * 常驻 Bot 与多 Bot 群聊的空白迎宾页：
 *   - `BotWelcome`：单 Bot 迎宾页（大头像 + 简介 + 目录/模型芯片 + 快捷开场白）；
 *   - `BotGroupWelcome`：多 Bot 群聊迎宾页（拼贴头像 + 群名 + 可点击 `@` 的成员排 + 调度模式与防互怼护栏说明）。
 */
import type { BotGroupDispatchMode, BotGroupSpec, SubagentProfileView } from "../types.ts";
import { useT } from "../use-language.ts";
import { engineBadgeLabel } from "./engine-models.ts";
import { BotAvatarBadge, BotGroupAvatar } from "./SidebarBots.tsx";

function folderNameOf(path: string | null | undefined): string {
	if (!path) return "";
	const normalized = path.replace(/[\\/]+$/, "");
	const parts = normalized.split(/[\\/]/);
	return parts[parts.length - 1] || path;
}

export function dispatchModeLabel(
	mode: BotGroupDispatchMode,
	t: (zh: string, en?: string) => string,
): string {
	switch (mode) {
		case "mention":
			return t("仅 @ 点名", "@Mention only");
		case "all":
			return t("全员依次表态", "All members");
		case "relay":
			return t("流水线接力", "Relay pipeline");
		default:
			return t("智能路由", "Smart router");
	}
}

export function BotWelcome({
	profile,
	workspace,
	isNewTopic,
	onFillDraft,
	onEdit,
}: {
	profile: SubagentProfileView;
	workspace: string | null;
	isNewTopic: boolean;
	onFillDraft: (text: string) => void;
	onEdit: () => void;
}) {
	const t = useT();
	const starters = (profile.starterPrompts ?? []).filter((item) => item.trim() !== "").slice(0, 2);
	const wsLabel =
		profile.workspaceMode === "none"
			? t("不绑定项目目录", "No project folder")
			: workspace
				? folderNameOf(workspace)
				: t("跟随当前项目", "Follow active project");

	return (
		<div className="bot-welcome">
			<div className="bot-welcome-avatar">
				<BotAvatarBadge profile={profile} size={56} />
			</div>
			<div className="bot-welcome-head">
				<h2 className="bot-welcome-name">{profile.label}</h2>
				<span className="bot-welcome-badge">
					{isNewTopic ? t("新开子话题", "New topic") : t("主对话", "Main chat")}
				</span>
			</div>
			{profile.description ? <p className="bot-welcome-desc">{profile.description}</p> : null}
			<div className="bot-welcome-meta">
				<span className="bot-meta-chip" title={workspace ?? wsLabel}>
					📁 {wsLabel}
				</span>
				{profile.engine ? <span className="bot-meta-chip">⚡ {engineBadgeLabel(profile.engine)}</span> : null}
				{profile.model ? <span className="bot-meta-chip">🧠 {profile.model}</span> : null}
				<button type="button" className="bot-meta-chip bot-meta-btn" onClick={onEdit}>
					✎ {t("编辑角色", "Edit Role")}
				</button>
			</div>
			{starters.length > 0 ? (
				<div className="bot-welcome-starters" role="list" aria-label={t("快捷开场", "Starter prompts")}>
					{starters.map((prompt, index) => (
						<button
							key={`${index}-${prompt.slice(0, 16)}`}
							type="button"
							className="bot-starter-card"
							onClick={() => onFillDraft(prompt)}
						>
							<span className="bot-starter-text">{prompt}</span>
						</button>
					))}
				</div>
			) : null}
		</div>
	);
}

export function BotGroupWelcome({
	group,
	members,
	workspace,
	isNewTopic,
	onMentionMember,
	onEdit,
}: {
	group: BotGroupSpec;
	members: SubagentProfileView[];
	workspace: string | null;
	isNewTopic: boolean;
	onMentionMember: (name: string) => void;
	onEdit: () => void;
}) {
	const t = useT();
	const wsLabel =
		group.workspaceMode === "none"
			? t("纯讨论群", "No folder")
			: workspace
				? folderNameOf(workspace)
				: t("跟随当前项目", "Follow active project");
	const maxHops = group.maxHops ?? 0;

	return (
		<div className="bot-welcome">
			<div className="bot-welcome-avatar">
				<BotGroupAvatar members={members} size={52} />
			</div>
			<div className="bot-welcome-head">
				<h2 className="bot-welcome-name">{group.name}</h2>
				<span className="bot-welcome-badge">
					{isNewTopic ? t("新开群议题", "New group topic") : t("主群聊", "Main group")}
				</span>
			</div>
			{group.description ? <p className="bot-welcome-desc">{group.description}</p> : null}
			<div className="bot-welcome-meta">
				<span className="bot-meta-chip">⚡ {dispatchModeLabel(group.dispatchMode, t)}</span>
				<span className="bot-meta-chip">
					🛡 {maxHops > 0 ? t(`自动接力 ≤${maxHops} 跳`, `Auto-relay ≤${maxHops} hops`) : t("自动接力关闭", "Auto-relay off")}
				</span>
				<span className="bot-meta-chip" title={workspace ?? wsLabel}>
					📁 {wsLabel}
				</span>
				<button type="button" className="bot-meta-chip bot-meta-btn" onClick={onEdit}>
					✎ {t("群设置", "Group settings")}
				</button>
			</div>
			<div className="bot-group-roster" aria-label={t("点击成员快捷 @", "Click a member to @mention")}>
				{members.map((member) => (
					<button
						key={member.id}
						type="button"
						className="bot-roster-pill"
						title={t(`点击在输入框中 @${member.label}`, `Click to @${member.label}`)}
						onClick={() => onMentionMember(member.label || member.id)}
					>
						<BotAvatarBadge profile={member} size={18} />
						<span>@{member.label}</span>
					</button>
				))}
			</div>
		</div>
	);
}
