/**
 * 「子代理」面板：管模板、管开关（**运行记录不在这里**）。
 *
 * 为什么不放运行记录：运行是「这个对话」派生出来的平行任务，放在设置面板里等于看进度
 * 要先开设置。它们现在就在对话区下方的卡片条里（`AgentsRunStrip`），面板只负责
 * 「谁能被委派、用什么工具、最多同时开几个」。
 *
 * 模板的读写走 RPC（与「模型 / 队列」同一套纪律：会话状态进快照，按需的配置操作走上行请求）。
 */
import { useEffect, useRef, useState } from "react";
import { useAppSelector } from "../store.ts";
import { deleteSubagentProfile, saveSubagentProfile, setSubagentSettings } from "../ws.ts";
import type { SubagentProfileView } from "../types.ts";
import { AgentsProfileForm } from "./AgentsProfileForm.tsx";
import { localizeSubagentLabel } from "../subagent-labels.ts";
import { useT } from "../use-language.ts";

/** 左栏（模板）宽度：记住上次拖到哪，下次打开还是这个宽度 */
const LIST_WIDTH_KEY = "pop-agent:agents-list-width";
const LIST_WIDTH_MIN = 168;
const LIST_WIDTH_MAX = 420;
const LIST_WIDTH_DEFAULT = 232;

function clampListWidth(width: number): number {
	return Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, Math.round(width)));
}

