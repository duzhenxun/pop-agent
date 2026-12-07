/**
 * 会话级后台任务与常驻脚本管理器。
 *
 * 纪律：
 *   1. 按 `conversationId` 强隔离：快照仅投影当前会话的任务列表，切会话绝不串台；
 *   2. 保留保活：切走会话或关闭右栏页签**不会**杀死常驻进程，仅在用户手动停止、
 *      达到预设退出条件（超时 / 日志正则命中）或服务退出时清理；
 *   3. 整棵进程树清理：POSIX 下以独立进程组（`detached: true`）启动，停止时先对 `-pid`
 *      发 SIGTERM 再兜底 SIGKILL；Windows 走 `killTree`（`taskkill /T /F`），杜绝孤儿占端口；
 *   4. 日志内存封顶：单任务环形缓冲（≤2000 行 / ≤512KB），不塞全量 Snapshot，走 SSE 按需订阅。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import express, { type Express } from "express";
import type { BackgroundTaskMode, BackgroundTaskStatus, BackgroundTaskView } from "../protocol.js";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { killTree } from "../util/spawn-cli.js";

const MAX_TASKS_PER_CONVERSATION = 30;
const MAX_LOG_LINES = 2000;
const MAX_LOG_BYTES = 512 * 1024;
const CHANGE_THROTTLE_MS = 200;

export type StartBackgroundTaskInput = {
	conversationId: string;
	workspace: string;
	command: string;
	label?: string;
	cwd?: string;
	mode?: BackgroundTaskMode;
	autoStop?: { timeoutSec?: number; matchRegex?: string };
	/** 日志命中该正则时自动向主会话提交触发通知，但不停止进程（适合持续消息监听） */
	notifyOnMatch?: string;
};

export type BackgroundTaskLogs = {
	lines: string[];
	truncated: boolean;
	totalLines: number;
};

export type BackgroundTaskSettledEvent = {
	task: BackgroundTaskView;
	/** true = 自然退出/异常退出或命中自动关闭条件（超时/正则）；false = 手动停止、重启、移除或服务停机清理 */
	auto: boolean;
	/** 末尾日志（供自动通知主会话直接查看关键输出） */
	tailLogs: string[];
	/** 当前会话中仍在运行的其它后台任务数 */
	remainingRunning: number;
};

export type BackgroundTaskTriggeredEvent = {
	task: BackgroundTaskView;
	pattern: string;
	/** 本次触发命中的日志行 */
	matchedLines: string[];
	/** 附带的末尾上下文日志 */
	tailLogs: string[];
};

type StopOrigin = "none" | "manual" | "auto" | "internal";

type LogListener = (event: { type: "chunk"; text: string } | { type: "state"; task: BackgroundTaskView }) => void;

export type RegisterVirtualTaskInput = {
	conversationId: string;
	workspace: string;
	label: string;
	command: string;
	/** true = 不走默认 onSettled/failed 通知（由上层协调器按批次汇总后统一回流） */
	silentSettle?: boolean;
	/** 用户点击停止 / 服务关闭时的中止回调 */
	onStop?: (reason?: string) => void | Promise<void>;
};

export type VirtualTaskHandle = {
	readonly view: BackgroundTaskView;
	appendLog: (text: string) => void;
	finish: (status: Exclude<BackgroundTaskStatus, "running">, reason?: string) => void;
};

type ManagedTask = {
	view: BackgroundTaskView;
	child: ChildProcess | null;
	virtual?: boolean;
	silentSettle?: boolean;
	onStop?: (reason?: string) => void | Promise<void>;
	lines: string[];
	bytes: number;
	truncated: boolean;
	remainder: string;
	listeners: Set<LogListener>;
	timeoutTimer: ReturnType<typeof setTimeout> | null;
	matchRegex: RegExp | null;
	notifyRegex: RegExp | null;
	stopping: boolean;
	stopOrigin: StopOrigin;
};

