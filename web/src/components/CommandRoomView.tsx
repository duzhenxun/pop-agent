/**
 * 右侧分栏「指挥室（Command Room）」大屏：
 *   - 上半屏全息拓扑沙盘：顶层【总指挥】大核心 → 动态贝塞尔能量派单连线 → 下层按需生成的【小队工位】3D 星环核心阵列
 *     （空闲且无常驻专家时展示「按需动态组队待命池」，不强塞固定程序员头像）；
 *   - 下半屏动态小队与常驻专家花名册：展示每个角色实时进度，支持临时角色一键「存为常驻」，以及常驻专家按项目休眠/唤醒。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { BotFace } from "../botface/BotFace.tsx";
import {
	buildLiveBotsFromSnapshot,
	expressionForAvailability,
	type BotAgent,
} from "../botface/agent.ts";
import { STATE_LABEL, type BotFaceState } from "../botface/state.ts";
import {
	disabledSubagentsOf,
	resolveCurrentWorkspace,
	toggleProjectSubagent,
	useCommanderMode,
} from "../commander-prefs.ts";
import { basename } from "../path-utils.ts";
import { useAppSelector } from "../store.ts";
import { localizeSubagentLabel } from "../subagent-labels.ts";
import { useT } from "../use-language.ts";
import { saveSubagentProfile, setSubagentSettings, steerSubagent } from "../ws.ts";

const PREVIEW_STATES: readonly { key: "live" | BotFaceState; zh: string; en: string }[] = [
	{ key: "live", zh: "实时", en: "Live" },
	{ key: "thinking", zh: "思考双环", en: "Thinking" },
	{ key: "working", zh: "脉冲执行", en: "Working" },
	{ key: "needs-approval", zh: "待确认", en: "Approval" },
	{ key: "success", zh: "超新星", en: "Burst" },
	{ key: "error", zh: "异常电弧", en: "Error" },
];

const EXAMPLE_ROLES: readonly { zh: string; en: string }[] = [
	{ zh: "调研分析", en: "Research" },
	{ zh: "方案策划", en: "Planning" },
	{ zh: "文案审校", en: "Editorial" },
	{ zh: "数据洞察", en: "Data Analyst" },
	{ zh: "开发实现", en: "Builder" },
];

const READONLY_TOOLS = ["read", "grep", "find", "ls"];
const EXECUTE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

function slugForPinnedRole(bot: BotAgent): string {
	const raw = (bot.id.includes("::")
		? bot.id.slice(bot.id.indexOf("::") + 2)
		: bot.id.replace(/^dynamic:/, "")
	)
		.trim()
		.toLowerCase();
	const ascii = raw
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/i, "")
		.replace(/-+/g, "-")
		.replace(/-$/g, "")
		.slice(0, 48);
	if (ascii && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ascii)) return ascii;
	let hash = 0;
	const source = bot.name || bot.id;
	for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) | 0;
	return `role-${Math.abs(hash).toString(36).slice(0, 8) || "custom"}`;
}

function inferToolsForRole(bot: BotAgent): string[] {
	const text = `${bot.name} ${bot.role}`.toLowerCase();
	if (/readonly|research|scout|audit|review|调研|侦察|分析|检索|审校|审查|评审|复核|只读/.test(text)) {
		return [...READONLY_TOOLS];
	}
	return [...EXECUTE_TOOLS];
}

export function CommandRoomView({
	active = true,
	focusBotId,
}: {
	active?: boolean;
	focusBotId?: string | null;
}) {
	const t = useT();
	const snapshot = useAppSelector((s) => s.snapshot);
	const connection = useAppSelector((s) => s.connection);
	const newSession = useAppSelector((s) => s.newSession);
	const pendingNewChat = useAppSelector((s) => s.pendingNewChat);

	const isNewSession = Boolean(newSession || pendingNewChat);
	const activeConvId = isNewSession ? null : (snapshot?.active.conversationId ?? null);
	const commanderOn = useCommanderMode(activeConvId, isNewSession);

	const [selectedId, setSelectedId] = useState<string>("__main__");
	const [previewState, setPreviewState] = useState<"live" | BotFaceState>("live");
	const [now, setNow] = useState(() => Date.now());
	const [lastMainDoneAt, setLastMainDoneAt] = useState<number | null>(null);
	const [steeringBotId, setSteeringBotId] = useState<string | null>(null);
	const [steerDraft, setSteerDraft] = useState("");

	useEffect(() => {
		if (focusBotId) {
			setSelectedId(focusBotId);
			setPreviewState("live");
		}
	}, [focusBotId]);

	const workspace = useMemo(
		() => resolveCurrentWorkspace(snapshot, newSession?.workspace),
		[snapshot, newSession?.workspace],
	);
	const projectName = useMemo(
		() => (workspace ? basename(workspace) || workspace : t("当前工作区", "Current workspace")),
		[workspace, t],
	);
	const projectDisabledIds = useMemo(
		() => disabledSubagentsOf(snapshot, workspace),
		[snapshot, workspace],
	);

	// 监测主会话从运行到完成的瞬间，触发超新星庆祝回弹
	const mainRunningStatus = useMemo(() => {
		if (!snapshot || !activeConvId) return "idle" as const;
		const perConv = snapshot.runningByConversation[activeConvId];
		if (perConv) return perConv.status;
		if (snapshot.running.conversationId === activeConvId) return snapshot.running.status;
		return "idle" as const;
	}, [snapshot, activeConvId]);

	const prevConvRef = useRef<string | null>(activeConvId);
	const prevStatusRef = useRef(mainRunningStatus);
	useEffect(() => {
		if (prevConvRef.current !== activeConvId) {
			prevConvRef.current = activeConvId;
			prevStatusRef.current = mainRunningStatus;
			setLastMainDoneAt(null);
			return;
		}
		const wasWorking =
			prevStatusRef.current === "streaming" || prevStatusRef.current === "awaiting_approval";
		if (wasWorking && mainRunningStatus === "idle") {
			const doneAt = Date.now();
			setLastMainDoneAt(doneAt);
			setNow(doneAt);
		}
		prevStatusRef.current = mainRunningStatus;
	}, [activeConvId, mainRunningStatus]);

	const entries = useMemo(
		() =>
			buildLiveBotsFromSnapshot(
				snapshot,
				{
					suppressSessionState: isNewSession,
					lastMainDoneAt,
					now,
					projectDisabledIds,
				},
				t,
			),
		[snapshot, isNewSession, lastMainDoneAt, now, projectDisabledIds, t],
	);

	const needsTick = useMemo(
		() =>
			active &&
			entries.some(
				(e) =>
					e.runtime.activeCount > 0 ||
					(e.runtime.holdUntil !== undefined && now < e.runtime.holdUntil),
			),
		[active, entries, now],
	);

	useEffect(() => {
		if (!needsTick) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [needsTick]);

	const activeBotsCount = useMemo(
		() => entries.filter((e) => e.bot.availability === "ready" && e.runtime.activeCount > 0).length,
		[entries],
	);

	useEffect(() => {
		if (activeBotsCount > 0 && previewState !== "live") {
			setPreviewState("live");
		}
	}, [activeBotsCount, previewState]);

	const mainEntry = entries[0] ?? null;
	const squadEntries = useMemo(() => entries.slice(1), [entries]);
	const reusePinned = snapshot?.subagentSettings?.reusePinnedProfiles === true;
	const reusableSavedCount = useMemo(
		() => (snapshot?.subagentProfiles ?? []).filter((p) => p.enabled && p.allowAsSubagent !== false).length,
		[snapshot?.subagentProfiles],
	);
	const pinnedLabels = useMemo(
		() =>
			new Set(
				(snapshot?.subagentProfiles ?? []).flatMap((p) => [
					p.id.toLowerCase(),
					p.label.toLowerCase(),
					localizeSubagentLabel(p.label, t, p.id).toLowerCase(),
				]),
			),
		[snapshot?.subagentProfiles, t],
	);

	const pinDynamicRole = (bot: BotAgent) => {
		const id = slugForPinnedRole(bot);
		const tools = inferToolsForRole(bot);
		const isReadOnly = !tools.includes("edit") && !tools.includes("write") && !tools.includes("bash");
		saveSubagentProfile({
			id,
			label: bot.name,
			description: bot.role || bot.name,
			systemPrompt: isReadOnly
				? `You act as the specialist role "${bot.name}". Focus on read-only research, analysis, synthesis, or independent review (${bot.role || bot.name}). Do not modify files; report concise, evidence-backed findings.`
				: `You act as the specialist role "${bot.name}". Complete the delegated work thoroughly (${bot.role || bot.name}), verify your deliverables, and report clear outcomes.`,
			...(bot.shape ? { shape: bot.shape } : {}),
			tools,
			enabled: true,
			allowAsSubagent: true,
			builtin: false,
		});
	};

	if (!snapshot) {
		return (
			<div className="cmd-room cmd-room-empty">
				{connection === "connecting"
					? t("正在连接服务端快照…", "Connecting to server snapshot…")
					: t("未连接服务端", "Disconnected from server")}
			</div>
		);
	}

	const mainUsable = mainEntry ? mainEntry.bot.availability === "ready" : true;
	const mainLiveState: BotFaceState = mainEntry
		? mainUsable
			? mainEntry.runtime.state
			: expressionForAvailability(mainEntry.bot.availability)
		: "idle";
	const mainShownState: BotFaceState =
		previewState !== "live" && selectedId === "__main__" ? previewState : mainLiveState;

	const anySquadRunning = squadEntries.some(
		(e) => e.bot.availability === "ready" && e.runtime.activeCount > 0,
	);
	const mainRoleTitle = commanderOn
		? t("总指挥 · 按需创建子代理并统筹交付", "Lead Orchestrator · Spawns on-demand subagents")
		: t("当前引擎 · 单兵直连模式", "Current Engine · Direct solo mode");

	const gridCols = Math.min(5, Math.max(1, squadEntries.length));

	return (
		<div className="cmd-room">
			{/* 上半区：深空全息拓扑指挥沙盘 */}
			<section className="cmd-stage" aria-label={t("指挥拓扑沙盘", "Subagent Topology")}>
				{/* 顶层中央：总指挥核心 */}
				<div
					className={`cmd-lead-card${selectedId === "__main__" ? " is-selected" : ""}${commanderOn ? " is-commander" : ""}`}
					onClick={() => setSelectedId("__main__")}
				>
					<div className="cmd-lead-badge">
						{commanderOn ? t("总指挥 LEAD", "ORCHESTRATOR") : t("单兵 SOLO", "SOLO AGENT")}
					</div>
					{active ? (
						<BotFace
							state={mainShownState}
							hue={mainEntry?.bot.hue ?? 212}
							shape="circle"
							size={114}
							trackPointer
							clickable
						/>
					) : null}
					<div className="cmd-lead-name">
						{mainEntry?.bot.name}
						<span className="cmd-lead-model">{mainEntry?.bot.model ?? ""}</span>
					</div>
					<div className="cmd-lead-status">
						{previewState !== "live" && selectedId === "__main__"
							? t(
									`特效预览 · ${STATE_LABEL[mainShownState].zh}`,
									`Preview · ${STATE_LABEL[mainShownState].en}`,
								)
							: anySquadRunning
								? t("正在调度子代理并行执行…", "Dispatching & monitoring active subagents…")
								: (mainEntry?.runtime.detail ?? mainRoleTitle)}
					</div>
				</div>

				{/* 中间层：总指挥 → 各子代理工位的动态贝塞尔能量连线；0 成员时画一条虚线引导到按需待命池 */}
				{squadEntries.length > 0 ? (
					<div className="cmd-links-wrap" aria-hidden="true">
						<svg
							className="cmd-links-svg"
							viewBox="0 0 1000 92"
							preserveAspectRatio="none"
						>
							{squadEntries.map(({ bot, runtime }, idx) => {
								const usable = bot.availability === "ready";
								const isRunning = usable && runtime.activeCount > 0;
								const isDone = usable && runtime.state === "success";
								const isErr = usable && runtime.state === "error";
								const isTransientSettled =
									(bot.kind === "dynamic" || bot.kind === "delegated") &&
									!isRunning &&
									!isDone &&
									!isErr;
								if (isTransientSettled) return null;

								const isWrappedRow = squadEntries.length > gridCols && idx >= gridCols;
								if (isWrappedRow) return null;

								const colIdx = idx % gridCols;
								const targetX = ((colIdx + 0.5) / gridCols) * 1000;
								const d = `M 500 2 C 500 48, ${targetX.toFixed(1)} 40, ${targetX.toFixed(1)} 90`;
								const hue = bot.hue ?? 200;
								const baseStroke = isRunning
									? `hsla(${hue}, 95%, 68%, 0.55)`
									: isDone
										? "rgba(52, 211, 153, 0.65)"
										: isErr
											? "rgba(248, 113, 113, 0.38)"
											: !usable
												? "rgba(148, 163, 184, 0.07)"
												: "rgba(148, 163, 184, 0.14)";
								const baseWidth = isRunning ? 2.4 : isDone ? 2.2 : isErr ? 1.3 : 1.1;
								const baseDash = isRunning || isDone ? undefined : isErr ? "4 5" : "3 6";

								return (
									<g key={bot.id}>
										<path
											d={d}
											fill="none"
											stroke={baseStroke}
											strokeWidth={baseWidth}
											strokeDasharray={baseDash}
										/>
										{isRunning ? (
											<path
												d={d}
												fill="none"
												stroke={`hsla(${hue}, 100%, 82%, 0.95)`}
												strokeWidth={3}
												strokeLinecap="round"
												className="cmd-link-flow"
											/>
										) : isDone ? (
											<path
												d={d}
												fill="none"
												stroke="rgba(110, 231, 183, 0.95)"
												strokeWidth={2.6}
												strokeLinecap="round"
												className="cmd-link-flow-return"
											/>
										) : null}
									</g>
								);
							})}
						</svg>
					</div>
				) : (
					<div className="cmd-links-wrap cmd-links-wrap-idle" aria-hidden="true">
						<svg className="cmd-links-svg" viewBox="0 0 1000 56" preserveAspectRatio="none">
							<path
								d="M 500 2 L 500 54"
								fill="none"
								stroke="rgba(125, 211, 252, 0.28)"
								strokeWidth="1.6"
								strokeDasharray="4 6"
							/>
						</svg>
					</div>
				)}

				{/* 下层阵列：有动态/常驻角色时展示发光核心阵列；否则展示「按需动态组队待命池」 */}
				{squadEntries.length > 0 ? (
					<div
						className="cmd-squad-grid"
						style={{
							gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
						}}
					>
						{squadEntries.map(({ bot, runtime }) => {
							const usable = bot.availability === "ready";
							const liveState: BotFaceState = usable
								? runtime.state
								: expressionForAvailability(bot.availability);
							const isSelected = selectedId === bot.id;
							const shownState: BotFaceState =
								previewState !== "live" && isSelected ? previewState : liveState;
							const isBusy = usable && runtime.activeCount > 0;
							const isSettledDynamic =
								(bot.kind === "dynamic" || bot.kind === "delegated") &&
								usable &&
								runtime.activeCount === 0 &&
								shownState === "idle";
							const faceState: BotFaceState =
								isSettledDynamic && !isSelected && previewState === "live" ? "sleeping" : shownState;
							const nodeStateText = !usable
								? bot.projectDisabled
									? t("已停用", "Disabled")
									: t("未就绪", "Off")
								: previewState !== "live" && isSelected
									? t(STATE_LABEL[shownState].zh, STATE_LABEL[shownState].en)
									: isBusy
										? runtime.liveSummary || t(STATE_LABEL[shownState].zh, STATE_LABEL[shownState].en)
										: isSettledDynamic
											? t("已完成", "Done")
											: t(STATE_LABEL[shownState].zh, STATE_LABEL[shownState].en);

							return (
								<button
									key={bot.id}
									type="button"
									className={`cmd-node${isSelected ? " is-selected" : ""}${isBusy ? " is-busy" : ""}${isSettledDynamic ? " is-settled" : ""}${!usable ? " is-disabled" : ""}`}
									onClick={() => setSelectedId(bot.id)}
									title={bot.role}
								>
									{bot.kind === "dynamic" ? (
										<span className="cmd-node-tag">{t("临时", "Ad-hoc")}</span>
									) : null}
									{usable && runtime.activeCount > 1 ? (
										<span className="cmd-node-parallel">×{runtime.activeCount}</span>
									) : null}
									<div className="cmd-node-core">
										{active ? (
											<BotFace
												state={faceState}
												hue={bot.hue}
												shape={bot.shape}
												sigilSeed={bot.sigilSeed}
												size={52}
												trackPointer={isSelected && usable}
												clickable={usable}
											/>
										) : null}
									</div>
									<span className="cmd-node-name">{bot.name}</span>
									<span className="cmd-node-state" title={isBusy ? runtime.detail : undefined}>
										{nodeStateText}
									</span>
								</button>
							);
						})}
					</div>
				) : (
					<div className="cmd-dynamic-dock">
						<div className="cmd-dynamic-dock-title">
							{t("按需创建子代理 · 不固定职业角色", "On-Demand Subagents · No Fixed Roles")}
						</div>
						<div className="cmd-dynamic-dock-sub">
							{t(
								"下达任务后，总指挥将按当下需求实时生成专属角色并在此连线协作",
								"Send a task and the lead will dynamically spawn tailored specialists here",
							)}
						</div>
						<div className="cmd-dynamic-examples" aria-hidden="true">
							{EXAMPLE_ROLES.map((item) => (
								<span key={item.en} className="cmd-dynamic-example-pill">
									{t(item.zh, item.en)}
								</span>
							))}
						</div>
					</div>
				)}

				{/* 舞台底部：空闲特效试玩切换胶囊（针对当前选中的核心） */}
				<div className="cmd-preview-bar">
					{PREVIEW_STATES.map((item) => {
						const isCur = previewState === item.key;
						return (
							<button
								key={item.key}
								type="button"
								className={`cmd-preview-pill${isCur ? " is-active" : ""}`}
								onClick={() => setPreviewState(item.key)}
							>
								{t(item.zh, item.en)}
							</button>
						);
					})}
				</div>
			</section>

			{/* 下半区：本轮动态子代理与常驻专家明细 */}
			<section className="cmd-roster">
				<div className="cmd-roster-head">
					<div className="cmd-roster-head-row">
						<span>
							{squadEntries.length > 0
								? t(`本轮子代理（${projectName}）`, `Current Subagents (${projectName})`)
								: t(`按需子代理 · 权限底座（${projectName}）`, `On-Demand Subagents · Capability Tiers (${projectName})`)}
						</span>
						{reusableSavedCount > 0 || reusePinned ? (
							<label
								className={`cmd-reuse-toggle${reusePinned ? " is-on" : ""}`}
								title={t(
									"关闭时每次新任务纯按需创建子代理，不自动注入已存角色；开启后允许总指挥复用已存角色",
									"When off, every new task spawns ad-hoc subagents without injecting saved roles; when on, saved roles can be reused",
								)}
							>
								<input
									type="checkbox"
									checked={reusePinned}
									onChange={(event) => setSubagentSettings({ reusePinnedProfiles: event.target.checked })}
								/>
								<span>
									{reusableSavedCount > 0
										? t(`允许复用已存角色（${reusableSavedCount}）`, `Reuse saved roles (${reusableSavedCount})`)
										: t("允许复用已存角色", "Reuse saved roles")}
								</span>
							</label>
						) : null}
					</div>
					<span className="cmd-roster-hint">
						{squadEntries.length > 0
							? reusePinned
								? t(
										"临时角色随当前任务按需生成，好用的可一键「存为角色」；已存角色可按项目单独启用或停用",
										"Ad-hoc roles spawn per task and can be saved as reusable roles; saved roles can be enabled or disabled per project",
									)
								: t(
										"当前为纯按需模式：仅展示本轮按需求临时生成的子代理，不会自动带入已存角色",
										"Pure on-demand mode: only ad-hoc subagents spawned for this turn appear here without injecting saved roles",
									)
							: t(
									"角色名称与职责完全按当前任务临时生成，底层由两档领域无关的安全权限底座隔离",
									"Role names and personas are created on the fly per task, guarded by two domain-neutral permission tiers",
								)}
					</span>
				</div>

				{squadEntries.length === 0 ? (
					<div className="cmd-tiers-grid">
						<div className="cmd-tier-card">
							<div className="cmd-tier-head">
								<span className="cmd-tier-dot cmd-tier-dot-ro" />
								<strong>{t("只读调研底座", "Read-only Tier")}</strong>
								<span className="cmd-badge cmd-badge-tier">{t("只读", "readonly")}</span>
							</div>
							<div className="cmd-tier-desc">
								{t(
									"适合信息检索、资料分析、竞品调研、方案评审与独立审校，严禁修改文件或执行变更命令。",
									"For research, reading, analysis, synthesis, and independent review — cannot edit files or run mutating commands.",
								)}
							</div>
						</div>
						<div className="cmd-tier-card">
							<div className="cmd-tier-head">
								<span className="cmd-tier-dot cmd-tier-dot-rw" />
								<strong>{t("读写执行底座", "Execute Tier")}</strong>
								<span className="cmd-badge cmd-badge-tier">{t("执行", "execute")}</span>
							</div>
							<div className="cmd-tier-desc">
								{t(
									"适合文档起草、数据处理、脚本执行、代码开发与构建验证，具备完整工作区读写权限。",
									"For drafting deliverables, data processing, running scripts/commands, coding, and verification with full workspace access.",
								)}
							</div>
						</div>
					</div>
				) : (
					<div className="cmd-roster-list">
						{squadEntries.map(({ bot, runtime }) => {
							const usable = bot.availability === "ready";
							const shown: BotFaceState = usable
								? runtime.state
								: expressionForAvailability(bot.availability);
							const isSelected = selectedId === bot.id;
							const isBusy = usable && runtime.activeCount > 0;
							const isSettledDynamic =
								(bot.kind === "dynamic" || bot.kind === "delegated") &&
								usable &&
								runtime.activeCount === 0 &&
								shown === "idle";
							const canSteerNow = isBusy && runtime.canSteer === true && Boolean(runtime.activeRunId);
							const isSteeringThis = canSteerNow && steeringBotId === bot.id;
							const idleLabel = t(STATE_LABEL.idle.zh, STATE_LABEL.idle.en);
							const rosterStatusText = !usable
								? (bot.reason ?? t(STATE_LABEL[shown].zh, STATE_LABEL[shown].en))
								: isSettledDynamic && (!runtime.detail || runtime.detail === idleLabel)
									? t("已完成", "Done")
									: runtime.detail;
							const canToggleProject =
								bot.kind === "subagent" && bot.enabled && Boolean(workspace);
							const isActiveInProject = !bot.projectDisabled && bot.enabled;
							const alreadyPinned =
								bot.kind === "dynamic" &&
								(pinnedLabels.has(bot.name.toLowerCase()) ||
									pinnedLabels.has(slugForPinnedRole(bot).toLowerCase()));

							const modelText = bot.model
								? bot.inheritedModel
									? t(`${bot.model}（跟随会话）`, `${bot.model} (session)`)
									: bot.model
								: t("跟随会话模型", "Session model");
							const toolsText =
								bot.tools === null
									? bot.kind === "dynamic"
										? t("按需权限底座", "Dynamic tier")
										: t("引擎沙箱", "Engine sandbox")
									: t(`${bot.tools.length} 个工具`, `${bot.tools.length} tools`);

							const rosterHueColor =
								shown === "error"
									? "hsl(352, 88%, 60%)"
									: shown === "needs-approval"
										? "hsl(38, 92%, 58%)"
										: usable
											? `hsl(${bot.hue ?? 210}, 90%, 60%)`
											: "var(--border-strong)";

							return (
								<div
									key={bot.id}
									className={`cmd-roster-row${isSelected ? " is-selected" : ""}${isBusy ? " is-busy" : ""}${!usable ? " is-disabled" : ""}`}
									onClick={() => setSelectedId(bot.id)}
								>
									<span
										className="cmd-roster-hue"
										style={{ background: rosterHueColor }}
									/>
									<div className="cmd-roster-main">
										<div className="cmd-roster-top">
											<strong>{bot.name}</strong>
											<span className="cmd-roster-meta">
												{bot.engine} · {modelText} · {toolsText}
											</span>
											{bot.kind === "dynamic" ? (
												<span className="cmd-badge cmd-badge-dynamic">
													{t("临时", "Ad-hoc")}
												</span>
											) : null}
											{bot.kind === "delegated" ? (
												<span className="cmd-badge cmd-badge-delegated">
													{t("跨引擎", "Engine")}
												</span>
											) : null}
											{bot.kind === "subagent" ? (
												<span className="cmd-badge cmd-badge-pinned">
													{t("已存", "Saved")}
												</span>
											) : null}
											{usable && runtime.activeCount > 1 ? (
												<span className="cmd-badge cmd-badge-parallel">
													{t(`并行 ×${runtime.activeCount}`, `×${runtime.activeCount} parallel`)}
												</span>
											) : null}
										</div>
										<div className="cmd-roster-role">{bot.role}</div>
										<div className={`cmd-roster-status state-${shown}`}>
											<span>{rosterStatusText}</span>
											{runtime.lastSteer ? (
												<span className="cmd-roster-steer-badge" title={runtime.lastSteer}>
													↪ {t(`已纠偏：${runtime.lastSteer}`, `Steered: ${runtime.lastSteer}`)}
												</span>
											) : null}
										</div>
										{isSteeringThis && runtime.activeRunId ? (
											<form
												className="cmd-roster-steer-form"
												onClick={(e) => e.stopPropagation()}
												onSubmit={(e) => {
													e.preventDefault();
													const clean = steerDraft.trim();
													if (!clean || !runtime.activeRunId) return;
													steerSubagent(runtime.activeRunId, clean);
													setSteerDraft("");
													setSteeringBotId(null);
												}}
											>
												<input
													type="text"
													className="cmd-roster-steer-input"
													value={steerDraft}
													onChange={(e) => setSteerDraft(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Escape") {
															e.stopPropagation();
															setSteeringBotId(null);
														}
													}}
													placeholder={t(
														"输入一句话纠偏指令，回车发送…",
														"Send a quick steer instruction, press Enter…",
													)}
													autoFocus
												/>
												<button
													type="submit"
													className="cmd-roster-steer-send"
													disabled={steerDraft.trim() === ""}
												>
													{t("发送", "Send")}
												</button>
											</form>
										) : null}
									</div>

									<div className="cmd-roster-actions">
										{canSteerNow ? (
											<button
												type="button"
												className={`cmd-project-switch cmd-steer-trigger${isSteeringThis ? " is-active" : ""}`}
												onClick={(e) => {
													e.stopPropagation();
													if (isSteeringThis) {
														setSteeringBotId(null);
													} else {
														setSteeringBotId(bot.id);
														setSteerDraft("");
													}
												}}
												title={t(
													`向运行中的「${bot.name}」发送中途纠偏指令`,
													`Send a mid-run steer instruction to "${bot.name}"`,
												)}
											>
												{t("纠偏", "Steer")}
											</button>
										) : null}

										{bot.kind === "dynamic" ? (
											<button
												type="button"
												className={`cmd-project-switch${alreadyPinned ? " is-on" : ""}`}
												disabled={alreadyPinned}
												onClick={(e) => {
													e.stopPropagation();
													if (!alreadyPinned) pinDynamicRole(bot);
												}}
												title={
													alreadyPinned
														? t("已保存为可复用角色", "Already saved as a reusable role")
														: t(
																`将「${bot.name}」存为角色，方便后续对话复用`,
																`Save "${bot.name}" as a reusable role for future chats`,
															)
												}
											>
												{alreadyPinned ? t("已存角色", "Saved") : t("存为角色", "Save Role")}
											</button>
										) : null}

										{bot.kind === "subagent" ? (
											<button
												type="button"
												className={`cmd-project-switch${isActiveInProject ? " is-on" : ""}`}
												disabled={!canToggleProject}
												onClick={(e) => {
													e.stopPropagation();
													if (canToggleProject) {
														toggleProjectSubagent(workspace, bot.id);
													}
												}}
												title={
													!bot.enabled
														? t(
																"该角色已在「角色」面板中停用，请在「角色」面板管理",
																"Disabled globally; manage it in the Roles panel",
															)
														: isActiveInProject
															? t(
																	`点击在本项目停用「${bot.name}」（不参与派单，可在「角色」面板管理）`,
																	`Click to disable "${bot.name}" for this project (manage in the Roles panel)`,
																)
															: t(
																	`点击在 ${projectName} 启用「${bot.name}」（可在「角色」面板管理）`,
																	`Click to enable "${bot.name}" for ${projectName} (manage in the Roles panel)`,
																)
												}
											>
												{isActiveInProject ? t("启用", "Enabled") : t("停用", "Disabled")}
											</button>
										) : null}
									</div>
								</div>
							);
						})}
					</div>
				)}
			</section>
		</div>
	);
}
