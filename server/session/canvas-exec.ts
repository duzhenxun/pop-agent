/**
 * `canvas` 工具的统一描述、JSON Schema 与执行入口。
 *
 * 为什么要抽到 `session/` 层：
 *   - `pi` 走进程内 InlineExtension（`engine/pi-canvas-tool.ts`）；
 *   - ACP 引擎（`agy` / `claude` / `opencode` / `dsh`）走工作台注入的本地 stdio MCP（`mcp/canvas-mcp-bridge.ts`）。
 * 两边共用同一份参数语义与 `executeCanvasAction`，改一处全引擎同步生效。
 */
import {
	CANVAS_LAYOUT_STYLES,
	CANVAS_MAX_NODES,
	addNodes,
	describe,
	isEmptyDoc,
	planDoc,
	planSub,
	removeNodes,
	setStatus,
	updateNode,
	type CanvasPort,
	type EdgeInput,
	type NodeInput,
} from "./canvas.js";

export const CANVAS_TOOL_DESCRIPTION = [
	"把「接下来要做什么」画到用户右侧的无限画布上（一条会话一份，用户能直接看见）。",
	"节点 = 一次能做完的具体动作；edges 连出先后顺序（from 先于 to）。坐标由宿主自动排，**不要传 x/y**。",
	"Actions:",
	"- `read`：读当前画布（传 `parent` 则读对应节点的子计划；改之前先读）。",
	"- `plan`：**整体画一张新图**（替换旧的）。给 `goal`（用户那句话的浓缩）+ `nodes` + `edges`，可选传 `layout`（或别名 `style`）建议默认展示视图。用户说「我要做一个 X / 帮我拆一下 / 规划一下 / 在画布画出来」时用这个。",
	"- `sub_plan`：给 `id` 指定的那一步挂一层**子计划**（`nodes` + `edges`）。主图只留这一步的汇总，用户双击节点钻进去看细节。一步的活超过 3 条子动作时用它。",
	"- `add`：往现有图（或 `parent` 子计划）追加节点 / 连线，不动已有节点坐标。",
	"- `update`：改某个节点的标题、说明或类型（`kind`）。",
	"- `status`：把某个节点标成 doing / done / blocked / todo（干完一步就标一下）。",
	"- `remove`：删节点（连带删掉挂在它上面的线）。",
	"- `clear`：清空整张画布。",
].join("\n");

export const CANVAS_TOOL_GUIDELINES = [
	"用户描述一件要做的、需要多步才能完成的事（「我要做一个签到活动」「把这个需求拆一下」「在右边画布画出来」）时，用 `canvas` 工具的 `plan` 把它画成图——这是这个工作台展示计划与结构图的主要方式，比在正文里列 1.2.3 更好用。",
	"节点粒度是**一次能做完的具体动作**（「在活动后台建档期配置」），不是空泛阶段（「开发」）。一张图 5–10 个节点最好，最多 40 个。",
	"节点类型别全用默认的 task：交付点用 milestone（「上线」「灰度完成」）、容易翻车的点用 risk（「连签跨零点」「时区切天」）、要人拍板的用 decision、参考资料用 doc。图上会按类型显示不同图标和颜色，全是 task 会很难读。",
	"只在真有先后依赖时才连 edges；能并行的不要硬连成一条线。",
	"不要传坐标：x/y 由宿主按依赖分层算好；`plan` 可按内容传 `layout` 建议最合适的默认视图（`card / flowchart / arch / radial / mindmap / swimlane / gantt / timeline / kanban / matrix / grouped / checklist`，未传时前端会自动按内容推断，用户手动切换后始终以用户为准）。",
	"改图之前先 `read`；改完用一句话报「画了 N 个节点、几条依赖」，不要把整张图在正文里再念一遍。",
	"开始干某一步时用 `status` 把它标成 doing，干完标 done —— 用户在画布上看得到进度。",
	"一步的活儿要是自己也得好几步（「上线」里面还有 CR / 灰度 / 全量），用 `sub_plan` 把它拆到子计划里，别主图越铺越长。",
	"改子计划里的节点时给 `parent`（= 那一步的 id）；不传就是主图。",
	"节点的 `detail` 要短：卡片只有 240px 宽，**一行一件事**（多条用 \\n 分行），写长了就成一坨看不清。缺的数据项、要确认的问题这类清单，一条一行。",
	"如果用户没有要求画图、只是在问普通问题，就不要调用这个工具。",
];