export type BackgroundTaskPort = {
	start(input: StartBackgroundTaskInput): BackgroundTaskView;
	/** 注册一个进程内异步任务（例如跨引擎交叉验证），复用后台任务面板的状态、实时日志与停止控制 */
	registerTask(input: RegisterVirtualTaskInput): VirtualTaskHandle;
	list(conversationId: string): BackgroundTaskView[];
	runningCounts(): Record<string, number>;
	get(taskId: string): BackgroundTaskView | null;
	readLogs(taskId: string, tail?: number): BackgroundTaskLogs | null;
	subscribeLogs(taskId: string, listener: LogListener): () => void;
	clearLogs(taskId: string): boolean;
	stop(taskId: string, reason?: string): Promise<BackgroundTaskView | null>;
	restart(taskId: string): Promise<BackgroundTaskView | null>;
	remove(taskId: string): Promise<boolean>;
	clearFinished(conversationId: string): number;
	dispose(): Promise<void>;
};

/** 杀掉整棵进程树：POSIX 优先对进程组 `-pid` 发信号，避免 shell 子进程残留占端口 */
function terminateProcessGroup(child: ChildProcess): void {
	const pid = child.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		killTree(child);
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			// 已退出
		}
	}
	const killer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {
				// 已退出
			}
		}
	}, 2500);
	killer.unref?.();
}

function defaultLabelFor(command: string): string {
	const oneLine = command.replace(/\s+/g, " ").trim();
	return oneLine.length <= 40 ? oneLine : `${oneLine.slice(0, 39)}…`;
}

function resolveTaskCwd(rawCwd: string | undefined, workspace: string): string {
	const base = canonicalCwd(workspace || process.cwd());
	if (!rawCwd || rawCwd.trim() === "") return base;
	const target = canonicalCwd(rawCwd);
	try {
		if (existsSync(target) && statSync(target).isDirectory()) return target;
	} catch {
		// 退回工作区根目录
	}
	return base;
}

function shellCommandFor(command: string): { file: string; args: string[] } {
	if (process.platform === "win32") {
		return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
	}
	return { file: "/bin/sh", args: ["-c", command] };
}

function cloneView(view: BackgroundTaskView): BackgroundTaskView {
	return {
		...view,
		...(view.autoStop ? { autoStop: { ...view.autoStop } } : {}),
	};
}

