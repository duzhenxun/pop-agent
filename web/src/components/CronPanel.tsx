import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
	cronDraft,
	cronTime,
	deleteCron,
	fetchCronOptions,
	newCronDraft,
	runCron,
	saveCron,
	watchCron,
	type CronDraft,
	type CronJob,
	type CronOptions,
	type CronRun,
	type CronState,
} from "../cron.ts";
import { engineBrandName } from "../brand.ts";
import { selectVisibleEngines } from "../engine-order.ts";
import { useAppSelector } from "../store.ts";
import { showToast } from "../toast.ts";
import { useT } from "../use-language.ts";
import { CronEditor, type CronAgentOption } from "./CronEditor.tsx";
import { EngineLogo } from "./EngineLogo.tsx";

/** 运行历史弹窗里最多铺多少条（弹窗内空间充裕，比旧侧栏多给一些，同时避免几百条全渲染卡顿） */
const RUN_HISTORY_LIMIT = 50;

/** 历史弹窗的目标：`null` = 关闭，`"all"` = 全部任务，其余 = 具体任务 id */
type HistoryTarget = null | "all" | string;

/**
 * 定时任务子弹窗：挂在 `document.body` 上，带 `.modal-backdrop`（不带 `.big-modal-backdrop`），
 * 这样 `SidebarMenu` 的全局 Esc 监听会自动避让，不会把底层工作台一起关掉。
 */
function CronModal({
	title,
	variant,
	disableClose = false,
	headerExtra,
	onClose,
	children,
}: {
	title: string;
	variant: "editor" | "history";
	disableClose?: boolean;
	headerExtra?: ReactNode;
	onClose: () => void;
	children: ReactNode;
}) {
	const t = useT();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			if (!disableClose) onCloseRef.current();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [disableClose]);

	return createPortal(
		<div
			className="modal-backdrop cron-modal-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={title}
			onClick={(event) => {
				if (!disableClose && event.target === event.currentTarget) onClose();
			}}
		>
			<div className={`modal cron-modal cron-modal-${variant}`}>
				<div className="cron-modal-head">
					<h3 className="cron-modal-title">{title}</h3>
					<div className="cron-modal-head-actions">
						{headerExtra}
						<button
							type="button"
							className="btn btn-tiny"
							disabled={disableClose}
							onClick={onClose}
							title={t("关闭", "Close")}
							aria-label={t("关闭", "Close")}
						>
							✕
						</button>
					</div>
				</div>
				{children}
			</div>
		</div>,
		document.body,
	);
}