/** 注入给支持附加系统提示词的外部引擎（如 `agy`）的精简画布指引 */
export const CANVAS_AGENT_GUIDANCE = [
	"## 右侧无限画布（`canvas` 工具）",
	...CANVAS_TOOL_GUIDELINES.map((line) => `- ${line}`),
].join("\n");

/** 标准 JSON Schema（给 MCP `tools/list` 的 `inputSchema` 用） */
export const CANVAS_TOOL_JSON_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["action"],
	properties: {
		action: {
			type: "string",
			enum: ["read", "plan", "add", "update", "status", "remove", "clear", "sub_plan"],
		},
		goal: {
			type: "string",
			description: "这张图要达成什么（用户那句话的浓缩）",
		},
		layout: {
			type: "string",
			enum: [...CANVAS_LAYOUT_STYLES],
			description:
				"plan 可选：建议的默认展示视图（card/flowchart/arch/radial/mindmap/swimlane/gantt/timeline/kanban/matrix/grouped/checklist）；不传则由前端按内容自动推断，且永远低于用户手动选择",
		},
		style: {
			type: "string",
			enum: [...CANVAS_LAYOUT_STYLES],
			description: "layout 的兼容别名，plan 时建议默认展示视图",
		},
		nodes: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["title"],
				properties: {
					id: {
						type: "string",
						description: "短 id（仅字母数字-_），不传自动编号；后续改它要用这个",
					},
					title: {
						type: "string",
						description: "一句话说清这一步做什么",
					},
					detail: {
						type: "string",
						description: "怎么做 / 验收标准：短句，一行一件事（多条用 \\n 分行），总共一两行就够",
					},
					kind: {
						type: "string",
						enum: ["task", "milestone", "risk", "doc", "decision"],
					},
					status: {
						type: "string",
						enum: ["todo", "doing", "done", "blocked"],
					},
				},
			},
		},
		edges: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["from", "to"],
				properties: {
					from: { type: "string" },
					to: { type: "string" },
					label: { type: "string" },
				},
			},
		},
		id: {
			type: "string",
			description: "update / status / sub_plan 要改哪个节点",
		},
		parent: {
			type: "string",
			description: "读/改子计划里的节点时传：那一步的 id。不传 = 主图",
		},
		status: {
			type: "string",
			enum: ["todo", "doing", "done", "blocked"],
		},
		title: { type: "string" },
		detail: { type: "string" },
		kind: {
			type: "string",
			enum: ["task", "milestone", "risk", "doc", "decision"],
			description: "update：改节点类型（task / milestone / risk / doc / decision）",
		},
		ids: {
			type: "array",
			items: { type: "string" },
			description: "remove：要删的节点 id",
		},
	},
} as const;

export type CanvasActionParams = {
	action?: unknown;
	goal?: unknown;
	layout?: unknown;
	style?: unknown;
	nodes?: unknown;
	edges?: unknown;
	id?: unknown;
	parent?: unknown;
	status?: unknown;
	title?: unknown;
	detail?: unknown;
	kind?: unknown;
	ids?: unknown;
};

export type CanvasExecResult = { ok: true; text: string } | { ok: false; text: string };

const ACTIONS = new Set(["read", "plan", "add", "update", "status", "remove", "clear", "sub_plan"]);

