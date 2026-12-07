/**
 * 会话里的 `canvas` 工具（pi 内置扩展壳）：把参数转交给 `session/canvas-exec.ts`。
 */
import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import type { CanvasPort } from "../session/canvas.js";
import {
	CANVAS_TOOL_DESCRIPTION,
	CANVAS_TOOL_GUIDELINES,
	executeCanvasAction,
} from "../session/canvas-exec.js";

type CanvasToolOptions = {
	/** 惰性取端口：宿主先建运行时、后挂画布存储 */
	port: () => CanvasPort | null;
	/** 这条会话的 id：画布是按会话存的 */
	conversationId: string;
};

type Failure = { content: Array<{ type: "text"; text: string }>; details: undefined; isError: true };
type Success = { content: Array<{ type: "text"; text: string }>; details: undefined };

function ok(text: string): Success {
	return { content: [{ type: "text", text }], details: undefined };
}

function failure(text: string): Failure {
	return { content: [{ type: "text", text }], details: undefined, isError: true };
}

export function makeCanvasToolExtension(options: CanvasToolOptions): InlineExtension {
	return {
		name: "pop-agent-canvas",
		hidden: true,
		factory: (pi) => {
			pi.registerTool(
				defineTool({
					name: "canvas",
					label: "canvas",
					description: CANVAS_TOOL_DESCRIPTION,
					promptSnippet: "把接下来要做的事画成一张图（无限画布）",
					promptGuidelines: CANVAS_TOOL_GUIDELINES,
					parameters: Type.Object({
						action: Type.Union([
							Type.Literal("read"),
							Type.Literal("plan"),
							Type.Literal("add"),
							Type.Literal("update"),
							Type.Literal("status"),
							Type.Literal("remove"),
							Type.Literal("clear"),
							Type.Literal("sub_plan"),
						]),
						goal: Type.Optional(Type.String({ description: "这张图要达成什么（用户那句话的浓缩）" })),
						layout: Type.Optional(
							Type.Union(
								[
									Type.Literal("card"),
									Type.Literal("flowchart"),
									Type.Literal("arch"),
									Type.Literal("radial"),
									Type.Literal("mindmap"),
									Type.Literal("swimlane"),
									Type.Literal("gantt"),
									Type.Literal("timeline"),
									Type.Literal("kanban"),
									Type.Literal("matrix"),
									Type.Literal("grouped"),
									Type.Literal("checklist"),
								],
								{ description: "plan 可选：建议的默认展示视图（不传则按内容自动推断，低于用户手动选择）" },
							),
						),
						style: Type.Optional(
							Type.Union(
								[
									Type.Literal("card"),
									Type.Literal("flowchart"),
									Type.Literal("arch"),
									Type.Literal("radial"),
									Type.Literal("mindmap"),
									Type.Literal("swimlane"),
									Type.Literal("gantt"),
									Type.Literal("timeline"),
									Type.Literal("kanban"),
									Type.Literal("matrix"),
									Type.Literal("grouped"),
									Type.Literal("checklist"),
								],
								{ description: "layout 的兼容别名，plan 时建议默认展示视图" },
							),
						),
						nodes: Type.Optional(
							Type.Array(
								Type.Object({
									id: Type.Optional(Type.String({ description: "短 id（仅字母数字-_），不传自动编号；后续改它要用这个" })),
									title: Type.String({ description: "一句话说清这一步做什么" }),
									detail: Type.Optional(
										Type.String({
											description: "怎么做 / 验收标准：**短句**，一行一件事（多条用 \\n 分行），总共一两行就够",
										}),
									),
									kind: Type.Optional(
										Type.Union([
											Type.Literal("task"),
											Type.Literal("milestone"),
											Type.Literal("risk"),
											Type.Literal("doc"),
											Type.Literal("decision"),
										]),
									),
									status: Type.Optional(
										Type.Union([
											Type.Literal("todo"),
											Type.Literal("doing"),
											Type.Literal("done"),
											Type.Literal("blocked"),
										]),
									),
								}),
							),
						),
						edges: Type.Optional(
							Type.Array(
								Type.Object({
									from: Type.String(),
									to: Type.String(),
									label: Type.Optional(Type.String()),
								}),
							),
						),
						id: Type.Optional(Type.String({ description: "update / status / sub_plan 要改哪个节点" })),
						parent: Type.Optional(
							Type.String({ description: "读/改子计划里的节点时传：那一步的 id。不传 = 主图" }),
						),
						status: Type.Optional(
							Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done"), Type.Literal("blocked")]),
						),
						title: Type.Optional(Type.String()),
						detail: Type.Optional(Type.String()),
						kind: Type.Optional(
							Type.Union(
								[
									Type.Literal("task"),
									Type.Literal("milestone"),
									Type.Literal("risk"),
									Type.Literal("doc"),
									Type.Literal("decision"),
								],
								{ description: "update：改节点类型（task / milestone / risk / doc / decision）" },
							),
						),
						ids: Type.Optional(Type.Array(Type.String(), { description: "remove：要删的节点 id" })),
					}),
					async execute(_id, params) {
						const result = await executeCanvasAction(options.port(), options.conversationId, params);
						return result.ok ? ok(result.text) : failure(result.text);
					},
				}),
			);
		},
	};
}
