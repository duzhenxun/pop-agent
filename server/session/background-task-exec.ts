/**
 * `background_task` 工具的统一契约与执行入口（pi 扩展与 ACP MCP 桥共用）。
 *
 * 让所有 Agent 在启动常驻脚本（dev server / watcher / 隧道 / 消息监听）或耗时后台脚本时，
 * 走宿主统一管理的后台进程面板，不阻塞主对话，用户可在右侧「后台任务」实时看日志、停止或重启。
 */
import type { BackgroundTaskMode, BackgroundTaskView } from "../protocol.js";
import type {
	BackgroundTaskPort,
	BackgroundTaskSettledEvent,
	BackgroundTaskTriggeredEvent,
} from "./background-tasks.js";

export type BackgroundTaskActionParams = {
	action?: string;
	command?: string;
	label?: string;
	mode?: BackgroundTaskMode;
	cwd?: string;
	id?: string;
	tail?: number;
	timeout_sec?: number;
	stop_on_match?: string;
	notify_on_match?: string;
	reason?: string;
};

export const BACKGROUND_TASK_TOOL_DESCRIPTION = [
	"管理当前会话的后台任务与常驻脚本（dev server、文件监听、隧道、消息长连接监听或耗时构建脚本）。",
	"进程按当前会话隔离，启动后立即返回不阻塞主对话；任务结束或命中 `notify_on_match` 时会自动向主会话提交通知，无需主动轮询；同会话同名或同命令任务会自动复用同一条记录，不堆多条。",
	"Actions:",
	"- `start`：启动后台进程。传 `command`（必填），可选 `label`（短名称）、`mode`（`daemon` 常驻不超时 / `job` 一次性后台任务）、`cwd`、`notify_on_match`（日志命中该正则时自动通知主会话且**保持进程持续运行不停止**，适合消息监听）、`timeout_sec`（可选自动超时关闭秒数）、`stop_on_match`（仅一次性等待某条件后关闭进程时使用）。",
	"- `list`：查看当前会话的所有后台任务及状态。",
	"- `logs`：读取指定任务 `id` 的最近日志（`tail` 默认 80 行）。",
	"- `stop`：停止指定任务 `id`（清理整棵子进程树）。",
	"- `restart`：重启指定任务 `id`。",
].join("\n");

export const BACKGROUND_TASK_TOOL_GUIDELINES = [
	"启动不会自行退出的常驻脚本（如 dev server、vite、file watcher、tunnel、群消息/IM 长连接监听）时，必须使用 `background_task`（action='start', mode='daemon'），不要用前台命令阻塞当前回合。",
	"持续消息监听（如钉钉群监听、日志告警监控）务必使用 `notify_on_match`（收到消息时自动通知主会话且**保持后台任务持续运行不停止**）；不要用 `stop_on_match`，也不要让监听脚本收到一条消息就 `exit 0` 退出再反复重启。",
	"耗时较长且无需同步等待的构建/部署任务可用 `background_task`（mode='job'）跑在后台；任务结束后系统会自动向主会话发一条完成通知并附带末尾日志，无需循环 sleep 轮询。",
	"启动后台任务时给一个简短清晰的 `label`（如 `监听双十二群消息`）；同会话同名任务会自动复用同一条记录。",
];

export const BACKGROUND_TASK_GUIDANCE = [
	"## 后台任务与常驻脚本（`background_task` 工具）",
	"- 启动 dev server、watcher、隧道、消息监听等常驻进程，或无需阻塞当前回合的后台脚本时，请使用 `background_task`（`action: \"start\"`, `mode: \"daemon\" | \"job\"`），不要用前台 shell 命令卡住对话。",
	"- 持续监听消息类任务请传 `notify_on_match`（命中即通知主会话且**不要停掉后台任务**，也不要在脚本里收到消息后自动退出）；任务结束或触发通知时系统会自动提交到主会话，用户可在右侧「后台任务」页签看实时日志、停止或重启。",
].join("\n");

