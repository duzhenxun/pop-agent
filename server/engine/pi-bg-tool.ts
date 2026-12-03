/**
 * 会话里的 `background_task` 工具（pi 内置扩展壳）：把参数转交给 `session/background-task-exec.ts`。
 */
import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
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

export function makeBackgroundTaskToolExtension(options: BackgroundTaskToolOptions): InlineExtension {
	return {
		name: "pop-agent-background-tasks",
		hidden: true,
		factory: (pi) => {
			pi.registerTool(
				defineTool({
					name: "background_task",
					label: "background_task",
					description: BACKGROUND_TASK_TOOL_DESCRIPTION,
					promptSnippet: "启动、查看日志、停止或重启当前会话的后台任务与常驻脚本",
					promptGuidelines: BACKGROUND_TASK_TOOL_GUIDELINES,
					parameters: Type.Object({
						action: Type.Union([
							Type.Literal("start"),
							Type.Literal("list"),
							Type.Literal("logs"),
							Type.Literal("stop"),
							Type.Literal("restart"),
						]),
						command: Type.Optional(Type.String({ description: "start：要执行的 shell 命令" })),
						label: Type.Optional(Type.String({ description: "start：简短易读的任务名称" })),
						mode: Type.Optional(
							Type.Union([Type.Literal("daemon"), Type.Literal("job")], {
								description: "start：daemon=常驻服务（默认）；job=一次性后台长任务",
							}),
						),
						cwd: Type.Optional(Type.String({ description: "start：可选工作目录（默认当前工作区）" })),
						id: Type.Optional(Type.String({ description: "logs / stop / restart：目标任务 id" })),
						tail: Type.Optional(Type.Number({ description: "logs：返回末尾多少行日志（默认 80）" })),
						timeout_sec: Type.Optional(Type.Number({ description: "start：可选自动关闭超时（秒）" })),
						notify_on_match: Type.Optional(
							Type.String({
								description: "start：可选日志命中该正则时自动向主会话发通知，且保持进程持续运行不停止（适合消息监听）",
							}),
						),
						stop_on_match: Type.Optional(Type.String({ description: "start：可选日志命中该正则时自动关闭进程（仅一次性等待场景使用）" })),
						reason: Type.Optional(Type.String({ description: "stop：停止原因说明" })),
					}),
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