export async function executeCanvasAction(
	port: CanvasPort | null,
	conversationId: string,
	params: CanvasActionParams,
): Promise<CanvasExecResult> {
	if (!port) return { ok: false, text: "画布还没准备好（宿主没接上画布存储）" };
	if (!conversationId.trim()) return { ok: false, text: "缺少会话 id，无法定位画布" };
	const action = typeof params.action === "string" ? params.action.trim() : "";
	if (!ACTIONS.has(action)) {
		return { ok: false, text: `未知的 canvas action：${String(params.action ?? "")}` };
	}

	try {
		const current = port.read(conversationId);
		const parent = typeof params.parent === "string" && params.parent.trim() !== "" ? params.parent.trim() : null;
		const nodes = Array.isArray(params.nodes) ? (params.nodes as NodeInput[]) : [];
		const edges = Array.isArray(params.edges) ? (params.edges as EdgeInput[]) : [];
		const nodeId = typeof params.id === "string" ? params.id.trim() : "";

		if (action === "read") return { ok: true, text: describe(current, parent) };

		if (action === "sub_plan") {
			if (current === null) return { ok: false, text: "这条会话还没有画布，先用 action=plan 画一张" };
			if (!nodeId) return { ok: false, text: "sub_plan 需要 id（挂到哪一步下面）" };
			if (nodes.length === 0) return { ok: false, text: "sub_plan 至少要给一个 nodes" };
			const doc = planSub(current, nodeId, nodes, edges);
			if (doc === null) return { ok: false, text: `没有这个节点：${nodeId}` };
			await port.write(conversationId, doc);
			const host = doc.nodes.find((node) => node.id === nodeId);
			return {
				ok: true,
				text: `已给 ${nodeId} 挂上子计划：${host?.sub?.nodes.length ?? 0} 个子步骤、${host?.sub?.edges.length ?? 0} 条依赖。用户双击那一步就能钻进去看。`,
			};
		}

		if (action === "clear") {
			const empty = planDoc(current, "", [], []);
			await port.write(conversationId, empty);
			return { ok: true, text: "画布已清空。" };
		}

		if (action === "plan") {
			if (nodes.length === 0) return { ok: false, text: "plan 至少要给一个 nodes" };
			const doc = planDoc(
				current,
				typeof params.goal === "string" ? params.goal : "",
				nodes,
				edges,
				params.layout ?? params.style,
			);
			await port.write(conversationId, doc);
			const layoutHint = doc.layout ? `，默认视图建议：${doc.layout}` : "";
			return {
				ok: true,
				text: `画布已重画：${doc.nodes.length} 个节点、${doc.edges.length} 条依赖${layoutHint}。用户右侧的画布标签已经实时更新。`,
			};
		}

		if (!current || isEmptyDoc(current)) {
			return { ok: false, text: "这条会话还没有画布，先用 action=plan 画一张" };
		}
		const levelNodes =
			parent === null ? current.nodes : (current.nodes.find((node) => node.id === parent)?.sub?.nodes ?? []);

		if (action === "add") {
			if (nodes.length === 0) return { ok: false, text: "add 至少要给一个 nodes" };
			const doc = addNodes(current, nodes, edges, parent);
			await port.write(conversationId, doc);
			const afterLevel = parent === null ? doc : doc.nodes.find((node) => node.id === parent)?.sub;
			const added = Math.max(0, (afterLevel?.nodes.length ?? 0) - levelNodes.length);
			return {
				ok: true,
				text: `已追加 ${added} 个节点：当前层共 ${afterLevel?.nodes.length ?? 0} 个节点、${afterLevel?.edges.length ?? 0} 条依赖（上限 ${CANVAS_MAX_NODES}）。`,
			};
		}

		if (action === "update") {
			if (!nodeId) return { ok: false, text: "update 需要 id" };
			if (!levelNodes.some((node) => node.id === nodeId)) return { ok: false, text: `没有这个节点：${nodeId}` };
			const doc = updateNode(
				current,
				nodeId,
				{ title: params.title, detail: params.detail, kind: params.kind },
				parent,
			);
			await port.write(conversationId, doc);
			return { ok: true, text: `已更新节点 ${nodeId}。` };
		}

		if (action === "status") {
			if (!nodeId) return { ok: false, text: "status 需要 id" };
			if (!levelNodes.some((node) => node.id === nodeId)) return { ok: false, text: `没有这个节点：${nodeId}` };
			const nextStatus = params.status ?? "done";
			const doc = setStatus(current, nodeId, nextStatus, parent);
			await port.write(conversationId, doc);
			return { ok: true, text: `节点 ${nodeId} 现在状态是 ${String(nextStatus)}。` };
		}

		// remove
		const ids = Array.isArray(params.ids)
			? params.ids.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
			: [];
		if (ids.length === 0) return { ok: false, text: "remove 需要 ids" };
		const doc = removeNodes(current, ids, parent);
		await port.write(conversationId, doc);
		const afterCount =
			parent === null ? doc.nodes.length : (doc.nodes.find((node) => node.id === parent)?.sub?.nodes.length ?? 0);
		const gone = Math.max(0, levelNodes.length - afterCount);
		return { ok: true, text: `删掉 ${gone} 个节点，当前层还剩 ${afterCount} 个。上限 ${CANVAS_MAX_NODES}。` };
	} catch (error) {
		return { ok: false, text: error instanceof Error ? error.message : String(error) };
	}
}