export const BACKGROUND_TASK_TOOL_JSON_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["action"],
	properties: {
		action: {
			type: "string",
			enum: ["start", "list", "logs", "stop", "restart"],
			description: "要执行的操作：start / list / logs / stop / restart",
		},
		command: { type: "string", description: "start：要执行的 shell 命令" },
		label: { type: "string", description: "start：简短易读的任务名称（如 Vite 开发服务）" },
		mode: {
			type: "string",
			enum: ["daemon", "job"],
			description: "start：daemon=常驻服务（默认）；job=一次性后台长任务",
		},
		cwd: { type: "string", description: "start：可选工作目录（默认当前会话工作区）" },
		id: { type: "string", description: "logs / stop / restart：目标任务 id" },
		tail: { type: "number", description: "logs：返回末尾多少行日志（默认 80，上限 400）" },
		timeout_sec: { type: "number", description: "start：可选自动关闭超时（秒）" },
		notify_on_match: {
			type: "string",
			description: "start：可选日志命中该正则时自动向主会话发通知，但保持进程持续运行不停止（适合消息监听）",
		},
		stop_on_match: { type: "string", description: "start：可选日志命中该正则时自动关闭进程（仅一次性等待场景使用）" },
		reason: { type: "string", description: "stop：停止原因说明" },
	},
};

function formatTaskLine(task: BackgroundTaskView): string {
	const modeTag = task.mode === "daemon" ? "常驻" : "后台";
	const exitInfo = task.exitCode !== undefined && task.exitCode !== null ? ` exit=${task.exitCode}` : "";
	const reason = task.stopReason ? `（${task.stopReason}）` : "";
	return `- [${task.status}] (${modeTag}) ${task.id}: ${task.label} | pid=${task.pid ?? "-"}${exitInfo}${reason} | ${task.command}`;
}

