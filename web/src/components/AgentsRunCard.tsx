/**
 * 一条子代理运行的卡片（对话区下方的卡片条用；结果就地展开，不去面板里翻）。
 *
 * 数字口径与顶栏浮层一致（`subagent-view.ts` 的同一套函数）：耗时 / token / 花费
 * 三处显示必须能对上，否则用户会怀疑是不是两个东西。
 */
import { useState } from "react";
import { BotFace } from "../botface/BotFace.tsx";
import { faceStateForSubagentRun, resolveSubagentVisualIdentity } from "../botface/agent.ts";
import { requestOpenCommandRoom } from "../commander-prefs.ts";
import { interruptSubagent, steerSubagent } from "../ws.ts";
import type { SubagentProfileView, SubagentRunView } from "../types.ts";
import { tailSegments } from "../path-utils.ts";
import { StatusDot, compact, costText, duration, isActive, statusLabel } from "../subagent-view.tsx";
import { useT } from "../use-language.ts";
import { formatElapsedSeconds } from "../lib/duration-label.ts";
import { EngineLogo, engineKeyFromSubagentProfile } from "./EngineLogo.tsx";
import { formatDelegatedCardTitle } from "../delegated-display.ts";
import { localizeSubagentLabel } from "../subagent-labels.ts";

/** 会话文件路径太长：只显示末尾几段（完整路径在 title 里） */
function shortPath(path: string): string {
	return tailSegments(path, 3);
}

