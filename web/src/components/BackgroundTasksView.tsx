/**
 * 右侧栏「后台任务」视图（按当前会话强隔离，不串台）。
 *
 * 能力：
 *   - 展示当前会话的所有常驻脚本（daemon）与后台长任务（job）；
 *   - 支持停止、重启、移除以及折叠/清空已完成任务；
 *   - 选中任务通过 SSE（`/api/background-tasks/:id/stream`）实时接收滚动日志，
 *     支持关键词过滤、清空日志、复制日志、自动滚底。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useAppSelector } from "../store.ts";
import type { BackgroundTaskStatus, BackgroundTaskView } from "../types.ts";
import { useT } from "../use-language.ts";

const EMPTY_TASKS: readonly BackgroundTaskView[] = [];
/** 剥掉常见终端 ANSI 色彩转义码，保证纯文本日志区可读 */
const ANSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
/** 单页展示日志上限字符，避免超长实时输出拖慢 DOM */
const MAX_UI_LOG_CHARS = 260_000;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function formatDuration(startedAt: number, endedAt: number | undefined, now: number): string {
	const seconds = Math.max(0, Math.round(((endedAt ?? now) - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function isActiveTask(task: BackgroundTaskView): boolean {
	return task.status === "running";
}

function statusText(status: BackgroundTaskStatus, t: (zh: string, en: string) => string): string {
	switch (status) {
		case "running":
			return t("运行中", "Running");
		case "exited":
			return t("已结束", "Exited");
		case "failed":
			return t("异常退出", "Failed");
		case "stopped":
			return t("已停止", "Stopped");
	}
}

export function BackgroundTasksView({
	conversationId,
	active,
}: {
	conversationId: string | null;
	active: boolean;
}) {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);
	const tasks = snapshot?.backgroundTasks ?? EMPTY_TASKS;

	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [logText, setLogText] = useState("");
	const [truncated, setTruncated] = useState(false);
	const [filter, setFilter] = useState("");
	const [autoScroll, setAutoScroll] = useState(true);
	const [copied, setCopied] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [showFinished, setShowFinished] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);

	const logBoxRef = useRef<HTMLPreElement | null>(null);

	const activeTasks = useMemo(() => tasks.filter(isActiveTask), [tasks]);
	const finishedTasks = useMemo(() => tasks.filter((item) => !isActiveTask(item)), [tasks]);
	const visibleTasks = useMemo(
		() => (showFinished ? [...activeTasks, ...finishedTasks] : activeTasks),
		[activeTasks, finishedTasks, showFinished],
	);

	const hasRunning = tasks.some((item) => item.status === "running");

	useEffect(() => {
		if (!active || !hasRunning) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active, hasRunning]);

	// 切会话时默认折叠已完成任务，避免旧记录占屏
	useEffect(() => {
		setShowFinished(false);
		setActionError(null);
	}, [conversationId]);

	// 切会话、隐藏已完成或当前选中任务被删时，自动落到可见列表里的首个活跃任务（或首条）
	const selected = useMemo(() => {
		if (selectedId) {
			const hit = visibleTasks.find((item) => item.id === selectedId);
			if (hit) return hit;
		}
		return visibleTasks.find(isActiveTask) ?? visibleTasks[0] ?? null;
	}, [visibleTasks, selectedId]);

	const activeTaskId = selected?.id ?? null;

	// SSE 实时日志流订阅：切会话/切任务自动断开重建，零残留连接
	useEffect(() => {
		if (!activeTaskId) {
			setLogText("");
			setTruncated(false);
			return;
		}
		setLogText("");
		setTruncated(false);
		const source = new EventSource(`/api/background-tasks/${encodeURIComponent(activeTaskId)}/stream`);
		source.addEventListener("init", (event) => {
			try {
				const payload = JSON.parse((event as MessageEvent).data) as { text?: string; truncated?: boolean };
				const clean = stripAnsi(payload.text ?? "");
				setLogText(clean.length > MAX_UI_LOG_CHARS ? clean.slice(-MAX_UI_LOG_CHARS) : clean);
				setTruncated(payload.truncated === true);
			} catch {
				// 忽略坏帧
			}
		});
		source.addEventListener("chunk", (event) => {
			try {
				const payload = JSON.parse((event as MessageEvent).data) as { text?: string };
				if (!payload.text) return;
				const clean = stripAnsi(payload.text);
				setLogText((prev) => {
					const next = prev + clean;
					return next.length > MAX_UI_LOG_CHARS ? next.slice(-MAX_UI_LOG_CHARS) : next;
				});
			} catch {
				// 忽略坏帧
			}
		});
		return () => {
			source.close();
		};
	}, [activeTaskId]);

	useEffect(() => {
		if (!autoScroll || !logBoxRef.current) return;
		logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
	}, [logText, autoScroll, filter]);

	const filteredLog = useMemo(() => {
		const keyword = filter.trim().toLowerCase();
		if (!keyword) return logText;
		return logText
			.split("\n")
			.filter((line) => line.toLowerCase().includes(keyword))
			.join("\n");
	}, [logText, filter]);

	const runningCount = activeTasks.length;
	const finishedFailedCount = finishedTasks.filter((item) => item.status === "failed").length;

	const callAction = async (taskId: string, action: "stop" | "restart" | "clear-logs" | "delete") => {
		setBusyAction(`${taskId}:${action}`);
		setActionError(null);
		try {
			if (action === "delete") {
				const res = await fetch(`/api/background-tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
				if (!res.ok) {
					const data = (await res.json().catch(() => ({}))) as { error?: string };
					setActionError(data.error ?? t("操作失败", "Action failed"));
				} else if (selectedId === taskId) {
					setSelectedId(null);
				}
			} else {
				const res = await fetch(`/api/background-tasks/${encodeURIComponent(taskId)}/${action}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({}),
				});
				if (!res.ok) {
					const data = (await res.json().catch(() => ({}))) as { error?: string };
					setActionError(data.error ?? t("操作失败", "Action failed"));
				} else if (action === "clear-logs" && taskId === activeTaskId) {
					setLogText("");
					setTruncated(false);
				}
			}
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusyAction(null);
		}
	};

	const handleClearFinished = async () => {
		if (!conversationId) return;
		setBusyAction("clear-finished");
		setActionError(null);
		try {
			await fetch("/api/background-tasks/clear-finished", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ conversationId }),
			});
			setShowFinished(false);
		} finally {
			setBusyAction(null);
		}
	};

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(filteredLog);
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		} catch {
			// 剪贴板不可用
		}
	};

	return (
		<div className="bg-tasks-view">
			{tasks.length > 0 ? (
				<header className="bg-tasks-head">
					<div className="bg-tasks-head-info">
						{finishedTasks.length > 0 ? (
							<div className="bg-tasks-head-actions">
								<button
									type="button"
									className={`btn btn-tiny${showFinished ? " bg-task-toggle-on" : ""}`}
									onClick={() => setShowFinished((value) => !value)}
									title={
										showFinished
											? t("隐藏已完成/已停止的任务", "Hide finished tasks")
											: t("展开查看已完成/已停止的任务与日志", "Show finished tasks and logs")
									}
								>
									{finishedFailedCount > 0 && !showFinished ? (
										<span className="bg-task-dot bg-task-dot-failed" aria-hidden="true" />
									) : null}
									{showFinished
										? t(`隐藏已完成 (${finishedTasks.length})`, `Hide finished (${finishedTasks.length})`)
										: t(`已完成 (${finishedTasks.length})`, `Finished (${finishedTasks.length})`)}
								</button>
								{showFinished ? (
									<button
										type="button"
										className="btn btn-tiny"
										disabled={busyAction === "clear-finished"}
										onClick={() => void handleClearFinished()}
										title={t("清除所有已完成的后台任务记录", "Clear all finished task records")}
									>
										{t("清空已完成", "Clear finished")}
									</button>
								) : null}
							</div>
						) : null}
						<span className="bg-tasks-summary">
							{runningCount > 0
								? t(`${runningCount} 个运行中`, `${runningCount} running`)
								: showFinished
									? t(`无运行中 · 共 ${finishedTasks.length} 个已完成`, `Idle · ${finishedTasks.length} finished`)
									: t(`无运行中 · 已隐藏 ${finishedTasks.length} 个已完成`, `Idle · ${finishedTasks.length} finished hidden`)}
						</span>
					</div>
				</header>
			) : null}
			{actionError ? <div className="bg-tasks-banner-error">{actionError}</div> : null}

			{tasks.length === 0 ? (
				<div className="bg-tasks-empty">
					<p>{t("当前会话暂无后台任务。", "No background tasks in this conversation.")}</p>
					<p className="bg-tasks-hint">
						{t(
							"当 Agent 启动常驻脚本（如 dev server、监听脚本）或长耗时后台命令时，会自动出现在这里并实时展示日志。",
							"When the agent starts a daemon script or long-running job, it appears here with live logs.",
						)}
					</p>
				</div>
			) : visibleTasks.length === 0 ? (
				<div className="bg-tasks-empty">
					<p>
						{t(
							`当前没有运行中的后台任务，已自动隐藏 ${finishedTasks.length} 个已完成任务。`,
							`No active background tasks (${finishedTasks.length} finished hidden).`,
						)}
					</p>
					<div className="bg-tasks-empty-actions">
						<button type="button" className="btn btn-tiny" onClick={() => setShowFinished(true)}>
							{t(`展开查看已完成 (${finishedTasks.length})`, `Show finished (${finishedTasks.length})`)}
						</button>
						<button
							type="button"
							className="btn btn-tiny"
							disabled={busyAction === "clear-finished"}
							onClick={() => void handleClearFinished()}
						>
							{t("清空已完成", "Clear finished")}
						</button>
					</div>
				</div>
			) : (
				<div className="bg-tasks-split">
					<ul className="bg-tasks-list" aria-label={t("当前会话后台任务列表", "Background task list")}>
						{visibleTasks.map((task) => {
							const activeRow = task.id === selected?.id;
							return (
								<li
									key={task.id}
									className={`bg-task-item bg-task-${task.status}${activeRow ? " bg-task-selected" : ""}`}
								>
									<button
										type="button"
										className="bg-task-select"
										onClick={() => setSelectedId(task.id)}
										title={`${task.command}\n${task.cwd}`}
									>
										<div className="bg-task-row-top">
											<span className={`bg-task-dot bg-task-dot-${task.status}`} aria-hidden="true" />
											<span className="bg-task-label">{task.label}</span>
											<span className="bg-task-mode">
												{task.mode === "daemon" ? t("常驻", "Daemon") : t("任务", "Job")}
											</span>
										</div>
										<div className="bg-task-meta">
											<span>{statusText(task.status, t)}</span>
											<span>·</span>
											<span>{formatDuration(task.startedAt, task.endedAt, now)}</span>
											{task.pid ? (
												<>
													<span>·</span>
													<span>PID {task.pid}</span>
												</>
											) : null}
											{task.exitCode !== undefined && task.exitCode !== null ? (
												<>
													<span>·</span>
													<span>exit {task.exitCode}</span>
												</>
											) : null}
										</div>
										{task.stopReason ? <div className="bg-task-reason">{task.stopReason}</div> : null}
									</button>
								</li>
							);
						})}
					</ul>

					{selected ? (
						<section className="bg-task-log-pane">
							<div className="bg-task-log-bar">
								<div className="bg-task-log-tools">
									{isActiveTask(selected) ? (
										<>
											<button
												type="button"
												className="btn btn-tiny bg-task-btn-stop"
												disabled={busyAction === `${selected.id}:stop`}
												onClick={() => void callAction(selected.id, "stop")}
												title={t("停止该后台进程（清理整棵子进程树）", "Stop process tree")}
											>
												{t("停止", "Stop")}
											</button>
											<button
												type="button"
												className="btn btn-tiny"
												disabled={busyAction === `${selected.id}:restart`}
												onClick={() => void callAction(selected.id, "restart")}
												title={t("重新启动该后台任务", "Restart task")}
											>
												{t("重启", "Restart")}
											</button>
										</>
									) : (
										<>
											<button
												type="button"
												className="btn btn-tiny btn-primary"
												disabled={busyAction === `${selected.id}:restart`}
												onClick={() => void callAction(selected.id, "restart")}
												title={t("重新启动该任务", "Start again")}
											>
												{t("重新启动", "Restart")}
											</button>
											<button
												type="button"
												className="btn btn-tiny bg-task-btn-stop"
												disabled={busyAction === `${selected.id}:delete`}
												onClick={() => void callAction(selected.id, "delete")}
												title={t("从列表移除该记录", "Remove task")}
											>
												{t("移除", "Remove")}
											</button>
										</>
									)}
									<button type="button" className="btn btn-tiny" onClick={() => void handleCopy()}>
										{copied ? t("已复制", "Copied") : t("复制", "Copy")}
									</button>
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => void callAction(selected.id, "clear-logs")}
									>
										{t("清空", "Clear")}
									</button>
									<label className="bg-task-follow">
										<input
											type="checkbox"
											checked={autoScroll}
											onChange={(event) => setAutoScroll(event.target.checked)}
										/>
										{t("滚底", "Follow")}
									</label>
									<input
										className="bg-tasks-filter"
										value={filter}
										onChange={(event) => setFilter(event.target.value)}
										placeholder={t("过滤日志…", "Filter logs…")}
									/>
								</div>
								<code className="bg-task-cmd" title={`${selected.command}\n${selected.cwd}`}>
									$ {selected.command}
								</code>
							</div>
							{truncated ? (
								<div className="bg-task-truncated">
									{t("已按环形缓冲保留最近输出（上限 2000 行 / 512KB）", "Showing latest ring-buffered output (up to 2000 lines / 512KB)")}
								</div>
							) : null}
							<pre className="bg-task-log-body" ref={logBoxRef}>
								{filteredLog || t("（暂无输出）", "(No output yet)")}
							</pre>
						</section>
					) : null}
				</div>
			)}
		</div>
	);
}
