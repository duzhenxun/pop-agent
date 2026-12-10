/**
 * 会话里的 `background_task` 工具（pi 内置扩展壳）：把参数转交给 `session/background-task-exec.ts`。
 */
import type { InlineExtension } from "./pi-sdk-types.js";
import { requireLoadedPiBundle } from "./pi-loader.js";
import type { BackgroundTaskPort } from "../session/background-tasks.js";
import {
	BACKGROUND_TASK_TOOL_DESCRIPTION,
	BACKGROUND_TASK_TOOL_GUIDELINES,
	executeBackgroundTaskAction,
} from "../session/background-task-exec.js";

type BackgroundTaskToolOptions = {
	port: () => BackgroundTaskPort | null;
	conversationId: string;
	workspace: string;
};

type BackgroundTaskParams = {
	action: "start" | "list" | "logs" | "stop" | "restart";
	command?: string;
	label?: string;
	mode?: "daemon" | "job";
	cwd?: string;
	id?: string;
	tail?: number;
	timeout_sec?: number;
	notify_on_match?: string;
	stop_on_match?: string;
	reason?: string;
};

const stringLiterals = (values: readonly string[], description?: string) => ({
	anyOf: values.map((value) => ({ type: "string", const: value })),
	...(description ? { description } : {}),
});

export function makeBackgroundTaskToolExtension(options: BackgroundTaskToolOptions): InlineExtension {
	return {
		name: "pop-agent-background-tasks",
		hidden: true,
		factory: (pi) => {
			pi.registerTool(
				requireLoadedPiBundle().codingAgent.defineTool<BackgroundTaskParams>({
					name: "background_task",
					label: "background_task",
					description: BACKGROUND_TASK_TOOL_DESCRIPTION,
					promptSnippet: "启动、查看日志、停止或重启当前会话的后台任务与常驻脚本",
					promptGuidelines: BACKGROUND_TASK_TOOL_GUIDELINES,
					parameters: {
						type: "object",
						required: ["action"],
						properties: {
							action: stringLiterals(["start", "list", "logs", "stop", "restart"]),
							command: { type: "string", description: "start：要执行的 shell 命令" },
							label: { type: "string", description: "start：简短易读的任务名称" },
							mode: stringLiterals(["daemon", "job"], "start：daemon=常驻服务（默认）；job=一次性后台长任务"),
							cwd: { type: "string", description: "start：可选工作目录（默认当前工作区）" },
							id: { type: "string", description: "logs / stop / restart：目标任务 id" },
							tail: { type: "number", description: "logs：返回末尾多少行日志（默认 80）" },
							timeout_sec: { type: "number", description: "start：可选自动关闭超时（秒）" },
							notify_on_match: {
								type: "string",
								description: "start：可选日志命中该正则时自动向主会话发通知，且保持进程持续运行不停止（适合消息监听）",
							},
							stop_on_match: {
								type: "string",
								description: "start：可选日志命中该正则时自动关闭进程（仅一次性等待场景使用）",
							},
							reason: { type: "string", description: "stop：停止原因说明" },
						},
					},
					async execute(_id, params) {
						const result = await executeBackgroundTaskAction(
							options.port(),
							options.conversationId,
							options.workspace,
							params,
						);
						return result.ok
							? { content: [{ type: "text", text: result.text }], details: undefined }
							: { content: [{ type: "text", text: result.text }], details: undefined, isError: true };
					},
				}),
			);
		},
	};
}