/** Independent scheduled tasks: v1 results stay plain text and never open an agent session. */
export function CronPanel() {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);
	const [data, setData] = useState<CronState | null>(null);
	// 会话 / 模型候选：只在面板打开时拉一次（内存里的清单，量很小，不必跟着轮询走）
	const [options, setOptions] = useState<CronOptions>({ sessions: [], models: [] });
	/** 候选项按「哪个 Agent」拉的：换 Agent 就重拉（那边的会话与模型不一样） */
	const [optionsAgent, setOptionsAgent] = useState<string | null>(null);
	const [loadError, setLoadError] = useState("");
	const [actionError, setActionError] = useState("");
	const [revision, setRevision] = useState(0);
	const [busy, setBusy] = useState(false);
	const [launchingId, setLaunchingId] = useState<string | null>(null);
	const [editor, setEditor] = useState<{ id?: string; title?: string; draft: CronDraft } | null>(null);
	const [historyTarget, setHistoryTarget] = useState<HistoryTarget>(null);
	const [deleteId, setDeleteId] = useState<string | null>(null);
	const action = useRef<AbortController | null>(null);

	useEffect(
		() =>
			watchCron(
				(state) => {
					setData(state);
					setLoadError("");
				},
				(error) => setLoadError(error instanceof Error ? error.message : String(error)),
			),
		[revision],
	);
	useEffect(() => () => action.current?.abort(), []);
	useEffect(() => {
		const controller = new AbortController();
		void fetchCronOptions(optionsAgent ?? undefined, controller.signal).then(
			(next) => {
				if (!controller.signal.aborted) setOptions(next);
			},
			() => undefined, // 拿不到就只显示「新建会话」：不因为一个下拉框把面板弄成报错
		);
		return () => controller.abort();
	}, [revision, optionsAgent]);

	const perform = async <T,>(
		operation: (signal: AbortSignal) => Promise<T>,
	): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
		if (action.current) return { ok: false, error: "" };
		const controller = new AbortController();
		action.current = controller;
		setBusy(true);
		setActionError("");
		try {
			const value = await operation(controller.signal);
			if (controller.signal.aborted) return { ok: false, error: "" };
			setRevision((v) => v + 1);
			return { ok: true, value };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!controller.signal.aborted) setActionError(message);
			return { ok: false, error: message };
		} finally {
			if (!controller.signal.aborted) {
				action.current = null;
				setBusy(false);
			}
		}
	};
	const status: Record<CronRun["status"], string> = {
		queued: t("排队中", "Queued"),
		running: t("运行中", "Running"),
		succeeded: t("已成功", "Succeeded"),
		failed: t("已失败", "Failed"),
		interrupted: t("已中断", "Interrupted"),
		skipped: t("已跳过", "Skipped"),
	};
	const openEditor = (job?: CronJob) => {
		setActionError("");
		setDeleteId(null);
		// 新建默认当前 Agent，编辑跟任务自己的；候选项也按这个 Agent 去拉
		setOptionsAgent(job?.agent ?? data?.agent ?? null);
		setEditor(
			job
				? { id: job.id, title: job.name, draft: cronDraft(job) }
				: { draft: newCronDraft(data?.workspaces[0], data?.agent ?? "") },
		);
	};
	const jobs = data?.jobs ?? [];
	const totalRuns = data?.runs.length ?? 0;
	/** 设置中勾选的所有可用 Agent（与顶栏 EnginePicker / 设置页共用 `settings.enabledEngines` 与排序） */
	const enabledAgents: CronAgentOption[] = useMemo(() => {
		const all = snapshot?.engines ?? [];
		if (all.length > 0) {
			const list = selectVisibleEngines(all, {
				enabledEngines: snapshot?.settings.enabledEngines,
				engineOrder: snapshot?.settings.engineOrder,
				fallbackToAll: true,
			});
			return list.map((engine) => ({
				name: engine.name,
				label: engine.label || engineBrandName(engine.name),
			}));
		}
		return (data?.agents ?? []).map((name) => ({
			name,
			label: engineBrandName(name),
		}));
	}, [snapshot?.engines, snapshot?.settings.enabledEngines, snapshot?.settings.engineOrder, data?.agents]);
	/** Agent 显示名：优先取快照引擎表里的全称，与顶栏切换器同一份 */
	const agentName = (agent: string) => {
		const matched = snapshot?.engines.find((item) => item.name === agent);
		return matched?.label ? t(matched.label) : engineBrandName(agent);
	};
	/** 每条任务当前是否在运行或排队中（用于列表行实时状态指示与按钮反馈） */
	const liveStatusByJob = useMemo(() => {
		const map = new Map<string, "running" | "queued">();
		for (const run of data?.runs ?? []) {
			if (run.status === "running") {
				map.set(run.jobId, "running");
			} else if (run.status === "queued" && map.get(run.jobId) !== "running") {
				map.set(run.jobId, "queued");
			}
		}
		return map;
	}, [data?.runs]);
	/** 点击「立即运行」：按钮立即反馈，拿到服务端返回的运行态后弹出轻提示 */
	const triggerRunNow = async (job: CronJob) => {
		setLaunchingId(job.id);
		const result = await perform((signal) => runCron(job.id, signal));
		setLaunchingId((current) => (current === job.id ? null : current));
		if (!result.ok) {
			if (result.error) {
				showToast({
					text: t(`启动「${job.name}」失败：${result.error}`, `Failed to run "${job.name}": ${result.error}`),
				});
			}
			return;
		}
		const run = result.value;
		const owner = agentName(job.agent);
		const viewHistory = [{ label: t("查看历史", "View history"), onClick: () => setHistoryTarget(job.id) }];
		if (run.status === "running") {
			showToast({
				text: t(`已开始在 ${owner} 中运行「${job.name}」`, `Running "${job.name}" in ${owner}`),
				actions: viewHistory,
				ttl: 5000,
			});
		} else if (run.status === "queued") {
			showToast({
				text: t(`同会话正在执行，「${job.name}」已加入排队`, `Same session is busy; queued "${job.name}"`),
				actions: viewHistory,
				ttl: 6000,
			});
		} else if (run.status === "skipped") {
			const reason = run.error ? `：${run.error}` : "";
			showToast({
				text: t(`已跳过「${job.name}」${reason}`, `Skipped "${job.name}"${run.error ? `: ${run.error}` : ""}`),
				actions: viewHistory,
				ttl: 6000,
			});
		} else {
			showToast({
				text: t(`已触发「${job.name}」`, `Triggered "${job.name}"`),
				actions: viewHistory,
				ttl: 5000,
			});
		}
	};
	const nameOf = (id: string) => jobs.find((job) => job.id === id)?.name ?? t("（已删除的任务）", "(deleted job)");
	const historyJobId = historyTarget && historyTarget !== "all" ? historyTarget : null;
	const filteredRuns = (data?.runs ?? []).filter((run) => historyJobId === null || run.jobId === historyJobId);
	const visibleRuns = filteredRuns.slice(0, RUN_HISTORY_LIMIT);

	return (
		<div className="cron-panel">
			<header className="cron-head">
				<p className="cron-hint">
					{t(
						"自动刷新。运行历史和结果仅以文本显示，不会打开普通代理会话。",
						"Refreshes automatically. Run history and results are shown as text; no regular agent session is opened.",
					)}
					{/* 任务按 Agent 分文件存，但面板汇总所有 Agent 的任务（用户 2026-12-08）：
					 * 不写这一句，会以为「不分开存」；也要说清别人的任务只能在自己那边跑。 */}
					{data ? (
						<>
							{" "}
							{t(
								`任务全部存在一份数据里（共 ${jobs.length} 个，当前 ${agentName(data.agent)}）。运行时会自动在各自所属的 Agent 中执行。`,
								`All jobs live in one file (${jobs.length}, current: ${agentName(data.agent)}). Each job runs automatically under its own agent.`,
							)}
						</>
					) : null}
				</p>
				<div className="cron-actions">
					<button type="button" className="btn btn-tiny" disabled={!data} onClick={() => setHistoryTarget("all")}>
						{t("运行历史", "Run history")}
						{totalRuns > 0 ? ` (${totalRuns})` : ""}
					</button>
					<button
						type="button"
						className="btn btn-tiny btn-primary"
						disabled={busy || !data}
						onClick={() => openEditor()}
					>
						＋ {t("新建任务", "New job")}
					</button>
				</div>
			</header>
			{loadError ? (
				<div className="cron-error" role="alert">
					{loadError}
				</div>
			) : null}
			{actionError && !editor ? (
				<div className="cron-error" role="alert">
					{actionError}
				</div>
			) : null}
			{!data && !loadError ? <p role="status">{t("加载中…", "Loading…")}</p> : null}
			<section className="cron-jobs" aria-label={t("定时任务", "Cron")}>
				{data && jobs.length === 0 ? <p className="cron-hint">{t("暂无定时任务", "No scheduled jobs yet")}</p> : null}
				{jobs.map((job) => {
					const liveStatus = liveStatusByJob.get(job.id) ?? null;
					const isLaunching = launchingId === job.id;
					const runBtnDisabled = busy || isLaunching || liveStatus !== null;
					const runBtnText = isLaunching
						? t("启动中…", "Starting…")
						: liveStatus === "running"
							? t("运行中…", "Running…")
							: liveStatus === "queued"
								? t("排队中…", "Queued…")
								: t("立即运行", "Run now");
					return (
						<article className={`cron-job${liveStatus ? " cron-job-active" : ""}`} key={job.id}>
							<div className="cron-job-row">
								<div className="cron-job-info">
									<div className="cron-job-heading">
										<h3>{job.name}</h3>
										<span className="cron-job-tags">
											{/* 所属 Agent：图标 + 全名（用引擎自己的 logo 与显示名，和切换器一致）；
											 * 运行时自动路由到对应 Agent 执行，无需切到它。 */}
											<span
												className="cron-badge cron-badge-plain cron-agent-badge"
												title={t(
													`所属 ${agentName(job.agent)}，运行时会在 ${agentName(job.agent)} 中执行`,
													`Owned by ${agentName(job.agent)}; runs under ${agentName(job.agent)}`,
												)}
											>
												<EngineLogo engine={job.agent} size={16} className="cron-agent-logo" />
												<span>{agentName(job.agent)}</span>
											</span>
											{job.mode === "agent" ? (
												<span className="cron-badge">
													{job.allowWrites
														? t("Agent · 可写", "Agent · writes")
														: t("Agent · 只读", "Agent · read-only")}
												</span>
											) : (
												<span className="cron-badge cron-badge-plain">{t("文本", "Text")}</span>
											)}
											<span className={`cron-state${job.enabled ? " cron-state-on" : ""}`}>
												{job.enabled ? t("已启用", "Enabled") : t("已暂停", "Paused")}
											</span>
											{liveStatus === "running" ? (
												<span className="cron-live-badge cron-live-running">
													<span className="cron-live-dot" aria-hidden="true" />
													{t("运行中", "Running")}
												</span>
											) : liveStatus === "queued" ? (
												<span className="cron-live-badge cron-live-queued">{t("排队中", "Queued")}</span>
											) : null}
										</span>
									</div>
									<div className="cron-job-meta">
										<span className="cron-meta-item cron-workspace">{job.workspace}</span>
										<span className="cron-meta-item">
											<code>{job.expression}</code> · {job.timezone}
										</span>
										{job.mode === "agent" && (job.sessionId || job.model) ? (
											<span className="cron-meta-item cron-hint">
												{job.sessionId
													? `${t("续跑会话", "Session")}: ${options.sessions.find((item) => item.id === job.sessionId)?.title ?? job.sessionId}`
													: t("每次新建会话", "New session each run")}
												{job.model ? ` · ${t("模型", "Model")}: ${job.model}` : ""}
											</span>
										) : null}
										<span className="cron-meta-item cron-hint">
											{t("下次运行", "Next run")}:{" "}
											{job.nextRunAt ? <time dateTime={job.nextRunAt}>{cronTime(job.nextRunAt)}</time> : "—"}
										</span>
									</div>
								</div>
								<div className="cron-actions cron-job-actions">
									<button type="button" className="btn btn-tiny" disabled={busy} onClick={() => openEditor(job)}>
										{t("编辑", "Edit")}
									</button>
									<button
										type="button"
										className="btn btn-tiny"
										disabled={busy}
										onClick={() =>
											void perform((signal) => saveCron({ ...cronDraft(job), enabled: !job.enabled }, job.id, signal))
										}
									>
										{job.enabled ? t("暂停", "Pause") : t("启用", "Enable")}
									</button>
									<button
										type="button"
										className={`btn btn-tiny${liveStatus === "running" || isLaunching ? " cron-btn-running" : ""}`}
										disabled={runBtnDisabled}
										onClick={() => void triggerRunNow(job)}
									>
										{runBtnText}
									</button>
									<button type="button" className="btn btn-tiny" onClick={() => setHistoryTarget(job.id)}>
										{t("历史", "History")}
									</button>
									<button type="button" className="btn btn-tiny" disabled={busy} onClick={() => setDeleteId(job.id)}>
										{t("删除", "Delete")}
									</button>
								</div>
							</div>
							{deleteId === job.id ? (
								<div className="cron-delete" role="group" aria-label={t("确认删除", "Confirm deletion")}>
									<span>{t("删除此定时任务？", "Delete this scheduled job?")}</span>
									<button
										type="button"
										className="btn btn-tiny btn-danger"
										disabled={busy}
										onClick={() =>
											void perform((signal) => deleteCron(job.id, signal)).then((res) => {
												if (!res.ok) return;
												setDeleteId(null);
												if (historyTarget === job.id) setHistoryTarget(null);
												if (editor?.id === job.id) setEditor(null);
											})
										}
									>
										{t("确认删除", "Confirm deletion")}
									</button>
									<button type="button" className="btn btn-tiny" disabled={busy} onClick={() => setDeleteId(null)}>
										{t("取消", "Cancel")}
									</button>
								</div>
							) : null}
						</article>
					);
				})}
			</section>

			{editor ? (
				<CronModal
					variant="editor"
					title={
						editor.id
							? editor.title
								? `${t("编辑任务", "Edit job")} · ${editor.title}`
								: t("编辑任务", "Edit job")
							: t("新建任务", "New job")
					}
					disableClose={busy}
					onClose={() => {
						setActionError("");
						setEditor(null);
					}}
				>
					<CronEditor
						key={editor.id ?? "new"}
						options={options}
						initial={editor.draft}
						workspaces={data?.workspaces ?? []}
						agents={enabledAgents}
						currentAgent={data?.agent ?? ""}
						busy={busy}
						error={actionError}
						onAgentChange={(agent) => {
							// 先把旧 Agent 的候选项清掉，再按新 Agent 重拉（否则会看到上一个 Agent 的会话）
							setOptions({ sessions: [], models: [] });
							setOptionsAgent(agent);
						}}
						onCancel={() => {
							setActionError("");
							setEditor(null);
						}}
						onSave={async (draft) => {
							if ((await perform((signal) => saveCron(draft, editor.id, signal))).ok) setEditor(null);
						}}
					/>
				</CronModal>
			) : null}

			{historyTarget !== null ? (
				<CronModal
					variant="history"
					title={
						historyJobId ? `${t("运行历史", "Run history")} · ${nameOf(historyJobId)}` : t("运行历史", "Run history")
					}
					headerExtra={
						historyJobId ? (
							<button type="button" className="btn btn-tiny" onClick={() => setHistoryTarget("all")}>
								{t("全部任务", "All jobs")}
							</button>
						) : null
					}
					onClose={() => setHistoryTarget(null)}
				>
					<div className="cron-modal-body cron-history-body">
						{data && visibleRuns.length === 0 ? <p className="cron-hint">{t("暂无运行记录", "No runs yet")}</p> : null}
						{filteredRuns.length > visibleRuns.length ? (
							<p className="cron-hint">
								{t(
									`仅显示最近 ${visibleRuns.length} 条（共 ${filteredRuns.length} 条）`,
									`Latest ${visibleRuns.length} of ${filteredRuns.length} runs`,
								)}
							</p>
						) : null}
						<div className="cron-runs">
							{visibleRuns.map((run) => (
								<details className="cron-run" key={run.id}>
									<summary>
										<span className={`cron-status cron-status-${run.status}`}>{status[run.status]}</span>
										<span>{nameOf(run.jobId)}</span>
										<span className="cron-hint">{agentName(run.agent)}</span>
										<span className="cron-hint">
											{run.trigger === "manual" ? t("手动", "Manual") : t("计划", "Scheduled")}
										</span>
										<time dateTime={run.startedAt ?? run.scheduledAt}>
											{cronTime(run.startedAt ?? run.scheduledAt)}
										</time>
									</summary>
									<dl>
										{[
											[t("计划时间", "Scheduled at"), run.scheduledAt],
											[t("开始时间", "Started at"), run.startedAt],
											[t("结束时间", "Finished at"), run.finishedAt],
										].map(([label, time]) =>
											time ? (
												<div key={label}>
													<dt>{label}</dt>
													<dd>
														<time dateTime={time}>{cronTime(time)}</time>
													</dd>
												</div>
											) : null,
										)}
									</dl>
									{run.result !== undefined ? (
										<div>
											<h4>{t("结果", "Result")}</h4>
											<pre className="cron-result">{run.result}</pre>
										</div>
									) : null}
									{run.error !== undefined ? (
										<div>
											<h4>{t("错误", "Error")}</h4>
											<pre className="cron-result cron-error">{run.error}</pre>
										</div>
									) : null}
								</details>
							))}
						</div>
					</div>
				</CronModal>
			) : null}
		</div>
	);
}
