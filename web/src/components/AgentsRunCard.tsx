/**
 * 单条委派 / 子代理任务行（全宽紧凑流式设计，点击主区展开查看实时进度与 Markdown 结果）。
 *
 * 交互结构：主展开按钮 `.agents-run-main`（原生 `<button>`）与右侧操作区 `.agents-run-actions`（纠偏 / 停止）
 * 为兄弟节点，绝不嵌套交互元素，确保键盘 Tab / Enter / Space 操作按钮与展开完全独立无干扰。
 */
import { memo, useState } from "react";
import { BotFace } from "../botface/BotFace.tsx";
import { faceStateForSubagentRun, resolveSubagentVisualIdentity } from "../botface/agent.ts";
import { interruptSubagent, steerSubagent } from "../ws.ts";
import type { SubagentProfileView, SubagentRunView } from "../types.ts";
import { tailSegments } from "../path-utils.ts";
import { StatusDot, compact, costText, duration, isActive, statusLabel } from "../subagent-view.tsx";
import { useT } from "../use-language.ts";
import { formatElapsedSeconds } from "../lib/duration-label.ts";
import { EngineLogo, engineKeyFromSubagentProfile } from "./EngineLogo.tsx";
import { formatDelegatedCardTitle } from "../delegated-display.ts";
import { localizeSubagentLabel } from "../subagent-labels.ts";
import { Markdown } from "./Markdown.tsx";

function shortPath(path: string): string {
	return tailSegments(path, 3);
}

/** 剥掉冗余的 `provider/` 前缀（如 `openrouter/anthropic/claude-sonnet-4` → `claude-sonnet-4`），完整 ID 放 title */
function shortModelName(model: string): string {
	const trimmed = model.trim();
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * 规范化子代理输出正文：兼容历史日志里被截断的 JSON 字符串片段（以 `"` 开头且含字面量 `\n`），
 * 还原真实换行后再交给 Markdown 渲染，保证标题、列表与代码块正常排版。
 */
function normalizeSubagentOutput(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "") return "";
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed.trim();
		} catch {
			// 继续走容错反转义
		}
	}
	const looksJsonFragment =
		(trimmed.startsWith('"') && (trimmed.includes("\\n") || trimmed.includes("<truncated "))) ||
		(!trimmed.includes("\n") && (trimmed.match(/\\n/g)?.length ?? 0) >= 2);
	if (!looksJsonFragment) return trimmed;
	let body = trimmed.startsWith('"') ? trimmed.slice(1) : trimmed;
	if (body.endsWith('"') && !body.endsWith('\\"')) {
		body = body.slice(0, -1);
	}
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		if (ch === "\\" && i + 1 < body.length) {
			const next = body[i + 1]!;
			if (next === "n") {
				out += "\n";
				i += 1;
				continue;
			}
			if (next === "r") {
				if (body[i + 2] === "\\" && body[i + 3] === "n") i += 2;
				out += "\n";
				i += 1;
				continue;
			}
			if (next === "t") {
				out += "\t";
				i += 1;
				continue;
			}
			if (next === '"' || next === "\\" || next === "/") {
				out += next;
				i += 1;
				continue;
			}
		}
		out += ch;
	}
	return out.trim();
}

function stripLeadingLabelPrefix(title: string, label: string): string {
	const cleanTitle = title.trim();
	const cleanLabel = label.trim();
	if (!cleanTitle || !cleanLabel) return cleanTitle;
	if (cleanTitle.startsWith(cleanLabel)) {
		const rest = cleanTitle.slice(cleanLabel.length).replace(/^[\s：:·•—-]+/, "").trim();
		if (rest) return rest;
	}
	return cleanTitle;
}

