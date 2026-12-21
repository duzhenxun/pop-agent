/**
 * 新建 / 编辑多 Bot 群聊弹窗：
 *   - 群名称、简介；
 *   - 勾选 ≥2 位成员 Bot，支持上移/下移调整「流水线接力 / 全员表态」发言顺序；
 *   - 选择默认调度模式（智能路由 / 仅 @ 点名 / 全员表态 / 流水线接力）；
 *   - 配置 Bot 间互相 @ 自动接力跳数上限（`maxHops`，0 = 关闭自动接力，防刷屏与互怼）；
 *   - 工作目录策略（跟随当前项目 / 绑定固定目录 / 不绑定）。
 */
import { useMemo, useState } from "react";
import { useAppSelector } from "../store.ts";
import type {
	BotGroupDispatchMode,
	BotGroupRelayMode,
	BotGroupSpec,
	BotWorkspaceMode,
	SubagentProfileView,
} from "../types.ts";
import { useT } from "../use-language.ts";
import { saveBotGroup } from "../ws.ts";
import { BotFloatingModal } from "./BotFloatingModal.tsx";
import { BotAvatarBadge } from "./SidebarBots.tsx";

export function BotGroupModal({
	group,
	isNew = false,
	onClose,
}: {
	group: BotGroupSpec;
	isNew?: boolean;
	onClose: () => void;
}) {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);
	const allBots = useMemo(
		() => (snapshot?.subagentProfiles ?? []).filter((p) => p.enabled),
		[snapshot?.subagentProfiles],
	);
	const knownProjects = useMemo(() => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const project of snapshot?.piProjects ?? []) {
			if (project.cwd && !seen.has(project.cwd)) {
				seen.add(project.cwd);
				out.push(project.cwd);
			}
		}
		if (snapshot?.files?.root && !seen.has(snapshot.files.root)) {
			out.unshift(snapshot.files.root);
		}
		return out;
	}, [snapshot?.piProjects, snapshot?.files?.root]);

	const [name, setName] = useState(group.name);
	const [description, setDescription] = useState(group.description ?? "");
	const [memberIds, setMemberIds] = useState<string[]>(group.memberBotIds);
	const [dispatchMode, setDispatchMode] = useState<BotGroupDispatchMode>(group.dispatchMode);
	const [relayMode, setRelayMode] = useState<BotGroupRelayMode>(group.relayMode ?? "auto");
	const [maxHops, setMaxHops] = useState<number>(group.maxHops ?? 0);
	const [workspaceMode, setWorkspaceMode] = useState<BotWorkspaceMode>(group.workspaceMode ?? "follow_active");
	const [workspace, setWorkspace] = useState<string>(group.workspace ?? "");

	const profileMap = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);
	const selectedMembers: SubagentProfileView[] = memberIds
		.map((id) => profileMap.get(id))
		.filter((b): b is SubagentProfileView => b !== undefined);

	const toggleMember = (botId: string) => {
		setMemberIds((prev) => (prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId]));
	};

	const moveMember = (index: number, delta: -1 | 1) => {
		setMemberIds((prev) => {
			const target = index + delta;
			if (target < 0 || target >= prev.length) return prev;
			const next = [...prev];
			const [moved] = next.splice(index, 1);
			if (moved) next.splice(target, 0, moved);
			return next;
		});
	};

	const canSave = name.trim() !== "" && memberIds.length >= 2;

	const handleSave = () => {
		if (!canSave) return;
		const id =
			group.id.trim() ||
			`grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		saveBotGroup({
			id,
			name: name.trim(),
			...(description.trim() ? { description: description.trim() } : {}),
			memberBotIds: memberIds,
			dispatchMode,
			relayMode,
			maxHops: Math.min(6, Math.max(0, Math.round(maxHops))),
			workspaceMode,
			...(workspaceMode === "fixed" && workspace.trim() ? { workspace: workspace.trim() } : {}),
		});
		onClose();
	};

	const modalTitle = isNew
		? t("新建群聊", "New Group")
		: t(`编辑群聊 · ${group.name}`, `Edit Group · ${group.name}`);

	return (
		<BotFloatingModal storageKey="group" title={modalTitle} onClose={onClose}>
			<div className="agents-form">
						<div className="agents-form-row">
							<label className="agents-field">
								<span>{t("群名称", "Group name")}</span>
								<input
									value={name}
									onChange={(event) => setName(event.target.value)}
									placeholder={t("活动方案评审群 / 故障排查群", "Design Review / Incident Squad")}
								/>
							</label>
							<label className="agents-field">
								<span>{t("群简介（可选）", "Description (optional)")}</span>
								<input
									value={description}
									onChange={(event) => setDescription(event.target.value)}
									placeholder={t("产品拆需求 → 后端评架构 → 安全做复核", "Product → Backend → Security")}
								/>
							</label>
						</div>

						<div className="agents-field">
							<span>
								{t(
									`选择群成员（至少 2 位，当前已选 ${memberIds.length} 位）`,
									`Select members (at least 2, selected ${memberIds.length})`,
								)}
							</span>
							{allBots.length < 2 ? (
								<div className="bot-group-warn">
									{t(
										"可用角色不足 2 个，请先在左侧「Bots ＋」中新建。",
										"Fewer than 2 roles available. Create at least 2 roles first via Bots +.",
									)}
								</div>
							) : (
								<div className="bot-member-grid">
									{allBots.map((bot) => {
										const checked = memberIds.includes(bot.id);
										return (
											<button
												key={bot.id}
												type="button"
												className={`bot-member-pick${checked ? " is-selected" : ""}`}
												onClick={() => toggleMember(bot.id)}
											>
												<BotAvatarBadge profile={bot} size={20} />
												<span className="bot-member-pick-name">{bot.label}</span>
												<span className="bot-member-pick-check" aria-hidden="true">
													{checked ? "✓" : "＋"}
												</span>
											</button>
										);
									})}
								</div>
							)}
						</div>

						{selectedMembers.length > 0 ? (
							<div className="agents-field">
								<span>
									{t(
										"成员发言顺序（流水线接力 / 全员表态按此顺序执行）",
										"Speaking order (used by relay & all-members modes)",
									)}
								</span>
								<div className="bot-order-list">
									{selectedMembers.map((bot, idx) => (
										<div key={bot.id} className="bot-order-item">
											<span className="bot-order-index">{idx + 1}</span>
											<BotAvatarBadge profile={bot} size={18} />
											<span className="bot-order-name">{bot.label}</span>
											<span className="bot-order-desc">{bot.description || bot.id}</span>
											<div className="bot-order-btns">
												<button
													type="button"
													className="bot-row-btn"
													disabled={idx === 0}
													title={t("上移", "Move up")}
													onClick={() => moveMember(idx, -1)}
												>
													↑
												</button>
												<button
													type="button"
													className="bot-row-btn"
													disabled={idx === selectedMembers.length - 1}
													title={t("下移", "Move down")}
													onClick={() => moveMember(idx, 1)}
												>
													↓
												</button>
											</div>
										</div>
									))}
								</div>
							</div>
						) : null}

						<div className="agents-form-row bot-group-dispatch-row">
							<label className="agents-field bot-group-dispatch-field">
								<span>{t("未 @ 成员时的默认调度模式", "Default dispatch mode (when no @mention)")}</span>
								<select
									value={dispatchMode}
									onChange={(event) => setDispatchMode(event.target.value as BotGroupDispatchMode)}
								>
									<option value="router">{t("智能路由（自动挑 1–2 位最对口成员）", "Smart router (pick 1–2 best members)")}</option>
									<option value="mention">{t("仅 @ 点名发言（最省 Token）", "@Mention only (strict)")}</option>
									<option value="all">{t("全员依次表态（评审/脑暴）", "All members in order (review)")}</option>
									<option value="relay">{t("流水线接力（按上方顺序衔接）", "Relay pipeline (in order above)")}</option>
								</select>
							</label>
							<label
								className="agents-field bot-group-hops-field"
								title={t(
									"auto = 满足跳数上限时自动接力；step = 每次交棒停在底部等用户点「继续」",
									"auto = continue automatically within hop limit; step = pause for confirmation on each handoff",
								)}
							>
								<span>{t("交棒执行方式", "Handoff mode")}</span>
								<select
									value={relayMode}
									onChange={(event) => setRelayMode(event.target.value as BotGroupRelayMode)}
								>
									<option value="auto">{t("自动接力", "Auto relay")}</option>
									<option value="step">{t("单步确认", "Step confirm")}</option>
								</select>
							</label>
							<label
								className="agents-field bot-group-hops-field"
								title={t(
									"允许角色在回复中通过 handoff 协议自动唤醒下一位成员的最大跳数；0 = 关闭自动接力（停在底部等确认）",
									"Max auto-relay hops on handoff; 0 = disable auto-relay (pause for confirmation)",
								)}
							>
								<span>{t("角色间自动接力上限", "Auto-relay max hops")}</span>
								<select value={maxHops} onChange={(event) => setMaxHops(Number(event.target.value))}>
									<option value={0}>{t("0（关闭，防互怼最稳）", "0 (Off, safest)")}</option>
									<option value={1}>{t("1 跳", "1 hop")}</option>
									<option value={2}>{t("2 跳（推荐协作）", "2 hops (recommended)")}</option>
									<option value={3}>{t("3 跳", "3 hops")}</option>
									<option value={4}>{t("4 跳", "4 hops")}</option>
									<option value={6}>{t("6 跳（上限）", "6 hops (max)")}</option>
								</select>
							</label>
						</div>

						<div className="agents-form-row">
							<label className="agents-field">
								<span>{t("工作目录策略", "Working folder policy")}</span>
								<select
									value={workspaceMode}
									onChange={(event) => {
										const next = event.target.value as BotWorkspaceMode;
										setWorkspaceMode(next);
										if (next === "fixed" && !workspace && knownProjects[0]) setWorkspace(knownProjects[0]);
									}}
								>
									<option value="follow_active">{t("跟随当前活跃项目", "Follow active project")}</option>
									<option value="fixed">{t("绑定固定目录", "Bind fixed folder")}</option>
									<option value="none">{t("不绑定项目（纯讨论群）", "No folder (discussion)")}</option>
								</select>
							</label>
							{workspaceMode === "fixed" ? (
								<label className="agents-field">
									<span>{t("固定工作目录", "Fixed folder path")}</span>
									<input
										list="bot-group-workspace-options"
										value={workspace}
										onChange={(event) => setWorkspace(event.target.value)}
										placeholder="/path/to/project"
									/>
									<datalist id="bot-group-workspace-options">
										{knownProjects.map((cwd) => (
											<option key={cwd} value={cwd} />
										))}
									</datalist>
								</label>
							) : null}
						</div>

						<div className="agents-form-actions">
							<span className="agents-hint">
								{t(
									"显式 @成员 始终最高优先；内置反自叫、Ping-Pong 互怼熔断与一键停止护栏",
									"Explicit @mentions always take priority; built-in anti-loop & instant stop guardrails",
								)}
							</span>
							<div className="agents-form-action-btns">
								<button type="button" className="btn btn-tiny" onClick={onClose}>
									{t("取消", "Cancel")}
								</button>
								<button type="button" className="btn btn-tiny btn-primary" disabled={!canSave} onClick={handleSave}>
									{t("保存群聊", "Save group")}
								</button>
							</div>
						</div>
					</div>
		</BotFloatingModal>
	);
}