export function AgentsRunCard({
	run,
	now,
	queueHint,
	engine = "",
	pinnedProfileIds,
	pinnedProfile,
}: {
	run: SubagentRunView;
	now: number;
	/** 排队中的补充说明（第几位 / 并发上限）—— 只有 queued 才用得上 */
	queueHint?: string;
	/** 当前主会话引擎名（用于与指挥室共享单一视觉身份计算） */
	engine?: string;
	/** 当前已存角色 ID 集合（与指挥室共用分组键判定） */
	pinnedProfileIds?: ReadonlySet<string>;
	/** 若命中已存角色模板，补齐模板显式轮廓与默认名 */
	pinnedProfile?: Pick<SubagentProfileView, "label" | "shape">;
}) {
	const [open, setOpen] = useState(false);
	const [steerOpen, setSteerOpen] = useState(false);
	const [steerText, setSteerText] = useState("");
	const t = useT();
	const active = isActive(run);
	const canSteer = run.status === "running" && run.canSteer === true;
	const text = run.status === "failed" ? (run.error ?? "") : (run.result ?? "");
	const tool = run.activeTool;
	const delegatedEngine = engineKeyFromSubagentProfile(run.profile);
	const effectiveRun = pinnedProfile
		? {
				profile: run.profile,
				label: run.label || pinnedProfile.label,
				shape: run.shape ?? pinnedProfile.shape,
			}
		: run;
	const visual = resolveSubagentVisualIdentity(effectiveRun, engine, pinnedProfileIds);
	const displayLabel = delegatedEngine ? run.label : localizeSubagentLabel(run.label, t, run.profile);
	const displayTitle = formatDelegatedCardTitle(delegatedEngine ? run : { ...run, label: displayLabel });
	const cardStatusText = run.status === "completed" ? t("完成", "Done") : statusLabel(run.status);
	const statParts: string[] = [];
	if (run.toolCalls) statParts.push(t(`${run.toolCalls} 次工具`, `${run.toolCalls} tool calls`));
	if (run.tokens?.total) statParts.push(`${compact(run.tokens.total)} tokens`);
	if (run.cost) statParts.push(costText(run.cost));
	/** 卡片标题就是一个按钮：点它展开/收起（不用先去找下面那颗小按钮） */
	const toggle = () => setOpen((value) => !value);
	return (
		<li className={`agents-run agents-strip-card agents-run-${run.status}`}>
			<div className="agents-run-head">
				{delegatedEngine ? (
					<span className="agents-run-logo-wrap" title={run.label}>
						<EngineLogo engine={delegatedEngine} size={14} className="agents-run-logo" />
					</span>
				) : (
					<button
						type="button"
						className="agents-run-core-avatar"
						onClick={() => requestOpenCommandRoom(visual.botId)}
						title={t(`${displayLabel} · 点击在指挥室查看`, `${displayLabel} · Click to view in Command Room`)}
					>
						<BotFace
							state={faceStateForSubagentRun(run, now)}
							hue={visual.hue}
							shape={visual.shape}
							sigilSeed={visual.sigilSeed}
							size={24}
							trackPointer={false}
							clickable={false}
						/>
					</button>
				)}
				<button
					type="button"
					className="agents-run-title agents-run-open"
					title={`${run.task}\n\n${t("点一下看它现在在跑什么", "Click to see what it is doing right now")}`}
					aria-expanded={open}
					onClick={toggle}
				>
					{displayTitle}
				</button>
			</div>
			{run.status === "queued" ? (
				<div className="agents-run-queue">
					<span aria-hidden="true">⏳</span>
					<span>
						{queueHint ?? t("排队中：等前面跑完就会自动开", "Queued: it starts as soon as an earlier one finishes")}
					</span>
				</div>
			) : null}
			<div className="agents-run-meta">
				<span className={delegatedEngine ? "agents-run-agent-label" : undefined}>{displayLabel}</span>
				{delegatedEngine && run.model ? (
					<>
						<span>·</span>
						<span className="agents-run-meta-model" title={run.model}>
							{run.model}
						</span>
					</>
				) : null}
				<span>·</span>
				<span className="agents-run-meta-time">{duration(run, now)}</span>
			</div>
			{statParts.length > 0 ? (
				<div className="agents-run-stats">
					{statParts.map((part, index) => (
						<span key={part}>
							{index > 0 ? "· " : ""}
							{part}
						</span>
					))}
				</div>
			) : null}
			{/* 跑着的时候：一行「此刻在跑哪个工具」—— 不展开也能看出它在动 */}
			{active && tool ? (
				<div className="agents-run-now" title={tool.argsSummary}>
					<span aria-hidden="true">⚙</span>
					<span className="agents-run-now-name">{tool.name}</span>
					<span className="agents-run-now-args">{tool.argsSummary}</span>
				</div>
			) : null}
			{run.lastSteer ? (
				<div className="agents-run-steer-hint" title={run.lastSteer}>
					↪ {t(`已发纠偏：${run.lastSteer}`, `Steered: ${run.lastSteer}`)}
				</div>
			) : null}
			<div className="agents-run-foot">
				{text || active ? (
					<button type="button" className="agents-run-toggle" onClick={toggle}>
						{open
							? t("收起", "Hide")
							: active
								? t("看它现在在干什么", "See what it is doing")
								: t("查看结果", "View result")}
					</button>
				) : null}
				<span className="agents-run-foot-right">
					<span className={`agents-run-status agents-status-${run.status}`}>
						<StatusDot status={run.status} />
						{cardStatusText}
					</span>
					{canSteer ? (
						<button
							type="button"
							className={`btn btn-tiny agents-run-steer-btn${steerOpen ? " is-active" : ""}`}
							onClick={() => setSteerOpen((value) => !value)}
							title={t("向运行中的队员发送中途纠偏指令", "Send a mid-run steer instruction to this squad member")}
						>
							{t("纠偏", "Steer")}
						</button>
					) : null}
					{active ? (
						<button
							type="button"
							className="btn btn-tiny agents-run-stop"
							onClick={() => interruptSubagent(run.id)}
							title={
								run.status === "queued"
									? t("取消排队（不动已开跑的）", "Drop it from the queue (running ones keep going)")
									: t("停掉该队员（不影响主对话）", "Stop this squad member (the main chat keeps going)")
							}
						>
							{run.status === "queued" ? t("取消", "Cancel") : t("停止", "Stop")}
						</button>
					) : null}
				</span>
			</div>
			{canSteer && steerOpen ? (
				<form
					className="agents-run-steer-bar"
					onSubmit={(event) => {
						event.preventDefault();
						const clean = steerText.trim();
						if (!clean) return;
						steerSubagent(run.id, clean);
						setSteerText("");
						setSteerOpen(false);
					}}
				>
					<input
						type="text"
						className="agents-run-steer-input"
						value={steerText}
						onChange={(event) => setSteerText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.stopPropagation();
								setSteerOpen(false);
							}
						}}
						placeholder={t("输入纠偏指令，回车发送…", "Type steer instruction, press Enter…")}
						autoFocus
					/>
					<button
						type="submit"
						className="btn btn-tiny btn-primary"
						disabled={steerText.trim() === ""}
					>
						{t("发送", "Send")}
					</button>
				</form>
			) : null}
			{(text || active) && open ? (
				<>
					{text ? (
						<pre className="agents-run-body">{text}</pre>
					) : (
						<pre className="agents-run-body agents-run-body-empty">
							{t(
								"还没有输出（模型还在想 / 正在跑工具）",
								"Nothing yet — the model is still thinking or running a tool",
							)}
						</pre>
					)}
					{active && tool ? (
						<div className="agents-run-tool">
							<span aria-hidden="true">⚙</span>{" "}
							{t(
								`正在跑 ${tool.name} · ${formatElapsedSeconds((now - tool.startedAt) / 1000)}`,
								`running ${tool.name} · ${formatElapsedSeconds((now - tool.startedAt) / 1000)}`,
							)}
						</div>
					) : null}
					{run.sessionPath ? (
						<div className="agents-run-path" title={run.sessionPath}>
							{t("会话文件：", "Session file: ")}
							{shortPath(run.sessionPath)}
						</div>
					) : null}
				</>
			) : null}
		</li>
	);
}