export function createBackgroundTaskManager(options: {
	onChanged?: () => void;
	onNotice?: (text: string, level: "info" | "warn" | "error", conversationId?: string) => void;
	onSettled?: (event: BackgroundTaskSettledEvent) => void;
	onTriggered?: (event: BackgroundTaskTriggeredEvent) => void;
	now?: () => number;
} = {}): BackgroundTaskPort {
	const now = options.now ?? Date.now;
	const tasks = new Map<string, ManagedTask>();
	const byConversation = new Map<string, string[]>();
	let changeTimer: ReturnType<typeof setTimeout> | null = null;

	const notifyChanged = (immediate = false): void => {
		if (!options.onChanged) return;
		if (immediate) {
			if (changeTimer) {
				clearTimeout(changeTimer);
				changeTimer = null;
			}
			options.onChanged();
			return;
		}
		if (changeTimer) return;
		changeTimer = setTimeout(() => {
			changeTimer = null;
			options.onChanged?.();
		}, CHANGE_THROTTLE_MS);
		changeTimer.unref?.();
	};

	const emitLogEvent = (task: ManagedTask, event: { type: "chunk"; text: string } | { type: "state"; task: BackgroundTaskView }): void => {
		for (const listener of task.listeners) {
			try {
				listener(event);
			} catch {
				// 单个 SSE 连接异常不影响进程运行
			}
		}
	};

	const clearTimers = (task: ManagedTask): void => {
		if (task.timeoutTimer) {
			clearTimeout(task.timeoutTimer);
			task.timeoutTimer = null;
		}
	};

	const appendOutput = (task: ManagedTask, raw: string): void => {
		if (!raw) return;
		const normalized = raw.replace(/\r\n/g, "\n");
		emitLogEvent(task, { type: "chunk", text: normalized });

		const combined = task.remainder + normalized;
		const parts = combined.split("\n");
		task.remainder = parts.pop() ?? "";
		let matchedStop = false;
		const matchedNotifyLines: string[] = [];
		for (const line of parts) {
			task.lines.push(line);
			task.bytes += Buffer.byteLength(line, "utf8") + 1;
			task.view.logLines += 1;
			if (task.matchRegex && !task.stopping && task.matchRegex.test(line)) {
				matchedStop = true;
			}
			if (task.notifyRegex && !task.stopping && task.notifyRegex.test(line)) {
				matchedNotifyLines.push(line);
			}
		}
		if (!matchedStop && task.matchRegex && task.remainder && !task.stopping && task.matchRegex.test(task.remainder)) {
			matchedStop = true;
		}

		while (task.lines.length > MAX_LOG_LINES || task.bytes > MAX_LOG_BYTES) {
			const dropped = task.lines.shift();
			if (dropped === undefined) break;
			task.bytes -= Buffer.byteLength(dropped, "utf8") + 1;
			task.truncated = true;
		}
		notifyChanged(false);

		if (matchedNotifyLines.length > 0 && task.view.status === "running" && !task.stopping && options.onTriggered) {
			const tailLogs = task.lines.length > 20 ? task.lines.slice(-20) : [...task.lines];
			try {
				options.onTriggered({
					task: cloneView(task.view),
					pattern: task.view.notifyOnMatch ?? "",
					matchedLines: matchedNotifyLines,
					tailLogs,
				});
			} catch {
				// 回调异常不影响常驻进程运行
			}
		}

		if (matchedStop && task.view.status === "running") {
			void stopTask(task, `命中自动关闭条件（/${task.view.autoStop?.matchRegex ?? ""}/）`, "auto");
		}
	};

	const flushRemainder = (task: ManagedTask): void => {
		if (task.remainder === "") return;
		task.lines.push(task.remainder);
		task.bytes += Buffer.byteLength(task.remainder, "utf8") + 1;
		task.view.logLines += 1;
		task.remainder = "";
	};

	const settleTask = (
		task: ManagedTask,
		status: BackgroundTaskStatus,
		exitCode: number | null,
		stopReason?: string,
	): void => {
		clearTimers(task);
		flushRemainder(task);
		task.child = null;
		if (task.view.status !== "running") return;
		const stopOrigin = task.stopOrigin;
		task.view.status = status;
		task.view.exitCode = exitCode;
		task.view.endedAt = now();
		if (stopReason) task.view.stopReason = stopReason;
		const snapshot = cloneView(task.view);
		emitLogEvent(task, { type: "state", task: snapshot });
		notifyChanged(true);
		if (status === "failed" && !task.silentSettle) {
			options.onNotice?.(
				`后台任务「${task.view.label}」异常退出（exit ${exitCode ?? "?"}）`,
				"warn",
				task.view.conversationId,
			);
		}
		if (options.onSettled && !task.silentSettle) {
			const auto = status === "exited" || status === "failed" || (status === "stopped" && stopOrigin === "auto");
			const ids = byConversation.get(task.view.conversationId) ?? [];
			let remainingRunning = 0;
			for (const id of ids) {
				if (tasks.get(id)?.view.status === "running") remainingRunning += 1;
			}
			const tailLogs = task.lines.length > 30 ? task.lines.slice(-30) : [...task.lines];
			try {
				options.onSettled({
					task: snapshot,
					auto,
					tailLogs,
					remainingRunning,
				});
			} catch {
				// 回调异常不影响任务收尾状态
			}
		}
	};

	const spawnIntoTask = (task: ManagedTask): void => {
		clearTimers(task);
		task.stopping = false;
		task.stopOrigin = "none";
		task.view.status = "running";
		task.view.startedAt = now();
		task.view.endedAt = undefined;
		task.view.exitCode = undefined;
		task.view.stopReason = undefined;

		const { file, args } = shellCommandFor(task.view.command);
		const child = spawn(file, args, {
			cwd: task.view.cwd,
			env: { ...process.env, FORCE_COLOR: "0" },
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		task.child = child;
		task.view.pid = child.pid;

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => appendOutput(task, chunk));
		child.stderr?.on("data", (chunk: string) => appendOutput(task, chunk));

		child.on("error", (error) => {
			appendOutput(task, `\n[pop-agent] 启动失败: ${error.message}\n`);
			settleTask(task, "failed", null, error.message);
		});

		child.on("close", (code, signal) => {
			if (task.stopping) {
				settleTask(task, "stopped", code, task.view.stopReason ?? "手动停止");
				return;
			}
			const ok = code === 0 || (code === null && signal === null);
			const reason = signal ? `收到信号 ${signal}` : undefined;
			settleTask(task, ok ? "exited" : "failed", code, reason);
		});

		const timeoutSec = task.view.autoStop?.timeoutSec;
		if (typeof timeoutSec === "number" && Number.isFinite(timeoutSec) && timeoutSec > 0) {
			task.timeoutTimer = setTimeout(() => {
				void stopTask(task, `达到超时条件（${timeoutSec} 秒）`, "auto");
			}, Math.round(timeoutSec * 1000));
			task.timeoutTimer.unref?.();
		}

		emitLogEvent(task, { type: "state", task: cloneView(task.view) });
		notifyChanged(true);
	};

	const stopTask = async (
		task: ManagedTask,
		reason = "手动停止",
		origin: Exclude<StopOrigin, "none"> = "manual",
	): Promise<BackgroundTaskView> => {
		clearTimers(task);
		if (task.view.status !== "running") {
			return cloneView(task.view);
		}
		if (task.virtual) {
			task.stopping = true;
			task.stopOrigin = origin;
			task.view.stopReason = reason;
			appendOutput(task, `\n[pop-agent] 正在停止任务：${reason}\n`);
			try {
				await task.onStop?.(reason);
			} catch {
				// 停止回调异常不影响状态收尾
			}
			if (task.view.status === "running") {
				settleTask(task, "stopped", null, reason);
			}
			return cloneView(task.view);
		}
		if (!task.child) {
			return cloneView(task.view);
		}
		task.stopping = true;
		task.stopOrigin = origin;
		task.view.stopReason = reason;
		const child = task.child;
		appendOutput(task, `\n[pop-agent] 正在停止任务：${reason}\n`);
		terminateProcessGroup(child);
		await Promise.race([
			new Promise<void>((resolve) => child.once("close", () => resolve())),
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 1500);
				timer.unref?.();
			}),
		]);
		if (task.view.status === "running") {
			settleTask(task, "stopped", null, reason);
		}
		return cloneView(task.view);
	};

	const trimConversation = (conversationId: string): void => {
		const ids = byConversation.get(conversationId);
		if (!ids || ids.length <= MAX_TASKS_PER_CONVERSATION) return;
		for (let i = ids.length - 1; i >= 0 && ids.length > MAX_TASKS_PER_CONVERSATION; i -= 1) {
			const id = ids[i]!;
			const candidate = tasks.get(id);
			if (candidate && candidate.view.status === "running") continue;
			ids.splice(i, 1);
			tasks.delete(id);
		}
	};

	const detachAndTerminateOldChild = (task: ManagedTask): void => {
		const oldChild = task.child;
		task.child = null;
		if (!oldChild) return;
		oldChild.stdout?.removeAllListeners("data");
		oldChild.stderr?.removeAllListeners("data");
		oldChild.removeAllListeners("close");
		oldChild.removeAllListeners("error");
		oldChild.on("error", () => {});
		terminateProcessGroup(oldChild);
	};

	const moveToFront = (conversationId: string, taskId: string): void => {
		const ids = byConversation.get(conversationId);
		if (!ids) return;
		const idx = ids.indexOf(taskId);
		if (idx > 0) {
			ids.splice(idx, 1);
			ids.unshift(taskId);
		}
	};

	return {
		start(input) {
			const command = input.command.trim();
			if (command === "") throw new Error("后台任务命令不能为空");
			const conversationId = input.conversationId.trim();
			if (conversationId === "") throw new Error("缺少会话 id，无法挂载后台任务");

			let compiledRegex: RegExp | null = null;
			const rawRegex = input.autoStop?.matchRegex?.trim();
			if (rawRegex) {
				try {
					compiledRegex = new RegExp(rawRegex);
				} catch (error) {
					throw new Error(`自动关闭正则无效：${error instanceof Error ? error.message : String(error)}`);
				}
			}
			let compiledNotifyRegex: RegExp | null = null;
			const rawNotifyRegex = input.notifyOnMatch?.trim();
			if (rawNotifyRegex) {
				try {
					compiledNotifyRegex = new RegExp(rawNotifyRegex);
				} catch (error) {
					throw new Error(`触发通知正则无效：${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const timeoutSec =
				typeof input.autoStop?.timeoutSec === "number" &&
				Number.isFinite(input.autoStop.timeoutSec) &&
				input.autoStop.timeoutSec > 0
					? Math.round(input.autoStop.timeoutSec)
					: undefined;
			const autoStop =
				timeoutSec || rawRegex
					? {
							...(timeoutSec ? { timeoutSec } : {}),
							...(rawRegex ? { matchRegex: rawRegex } : {}),
						}
					: undefined;

			const cwd = resolveTaskCwd(input.cwd, input.workspace);
			const mode: BackgroundTaskMode = input.mode === "job" ? "job" : "daemon";
			const explicitLabel = input.label?.trim() || "";
			const label = explicitLabel || defaultLabelFor(command);

			// 同会话内去重复用：显式传了 label 时按同名复用，未传 label 时按同命令复用，避免同类任务堆出多条重复卡片
			const existingIds = byConversation.get(conversationId) ?? [];
			let existingTask: ManagedTask | null = null;
			for (const existingId of existingIds) {
				const candidate = tasks.get(existingId);
				if (!candidate || candidate.virtual) continue;
				const matched =
					explicitLabel !== ""
						? candidate.view.label.trim() === explicitLabel
						: candidate.view.command.trim() === command;
				if (matched) {
					existingTask = candidate;
					break;
				}
			}

			if (existingTask) {
				const sameConfig =
					existingTask.view.command.trim() === command &&
					existingTask.view.cwd === cwd &&
					existingTask.view.mode === mode &&
					(existingTask.view.autoStop?.timeoutSec ?? undefined) === (autoStop?.timeoutSec ?? undefined) &&
					(existingTask.view.autoStop?.matchRegex ?? undefined) === (autoStop?.matchRegex ?? undefined) &&
					(existingTask.view.notifyOnMatch ?? undefined) === (rawNotifyRegex || undefined);

				if (existingTask.view.status === "running" && sameConfig) {
					if (explicitLabel) existingTask.view.label = label;
					moveToFront(conversationId, existingTask.view.id);
					notifyChanged(true);
					return cloneView(existingTask.view);
				}

				if (existingTask.view.status === "running") {
					clearTimers(existingTask);
					detachAndTerminateOldChild(existingTask);
					appendOutput(existingTask, "\n[pop-agent] 已更新配置并重启任务...\n");
				} else {
					appendOutput(existingTask, "\n[pop-agent] 重新启动任务...\n");
				}

				existingTask.view.label = label;
				existingTask.view.command = command;
				existingTask.view.cwd = cwd;
				existingTask.view.mode = mode;
				if (autoStop) existingTask.view.autoStop = autoStop;
				else delete existingTask.view.autoStop;
				if (rawNotifyRegex) existingTask.view.notifyOnMatch = rawNotifyRegex;
				else delete existingTask.view.notifyOnMatch;
				existingTask.matchRegex = compiledRegex;
				existingTask.notifyRegex = compiledNotifyRegex;
				moveToFront(conversationId, existingTask.view.id);
				spawnIntoTask(existingTask);
				return cloneView(existingTask.view);
			}

			const id = `bg-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
			const view: BackgroundTaskView = {
				id,
				conversationId,
				label,
				command,
				cwd,
				mode,
				status: "running",
				startedAt: now(),
				...(autoStop ? { autoStop } : {}),
				...(rawNotifyRegex ? { notifyOnMatch: rawNotifyRegex } : {}),
				logLines: 0,
			};
			const managed: ManagedTask = {
				view,
				child: null,
				lines: [],
				bytes: 0,
				truncated: false,
				remainder: "",
				listeners: new Set(),
				timeoutTimer: null,
				matchRegex: compiledRegex,
				notifyRegex: compiledNotifyRegex,
				stopping: false,
				stopOrigin: "none",
			};
			tasks.set(id, managed);
			const list = byConversation.get(conversationId) ?? [];
			list.unshift(id);
			byConversation.set(conversationId, list);
			trimConversation(conversationId);
			spawnIntoTask(managed);
			return cloneView(managed.view);
		},

		registerTask(input) {
			const conversationId = input.conversationId.trim();
			if (conversationId === "") throw new Error("缺少会话 id，无法挂载后台任务");
			const id = `bg-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
			const cwd = resolveTaskCwd(undefined, input.workspace);
			const view: BackgroundTaskView = {
				id,
				conversationId,
				label: input.label.trim() || "后台任务",
				command: input.command.trim() || input.label.trim() || "cross-engine-verify",
				cwd,
				mode: "job",
				status: "running",
				startedAt: now(),
				logLines: 0,
			};
			const managed: ManagedTask = {
				view,
				child: null,
				virtual: true,
				silentSettle: input.silentSettle === true,
				onStop: input.onStop,
				lines: [],
				bytes: 0,
				truncated: false,
				remainder: "",
				listeners: new Set(),
				timeoutTimer: null,
				matchRegex: null,
				notifyRegex: null,
				stopping: false,
				stopOrigin: "none",
			};
			tasks.set(id, managed);
			const list = byConversation.get(conversationId) ?? [];
			list.unshift(id);
			byConversation.set(conversationId, list);
			trimConversation(conversationId);
			emitLogEvent(managed, { type: "state", task: cloneView(managed.view) });
			notifyChanged(true);
			return {
				get view() {
					return cloneView(managed.view);
				},
				appendLog: (text) => appendOutput(managed, text),
				finish: (status, reason) => {
					const exitCode = status === "exited" ? 0 : status === "failed" ? 1 : null;
					settleTask(managed, status, exitCode, reason);
				},
			};
		},

		list(conversationId) {
			const ids = byConversation.get(conversationId) ?? [];
			const out: BackgroundTaskView[] = [];
			for (const id of ids) {
				const item = tasks.get(id);
				if (item) out.push(cloneView(item.view));
			}
			return out;
		},

		runningCounts() {
			const counts: Record<string, number> = {};
			for (const [conversationId, ids] of byConversation.entries()) {
				let count = 0;
				for (const id of ids) {
					if (tasks.get(id)?.view.status === "running") count += 1;
				}
				if (count > 0) counts[conversationId] = count;
			}
			return counts;
		},

		get(taskId) {
			const item = tasks.get(taskId);
			return item ? cloneView(item.view) : null;
		},

		readLogs(taskId, tail = 300) {
			const item = tasks.get(taskId);
			if (!item) return null;
			const safeTail = Math.max(1, Math.min(MAX_LOG_LINES, Math.round(tail)));
			const all = item.remainder ? [...item.lines, item.remainder] : item.lines;
			const slice = all.length > safeTail ? all.slice(-safeTail) : [...all];
			return {
				lines: slice,
				truncated: item.truncated || all.length > safeTail,
				totalLines: item.view.logLines + (item.remainder ? 1 : 0),
			};
		},

		subscribeLogs(taskId, listener) {
			const item = tasks.get(taskId);
			if (!item) return () => {};
			item.listeners.add(listener);
			return () => item.listeners.delete(listener);
		},

		clearLogs(taskId) {
			const item = tasks.get(taskId);
			if (!item) return false;
			item.lines = [];
			item.bytes = 0;
			item.truncated = false;
			item.remainder = "";
			item.view.logLines = 0;
			notifyChanged(true);
			return true;
		},

		async stop(taskId, reason) {
			const item = tasks.get(taskId);
			if (!item) return null;
			return stopTask(item, reason, "manual");
		},

		async restart(taskId) {
			const item = tasks.get(taskId);
			if (!item) return null;
			if (item.virtual) {
				throw new Error("该跨引擎验证任务不支持重启，请在对话中重新 @ 引擎发起");
			}
			if (item.view.status === "running") {
				await stopTask(item, "重启前停止", "internal");
			}
			appendOutput(item, `\n[pop-agent] 正在重启任务...\n`);
			spawnIntoTask(item);
			return cloneView(item.view);
		},

		async remove(taskId) {
			const item = tasks.get(taskId);
			if (!item) return false;
			if (item.view.status === "running") {
				await stopTask(item, "已移除任务", "internal");
			}
			clearTimers(item);
			item.listeners.clear();
			tasks.delete(taskId);
			const ids = byConversation.get(item.view.conversationId);
			if (ids) {
				const next = ids.filter((id) => id !== taskId);
				if (next.length > 0) byConversation.set(item.view.conversationId, next);
				else byConversation.delete(item.view.conversationId);
			}
			notifyChanged(true);
			return true;
		},

		clearFinished(conversationId) {
			const ids = byConversation.get(conversationId);
			if (!ids || ids.length === 0) return 0;
			const kept: string[] = [];
			let removed = 0;
			for (const id of ids) {
				const item = tasks.get(id);
				if (!item) continue;
				if (item.view.status === "running") {
					kept.push(id);
				} else {
					clearTimers(item);
					item.listeners.clear();
					tasks.delete(id);
					removed += 1;
				}
			}
			if (kept.length > 0) byConversation.set(conversationId, kept);
			else byConversation.delete(conversationId);
			if (removed > 0) notifyChanged(true);
			return removed;
		},

		async dispose() {
			if (changeTimer) {
				clearTimeout(changeTimer);
				changeTimer = null;
			}
			const running = [...tasks.values()].filter((item) => item.view.status === "running");
			await Promise.all(running.map((item) => stopTask(item, "服务退出清理", "internal").catch(() => undefined)));
			for (const item of tasks.values()) {
				clearTimers(item);
				item.listeners.clear();
			}
			tasks.clear();
			byConversation.clear();
		},
	};
}

/** 挂载后台任务 REST + SSE 路由（前端右侧栏「后台任务」面板调用） */
export function registerBackgroundTaskRoutes(
	app: Express,
	options: {
		manager: BackgroundTaskPort;
		workspaceOf: (conversationId: string) => string;
	},
): void {
	const { manager } = options;

	app.get("/api/background-tasks", (req, res) => {
		const conversationId = typeof req.query.conversationId === "string" ? req.query.conversationId.trim() : "";
		if (!conversationId) {
			res.json({ ok: true, tasks: [], counts: manager.runningCounts() });
			return;
		}
		res.json({ ok: true, tasks: manager.list(conversationId), counts: manager.runningCounts() });
	});

	app.post("/api/background-tasks", express.json({ limit: "64kb" }), (req, res) => {
		const body = (req.body ?? {}) as Record<string, unknown>;
		const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
		const command = typeof body.command === "string" ? body.command.trim() : "";
		if (!conversationId || !command) {
			res.status(400).json({ ok: false, error: "需要 conversationId 与 command" });
			return;
		}
		const mode: BackgroundTaskMode = body.mode === "job" ? "job" : "daemon";
		const label = typeof body.label === "string" ? body.label : undefined;
		const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
		const timeoutSec = typeof body.timeoutSec === "number" ? body.timeoutSec : undefined;
		const matchRegex = typeof body.matchRegex === "string" ? body.matchRegex : undefined;
		const notifyOnMatch = typeof body.notifyOnMatch === "string" ? body.notifyOnMatch : undefined;
		try {
			const task = manager.start({
				conversationId,
				workspace: options.workspaceOf(conversationId),
				command,
				label,
				cwd,
				mode,
				...(timeoutSec || matchRegex ? { autoStop: { timeoutSec, matchRegex } } : {}),
				...(notifyOnMatch ? { notifyOnMatch } : {}),
			});
			res.json({ ok: true, task });
		} catch (error) {
			res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.get("/api/background-tasks/:id/logs", (req, res) => {
		const tail = Number(req.query.tail ?? 300);
		const logs = manager.readLogs(req.params.id, Number.isFinite(tail) ? tail : 300);
		if (!logs) {
			res.status(404).json({ ok: false, error: "后台任务不存在" });
			return;
		}
		res.json({ ok: true, ...logs });
	});

	app.get("/api/background-tasks/:id/stream", (req, res) => {
		const taskId = req.params.id;
		const task = manager.get(taskId);
		if (!task) {
			res.status(404).json({ ok: false, error: "后台任务不存在" });
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		const send = (event: string, data: unknown) => {
			if (res.writableEnded) return;
			res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		};
		const initial = manager.readLogs(taskId, 500);
		send("init", {
			task,
			text: initial ? `${initial.lines.join("\n")}${initial.lines.length > 0 ? "\n" : ""}` : "",
			truncated: initial?.truncated ?? false,
		});
		const off = manager.subscribeLogs(taskId, (evt) => {
			if (evt.type === "chunk") send("chunk", { text: evt.text });
			else send("state", { task: evt.task });
		});
		const heartbeat = setInterval(() => {
			if (!res.writableEnded) res.write(": keepalive\n\n");
		}, 20_000);
		req.on("close", () => {
			clearInterval(heartbeat);
			off();
		});
	});

	app.post("/api/background-tasks/clear-finished", express.json({ limit: "16kb" }), (req, res) => {
		const conversationId =
			typeof (req.body as Record<string, unknown> | undefined)?.conversationId === "string"
				? ((req.body as Record<string, unknown>).conversationId as string).trim()
				: "";
		if (!conversationId) {
			res.status(400).json({ ok: false, error: "需要 conversationId" });
			return;
		}
		const removed = manager.clearFinished(conversationId);
		res.json({ ok: true, removed });
	});

	app.post("/api/background-tasks/:id/stop", express.json({ limit: "16kb" }), async (req, res) => {
		const reason =
			typeof (req.body as Record<string, unknown> | undefined)?.reason === "string"
				? ((req.body as Record<string, unknown>).reason as string)
				: "用户手动停止";
		const task = await manager.stop(req.params.id, reason);
		if (!task) {
			res.status(404).json({ ok: false, error: "后台任务不存在" });
			return;
		}
		res.json({ ok: true, task });
	});

	app.post("/api/background-tasks/:id/restart", async (req, res) => {
		try {
			const task = await manager.restart(req.params.id);
			if (!task) {
				res.status(404).json({ ok: false, error: "后台任务不存在" });
				return;
			}
			res.json({ ok: true, task });
		} catch (error) {
			res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/background-tasks/:id/clear-logs", (req, res) => {
		if (!manager.clearLogs(req.params.id)) {
			res.status(404).json({ ok: false, error: "后台任务不存在" });
			return;
		}
		res.json({ ok: true });
	});

	app.delete("/api/background-tasks/:id", async (req, res) => {
		const ok = await manager.remove(req.params.id);
		if (!ok) {
			res.status(404).json({ ok: false, error: "后台任务不存在" });
			return;
		}
		res.json({ ok: true });
	});
}