export async function executeBackgroundTaskAction(
	port: BackgroundTaskPort | null,
	conversationId: string,
	workspace: string,
	params: BackgroundTaskActionParams,
): Promise<{ ok: boolean; text: string }> {
	if (!port) return { ok: false, text: "当前服务端未启用后台任务管理器" };
	const action = typeof params.action === "string" ? params.action.trim() : "";

	if (action === "list") {
		const tasks = port.list(conversationId);
		if (tasks.length === 0) return { ok: true, text: "当前会话暂无后台任务。" };
		return {
			ok: true,
			text: `当前会话共 ${tasks.length} 个后台任务：\n${tasks.map(formatTaskLine).join("\n")}`,
		};
	}

	if (action === "start") {
		const command = typeof params.command === "string" ? params.command.trim() : "";
		if (!command) return { ok: false, text: "start 需要传 command（要执行的命令）" };
		try {
			const autoStop =
				params.timeout_sec || params.stop_on_match
					? {
							...(typeof params.timeout_sec === "number" ? { timeoutSec: params.timeout_sec } : {}),
							...(typeof params.stop_on_match === "string" && params.stop_on_match.trim()
								? { matchRegex: params.stop_on_match.trim() }
								: {}),
						}
					: undefined;
			const notifyOnMatch =
				typeof params.notify_on_match === "string" && params.notify_on_match.trim()
					? params.notify_on_match.trim()
					: undefined;
			const task = port.start({
				conversationId,
				workspace,
				command,
				label: typeof params.label === "string" ? params.label : undefined,
				cwd: typeof params.cwd === "string" ? params.cwd : undefined,
				mode: params.mode === "job" ? "job" : "daemon",
				...(autoStop ? { autoStop } : {}),
				...(notifyOnMatch ? { notifyOnMatch } : {}),
			});
			const notifyHint = task.notifyOnMatch
				? "日志命中 notify_on_match 时会自动向主会话发通知且保持任务持续运行不停止；"
				: "任务结束后会自动向主会话提交完成通知；";
			return {
				ok: true,
				text: `已启动后台任务 ${task.id}（${task.label}，pid=${task.pid ?? "-"}，mode=${task.mode}）。${notifyHint}用户可在右侧「后台任务」页签实时查看日志或停止，你也可随时用 background_task(action="logs", id="${task.id}") 查看输出。`,
			};
		} catch (error) {
			return { ok: false, text: error instanceof Error ? error.message : String(error) };
		}
	}

	const id = typeof params.id === "string" ? params.id.trim() : "";
	if (!id) return { ok: false, text: `${action || "该操作"} 需要传任务 id` };
	const existing = port.get(id);
	if (!existing || existing.conversationId !== conversationId) {
		return { ok: false, text: `当前会话下找不到后台任务：${id}` };
	}

	if (action === "logs") {
		const tail = typeof params.tail === "number" && Number.isFinite(params.tail) ? Math.min(400, Math.max(1, params.tail)) : 80;
		const logs = port.readLogs(id, tail);
		if (!logs) return { ok: false, text: `读取日志失败：${id}` };
		const body = logs.lines.length > 0 ? logs.lines.join("\n") : "（暂无输出）";
		return {
			ok: true,
			text: `任务 ${existing.id}（${existing.label} · ${existing.status}，共 ${logs.totalLines} 行）：\n${body}`,
		};
	}

	if (action === "stop") {
		const stopped = await port.stop(id, typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : "Agent 请求停止");
		return stopped
			? { ok: true, text: `已停止后台任务 ${stopped.id}（${stopped.label}）。` }
			: { ok: false, text: `停止失败：${id}` };
	}

	if (action === "restart") {
		const restarted = await port.restart(id);
		return restarted
			? { ok: true, text: `已重启后台任务 ${restarted.id}（${restarted.label}，新 pid=${restarted.pid ?? "-"}）。` }
			: { ok: false, text: `重启失败：${id}` };
	}

	return { ok: false, text: `未知 action：${action}` };
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const MAX_NOTIFY_LOG_LINES = 20;
const MAX_NOTIFY_LOG_CHARS = 1600;
const DEFAULT_COALESCE_MS = 400;

function formatElapsed(startedAt: number, endedAt?: number): string {
	const seconds = Math.max(0, Math.round(((endedAt ?? startedAt) - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function statusSummary(task: BackgroundTaskView): string {
	const exitText = task.exitCode !== undefined && task.exitCode !== null ? `exit ${task.exitCode}` : "";
	if (task.status === "exited") {
		return exitText ? `已结束（${exitText}）` : "已结束";
	}
	if (task.status === "failed") {
		const detail = [exitText, task.stopReason].filter(Boolean).join("，");
		return detail ? `异常退出（${detail}）` : "异常退出";
	}
	return task.stopReason ? `已自动停止（${task.stopReason}）` : "已停止";
}

function formatTailBlock(tailLogs: string[], taskId: string): string {
	const cleaned = tailLogs
		.map((line) => line.replace(ANSI_ESCAPE_RE, "").trimEnd())
		.filter((line, idx, arr) => !(line === "" && (idx === 0 || idx === arr.length - 1)));
	if (cleaned.length === 0) return "";
	const sliced = cleaned.length > MAX_NOTIFY_LOG_LINES ? cleaned.slice(-MAX_NOTIFY_LOG_LINES) : cleaned;
	let body = sliced.join("\n");
	let truncated = cleaned.length > MAX_NOTIFY_LOG_LINES;
	if (body.length > MAX_NOTIFY_LOG_CHARS) {
		body = body.slice(-MAX_NOTIFY_LOG_CHARS);
		truncated = true;
	}
	const prefix = truncated ? `...（仅附末尾输出，完整日志请调 background_task(action="logs", id="${taskId}")）\n` : "";
	return `\`\`\`text\n${prefix}${body}\n\`\`\``;
}

export function formatBackgroundTaskCompletionMessage(
	events: BackgroundTaskSettledEvent[],
	remainingRunning: number,
): string {
	const remainingLine =
		remainingRunning > 0
			? `当前会话仍有 ${remainingRunning} 个后台任务运行中`
			: "当前会话后台任务已全部结束";

	if (events.length === 1) {
		const event = events[0]!;
		const { task, tailLogs } = event;
		const title =
			task.status === "exited"
				? "后台任务已完成"
				: task.status === "failed"
					? "后台任务异常退出"
					: "后台任务已自动停止";
		const modeLabel = task.mode === "daemon" ? "常驻服务" : "一次性任务";
		const elapsed = formatElapsed(task.startedAt, task.endedAt);
		const lines = [
			`[${title}] 「${task.label}」（${task.id}，${modeLabel}）`,
			`- 状态：${statusSummary(task)} · 耗时 ${elapsed}`,
			`- 队列进度：${remainingLine}`,
		];
		const logBlock = formatTailBlock(tailLogs, task.id);
		if (logBlock) {
			lines.push("- 末尾日志：", logBlock);
		}
		lines.push(
			`请结合以上结果向用户说明任务完成情况或继续后续步骤；如需查看更多输出可调用 \`background_task(action="logs", id="${task.id}")\`。`,
		);
		return lines.join("\n");
	}

	const sections = events.map((event, idx) => {
		const { task, tailLogs } = event;
		const modeLabel = task.mode === "daemon" ? "常驻服务" : "一次性任务";
		const elapsed = formatElapsed(task.startedAt, task.endedAt);
		const parts = [`${idx + 1}. 「${task.label}」（${task.id}，${modeLabel}）· ${statusSummary(task)} · 耗时 ${elapsed}`];
		const logBlock = formatTailBlock(tailLogs, task.id);
		if (logBlock) parts.push(logBlock);
		return parts.join("\n");
	});

	return [
		`[后台任务完成通知] 以下 ${events.length} 个后台任务已结束（${remainingLine}）：`,
		"",
		...sections,
		"",
		"请结合以上结果向用户汇总说明进展或继续后续步骤；如需查看更多输出可调用 `background_task(action=\"logs\", id=\"...\")`。",
	].join("\n");
}

export function formatBackgroundTaskTriggerMessage(events: BackgroundTaskTriggeredEvent[]): string {
	const first = events[0]!;
	const { task } = first;
	const matchedAll: string[] = [];
	for (const evt of events) {
		for (const line of evt.matchedLines) matchedAll.push(line);
	}
	const latestTail = events[events.length - 1]?.tailLogs ?? [];
	const logBlock = formatTailBlock(matchedAll.length > 0 ? matchedAll : latestTail, task.id);
	const lines = [`[后台任务触发通知] 「${task.label}」（${task.id}，持续运行中）`];
	if (logBlock) {
		lines.push("- 收到新事件：", logBlock);
	}
	lines.push(
		`该后台任务仍在持续运行中，无需重启或新建同类任务；请直接根据以上内容处理，如需更多上下文可调用 \`background_task(action="logs", id="${task.id}")\`。`,
	);
	return lines.join("\n");
}

/**
 * 后台任务完成与持续监听触发自动通知器：
 * - 完成通知：把同一会话短时间内同时结束的后台任务合并成一条对话消息，自动提交到所属主会话；
 * - 持续触发（`notify_on_match`）：常驻监听命中日志正则时自动通知主会话，但不停止后台进程。
 * （会话空闲时立即触发回合；会话忙碌时走 queue 排队，不打断当前输出、也不串台到其它会话。）
 */
export function createBackgroundTaskNotifier(options: {
	coalesceMs?: number;
	remainingRunningOf: (conversationId: string) => number;
	canDeliver: (conversationId: string) => boolean;
	deliver: (conversationId: string, text: string) => Promise<void>;
	onError?: (conversationId: string, error: unknown) => void;
}) {
	const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
	const pending = new Map<string, { events: BackgroundTaskSettledEvent[]; timer: ReturnType<typeof setTimeout> }>();
	const pendingTriggers = new Map<
		string,
		{ conversationId: string; events: BackgroundTaskTriggeredEvent[]; timer: ReturnType<typeof setTimeout> }
	>();
	let disposed = false;

	const flush = (conversationId: string): void => {
		const entry = pending.get(conversationId);
		if (!entry) return;
		clearTimeout(entry.timer);
		pending.delete(conversationId);
		if (disposed || entry.events.length === 0) return;
		if (!options.canDeliver(conversationId)) return;
		const remaining = options.remainingRunningOf(conversationId);
		const text = formatBackgroundTaskCompletionMessage(entry.events, remaining);
		void options.deliver(conversationId, text).catch((error: unknown) => {
			options.onError?.(conversationId, error);
		});
	};

	const flushTrigger = (key: string): void => {
		const entry = pendingTriggers.get(key);
		if (!entry) return;
		clearTimeout(entry.timer);
		pendingTriggers.delete(key);
		if (disposed || entry.events.length === 0) return;
		if (!options.canDeliver(entry.conversationId)) return;
		const text = formatBackgroundTaskTriggerMessage(entry.events);
		void options.deliver(entry.conversationId, text).catch((error: unknown) => {
			options.onError?.(entry.conversationId, error);
		});
	};

	return {
		notify(event: BackgroundTaskSettledEvent): void {
			if (disposed || !event.auto) return;
			const conversationId = event.task.conversationId;
			if (!conversationId) return;
			const existing = pending.get(conversationId);
			if (existing) {
				const idx = existing.events.findIndex((item) => item.task.id === event.task.id);
				if (idx >= 0) existing.events[idx] = event;
				else existing.events.push(event);
				return;
			}
			const timer = setTimeout(() => flush(conversationId), coalesceMs);
			timer.unref?.();
			pending.set(conversationId, { events: [event], timer });
		},

		notifyTrigger(event: BackgroundTaskTriggeredEvent): void {
			if (disposed) return;
			const conversationId = event.task.conversationId;
			if (!conversationId) return;
			const key = `${conversationId}:${event.task.id}`;
			const existing = pendingTriggers.get(key);
			if (existing) {
				existing.events.push(event);
				return;
			}
			const timer = setTimeout(() => flushTrigger(key), coalesceMs);
			timer.unref?.();
			pendingTriggers.set(key, { conversationId, events: [event], timer });
		},

		dispose(): void {
			disposed = true;
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
			}
			pending.clear();
			for (const entry of pendingTriggers.values()) {
				clearTimeout(entry.timer);
			}
			pendingTriggers.clear();
		},
	};
}
