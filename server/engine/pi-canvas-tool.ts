/**
 * 会话里的 `canvas` 工具（pi 内置扩展壳）：把参数转交给 `session/canvas-exec.ts`。
 */
import type { InlineExtension } from "./pi-sdk-types.js";
import { requireLoadedPiBundle } from "./pi-loader.js";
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

const CANVAS_LAYOUTS = [
	"card",
	"flowchart",
	"arch",
	"radial",
	"mindmap",
	"swimlane",
	"gantt",
	"timeline",
	"kanban",
	"matrix",
	"grouped",
	"checklist",
] as const;

const CANVAS_KINDS = ["task", "milestone", "risk", "doc", "decision"] as const;
const CANVAS_STATUSES = ["todo", "doing", "done", "blocked"] as const;

type CanvasLayout = (typeof CANVAS_LAYOUTS)[number];
type CanvasKind = (typeof CANVAS_KINDS)[number];
type CanvasStatus = (typeof CANVAS_STATUSES)[number];

type CanvasParams = {
	action: "read" | "plan" | "add" | "update" | "status" | "remove" | "clear" | "sub_plan";
	goal?: string;
	layout?: CanvasLayout;
	style?: CanvasLayout;
	nodes?: Array<{
		id?: string;
		title: string;
		detail?: string;
		kind?: CanvasKind;
		status?: CanvasStatus;
	}>;
	edges?: Array<{ from: string; to: string; label?: string }>;
	id?: string;
	parent?: string;
	status?: CanvasStatus;
	title?: string;
	detail?: string;
	kind?: CanvasKind;
	ids?: string[];
};

const stringLiterals = (values: readonly string[], description?: string) => ({
	anyOf: values.map((value) => ({ type: "string", const: value })),
	...(description ? { description } : {}),
});

export function makeCanvasToolExtension(options: CanvasToolOptions): InlineExtension {
	return {
		name: "pop-agent-canvas",
		hidden: true,
		factory: (pi) => {
			pi.registerTool(
				requireLoadedPiBundle().codingAgent.defineTool<CanvasParams>({
					name: "canvas",
					label: "canvas",
					description: CANVAS_TOOL_DESCRIPTION,
					promptSnippet: "把接下来要做的事画成一张图（无限画布）",
					promptGuidelines: CANVAS_TOOL_GUIDELINES,
					parameters: {
						type: "object",
						required: ["action"],
						properties: {
							action: stringLiterals(["read", "plan", "add", "update", "status", "remove", "clear", "sub_plan"]),
							goal: { type: "string", description: "这张图要达成什么（用户那句话的浓缩）" },
							layout: stringLiterals(
								CANVAS_LAYOUTS,
								"plan 可选：建议的默认展示视图（不传则按内容自动推断，低于用户手动选择）",
							),
							style: stringLiterals(CANVAS_LAYOUTS, "layout 的兼容别名，plan 时建议默认展示视图"),
							nodes: {
								type: "array",
								items: {
									type: "object",
									required: ["title"],
									properties: {
										id: { type: "string", description: "短 id（仅字母数字-_），不传自动编号；后续改它要用这个" },
										title: { type: "string", description: "一句话说清这一步做什么" },
										detail: {
											type: "string",
											description: "怎么做 / 验收标准：**短句**，一行一件事（多条用 \\n 分行），总共一两行就够",
										},
										kind: stringLiterals(CANVAS_KINDS),
										status: stringLiterals(CANVAS_STATUSES),
									},
								},
							},
							edges: {
								type: "array",
								items: {
									type: "object",
									required: ["from", "to"],
									properties: {
										from: { type: "string" },
										to: { type: "string" },
										label: { type: "string" },
									},
								},
							},
							id: { type: "string", description: "update / status / sub_plan 要改哪个节点" },
							parent: { type: "string", description: "读/改子计划里的节点时传：那一步的 id。不传 = 主图" },
							status: stringLiterals(CANVAS_STATUSES),
							title: { type: "string" },
							detail: { type: "string" },
							kind: stringLiterals(CANVAS_KINDS, "update：改节点类型（task / milestone / risk / doc / decision）"),
							ids: {
								type: "array",
								items: { type: "string" },
								description: "remove：要删的节点 id",
							},
						},
					},
					async execute(_id, params) {
						const result = await executeCanvasAction(options.port(), options.conversationId, params);
						return result.ok ? ok(result.text) : failure(result.text);
					},
				}),
			);
		},
	};
}