export function AgentsPanel() {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);
	const [editing, setEditing] = useState<SubagentProfileView | null>(null);
	/** 两栏之间的分隔线可以左右拖：模板名长短差别很大，固定宽度要么挤要么浪费 */
	const [listWidth, setListWidth] = useState(() => {
		const stored = Number(localStorage.getItem(LIST_WIDTH_KEY));
		return Number.isFinite(stored) && stored > 0 ? clampListWidth(stored) : LIST_WIDTH_DEFAULT;
	});
	const dragging = useRef(false);

	useEffect(() => {
		localStorage.setItem(LIST_WIDTH_KEY, String(listWidth));
	}, [listWidth]);

	/** 拖拽：pointer 事件挂在 document 上，鼠标移出那条线也不会中断 */
	const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		dragging.current = true;
		const startX = event.clientX;
		const startWidth = listWidth;
		const onMove = (moveEvent: PointerEvent) => {
			if (!dragging.current) return;
			setListWidth(clampListWidth(startWidth + (moveEvent.clientX - startX)));
		};
		const onUp = () => {
			dragging.current = false;
			document.removeEventListener("pointermove", onMove);
			document.removeEventListener("pointerup", onUp);
		};
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", onUp);
	};

	const profiles = snapshot?.subagentProfiles ?? [];
	const settings = snapshot?.subagentSettings ?? { enabled: true, concurrency: 4, reusePinnedProfiles: false };
	const reusePinned = settings.reusePinnedProfiles === true;
	/** 引擎有没有子代理能力（老进程 / 未适配的引擎都没有） */
	const capable = snapshot?.engineCapabilities.subagents === true;
	/**
	 * 子代理能不能按「逐工具白名单」隔离：pi 能；codex 是沙箱 + 审批，不能。
	 * false 时面板要讲清楚，别让人以为勾掉 bash 就真的不给 bash。
	 */
	const whitelist = snapshot?.engineCapabilities.subagentToolWhitelist;

	return (
		<div className="agents-panel" style={{ "--agents-list-w": `${listWidth}px` } as React.CSSProperties}>
			{/* 头部永远在：总开关 + 「默认开几个」这两格，就算现在跑不了也要能看见、能改 */}
			<header className="agents-head">
				<span className="agents-hint">
					{whitelist === false
						? t(
								"职责分工（委派说明）· 运行记录看对话下方",
								"Roles as delegation briefs · run history sits below the conversation",
							)
						: t(
								"职责分工与工具白名单 · 运行记录看对话下方",
								"Roles and tool allowlists · run history sits below the conversation",
							)}
				</span>
				<div className="agents-head-actions">
					<label
						className="agents-toggle"
						title={t(
							"关掉之后小队委派工具不再暴露给模型（已存角色保留）",
							"When off, squad delegation tools are hidden from the model (saved roles are kept)",
						)}
					>
						<input
							type="checkbox"
							checked={settings.enabled}
							onChange={(event) => setSubagentSettings({ enabled: event.target.checked })}
						/>
						{t("启用小队协作", "Enable Squad")}
					</label>
					<label
						className="agents-toggle"
						title={t(
							"关闭时每次新任务纯按需动态组队，不自动注入下方已存角色；开启后总指挥可复用勾选了「允许小队委派」的已存角色",
							"When off, every new task builds a pure on-demand squad without auto-injecting saved roles; when on, the orchestrator may reuse saved roles allowed in squad",
						)}
					>
						<input
							type="checkbox"
							checked={reusePinned}
							onChange={(event) => setSubagentSettings({ reusePinnedProfiles: event.target.checked })}
						/>
						{t("允许复用已存角色", "Reuse saved roles")}
					</label>
					<label
						className="agents-toggle agents-toggle-concurrency"
						title={t("最多同时运行几个小队队员，超出的排队", "Max squad members running at once; the rest queue")}
					>
						{t("默认同时开", "Run at most")}
						<select
							value={settings.concurrency}
							onChange={(event) => setSubagentSettings({ concurrency: Number(event.target.value) })}
						>
							{[1, 2, 3, 4, 5, 6, 8, 10, 12].map((count) => (
								<option key={count} value={count}>
									{t(`${count} 个`, `${count}`)}
								</option>
							))}
						</select>
					</label>
				</div>
			</header>

			{!capable ? (
				<div className="agents-banner">
					{snapshot?.engine === "pi" || snapshot?.engine === undefined
						? t(
								"当前服务还没有小队协作能力：更新后请重启一次服务（pop restart），面板里的已存角色不受影响。",
								"This service cannot run squads yet: restart it after updating (pop restart). Saved roles in this panel are unaffected.",
							)
						: t(
								`当前引擎（${snapshot?.engine}）不支持小队协作：切到 pi 原生引擎即可；角色可以先在这里配置。`,
								`The current engine (${snapshot?.engine}) cannot run squads: switch to the native pi engine. Roles can still be configured here.`,
							)}
				</div>
			) : whitelist === false ? (
				<div className="agents-banner">
					{snapshot?.engine === "agy"
						? t(
								"Antigravity 的小队通过原生 define_subagent / invoke_subagent 运行：默认按当前需求纯动态组队；开启上方「允许复用已存角色」后，已启用的角色名称、说明与系统指令会自动注入新会话，工具勾选映射为只读或允许写入（EnableWriteTools），运行进度实时显示在对话下方。",
								"Antigravity runs squads natively via define_subagent / invoke_subagent: tasks assemble a pure on-demand squad by default; when “Reuse saved roles” is enabled above, enabled saved roles are injected into new sessions with read-only vs write access (EnableWriteTools), and live progress appears below the conversation.",
							)
						: t(
								`当前引擎（${snapshot?.engine}）的小队队员由引擎自身发起，隔离依赖引擎沙箱与审批（非逐工具白名单）。默认纯按需动态组队；开启上方「允许复用已存角色」后，已启用的角色「名称 + 说明 + 系统指令」才会注入新会话，运行进度实时显示在对话下方。`,
								`On ${snapshot?.engine}, squad members are spawned by the engine itself and isolated by sandbox + approvals rather than per-tool ticks. Tasks assemble a pure on-demand squad by default; saved roles are injected only when “Reuse saved roles” is enabled above.`,
							)}
				</div>
			) : null}

			<div className="agents-body">
				<section className="agents-col agents-col-profiles">
					<div className="agents-col-head">
						<span>{t(`已存角色 (${profiles.length})`, `Saved Roles (${profiles.length})`)}</span>
						<button
							type="button"
							className="btn btn-tiny btn-primary"
							onClick={() =>
								setEditing({
									id: "",
									label: "",
									description: "",
									systemPrompt:
										"Complete the delegated task thoroughly according to your specialist role. Provide structured, evidence-backed outputs and clearly state any files or artifacts produced.",
									tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
									enabled: true,
									builtin: false,
									showInSidebar: true,
									allowAsSubagent: true,
									workspaceMode: "follow_active",
								})
							}
						>
							+ {t("新建", "New")}
						</button>
					</div>
					{profiles.length === 0 ? (
						<div className="agents-empty">
							<p>{t("当前无已存角色（默认按需动态组队）", "No saved roles (on-demand squad active)")}</p>
							<p className="agents-hint">
								{t(
									"无需预先配置：总指挥会根据你的实际需求（调研、策划、分析、写作、开发等）现场临时生成角色。若有高频复用的专属角色，点「+ 新建」或从指挥室一键「存为角色」。",
									"No pre-configuration needed: the lead orchestrator dynamically spawns roles tailored to each task (research, planning, writing, analysis, coding, etc.). Click “+ New” or save a role from the Command Room to reuse it permanently.",
								)}
							</p>
						</div>
					) : (
						<ul className="agents-profile-list">
							{profiles.map((profile) => (
								<li
									key={profile.id}
									className={`agents-profile${editing?.id === profile.id ? " agents-profile-on" : ""}`}
								>
									<button
										type="button"
										className="agents-profile-main"
										onClick={() => setEditing(profile)}
										title={profile.description ? t(profile.description, profile.descriptionEn) : profile.id}
									>
										<span className="agents-profile-name">
											{localizeSubagentLabel(profile.label, t, profile.id)}
											{profile.showInSidebar ? (
												<em className="agents-badge agents-badge-bot">{t("直聊", "Chat")}</em>
											) : null}
											{profile.builtin ? <em className="agents-badge">{t("内置", "Built-in")}</em> : null}
										</span>
										<span className="agents-profile-desc">
											{profile.description ? t(profile.description, profile.descriptionEn) : profile.id}
										</span>
									</button>
									<label
										className="agents-profile-switch"
										title={profile.enabled ? t("停用", "Disable") : t("启用", "Enable")}
									>
										<input
											type="checkbox"
											checked={profile.enabled}
											onChange={(event) => saveSubagentProfile({ ...profile, enabled: event.target.checked })}
										/>
									</label>
									{profile.builtin ? null : (
										<button
											type="button"
											className="agents-profile-del"
											title={t(
												"删除这个角色（内置角色可另存同名用户文件后再删，以恢复默认）",
												"Delete this role (a built-in role can be restored by deleting the user file with the same name)",
											)}
											onClick={() => deleteSubagentProfile(profile.id)}
										>
											✕
										</button>
									)}
								</li>
							))}
						</ul>
					)}
				</section>

				{/* 可左右拖：双击回到默认宽度（纯界面偏好，存 localStorage） */}
				<div
					className="agents-split"
					role="separator"
					aria-orientation="vertical"
					aria-label={t("调整角色栏宽度", "Resize the roles column")}
					title={t("拖动调整宽度（双击复位）", "Drag to resize (double-click to reset)")}
					onPointerDown={startResize}
					onDoubleClick={() => setListWidth(LIST_WIDTH_DEFAULT)}
				/>

				<section className="agents-col agents-col-runs">
					{editing ? (
						<AgentsProfileForm
							key={`${editing.id}-${editing.builtin}`}
							profile={editing}
							onClose={() => setEditing(null)}
						/>
					) : (
						<div className="agents-empty">
							<p>
								{profiles.length === 0
									? t(
											"默认已启用「按需动态组队」：不需要固定角色就能并行派单。",
											"On-demand dynamic squad is active by default — no fixed roles required.",
										)
									: t(
											"左边点一个已存角色就能改它的指令、工具白名单与模型。",
											"Pick a saved role on the left to edit its instructions, tool allowlist and model.",
										)}
							</p>
							<p className="agents-hint">
								{whitelist === false
									? t(
											"临时生成的角色会自动按「只读调研 / 读写执行」隔离权限；小队队员运行卡片直接显示在对话下方与指挥室拓扑图中。",
											"Dynamic roles are scoped by read-only vs execute capability tiers; live squad member cards appear below the conversation and in the Command Room.",
										)
									: t(
											"临时角色底层按「只读调研 / 读写执行」自动分配工具白名单；如果你想固定某个常用角色的人设、模型或精细工具权限，点左边「+ 新建」存为已存角色即可。",
											"Dynamic roles automatically receive read-only or execute tool allowlists; create a saved role on the left whenever you want fixed instructions, model, or custom tools.",
										)}
							</p>
						</div>
					)}
				</section>
			</div>
		</div>
	);
}