export const AgentsRunCard = memo(function AgentsRunCard({
	run,
	now,
	queueHint,
	engine = "",
	pinnedProfileIds,
	pinnedProfile,
}: {
	run: SubagentRunView;
	now: number;
	queueHint?: string;
	engine?: string;
	pinnedProfileIds?: ReadonlySet<string>;
	pinnedProfile?: Pick<SubagentProfileView, "label" | "shape">;
}) {
	const [open, setOpen] = useState(false);
	const [steerOpen, setSteerOpen] = useState(false);
	const [steerText, setSteerText] = useState("");
	const t = useT();

	const active = isActive(run);
	const canSteer = run.status === "running" && run.canSteer === true;
	const text = normalizeSubagentOutput(run.status === "failed" ? (run.error ?? "") : (run.result ?? ""));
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
	const rawTitle = stripLeadingLabelPrefix(
		formatDelegatedCardTitle(delegatedEngine ? run : { ...run, label: displayLabel }),
		displayLabel,
	);
	const displayTitle =
		rawTitle && rawTitle.toLowerCase() !== displayLabel.toLowerCase()
			? rawTitle
			: t("委派任务", "Delegated task");

	const cardStatusText = run.status === "completed" ? t("完成", "Done") : statusLabel(run.status);

	// 悬停在指标/状态上可看完整用量明细，主行只保留最直观的工具数和耗时
	const hoverMetrics: string[] = [];
	if (run.model) hoverMetrics.push(run.model);
	if (run.toolCalls) hoverMetrics.push(t(`${run.toolCalls} 次工具调用`, `${run.toolCalls} tool calls`));
	if (run.tokens?.total) hoverMetrics.push(`${compact(run.tokens.total)} tokens`);
	if (run.cost) hoverMetrics.push(costText(run.cost));

	const expandable = Boolean(text || active || run.sessionPath);
	const toggle = () => {
		if (expandable) setOpen((value) => !value);
	};

	const titleTooltip = run.task ? (run.task.length > 260 ? `${run.task.slice(0, 260)}…` : run.task) : displayTitle;

	return (
		<li className={`agents-run agents-strip-card agents-run-${run.status}${open ? " is-open" : ""}`}>
			<div className={`agents-run-bar${expandable ? " is-clickable" : ""}`}>
				<button
					type="button"
					className="agents-run-main"
					aria-expanded={expandable ? open : undefined}
					disabled={!expandable}
					onClick={toggle}
				>
					{/* 左侧身份徽章：明确标出委派给了哪个引擎或哪个子代理角色 */}
					<span className="agents-run-identity">
						{delegatedEngine ? (
							<EngineLogo engine={delegatedEngine} size={15} className="agents-run-logo" />
						) : (
							<span className="agents-run-mini-face" aria-hidden="true">
								<BotFace
									state={faceStateForSubagentRun(run, now)}
									hue={visual.hue}
									shape={visual.shape}
									sigilSeed={visual.sigilSeed}
									size={16}
									trackPointer={false}
									clickable={false}
								/>
							</span>
						)}
						<span className="agents-run-agent-label" title={displayLabel}>
							{displayLabel}
						</span>
						{run.model ? (
							<span className="agents-run-model-chip" title={run.model}>
								{shortModelName(run.model)}
							</span>
						) : null}
					</span>

					{/* 中间任务描述：吃满剩余宽度 */}
					<span className="agents-run-title" title={titleTooltip}>
						{displayTitle}
					</span>

					{/* 右侧指标与状态胶囊 */}
					<span className="agents-run-right" title={hoverMetrics.join(" · ") || undefined}>
						{run.toolCalls ? (
							<span className="agents-run-metric agents-run-metric-tools">
								{t(`${run.toolCalls} 次工具`, `${run.toolCalls} tools`)}
							</span>
						) : null}
						<span className="agents-run-metric agents-run-metric-time">{duration(run, now)}</span>
						<span className={`agents-run-status agents-status-${run.status}`}>
							<StatusDot status={run.status} />
							<span>{cardStatusText}</span>
						</span>
						{expandable ? (
							<svg
								className={`agents-run-chevron${open ? " is-open" : ""}`}
								viewBox="0 0 16 16"
								width="13"
								height="13"
								fill="none"
								stroke="currentColor"
								strokeWidth={1.7}
								aria-hidden="true"
							>
								<path d="m6 4 4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
							</svg>
						) : null}
					</span>
				</button>

				{/* 独立操作区（兄弟节点，不嵌套在展开 button 内）：键盘与鼠标均独立响应 */}
				{canSteer || active ? (
					<span className="agents-run-actions">
						{canSteer ? (
							<button
								type="button"
								className={`btn btn-tiny agents-run-steer-btn${steerOpen ? " is-active" : ""}`}
								onClick={() => setSteerOpen((value) => !value)}
								title={t("向运行中的子代理发送中途纠偏指令", "Send a mid-run steer instruction to this subagent")}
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
										: t("停掉该子代理（不影响主对话）", "Stop this subagent (the main chat keeps going)")
								}
							>
								{run.status === "queued" ? t("取消", "Cancel") : t("停止", "Stop")}
							</button>
						) : null}
					</span>
				) : null}
			</div>

			{/* 运行中/排队/已纠偏时的轻量单行实时动态（跑完自动收掉，保持单行干净） */}
			{run.status === "queued" ? (
				<div className="agents-run-subline agents-run-queue">
					<span aria-hidden="true">⏳</span>
					<span>
						{queueHint ?? t("排队中：等前面跑完就会自动开", "Queued: starts as soon as an earlier one finishes")}
					</span>
				</div>
			) : active && tool ? (
				<div className="agents-run-subline agents-run-now" title={tool.argsSummary}>
					<span className="agents-run-now-pulse" aria-hidden="true" />
					<span className="agents-run-now-name">{tool.name}</span>
					{tool.argsSummary ? <span className="agents-run-now-args">{tool.argsSummary}</span> : null}
					<span className="agents-run-now-elapsed">{formatElapsedSeconds((now - tool.startedAt) / 1000)}</span>
				</div>
			) : null}

			{run.lastSteer ? (
				<div className="agents-run-subline agents-run-steer-hint" title={run.lastSteer}>
					<span className="agents-run-steer-hint-text">
						↪ {t(`已发纠偏：${run.lastSteer}`, `Steered: ${run.lastSteer}`)}
					</span>
				</div>
			) : null}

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
					<button type="submit" className="btn btn-tiny btn-primary" disabled={steerText.trim() === ""}>
						{t("发送", "Send")}
					</button>
				</form>
			) : null}

			{/* 点开后的全宽结果面板：支持 Markdown 语法高亮排版 */}
			{expandable && open ? (
				<div className="agents-run-detail">
					{text ? (
						run.status === "failed" ? (
							<pre className="agents-run-error-body">{text}</pre>
						) : (
							<div className="agents-run-md">
								<Markdown text={text} live={active} />
							</div>
						)
					) : (
						<div className="agents-run-empty-detail">
							{active
								? t(
										"正在思考或执行工具，暂时还没有文本输出…",
										"Thinking or running tools — no text output yet…",
									)
								: t("该子代理未输出正文内容。", "This subagent produced no text output.")}
						</div>
					)}
					{run.tokens?.total || run.cost || run.sessionPath ? (
						<div className="agents-run-detail-foot">
							{run.tokens?.total ? <span className="agents-run-detail-stat">{compact(run.tokens.total)} tokens</span> : null}
							{run.cost ? <span className="agents-run-detail-stat">{costText(run.cost)}</span> : null}
							{run.sessionPath ? (
								<span className="agents-run-path" title={run.sessionPath}>
									{shortPath(run.sessionPath)}
								</span>
							) : null}
						</div>
					) : null}
				</div>
			) : null}
		</li>
	);
});
