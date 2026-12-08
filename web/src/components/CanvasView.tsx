/**
 * 画布：agent 把「接下来要做什么」画成的一张图。
 *
 * 内容**不是**会话列表 —— 是 `snapshot.canvas`（服务端按会话存的那份文档，见
 * `server/session/canvas.ts`）：用户说一句「我要做一个签到活动」，agent 调 `canvas` 工具
 * 把这句话拆成节点 + 依赖，右侧这块就长出来了。
 *
 * 这一层只负责「把文档画好、并且让人能在图上动」：
 *   - 平移 / 缩放 / 框选 / 多选拖动 / 吸附对齐（引擎，别轻易动）；
 *   - 节点坐标：**默认用服务端按依赖层级算好的**，用户拖过之后以本机覆盖为准（localStorage）。
 *
 * 三条必须守住的实现约定（改之前先读）：
 *
 *   1. **只有 `.canvas-world` 带 transform**，`transform-origin: 0 0`。
 *      视口固定不动、只负责裁剪和接手势；给视口也加 transform 会让坐标换算多一层。
 *   2. **世界位移 = 屏幕位移 ÷ 缩放**。做拖动时忘了除 `k`，表现就是"放大后卡跑得比鼠标快"。
 *   3. **拖动期间只改 CSS 变量 `--card-dx/--card-dy`，不动 left/top**。
 *      流式输出时快照每 60ms 推一次、React 一直在重渲染；写进 left/top 会被按回去。
 *
 * 手势：空白左键拖 = 平移；**Shift / Alt + 拖 = 框选**；⌘/Ctrl + 滚轮 = 缩放；拖节点 = 移动。
 */
import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CanvasDoc, CanvasEdgeSide, CanvasNode, CanvasNodeStatus } from "../types.ts";
import {
	anchorPoint,
	computeEdgeGeometry,
	computeTempLinkPath,
	distanceToRect,
	edgeSegmentOfRect,
	snapPointToRectEdge,
	type EdgeRect,
} from "../canvas-edge-geometry.ts";
import type { CanvasNodeShapeKind } from "../canvas-node-shapes.ts";
import { CanvasNodeShell } from "./CanvasNodeShell.tsx";
import { CanvasStylePicker, type StylePickerGroupDef, type StylePickerSpec } from "./CanvasStylePicker.tsx";
import {
	computeInlineSubLayout,
	estimateSubNodeHeight,
	SUB_NODE_WIDTH,
	subNodeKey,
	type InlineSubItem,
} from "../canvas-inline-subs.ts";
import {
	archLayout,
	checklistLayout,
	flowchartLayout,
	ganttLayout,
	groupedByKindLayout,
	isLegacyCeilingCardLayout,
	kanbanLayout,
	mainNodeWidthOf,
	matrixLayout,
	radialLayout,
	recommendLayoutStyle,
	tidyCardLayout,
	timelineLayout,
	type DiagramBand,
	type LayoutStyle,
} from "../canvas-layouts.ts";
import { useAppState } from "../store.ts";
import { requestInterruptSpeech } from "../speech-control.ts";
import {
	canvasDeleteNodes,
	canvasLink,
	canvasMoveNodes,
	canvasRedo,
	canvasSetStatus,
	canvasCurve,
	canvasStartNode,
	canvasSuggest,
	canvasUndo,
	canvasUnlink,
	canvasUpdateNode,
	interrupt,
	sendMessage,
} from "../ws.ts";
import { useT } from "../use-language.ts";

/**
 * 缩放上下限（手动：滚轮 / 捏合 / ± 按钮）。
 * 下限从 0.2 抬到 0.35（用户 2026-11-25：「全局缩小时不要太小」）：
 * 0.2 的时候一张卡只有 48px 宽、字号不到 3px，除了色块什么也看不出来。
 */
const MIN_K = 0.35;
const MAX_K = 2.5;
/**
 * 「看全局」的缩放下限：**比手动下限还高一档**。
 *
 * 以前它一路缩到 MIN_K，节点多了就是一堆看不清的小方块；现在宁可只装下大部分、
 * 靠平移看剩下的，也不再往下缩 —— 真要更小可以自己用 − 或滚轮（能到 MIN_K）。
 */
const FIT_MIN_K = 0.5;
/**
 * 切「缩略」（只留编号 + 标题，不显描述）的门槛。
 *
 * 走势：0.5（一开始）→ 0.4（2026-11-26「先不要马上变成点」）→ 0.6 → 0.7（同日「0.7 以下就不显描述」）
 * → **0.4（同日收尾定稿，用户 2026-11-26：「缩小到 0.4 时才只显示标题，0.4 以上保持原来卡片」）**。
 * 0.7 那一档太早了：0.5～0.7 明明还读得清描述，却被抽成一行标题。
 * 现在：**> 0.4 是完整卡片**（标题 + 描述 + 状态），**≤ 0.4 只留编号 + 标题**。
 * 这个数与悬停预览的开关（`k < FAR_K` 才弹预览）同一档，两套行为不会打架。
 */
const FAR_K = 0.4;
/**
 * 缩略态卡片的**固定**高度（世界坐标），与 `canvas.css` 的
 * `.canvas-view.is-far .canvas-node { height: 34px }` 是一个数。
 *
 * 为什么要写成常量而不用量出来的值：连线端点要的是「缩略时的高度」，
 * 而量高度那一步量的是完整卡片（布局要用它）。两套数字分开，
 * 缩过门槛时连线才能立刻跟着卡片变矮，不用等下一轮重排。
 */
const FAR_NODE_HEIGHT = 34;
/** 与 `panel-tab-dnd.ts` 一致：5px 内算点击，不算拖 */
const DRAG_THRESHOLD = 5;
/** 吸附距离（**屏幕**像素）：缩得越小越难对齐，所以按屏幕算、用的时候再除以缩放 */
const SNAP_PX = 6;
/** 节点的世界宽度：和 CSS 里的 `.canvas-node` 保持一致（算连线端点要用） */
const NODE_WIDTH = 240;
/** 连线终点离卡片侧边留的微距：箭头尖贴近卡片外缘，不悬在半空也不压进边框 */
const ARROW_GAP = 2.5;
/** 同一列卡片之间至少留的空隙（世界坐标） */
const COLUMN_GAP = 20;

/** 句末标点：一句一件事，切开之后卡片上就不再是一整坨文字 */
const SENTENCE_SEPS: ReadonlySet<string> = new Set(["。", "！", "？", "；"]);
/** 并列项的分隔符 */
const ITEM_SEPS: ReadonlySet<string> = new Set(["、"]);

/** 在括号**外面**切：`（A、B）` / `(A, B)` 里的分隔符不算，否则会把括号撕开 */
function splitOutsideBrackets(text: string, seps: ReadonlySet<string>): string[] {
	const out: string[] = [];
	let buffer = "";
	let depth = 0;
	for (const char of text) {
		if (char === "（" || char === "(" || char === "【" || char === "[") depth += 1;
		else if (char === "）" || char === ")" || char === "】" || char === "]") depth = Math.max(0, depth - 1);
		buffer += char;
		if (depth === 0 && seps.has(char)) {
			out.push(buffer.trim());
			buffer = "";
		}
	}
	if (buffer.trim() !== "") out.push(buffer.trim());
	return out.filter((each) => each !== "");
}

/** 去掉括号里的补充说明后还剩多少字：判「这一项算不算短」用，`礼物 A（占位 123）` 按 `礼物 A` 算 */
function bareLength(text: string): number {
	return text.replace(/[（(【][^）)】]*[）)】]/g, "").trim().length;
}

/** 切开之后行尾还挂着分隔符，看着像没写完：顿号 / 分号去掉，句号、问号、感叹号留着 */
function trimTail(text: string, tails: string): string {
	let out = text.trim();
	while (out !== "" && tails.includes(out[out.length - 1] as string)) out = out.slice(0, -1).trimEnd();
	return out;
}

/**
 * 把一段说明拆成「一行一件事」。
 *
 * 用户 2026-12-01：「文案太多、堆积一块，看起来不友好，之间没有换行」——
 * 原来 detail 是一整段直接塞进 div，靠自然折行断在任意位置，六件事糊成一块。
 * 现在两刀：先按句末标点断句，句子里有 ≥3 个并列的短项时再一行一项。
 * 只动**显示**：文档里存的 detail 原样保留，用户双击编辑看到的还是自己写的那段。
 */
function detailLinesOf(detail: string | undefined): string[] {
	if (!detail) return [];
	const lines: string[] = [];
	for (const raw of detail.replace(/\\n/g, "\n").split(/\r?\n/)) {
		const block = raw.trim();
		if (block === "") continue;
		for (const sentence of splitOutsideBrackets(block, SENTENCE_SEPS)) {
			const trimmedSentence = trimTail(sentence, "；;");
			const items = splitOutsideBrackets(trimmedSentence, ITEM_SEPS).map((each) => trimTail(each, "、"));
			const listed = items.length >= 3 && items.every((each) => bareLength(each) <= 20);
			if (listed) lines.push(...items);
			else lines.push(trimmedSentence);
		}
	}
	return lines;
}

/** 卡片 / 悬停预览共用：每条自己占一行（换行在 CSS 的 `.canvas-detail-line`） */
function renderDetailLines(detail: string | undefined): ReactNode {
	const lines = detailLinesOf(detail);
	if (lines.length === 0) return null;
	return lines.map((line, index) => (
		<span className="canvas-detail-line" key={`${index}:${line.slice(0, 8)}`}>
			{line}
		</span>
	));
}

/**
 * 「依次做」的顺序：在从起点可达的子图上跑**拓扑序**（Kahn 算法）。
 *
 * 为什么不能用纯 BFS：菱形依赖（例如 A→B→C→D 且 A→E→D，D 必须等 C 和 E 都完成）下，
 * 纯按跳数排会把 2 跳的 D 排在 3 跳的 C 前面，导致前置还没做完就先跑下游汇聚节点。
 * 现在在可达子图内严格按入度归零放行，同批就绪的节点按「离起点跳数 → 节点顺序」排，
 * 遇到环时挑跳数最小的一个破环兜底，既守住依赖先后，又不会死循环。
 */
function downstreamOrder(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	start: string,
): string[] {
	const known = new Set<string>(nodes.map((each) => each.id));
	if (!known.has(start)) return [];
	const kids = new Map<string, string[]>();
	for (const edge of edges) {
		if (!known.has(edge.from) || !known.has(edge.to)) continue;
		const list = kids.get(edge.from) ?? [];
		list.push(edge.to);
		kids.set(edge.from, list);
	}

	const reachable = new Set<string>([start]);
	const hop = new Map<string, number>([[start, 0]]);
	const bfs = [start];
	while (bfs.length > 0) {
		const id = bfs.shift() as string;
		const d = hop.get(id) ?? 0;
		for (const kid of kids.get(id) ?? []) {
			if (reachable.has(kid)) continue;
			reachable.add(kid);
			hop.set(kid, d + 1);
			bfs.push(kid);
		}
	}

	const indegree = new Map<string, number>();
	for (const id of reachable) indegree.set(id, 0);
	for (const from of reachable) {
		for (const to of kids.get(from) ?? []) {
			if (!reachable.has(to) || to === start) continue;
			indegree.set(to, (indegree.get(to) ?? 0) + 1);
		}
	}

	const nodeOrder = new Map<string, number>(nodes.map((each, index) => [each.id, each.order ?? index]));
	const rank = (a: string, b: string) =>
		(hop.get(a) ?? 0) - (hop.get(b) ?? 0) || (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0);

	const ready: string[] = [];
	for (const [id, deg] of indegree) {
		if (deg === 0) ready.push(id);
	}
	ready.sort(rank);

	const order: string[] = [];
	const placed = new Set<string>();
	while (placed.size < reachable.size) {
		let nextId = ready.shift();
		if (nextId === undefined) {
			nextId = [...reachable].filter((id) => !placed.has(id)).sort(rank)[0];
			if (nextId === undefined) break;
		}
		if (placed.has(nextId)) continue;
		placed.add(nextId);
		order.push(nextId);
		let pushed = false;
		for (const kid of kids.get(nextId) ?? []) {
			if (!reachable.has(kid) || placed.has(kid)) continue;
			const left = (indegree.get(kid) ?? 1) - 1;
			indegree.set(kid, left);
			if (left <= 0) {
				ready.push(kid);
				pushed = true;
			}
		}
		if (pushed) ready.sort(rank);
	}
	return order;
}

/**
 * 一步做完到下一步开跑的间隔。
 *
 * 不能 0：上一个回合刚收尾，这一帧的产出、完成动画还在演；也不能太长，
 * 800ms 左右刚好让人觉得「它在接着干」。
 */
const CHAIN_GAP_MS = 800;
/** 发出 start 之后多久还没看到 doing 就当「没开起来」（见推进器里的起跑守卫） */
const CHAIN_START_TIMEOUT_MS = 3000;
/**
 * 「刚完成」那颗灯亮多久。
 *
 * 和 CSS 里 `canvas-done-pop` / `canvas-done-ring` 的时长一致：动画演完就把类摘掉，
 * 同一个节点第二次完成时才能再演一遍（类一直在的话动画不会重放）。
 */
const DONE_POP_MS = 820;

/**
 * 还没量到真实高度时的估算：标题 + 说明按字数折行，再加状态行。
 * 只是第一帧的兜底 —— 渲染完 `useLayoutEffect` 会拿实测高度重排一次。
 * 说明那部分按**拆行后**逐行折行算：不拆的话长段落会估矮一截，第一帧就摞在一起。
 */
function estimateNodeHeight(node: CanvasNode): number {
	const titleLines = Math.max(1, Math.ceil(node.title.length / 15));
	const detailLines = detailLinesOf(node.detail).reduce(
		(sum, line) => sum + Math.max(1, Math.ceil(line.length / 17)),
		0,
	);
	return 46 + titleLines * 19 + detailLines * 19;
}

const STYLE_KEY = "pop-agent.canvas.style.v1";

const LAYOUT_GROUPS: readonly StylePickerGroupDef[] = [
	{ id: "flow", zh: "流程与架构", en: "Flow & Architecture" },
	{ id: "schedule", zh: "排期与进度", en: "Schedule & Progress" },
	{ id: "board", zh: "分类与盘点", en: "Boards & Review" },
];

/** 12 种常用场景视图及各自最适合的研发/产品/项目场景说明 */
const LAYOUT_SPECS: readonly StylePickerSpec[] = [
	{
		value: "card",
		group: "flow",
		zh: "卡片",
		en: "Cards",
		shortZh: "自由拖排与曲线",
		shortEn: "Freeform DAG",
		hintZh: "自由画布：适合综合规划、架构草图与手工编排",
		hintEn: "Freeform cards for general planning & architecture",
	},
	{
		value: "flowchart",
		group: "flow",
		zh: "流程图",
		en: "Flowchart",
		shortZh: "自上而下分支链路",
		shortEn: "Top-down flow",
		hintZh: "纵向流程：适合看代码调用链、分支判断与测试链路",
		hintEn: "Top-down flowchart for call graphs, branches & test flows",
	},
	{
		value: "arch",
		group: "flow",
		zh: "架构层",
		en: "Layers",
		shortZh: "L1/L2 水平分层框",
		shortEn: "Layered system",
		hintZh: "分层架构：自上而下水平分层框，适合系统架构与模块分层评审",
		hintEn: "Horizontal layered architecture bands for system design",
	},
	{
		value: "radial",
		group: "flow",
		zh: "辐射图",
		en: "Radial",
		shortZh: "同心圆放射星图",
		shortEn: "Hub & rings",
		hintZh: "星系辐射：核心居中向外同心圆放射展开，打破横平竖直",
		hintEn: "Concentric radial map expanding outward from core nodes",
	},
	{
		value: "mindmap",
		group: "flow",
		zh: "导图",
		en: "Mind map",
		shortZh: "横向发散主题树",
		shortEn: "Topic tree",
		hintZh: "思维导图：适合需求拆解、业务脑暴与模块梳理",
		hintEn: "Topic tree for brainstorming & feature breakdown",
	},
	{
		value: "swimlane",
		group: "flow",
		zh: "泳道",
		en: "Swimlanes",
		shortZh: "多轨并行分工",
		shortEn: "Parallel tracks",
		hintZh: "并行泳道：适合多端联调与前后端/测试分工协作",
		hintEn: "Parallel lanes for multi-track collaboration",
	},
	{
		value: "gantt",
		group: "schedule",
		zh: "甘特图",
		en: "Gantt",
		shortZh: "阶梯排期关键路径",
		shortEn: "Stepped phases",
		hintZh: "阶梯甘特：每步一行按依赖向右阶梯推进，清晰看关键路径与并行窗口",
		hintEn: "Stepped Gantt phases showing critical path & parallel spans",
	},
	{
		value: "timeline",
		group: "schedule",
		zh: "时间线",
		en: "Timeline",
		shortZh: "按阶段竖列推进",
		shortEn: "Stage columns",
		hintZh: "阶段时间线：适合排期节奏、里程碑与灰度发布步骤",
		hintEn: "Staged timeline for schedules & rollout phases",
	},
	{
		value: "kanban",
		group: "board",
		zh: "看板",
		en: "Kanban",
		shortZh: "按状态四栏推进",
		shortEn: "Status columns",
		hintZh: "状态看板：按待办/进行/卡住/完成四栏推进开发与提测",
		hintEn: "4-column status board for daily dev & QA tracking",
	},
	{
		value: "matrix",
		group: "board",
		zh: "四象限",
		en: "Matrix",
		shortZh: "2×2 决策风险评估",
		shortEn: "2x2 priority",
		hintZh: "决策风险矩阵：2×2 分区归类核心决策、推进任务、风险防线与参考沉淀",
		hintEn: "2x2 priority & risk matrix for review and triage",
	},
	{
		value: "grouped",
		group: "board",
		zh: "按类型",
		en: "By kind",
		shortZh: "按语义分栏盘点",
		shortEn: "Kind columns",
		hintZh: "语义分类板：按决策/里程碑/风险/任务/参考分栏盘点，与看板互补",
		hintEn: "Grouped columns by node kind (decision, milestone, risk, task, doc)",
	},
	{
		value: "checklist",
		group: "board",
		zh: "清单",
		en: "Checklist",
		shortZh: "逐项打勾核对纸",
		shortEn: "Checkable list",
		hintZh: "待办核对单：适合自测用例、CR 检查与上线前逐项打勾",
		hintEn: "Interactive checklist for QA, CR & launch checks",
	},
];

const VALID_STYLES: ReadonlySet<string> = new Set(LAYOUT_SPECS.map((each) => each.value));

/** 节点类型 → 图标 + 中文名。全是 task 的图读起来很闷，所以类型要能看出来 */
/**
 * 节点类型的图标。2026-12-02 试过一阵 emoji，在 20px 的方框里跟四周的色块撞色，
 * 用户让改回来；后来又把 task 的圆点整个去掉（`icon` 为空 = 卡片头部不渲染图标，
 * 把宽度还给标题）——普通待办卡是绝大多数，不该每个都顶着一颗点。
 */
const KIND_META: Record<CanvasNodeShapeKind, { icon: string; zh: string; en: string }> = {
	task: { icon: "", zh: "待办项", en: "Task" },
	milestone: { icon: "▲", zh: "里程碑", en: "Milestone" },
	risk: { icon: "!", zh: "风险", en: "Risk" },
	doc: { icon: "▤", zh: "参考", en: "Doc" },
	decision: { icon: "◆", zh: "决策", en: "Decision" },
};

function kindOf(node: CanvasNode): CanvasNodeShapeKind {
	const k = node.kind as CanvasNodeShapeKind | undefined;
	return k && KIND_META[k] ? k : "task";
}

/**
 * 按依赖算每个节点的层级（和 `server/session/canvas.ts` 的 layout 同一套规则）：
 * depth = 到它的最长前置链。时间线风格直接拿它当列号。
 */
function depthsOf(nodes: readonly CanvasNode[], edges: readonly { from: string; to: string }[]): Map<string, number> {
	const incoming = new Map<string, string[]>();
	for (const node of nodes) incoming.set(node.id, []);
	for (const edge of edges) incoming.get(edge.to)?.push(edge.from);
	const cache = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (id: string): number => {
		const hit = cache.get(id);
		if (hit !== undefined) return hit;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let depth = 0;
		for (const parent of incoming.get(id) ?? []) depth = Math.max(depth, depthOf(parent) + 1);
		visiting.delete(id);
		cache.set(id, depth);
		return depth;
	};
	const out = new Map<string, number>();
	for (const node of nodes) out.set(node.id, depthOf(node.id));
	return out;
}

/**
 * 思维导图（**从左往右的树**，和 XMind 逻辑图一个排法）。
 *
 * 为什么不是放射状：我们的节点是 240px 宽的卡片，放射状下同一圈的卡片会互相压、
 * 跨支的线还会交叉，看着像一堆散点（用户 2026-11-23 直接说"做的不对"）。
 * 卡片天生适合横着排：深度 → 列，叶子按顺序占行，父节点对齐子节点的**中点**。
 *
 * 行高用实测高度（标题换行的卡片本来就是两倍高），否则又会摞在一起。
 */
function mindmapLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
): Map<string, Pos> {
	const map = new Map<string, Pos>();
	if (nodes.length === 0) return map;

	const incoming = new Map<string, number>();
	for (const node of nodes) incoming.set(node.id, 0);
	const children = new Map<string, string[]>();
	for (const edge of edges) {
		incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
		const list = children.get(edge.from) ?? [];
		list.push(edge.to);
		children.set(edge.from, list);
	}

	const COLUMN = 288; // 212 导图胶囊宽 + 76 分支空间
	const GAP = 14;
	const left = 40;
	const top = 64;

	const placed = new Set<string>();
	let cursorY = top;

	/** 后序：先把子树排完，再把自己对准子节点中点；父卡比子树更高时整体下推防互压 */
	const visit = (id: string, depth: number, stack: Set<string>, subtreeOut?: string[]): number => {
		if (placed.has(id)) return map.get(id)?.y ?? cursorY;
		if (stack.has(id)) return cursorY; // 环：就地兜住，不递归
		stack.add(id);
		placed.add(id);
		subtreeOut?.push(id);

		const branchFloor = cursorY;
		const kids = (children.get(id) ?? []).filter((kid) => !placed.has(kid) && !stack.has(kid));
		let y: number;
		if (kids.length === 0) {
			y = cursorY;
			cursorY += heightOf(id) + GAP;
		} else {
			const subtreeIds: string[] = [];
			const kidYs = kids.map((kid) => visit(kid, depth + 1, stack, subtreeIds));
			for (const subId of subtreeIds) subtreeOut?.push(subId);
			// 子节点各自的**中线**取平均，再把自己对到那个中线上 —— 别混自己的高度，
			// 混了之后父节点会往下漂、压住上面那条支（用户 2026-11-23 报的"容易压住"）。
			const firstMid = kidYs[0]! + heightOf(kids[0]!) / 2;
			const lastKid = kids[kids.length - 1]!;
			const lastMid = kidYs[kidYs.length - 1]! + heightOf(lastKid) / 2;
			y = (firstMid + lastMid) / 2 - heightOf(id) / 2;
			// 若父卡片自身很高、上沿越过了本支起点，把整棵子树同步下移，既保住居中又不压上一支
			if (y < branchFloor) {
				const shift = branchFloor - y;
				for (const subId of subtreeIds) {
					const pos = map.get(subId);
					if (pos) map.set(subId, { x: pos.x, y: pos.y + shift });
				}
				y = branchFloor;
				cursorY += shift;
			}
			cursorY = Math.max(cursorY, y + heightOf(id) + GAP);
		}
		stack.delete(id);
		map.set(id, { x: left + depth * COLUMN, y });
		return y;
	};

	// 根：没有入边的（多个就依次往下排）；全是环就拿第一个
	const roots = nodes.filter((node) => (incoming.get(node.id) ?? 0) === 0).map((node) => node.id);
	if (roots.length === 0 && nodes[0] !== undefined) roots.push(nodes[0].id);
	for (const root of roots) visit(root, 0, new Set());

	// 走不到的（环里的、孤立的）：单独一列排在下面，别让它们消失
	const orphans = nodes.filter((node) => !placed.has(node.id));
	for (const node of orphans) {
		map.set(node.id, { x: left, y: cursorY });
		cursorY += heightOf(node.id) + GAP;
	}
	return map;
}

function swimlaneLayout(
	nodes: readonly CanvasNode[],
	edges: readonly { from: string; to: string }[],
	heightOf: (id: string) => number,
): { positions: Map<string, Pos>; bands: DiagramBand[] } {
	const positions = new Map<string, Pos>();
	const bands: DiagramBand[] = [];
	if (nodes.length === 0) return { positions, bands };

	const children = new Map<string, string[]>();
	const incoming = new Map<string, number>();
	for (const node of nodes) incoming.set(node.id, 0);
	for (const edge of edges) {
		children.set(edge.from, [...(children.get(edge.from) ?? []), edge.to]);
		incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
	}

	const COLUMN = 320;
	const LEFT = 40;
	const TOP = 64;
	const LANE_GAP = 26;
	const ROW_GAP = 18;
	const BAND_PAD = 16;
	/** 泳道标题占的高度：不留出来的话标签会压在第一个节点上 */
	const LABEL_SPACE = 26;

	const root = nodes.find((node) => (incoming.get(node.id) ?? 0) === 0) ?? nodes[0]!;
	const lanes = (children.get(root.id) ?? []).filter((id) => nodes.some((node) => node.id === id));

	/** 一支的分支成员（含支头本身） */
	const collect = (headId: string): string[] => {
		const out: string[] = [];
		const stack = [headId];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const id = stack.pop()!;
			if (seen.has(id) || id === root.id) continue;
			seen.add(id);
			out.push(id);
			for (const kid of children.get(id) ?? []) stack.push(kid);
		}
		return out;
	};

	let cursorY = TOP;
	const placeLane = (label: string, ids: string[], depthOf: Map<string, number>) => {
		if (ids.length === 0) return;
		// 泳道内按深度分行：同深度的往下一行一行排
		const byDepth = new Map<number, string[]>();
		for (const id of ids) {
			const depth = depthOf.get(id) ?? 0;
			byDepth.set(depth, [...(byDepth.get(depth) ?? []), id]);
		}
		const depths = [...byDepth.keys()].sort((a, b) => a - b);
		let bandHeight = 0;
		let rowCursor = cursorY + LABEL_SPACE + BAND_PAD / 2;
		const vertical = new Map<string, number>();
		for (const depth of depths) {
			const group = byDepth.get(depth)!;
			let rowY = rowCursor;
			let rowHeight = 0;
			for (const id of group) {
				vertical.set(id, rowY);
				rowY += heightOf(id) + ROW_GAP;
				rowHeight = Math.max(rowHeight, heightOf(id));
			}
			rowCursor = rowY;
			bandHeight = Math.max(bandHeight, rowCursor - cursorY);
		}
		bandHeight = Math.max(bandHeight, LABEL_SPACE + 56) + BAND_PAD;
		const maxDepth = depths[depths.length - 1] ?? 0;
		const minDepth = depths[0] ?? 0;
		bands.push({
			key: `swimlane-${bands.length}-${label}`,
			x: LEFT - BAND_PAD,
			y: cursorY,
			w: (maxDepth - minDepth + 1) * COLUMN + BAND_PAD * 2,
			h: bandHeight,
			label,
			variant: "swimlane",
			count: ids.length,
		});
		for (const id of ids) {
			positions.set(id, {
				x: LEFT + ((depthOf.get(id) ?? 0) - minDepth) * COLUMN,
				y: vertical.get(id) ?? cursorY + LABEL_SPACE + BAND_PAD / 2,
			});
		}
		cursorY += bandHeight + LANE_GAP;
	};

	// 深度：从根算（根 = 0），每条泳道内部再把支头挪到第一列
	const depthOf = depthsOf(nodes, edges);

	if (lanes.length === 0) {
		// 没有分支（只有一个根，或者全是环）：就一条泳道
		placeLane(
			root.title,
			nodes.filter((node) => node.id !== root.id).map((node) => node.id),
			depthOf,
		);
	} else {
		const covered = new Set<string>();
		for (const headId of lanes) {
			const label = nodes.find((node) => node.id === headId)?.title ?? headId;
			const ids = collect(headId);
			for (const id of ids) covered.add(id);
			placeLane(label, ids, depthOf);
		}
		const orphans = nodes.filter((node) => node.id !== root.id && !covered.has(node.id)).map((node) => node.id);
		placeLane("其他", orphans, depthOf);
	}

	// 根自己：放在最上面一条细带里，左边对齐
	const rootHeight = heightOf(root.id);
	positions.set(root.id, { x: LEFT, y: TOP });
	for (const band of bands) {
		// 所有泳道整体下移，给根让出位置
		band.y += rootHeight + LANE_GAP;
	}
	for (const [id, pos] of positions) {
		if (id === root.id) continue;
		positions.set(id, { x: pos.x, y: pos.y + rootHeight + LANE_GAP });
	}
	return { positions, bands };
}

/** 非卡片样式下"手摆的位置"存本机：会话 → 样式 → 节点 id → 坐标 */
const MOVES_KEY = "pop-agent.canvas.moves.v1";
/** 主画布就地展开的子步骤底框与单张子卡的手动拖拽偏移（按会话存本机） */
const SUB_OFFSETS_KEY = "pop-agent.canvas.sub-offsets.v1";
type SubOffsetsForConv = { groups?: Record<string, Pos>; items?: Record<string, Pos> };
type StoredSubOffsets = Record<string, SubOffsetsForConv>;

function loadSubOffsets(): StoredSubOffsets {
	try {
		const raw = localStorage.getItem(SUB_OFFSETS_KEY);
		if (raw === null) return {};
		const value = JSON.parse(raw) as unknown;
		return typeof value === "object" && value !== null ? (value as StoredSubOffsets) : {};
	} catch {
		return {};
	}
}

function saveSubOffsets(next: StoredSubOffsets): void {
	try {
		localStorage.setItem(SUB_OFFSETS_KEY, JSON.stringify(next));
	} catch {
		// 忽略隐私模式配额限制
	}
}

function loadMoves(): Record<string, Record<string, Record<string, Pos>>> {
	try {
		const raw = localStorage.getItem(MOVES_KEY);
		if (raw === null) return {};
		const value = JSON.parse(raw) as unknown;
		return typeof value === "object" && value !== null
			? (value as Record<string, Record<string, Record<string, Pos>>>)
			: {};
	} catch {
		return {};
	}
}

function saveMoves(moves: Record<string, Record<string, Record<string, Pos>>>): void {
	try {
		localStorage.setItem(MOVES_KEY, JSON.stringify(moves));
	} catch {
		// 存不进去只影响"下次还摆在这儿"
	}
}

function loadManualStyle(conversationId: string | null): LayoutStyle | null {
	try {
		const raw = localStorage.getItem(STYLE_KEY);
		if (raw === null || conversationId === null) return null;
		const value = JSON.parse(raw) as Record<string, unknown> | null;
		const stored = value?.[conversationId];
		return typeof stored === "string" && VALID_STYLES.has(stored) ? (stored as LayoutStyle) : null;
	} catch {
		return null;
	}
}

function saveManualStyle(conversationId: string | null, style: LayoutStyle | null): void {
	if (conversationId === null) return;
	try {
		const raw = localStorage.getItem(STYLE_KEY);
		const value = (raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>)) as Record<string, unknown>;
		if (style === null) delete value[conversationId];
		else value[conversationId] = style;
		localStorage.setItem(STYLE_KEY, JSON.stringify(value));
	} catch {
		// 存不进去只影响"下次还是这个风格"
	}
}

type Pos = { x: number; y: number };

/** 状态 → 色点 / 文案 / 颜色类 */
function statusOf(node: CanvasNode): { tone: string; zh: string; en: string } {
	if (node.status === "doing") return { tone: "doing", zh: "正在做", en: "Doing" };
	if (node.status === "done") return { tone: "done", zh: "已完成", en: "Done" };
	if (node.status === "blocked") return { tone: "blocked", zh: "卡住了", en: "Blocked" };
	return { tone: "todo", zh: "待办", en: "To do" };
}

/**
 * 「这一轮跑到哪了」→ 一行字。
 *
 * 优先说**正在跑什么工具**（带参数摘要，比"正在输出"有用得多），没有工具就跑秒表。
 * 秒数从 `turnStartedAt` 算：用户在画布上盯着的就是"它跑了多久了"。
 */
function describeRun(
	run: {
		status: string;
		turnStartedAt?: number | null;
		activeTool?: { name?: string; argsSummary?: string } | null;
		retrying?: unknown;
	},
	t: (zh: string, en: string) => string,
): string {
	const elapsed =
		typeof run.turnStartedAt === "number" && run.turnStartedAt > 0
			? `${Math.max(0, Math.floor((Date.now() - run.turnStartedAt) / 1000))}s`
			: "";
	const tool = run.activeTool?.name;
	if (tool) {
		const args = (run.activeTool?.argsSummary ?? "").replace(/\s+/g, " ").trim();
		const short = args.length > 26 ? `${args.slice(0, 26)}…` : args;
		return [short === "" ? `正在 ${tool}` : `正在 ${tool} · ${short}`, elapsed].filter(Boolean).join(" · ");
	}
	if (run.retrying) return [t("等模型重试…", "Retrying…"), elapsed].filter(Boolean).join(" · ");
	if (run.status === "awaiting_approval") return t("等你确认", "Waiting for you");
	return [t("正在输出…", "Writing…"), elapsed].filter(Boolean).join(" · ");
}

/**
 * 从一串"被拖动的边"和"静止的边"里挑一个最近的吸附目标。
 * 三条候选边（左 / 中 / 右，或上 / 中 / 下）× 所有静止节点的同类边，取绝对距离最小且在容差内的。
 */
function bestSnap(moving: number[], targets: number[], tolerance: number): { delta: number; at: number } | null {
	let best: { delta: number; at: number } | null = null;
	for (const value of moving) {
		for (const target of targets) {
			const delta = target - value;
			if (Math.abs(delta) > tolerance) continue;
			if (best === null || Math.abs(delta) < Math.abs(best.delta)) best = { delta, at: target };
		}
	}
	return best;
}

export function CanvasView({
	onOpenFile,
	active = true,
}: {
	root: string | null;
	onOpenFile: (path: string) => void;
	active?: boolean;
}) {
	const t = useT();
	const { snapshot, newSession, pendingNewChat } = useAppState();
	const activeRef = useRef(active);
	useLayoutEffect(() => {
		activeRef.current = active;
	}, [active]);
	const hasCanvasTool = snapshot?.engineCapabilities?.canvas === true || (snapshot?.engine ?? "pi") === "pi";
	/**
	 * 「新会话界面」上服务端**什么都还没建**，快照里 `active` 还是上一条会话 ——
	 * 直接拿它的话，新建会话时右边会挂着上一个会话的画布（用户 2026-11-22 报的）。
	 * 这一屏就当成"没有会话"，画布显示空状态。
	 */
	const onEmptyScreen = newSession !== null || pendingNewChat;
	const doc: CanvasDoc | null = onEmptyScreen ? null : (snapshot?.canvas ?? null);
	const conversationId = onEmptyScreen ? null : (snapshot?.active.conversationId ?? null);

	/**
	 * 现在看的是哪一层：`[]` = 主图，`[id]` = 那个节点的子计划（双击进入）。
	 * 只往下钻一层就够了 —— 再深人自己也跟不住，需要更深说明主图那一步拆得不够。
	 */
	const [path, setPath] = useState<string[]>([]);
	const parentId = path.length === 0 ? null : (path[path.length - 1] ?? null);
	/** 主画布上以思维导图形式就地展开的子计划父节点 id 集合 */
	const [expandedSubs, setExpandedSubs] = useState<ReadonlySet<string>>(() => new Set());
	const toggleSubExpand = useCallback((nodeId: string) => {
		setExpandedSubs((current) => {
			const next = new Set(current);
			if (next.has(nodeId)) next.delete(nodeId);
			else next.add(nodeId);
			return next;
		});
	}, []);
	/** 换会话就回到主图并收起展开态（**不能把 parentId 写进依赖**：一进子层它就会变，立刻被弹回去） */
	useEffect(() => {
		setPath([]);
		setExpandedSubs(new Set());
	}, [conversationId]);
	const level = useMemo(() => {
		if (doc === null)
			return { nodes: [] as CanvasNode[], edges: [] as CanvasDoc["edges"], host: null as CanvasNode | null };
		if (parentId === null) return { nodes: doc.nodes, edges: doc.edges, host: null as CanvasNode | null };
		const host = doc.nodes.find((node) => node.id === parentId) ?? null;
		return { nodes: host?.sub?.nodes ?? [], edges: host?.sub?.edges ?? [], host };
	}, [doc, parentId]);
	/** 子层里发现宿主没了（被删/重画）→ 自动退回主图 */
	useEffect(() => {
		if (parentId !== null && level.host === null) setPath([]);
	}, [parentId, level.host]);

	const viewportRef = useRef<HTMLDivElement | null>(null);
	/** 外层容器（空状态也渲染）：手势必须挂在这里，否则空画布时触摸板捏合会缩放整个网页 */
	const rootRef = useRef<HTMLDivElement | null>(null);
	const worldRef = useRef<HTMLDivElement | null>(null);
	const readoutRef = useRef<HTMLSpanElement | null>(null);
	const marqueeRef = useRef<HTMLDivElement | null>(null);
	const guideXRef = useRef<HTMLDivElement | null>(null);
	const guideYRef = useRef<HTMLDivElement | null>(null);
	/**
	 * 视口状态：**每次打开画布都从「重置」那个视角开始**（100%，原点）。
	 *
	 * 为什么不再记住上次的平移/缩放，也不自动"适应内容"：用户要的是"打开就看到
	 * 自己画的那张图原本的样子"，而不是浏览器替他缩小到全局、或者跳回上次拖到的角落。
	 * 要看全局有「看全局」按钮，随时点。
	 */
	const viewRef = useRef({ x: 0, y: 0, k: 1 });

	/**
	 * 拖动后的**乐观坐标**：松手立刻先摆在原地，等快照回来。
	 * `rev` 一变就清掉 —— 服务端才是坐标的事实源（用户摆的位置也是工作产物，得存服务端）。
	 */
	const [pending, setPending] = useState<Record<string, Pos>>({});

	/** 右键菜单：`nodeId` 为 null 表示点在空白处；`subParentId` 非空表示点在主图就地展开的子卡上 */
	const [menu, setMenu] = useState<{
		x: number;
		y: number;
		nodeId: string | null;
		subParentId?: string | null;
	} | null>(null);
	/**
	 * 菜单的**实际落点**：必须量出来再定。
	 *
	 * 以前是拿「菜单项数 × 26」估高度去夹下边缘：13 项估成 338px，菜单被一路顶到上面去，
	 * 左上角那个小三角就指向了空气（用户 2026-11-26：「右键时弹窗不是指的自己」）。
	 * 现在量真实宽高：装不下就往左上翻，小三角跟着翻到对应的角。
	 */
	const [menuBox, setMenuBox] = useState<{ left: number; top: number; flipX: boolean; flipY: boolean } | null>(null);
	const menuElRef = useRef<HTMLDivElement | null>(null);
	/** 「N 项产出」弹层：1:1 时悬停预览不出现，产出得有别的入口 */
	const [artifactsOf, setArtifactsOf] = useState<{ id: string; parentId: string | null; x: number; y: number } | null>(
		null,
	);
	/** 「就这几步说两句」的候选指令（AI 生成，失败时服务端退回固定候选） */
	const [suggestions, setSuggestions] = useState<string[]>([]);
	const [suggesting, setSuggesting] = useState(false);

	/**
	 * 「就这几步说两句」的输入框：`nodeIds` = 这次要带的选区（右键的那个节点不在选区里时，就只有它）。
	 * 发出去是一条普通消息，但正文里带着节点 id 和现状 —— 让 agent 知道"只改这几个"。
	 */
	const [ask, setAsk] = useState<{
		x: number;
		y: number;
		nodeIds: string[];
		parentId: string | null;
		text: string;
	} | null>(null);
	/** 「就这几步说两句」弹窗实测节点与位置（相对画布容器的屏幕像素，支持自由拖拽与防遮挡自动夹紧） */
	const askElRef = useRef<HTMLDivElement | null>(null);
	const [askPos, setAskPos] = useState<{ x: number; y: number } | null>(null);
	const askMovedRef = useRef(false);
	const askDragRef = useRef<{ pointerId: number; dx: number; dy: number } | null>(null);
	const [askDragging, setAskDragging] = useState(false);

	/**
	 * 「开始做这一步」的二次确认：存的是目标节点 id 与可选的父节点作用域。
	 *
	 * 为什么双击要挡一道：双击是全图最容易被误触的手势（想钻进子计划、想放大、手抖点了两下），
	 * 而它会让 agent 真的开跑一轮、把节点标成「正在做」—— 先问一句比事后去中断一轮便宜得多。
	 */
	const [confirmStart, setConfirmStart] = useState<{ id: string; parentId: string | null } | null>(null);

	/** 重命名（内联输入）：先摆出当前值，Enter 保存 / Esc 取消 */
	const [editing, setEditing] = useState<{ id: string; parentId: string | null; title: string; detail: string } | null>(
		null,
	);

	/** 右键位置换算成"相对画布容器"的坐标（菜单是容器的子元素，不能直接用 clientX/Y） */
	const openMenuAt = useCallback(
		(event: React.MouseEvent, nodeId: string | null = null, subParentId: string | null = null) => {
			const rect = rootRef.current?.getBoundingClientRect();
			const x = event.clientX - (rect?.left ?? 0);
			const y = event.clientY - (rect?.top ?? 0);
			// 落点要重量：新菜单高度不一样，上一次算出来的位置不一定是这一次的
			setMenuBox(null);
			return { x, y, nodeId, subParentId };
		},
		[],
	);

	/** 菜单渲出来以后再量一次宽高，然后夹进视口；往哪边翻要记下来，小三角跟着走 */
	useLayoutEffect(() => {
		if (menu === null) {
			setMenuBox(null);
			return;
		}
		const element = menuElRef.current;
		const viewport = viewportRef.current;
		if (element === null || viewport === null) return;
		const GAP = 10;
		const EDGE = 4;
		const width = element.offsetWidth;
		const height = element.offsetHeight;
		const flipX = menu.x + GAP + width > viewport.clientWidth - EDGE;
		const flipY = menu.y + GAP + height > viewport.clientHeight - EDGE;
		setMenuBox({
			left: flipX
				? Math.max(EDGE, menu.x - GAP - width)
				: Math.min(menu.x + GAP, Math.max(EDGE, viewport.clientWidth - EDGE - width)),
			top: flipY
				? Math.max(EDGE, menu.y - GAP - height)
				: Math.min(menu.y + GAP, Math.max(EDGE, viewport.clientHeight - EDGE - height)),
			flipX,
			flipY,
		});
	}, [menu]);

	const closeMenu = useCallback(() => setMenu(null), []);

	/**
	 * 「自己在画布上画线」：从一张卡右侧的圆点拖到另一张卡，就连出一条依赖线。
	 *
	 * 为什么需要这个：依赖原来是 agent 给的，画错了用户只能去对话里让它重画一遍（
	 * 而重画会把整张图连同摆好的位置一起换掉）。现在位置、内容、依赖三样都能直接在图上手改。
	 * `target` 就是现在指针下面那张卡（拿来高亮，松手时连它）。
	 */
	const [linking, setLinking] = useState<{
		from: string;
		/** 从源卡哪一条边出线（上 / 右 / 下 / 左） */
		fromSide: CanvasEdgeSide;
		x: number;
		y: number;
		target: string | null;
		targetSide: CanvasEdgeSide | null;
		targetOffset: number | null;
		sx: number;
		sy: number;
	} | null>(null);
	/**
	 * 「点一下圆点、再点目标卡」的连线模式（存源节点 id）。
	 *
	 * 为什么除了拖还要这一条：那颗圆点在卡片外缘、又小，拖动要**一按到底还要走几百像素**，
	 * 手抖一下就掉到空白处什么也没发生（用户 2026-11-26：「不太好触发」）。
	 * 点一下 = 进入连线模式，再点目标卡就连上，全程只要求"点得中"。
	 */
	const [linkPick, setLinkPick] = useState<{ from: string; fromSide: CanvasEdgeSide } | null>(null);
	/** 选中的那条线（点线选中 → 拖端点换边 / 拖中点改弧度 / 快捷方向条 / ✕ 或 Delete 删） */
	const [chosenEdge, setChosenEdge] = useState<{ from: string; to: string } | null>(null);
	/**
	 * 正在拖的弧度草稿：拖动期间只改它（线实时跟着弯），松手才写服务端。
	 * 存的是控制点相对**两端中点**的偏移，和服务端那份 `edge.curve` 同一套坐标。
	 */
	const [curveDraft, setCurveDraft] = useState<{ from: string; to: string; dx: number; dy: number } | null>(null);
	/** 正在拖的端点草稿（拖选中连线的起点或箭头换边 / 沿边微调 / 换绑目标卡片；同时锁住另一端不自动乱跳） */
	const [endpointDraft, setEndpointDraft] = useState<{
		origFrom: string;
		origTo: string;
		end: "from" | "to";
		nodeId: string;
		side: CanvasEdgeSide;
		offset: number;
		otherSide: CanvasEdgeSide;
		otherOffset: number;
		snappedToMid: boolean;
	} | null>(null);
	const endpointDraftRef = useRef<{
		origFrom: string;
		origTo: string;
		end: "from" | "to";
		nodeId: string;
		side: CanvasEdgeSide;
		offset: number;
		otherSide: CanvasEdgeSide;
		otherOffset: number;
		snappedToMid: boolean;
	} | null>(null);
	const endpointDragRef = useRef<{
		pointerId: number;
		origFrom: string;
		origTo: string;
		end: "from" | "to";
		otherSide: CanvasEdgeSide;
		otherOffset: number;
	} | null>(null);
	/** 鼠标停在哪条线上（那一小段时间里它是可删的） */
	const [hoverEdge, setHoverEdge] = useState<string | null>(null);
	const edgeHoverTimer = useRef<number | null>(null);
	const keepEdge = useCallback((key: string) => {
		if (edgeHoverTimer.current !== null) window.clearTimeout(edgeHoverTimer.current);
		edgeHoverTimer.current = null;
		setHoverEdge(key);
	}, []);
	/**
	 * 移出线以后**过一会儿**再收起 ✕。
	 * 立即收会把按钮也一起弄没：鼠标从线移到 ✕ 上的那一瞬已经离开了 path，按钮一消失就永远点不到。
	 */
	const dropEdge = useCallback((key: string) => {
		if (edgeHoverTimer.current !== null) window.clearTimeout(edgeHoverTimer.current);
		edgeHoverTimer.current = window.setTimeout(() => {
			setHoverEdge((current) => (current === key ? null : current));
			edgeHoverTimer.current = null;
		}, 260);
	}, []);

	/** 拖弧度把手时记的两端点 + 指针（世界坐标换算在 move 里做） */
	const curveDragRef = useRef<{
		pointerId: number;
		from: string;
		to: string;
		ends: { sx: number; sy: number; ex: number; ey: number };
	} | null>(null);

	/**
	 * 按住把手拖动 = 把曲线的"肚子"挪到指针处。
	 *
	 * 反推：二次曲线 t=0.5 的点是 `(P0 + 2C + P2) / 4`，所以控制点 `C = 2×指针 − (P0+P2)/2`，
	 * 再减去两端中点就是存给服务端的那份偏移。也就是说**手指在哪儿，线就从哪儿过**。
	 */
	const onCurveDown = (
		event: React.PointerEvent<HTMLButtonElement>,
		edge: { from: string; to: string; ends: { sx: number; sy: number; ex: number; ey: number } },
	) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		curveDragRef.current = { pointerId: event.pointerId, from: edge.from, to: edge.to, ends: edge.ends };
		event.currentTarget.setPointerCapture(event.pointerId);
		// 这里**不**先塞一个 {0,0} 草稿：那会让线在按下的一瞬间弹成直的，第一次移动才算数
		setCurveDraft(null);
	};

	const onCurveMove = (event: React.PointerEvent<HTMLButtonElement>) => {
		const drag = curveDragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		const point = toWorld(event.clientX, event.clientY);
		const midX = (drag.ends.sx + drag.ends.ex) / 2;
		const midY = (drag.ends.sy + drag.ends.ey) / 2;
		// 指针 = 曲线中点 → 控制点 = 2×中点 − 中点(两端)；再换成相对两端的偏移
		setCurveDraft({ from: drag.from, to: drag.to, dx: 2 * point.x - 2 * midX, dy: 2 * point.y - 2 * midY });
	};

	const onCurveUp = (event: React.PointerEvent<HTMLButtonElement>) => {
		const drag = curveDragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		curveDragRef.current = null;
		const draft = curveDraft;
		setCurveDraft(null);
		if (draft !== null && conversationId !== null) {
			canvasCurve(conversationId, drag.from, drag.to, { dx: draft.dx, dy: draft.dy }, parentId ?? undefined);
		}
	};

	/** 删一条依赖线（✕ / 右键 / Delete 三个入口共用） */
	const unlink = useCallback(
		(from: string, to: string) => {
			setChosenEdge(null);
			setHoverEdge(null);
			if (conversationId !== null) canvasUnlink(conversationId, from, to, parentId ?? undefined);
		},
		[conversationId, parentId],
	);

	const [selected, setSelected] = useState<string[]>([]);
	const selectedRef = useRef<Set<string>>(new Set());
	useLayoutEffect(() => {
		selectedRef.current = new Set(selected);
	}, [selected]);

	/**
	 * 这一轮正在做画布上的哪一步（宿主在图一开跑时记下的）+ 这条会话的运行态。
	 * 子计划与主图的节点都可能叫 `n1`：必须对上 `canvasRunningParentId` 才点亮当前层节点；
	 * 如果正在跑的是某个节点的子步骤，主图上就点亮它的父节点，而不是同名的主图 `n1`。
	 */
	const rawRunningNodeId = snapshot?.canvasRunningNodeId ?? null;
	const runningParentId = snapshot?.canvasRunningParentId ?? null;
	const runningNodeId =
		runningParentId === parentId
			? rawRunningNodeId
			: parentId === null && rawRunningNodeId !== null
				? runningParentId
				: null;
	/**
	 * 画布撤回 / 前进：栈在服务端（`server/session/canvas-store.ts`），快照只告诉我们还剩几步。
	 * 按钮据此置灰；“用户手改”和“agent 重排”进的是同一个栈，所以撤回真的会把图改回去。
	 */
	const canUndo = (snapshot?.canvasHistory?.undo ?? 0) > 0;
	const canRedo = (snapshot?.canvasHistory?.redo ?? 0) > 0;
	const undoCanvas = () => {
		if (conversationId !== null) canvasUndo(conversationId);
	};
	const redoCanvas = () => {
		if (conversationId !== null) canvasRedo(conversationId);
	};
	const run = conversationId === null ? undefined : snapshot?.runningByConversation?.[conversationId];
	/**
	 * 这条会话还在跑回合吗。
	 *
	 * 「依次做」要拿它当门：上一步的状态刚变 done 的那一刻，服务端回合表可能还没松手，
	 * 这时候发下一步的 start 会被拒（表现就是「第一步完了，第二步一直不动」）。
	 * 等它变 idle 再开，就不会白撞一次。
	 */
	const runBusy = run !== undefined && run.status !== "idle";
	/** 秒表：只有真有节点在跑时才每秒滴答一次（不跑的时候不制造重渲染） */
	const [, setTick] = useState(0);
	useEffect(() => {
		if (runningNodeId === null) return;
		const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
		return () => window.clearInterval(timer);
	}, [runningNodeId]);

	/** 节点的实际高度（连线端点要用；宽度是固定常量） */
	const [heights, setHeights] = useState<Record<string, number>>({});
	const nodeElsRef = useRef(new Map<string, HTMLElement>());
	/**
	 * 当前是不是「缩略态」（`k ≤ FAR_K`）。
	 *
	 * 用 React state 而不仅是一个 class：缩略时卡片**变矮**（`FAR_NODE_HEIGHT`），
	 * 连线端点得跟着改 —— 而连线是 `useMemo` 算出来的，不给它一个依赖就永远用老高度，
	 * 表现为「字还在卡上，线却挂到半空中」（用户 2026-11-26：「显示标题时外面的线位置也要跟着调」）。
	 * `farRef` 负责去重：只在跨门槛那一下触发一次重渲染，不是每帧都触发。
	 */
	const [far, setFar] = useState(false);
	const farRef = useRef(false);

	/**
	 * 布局风格三级优先级：
	 *   1. 用户手动选择锁定（`manualStyle !== null`，按会话存 localStorage）；
	 *   2. Agent 在 `plan` 中显式建议的视图（`doc.layout`，仅主图）；
	 *   3. 前端按画布目标/拓扑/语义分布自动推断（`recommendLayoutStyle`）。
	 */
	const [manualStyle, setManualStyle] = useState<LayoutStyle | null>(() => loadManualStyle(conversationId));
	const docSuggestedStyle: LayoutStyle | null =
		parentId === null && doc?.layout && VALID_STYLES.has(doc.layout) ? doc.layout : null;
	const autoRec = useMemo(
		() =>
			recommendLayoutStyle({
				goal: parentId === null ? doc?.goal : undefined,
				nodes: level.nodes,
				edges: level.edges,
			}),
		[doc?.goal, level.edges, level.nodes, parentId],
	);
	const effectiveAutoStyle: LayoutStyle = docSuggestedStyle ?? autoRec.style;
	const style: LayoutStyle = manualStyle ?? effectiveAutoStyle;
	const mainNodeWidth = mainNodeWidthOf(style);
	const nodeKindById = useMemo(() => {
		const map = new Map<string, CanvasNodeShapeKind>();
		for (const node of level.nodes) map.set(node.id, kindOf(node));
		return map;
	}, [level.nodes]);
	const isBoardLayout = style === "kanban" || style === "checklist" || style === "matrix" || style === "grouped";
	const useShapeShell = !far && style !== "kanban" && style !== "checklist";
	const styleRef = useRef(style);
	const pendingStyleFitRef = useRef(false);
	useLayoutEffect(() => {
		if (styleRef.current !== style) {
			pendingStyleFitRef.current = true;
		}
		styleRef.current = style;
	}, [style]);
	// 换会话要跟着换回那条会话自己的手动锁定（未锁定则自动按内容定位）
	useEffect(() => {
		setManualStyle(loadManualStyle(conversationId));
	}, [conversationId, parentId]);
	const changeStyle = useCallback(
		(next: LayoutStyle | "auto") => {
			if (next === "auto") {
				setManualStyle(null);
				saveManualStyle(conversationId, null);
			} else {
				setManualStyle(next);
				saveManualStyle(conversationId, next);
			}
			pendingStyleFitRef.current = true;
		},
		[conversationId],
	);

	/** 入度为 0 的根节点集合：思维导图和流程图里根节点给主视觉强调 */
	const rootNodeIds = useMemo(() => {
		const incoming = new Set<string>();
		for (const edge of level.edges) {
			if (edge.from !== edge.to) incoming.add(edge.to);
		}
		const roots = new Set<string>();
		for (const node of level.nodes) {
			if (!incoming.has(node.id)) roots.add(node.id);
		}
		if (roots.size === 0 && level.nodes[0] !== undefined) roots.add(level.nodes[0].id);
		return roots;
	}, [level.edges, level.nodes]);

	/**
	 * 各场景视图的派生坐标与背景分区带（卡片风格为 null，用服务端坐标）。
	 */
	const layoutResult = useMemo((): { positions: Map<string, Pos> | null; bands: DiagramBand[] } => {
		if (style === "card" || doc === null) return { positions: null, bands: [] };
		if (style === "swimlane") {
			return swimlaneLayout(level.nodes, level.edges, (id) => heights[id] ?? 116);
		}
		if (style === "flowchart") {
			return flowchartLayout(level.nodes, level.edges, (id) => heights[id] ?? 100);
		}
		if (style === "arch") {
			return archLayout(level.nodes, level.edges, (id) => heights[id] ?? 104, t("层级", "Layer"));
		}
		if (style === "radial") {
			return radialLayout(level.nodes, level.edges, (id) => heights[id] ?? 96, t("环层", "Ring"));
		}
		if (style === "gantt") {
			return ganttLayout(level.nodes, level.edges, (id) => heights[id] ?? 98, t("阶段", "Phase"));
		}
		if (style === "kanban") {
			return kanbanLayout(level.nodes, level.edges, (id) => heights[id] ?? 106, {
				todo: t("待办", "To do"),
				doing: t("进行中", "In progress"),
				blocked: t("卡住", "Blocked"),
				done: t("已完成", "Done"),
			});
		}
		if (style === "matrix") {
			return matrixLayout(level.nodes, level.edges, (id) => heights[id] ?? 102, {
				q1: t("核心决策与里程碑", "Decisions & Milestones"),
				q2: t("重点推进执行", "Active & Priority"),
				q3: t("风险与阻塞防线", "Risks & Blockers"),
				q4: t("参考与沉淀归档", "Docs & Completed"),
			});
		}
		if (style === "grouped") {
			return groupedByKindLayout(level.nodes, level.edges, (id) => heights[id] ?? 104, {
				decision: t("拍板决策", "Decisions"),
				milestone: t("关键里程碑", "Milestones"),
				risk: t("风险防线", "Risks"),
				task: t("执行任务", "Tasks"),
				doc: t("参考资料", "Docs"),
			});
		}
		if (style === "mindmap") {
			return { positions: mindmapLayout(level.nodes, level.edges, (id) => heights[id] ?? 68), bands: [] };
		}
		if (style === "timeline") {
			return timelineLayout(level.nodes, level.edges, (id) => heights[id] ?? 112, t("阶段", "Stage"));
		}
		return checklistLayout(level.nodes, level.edges, (id) => heights[id] ?? 64, t("核对清单", "Checklist"));
	}, [doc, heights, level.edges, level.nodes, style, t]);

	/** 派生布局的位置（卡片风格是 null，用服务端坐标） */
	const derived = layoutResult.positions;
	/** 泳道的底色带（别的样式是空数组） */
	const laneBands = layoutResult.bands;

	/**
	 * 卡片样式下的**防叠**。
	 *
	 * 服务端排坐标时只有一套固定行列间距（`ROW_HEIGHT`），它不知道卡片实际有多高；
	 * 说明写长一点，同一列的两张就摞在一起（用户 2026-11-25：「互相压到」）。
	 * 这里按**实测高度**把被压住的节点往下推：只推不改顺序、也不写回服务端，
	 * 而且推完再算一遍不会继续动（幂等），所以拖完一轮也不会跳。
	 *
	 * 一开始只认「x 完全一样」那一列，卡片被拖歪几十像素就不再避让，于是又叠上了
	 * （用户 2026-11-25 第二次：「有时还会叠加在一块」）。现在按**两张卡片的矩形真的相交**
	 * 来判：同一列互压、错开半格、上下行错位都算在内，只搬「被压在下面」的那张，
	 * 所以不会无缘无故拉出一片空白。
	 */
	const isLegacyCard = useMemo(() => style === "card" && isLegacyCeilingCardLayout(level.nodes), [level.nodes, style]);

	const cardRelief = useMemo(() => {
		if (style !== "card" || level.nodes.length === 0) return null;
		// 若画布仍是旧版服务端「每列硬顶 y=64」的未拖动坐标，自动用对称重心布局规整，无需用户先点整理
		if (isLegacyCard) {
			return tidyCardLayout(
				level.nodes,
				level.edges,
				(id) => heights[id] ?? estimateNodeHeight(level.nodes.find((n) => n.id === id) ?? level.nodes[0]!),
			);
		}
		/** 从左上往右下放：先在上面的先占位，后面的给它让路 */
		const nodes = [...level.nodes].sort((a, b) => a.y - b.y || a.x - b.x);
		const placed: { x: number; y: number; w: number; h: number }[] = [];
		const map = new Map<string, Pos>();
		for (const node of nodes) {
			const height = heights[node.id] ?? estimateNodeHeight(node);
			let y = node.y;
			// 每轮至少跨过一张卡，最多跑「节点数 + 余量」轮就一定能停
			for (let guard = 0; guard <= nodes.length; guard += 1) {
				const clash = placed.find(
					(other) =>
						node.x < other.x + other.w &&
						node.x + NODE_WIDTH > other.x &&
						y < other.y + other.h + COLUMN_GAP &&
						y + height + COLUMN_GAP > other.y,
				);
				if (clash === undefined) break;
				y = clash.y + clash.h + COLUMN_GAP;
			}
			map.set(node.id, { x: node.x, y });
			placed.push({ x: node.x, y, w: NODE_WIDTH, h: height });
		}
		return map;
	}, [heights, isLegacyCard, level.edges, level.nodes, style]);

	/**
	 * 非卡片样式下**手摆的位置**（本机，按 会话+样式 分别记）。
	 *
	 * 为什么只存本机：服务端的 x/y 只有一份，而"时间线里我想把这张挪开"是某个样式的个人偏好，
	 * 不该覆盖主数据。卡片样式仍然以服务端为准（那是这份计划的真实坐标）。
	 */
	const [moves, setMoves] = useState<Record<string, Record<string, Record<string, Pos>>>>(loadMoves);
	// 看板与核对清单都是结构化列表容器，不用本地自由拖拽偏移锁死（否则容易把某一行拖出外框或留出空洞）
	const styleMoves = style === "card" || isBoardLayout ? undefined : moves[conversationId ?? ""]?.[style];
	/** 分区板与清单视图下，子步骤直接在父卡片内部以缩进子列表展开，不弹外部悬浮框 */
	const embedSubsInCard = isBoardLayout;

	/** 就地子步骤底框与子卡片的手拖偏移（本机按会话记忆 + 拖拽中实时增量） */
	const [subOffsets, setSubOffsets] = useState<StoredSubOffsets>(loadSubOffsets);
	const [liveSubDrag, setLiveSubDrag] = useState<{
		kind: "group" | "item";
		targetKey: string;
		dx: number;
		dy: number;
	} | null>(null);
	const subDragRef = useRef<{
		pointerId: number;
		kind: "group" | "item";
		targetKey: string;
		sx: number;
		sy: number;
		moved: boolean;
	} | null>(null);

	const beginSubDrag = useCallback(
		(event: React.PointerEvent<HTMLElement>, kind: "group" | "item", targetKey: string) => {
			if (zDownRef.current || zoomArmedRef.current) return;
			if (event.button !== 0) return;
			const target = event.target as HTMLElement;
			if (target.closest("button, input, textarea, select")) {
				event.stopPropagation();
				return;
			}
			event.stopPropagation();
			subDragRef.current = {
				pointerId: event.pointerId,
				kind,
				targetKey,
				sx: event.clientX,
				sy: event.clientY,
				moved: false,
			};
			event.currentTarget.setPointerCapture(event.pointerId);
		},
		[],
	);

	const moveSubDrag = useCallback((event: React.PointerEvent<HTMLElement>) => {
		const drag = subDragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		const screenDx = event.clientX - drag.sx;
		const screenDy = event.clientY - drag.sy;
		if (!drag.moved && Math.hypot(screenDx, screenDy) < DRAG_THRESHOLD) return;
		drag.moved = true;
		const k = viewRef.current.k;
		setLiveSubDrag({ kind: drag.kind, targetKey: drag.targetKey, dx: screenDx / k, dy: screenDy / k });
		event.stopPropagation();
	}, []);

	const endSubDrag = useCallback(
		(event: React.PointerEvent<HTMLElement>) => {
			const drag = subDragRef.current;
			if (drag === null || event.pointerId !== drag.pointerId) return;
			subDragRef.current = null;
			if (event.currentTarget.hasPointerCapture(event.pointerId)) {
				event.currentTarget.releasePointerCapture(event.pointerId);
			}
			const k = viewRef.current.k;
			const dx = Math.round((event.clientX - drag.sx) / k);
			const dy = Math.round((event.clientY - drag.sy) / k);
			setLiveSubDrag(null);
			if (!drag.moved || (dx === 0 && dy === 0) || conversationId === null) return;
			setSubOffsets((current) => {
				const prevConv = current[conversationId] ?? {};
				let nextConv: SubOffsetsForConv;
				if (drag.kind === "group") {
					const prev = prevConv.groups?.[drag.targetKey] ?? { x: 0, y: 0 };
					nextConv = {
						...prevConv,
						groups: { ...prevConv.groups, [drag.targetKey]: { x: prev.x + dx, y: prev.y + dy } },
					};
				} else {
					const prev = prevConv.items?.[drag.targetKey] ?? { x: 0, y: 0 };
					nextConv = {
						...prevConv,
						items: { ...prevConv.items, [drag.targetKey]: { x: prev.x + dx, y: prev.y + dy } },
					};
				}
				const next = { ...current, [conversationId]: nextConv };
				saveSubOffsets(next);
				return next;
			});
		},
		[conversationId],
	);

	const resetSubGroupOffset = useCallback(
		(hostId: string) => {
			if (conversationId === null) return;
			setSubOffsets((current) => {
				const prevConv = current[conversationId];
				if (!prevConv) return current;
				const nextGroups = { ...prevConv.groups };
				delete nextGroups[hostId];
				const nextItems: Record<string, Pos> = {};
				const prefix = `${hostId}::`;
				for (const [k, v] of Object.entries(prevConv.items ?? {})) {
					if (!k.startsWith(prefix)) nextItems[k] = v;
				}
				const next = { ...current, [conversationId]: { groups: nextGroups, items: nextItems } };
				saveSubOffsets(next);
				return next;
			});
		},
		[conversationId],
	);

	const effectiveSubGroupOffsets = useMemo(() => {
		const map = new Map<string, Pos>();
		const saved = conversationId ? subOffsets[conversationId]?.groups : undefined;
		if (saved) {
			for (const [k, v] of Object.entries(saved)) map.set(k, v);
		}
		if (liveSubDrag?.kind === "group") {
			const prev = map.get(liveSubDrag.targetKey) ?? { x: 0, y: 0 };
			map.set(liveSubDrag.targetKey, { x: prev.x + liveSubDrag.dx, y: prev.y + liveSubDrag.dy });
		}
		return map;
	}, [conversationId, liveSubDrag, subOffsets]);

	const effectiveSubItemOffsets = useMemo(() => {
		const map = new Map<string, Pos>();
		const saved = conversationId ? subOffsets[conversationId]?.items : undefined;
		if (saved) {
			for (const [k, v] of Object.entries(saved)) map.set(k, v);
		}
		if (liveSubDrag?.kind === "item") {
			const prev = map.get(liveSubDrag.targetKey) ?? { x: 0, y: 0 };
			map.set(liveSubDrag.targetKey, { x: prev.x + liveSubDrag.dx, y: prev.y + liveSubDrag.dy });
		}
		return map;
	}, [conversationId, liveSubDrag, subOffsets]);

	/** 节点基础坐标（不含子任务展开避让）：手摆（非卡片样式） > 派生布局 > 刚松手的乐观值 > 卡片防叠 > 服务端坐标 */
	const basePosOf = useCallback(
		(node: CanvasNode): Pos =>
			styleMoves?.[node.id] ??
			derived?.get(node.id) ??
			pending[node.id] ??
			cardRelief?.get(node.id) ?? { x: node.x, y: node.y },
		[cardRelief, derived, pending, styleMoves],
	);

	/** 主画布就地展开子任务后的布局：默认上下正交挂靠避开主线路，并叠加手拖位置（清单/看板走卡内嵌列表） */
	const inlineLayout = useMemo(() => {
		const basePositions = new Map(level.nodes.map((node) => [node.id, basePosOf(node)]));
		if (parentId !== null || embedSubsInCard || expandedSubs.size === 0 || level.nodes.length === 0) {
			return { positions: basePositions, offsets: new Map<string, Pos>(), groups: [] };
		}
		return computeInlineSubLayout({
			mainNodes: level.nodes,
			mainEdges: level.edges,
			basePositions,
			expandedIds: expandedSubs,
			groupOffsets: effectiveSubGroupOffsets,
			itemOffsets: effectiveSubItemOffsets,
			mainWidth: mainNodeWidth,
			arrowGap: ARROW_GAP,
			far,
			farNodeHeight: FAR_NODE_HEIGHT,
			heightOfMain: (node) => heights[node.id] ?? estimateNodeHeight(node),
			heightOfSub: (key, subNode) => heights[key] ?? estimateSubNodeHeight(subNode),
		});
	}, [
		basePosOf,
		effectiveSubGroupOffsets,
		effectiveSubItemOffsets,
		embedSubsInCard,
		expandedSubs,
		far,
		heights,
		level.edges,
		level.nodes,
		mainNodeWidth,
		parentId,
	]);
	const inlineSubGroups = inlineLayout.groups;
	const inlineSubByKey = useMemo(() => {
		const map = new Map<string, InlineSubItem>();
		for (const group of inlineSubGroups) {
			for (const item of group.items) map.set(item.key, item);
		}
		return map;
	}, [inlineSubGroups]);
	const allSubTethers = useMemo(() => inlineSubGroups.map((group) => group.tether), [inlineSubGroups]);
	const allBranchEdges = useMemo(() => inlineSubGroups.flatMap((group) => group.branchEdges), [inlineSubGroups]);

	/** 节点最终渲染坐标（含展开子任务时的临时避让偏移） */
	const posOf = useCallback(
		(node: CanvasNode): Pos => inlineLayout.positions.get(node.id) ?? basePosOf(node),
		[basePosOf, inlineLayout.positions],
	);

	/** 动态兜底各分区外框高度：按内部卡片真实渲染坐标与实测高度自适应包住底边，绝不让末行卡片掉出框外 */
	const finalLaneBands = useMemo(() => {
		if (laneBands.length === 0) return laneBands;
		return laneBands.map((band) => {
			if (band.variant === "radial") return band;
			let maxBottom = band.y + band.h;
			for (const node of level.nodes) {
				const p = posOf(node);
				if (p.x + mainNodeWidth <= band.x + 4 || p.x >= band.x + band.w - 4) continue;
				if (p.y < band.y - 4) continue;
				if (
					(band.variant === "swimlane" || band.variant === "arch" || band.variant === "matrix") &&
					p.y > band.y + band.h + 40
				) {
					continue;
				}
				const h = far ? FAR_NODE_HEIGHT : (heights[node.id] ?? estimateNodeHeight(node));
				maxBottom = Math.max(maxBottom, p.y + h + 16);
			}
			return maxBottom > band.y + band.h ? { ...band, h: Math.round(maxBottom - band.y) } : band;
		});
	}, [far, heights, laneBands, level.nodes, mainNodeWidth, posOf]);
	/** 现在所有样式都能拖（以前只有卡片能拖，用户 2026-11-23 要求其他样式也能） */
	const canDrag = true;

	/**
	 * 画布上的键盘操作（都要满足：鼠标在画布上、焦点不在输入框里）。
	 *   Delete / Backspace → 删掉选中的节点
	 *   ⌘/Ctrl + A → 全选
	 *   Esc → 关菜单 / 退出重命名 / 取消选择
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!activeRef.current && document.fullscreenElement !== rootRef.current) return;
			if (!hoverRef.current && !(rootRef.current?.contains(document.activeElement) ?? false)) return;
			const target = event.target as HTMLElement | null;
			if (target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
			if (event.key === "Escape") {
				closeMenu();
				setEditing(null);
				setSelected([]);
				setChosenEdge(null);
				setLinkPick(null);
				setLinking(null);
				endpointDragRef.current = null;
				endpointDraftRef.current = null;
				setEndpointDraft(null);
				return;
			}
			if ((event.metaKey || event.ctrlKey) && (event.key === "a" || event.key === "A")) {
				event.preventDefault();
				// 只选**当前这一层**：钻进子计划时全选不能把主图的节点 id 也塞进来
				setSelected(level.nodes.map((node) => node.id));
				return;
			}
			if (event.key === "Delete" || event.key === "Backspace") {
				// 选中了线就删线（和思维导图一样：点一下线，按 Delete）；否则删节点
				if (chosenEdge !== null) {
					event.preventDefault();
					unlink(chosenEdge.from, chosenEdge.to);
					return;
				}
				if (selected.length > 0 && conversationId !== null) {
					event.preventDefault();
					canvasDeleteNodes(conversationId, selected, parentId ?? undefined);
					setSelected([]);
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [chosenEdge, closeMenu, conversationId, level.nodes, parentId, selected, unlink]);

	/** 线没了（被删/重画）就把选中态一起清掉，不然 Delete 会往服务端发一条无效请求 */
	useEffect(() => {
		if (chosenEdge === null) return;
		if (!level.edges.some((edge) => edge.from === chosenEdge.from && edge.to === chosenEdge.to)) setChosenEdge(null);
	}, [chosenEdge, level.edges]);

	/** 选中连线后，只要点击到连线与它的控件之外任何地方（卡片、空白画布、工具栏或聊天区），立刻收起小浮窗 */
	useEffect(() => {
		if (chosenEdge === null) return;
		const onOutsidePointerDown = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(".canvas-edge-toolbar, .canvas-edge-endpoint, .canvas-edge-curve, .canvas-edge-hit")) {
				return;
			}
			setChosenEdge(null);
		};
		window.addEventListener("pointerdown", onOutsidePointerDown, true);
		return () => window.removeEventListener("pointerdown", onOutsidePointerDown, true);
	}, [chosenEdge !== null]);

	/**
	 * 快照里节点变了（agent 重画 / 加节点）之后重新量高度。
	 * 依赖 `doc?.rev`：同一个 rev 不重复量；量完把结果写进 state，连线才会跟着更新。
	 */
	const revision = doc?.rev ?? 0;
	/** 快照已经反映了新的坐标（rev 变了）→ 清掉乐观值，之后完全以服务端为准 */
	useEffect(() => {
		setPending({});
	}, [revision]);
	useLayoutEffect(() => {
		/**
		 * 量的是**完整卡片**的高度：布局（时间线 / 清单的列宽行高）要的是它。
		 * 缩略态下 `offsetHeight` 只有 34px，直接量会把布局算成一条条细缝，
		 * 所以量之前先把 `is-far` 摘掉，量完再挂回去（一进一出多一次布局，量高度本来就很少发生）。
		 */
		const root = rootRef.current;
		const wasFar = root?.classList.contains("is-far") === true;
		if (wasFar) root?.classList.remove("is-far");
		const next: Record<string, number> = {};
		for (const [id, element] of nodeElsRef.current) next[id] = element.offsetHeight;
		if (wasFar) root?.classList.add("is-far");
		if (Object.keys(next).length === 0) return;
		setHeights((current) => {
			const same =
				Object.keys(next).length === Object.keys(current).length &&
				Object.entries(next).every(([id, h]) => current[id] === h);
			return same ? current : next;
		});
	}, [
		revision,
		pending,
		runningNodeId,
		run?.status,
		run?.activeTool?.name,
		style,
		parentId,
		expandedSubs,
		editing?.id,
		editing?.parentId,
	]);

	/* ── 视口绘制 ─────────────────────────────────────── */
	const paint = useCallback(() => {
		const view = viewRef.current;
		const world = worldRef.current;
		const viewport = viewportRef.current;
		if (!world || !viewport) return;
		world.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.k})`;
		const cell = 24 * view.k;
		viewport.style.backgroundSize = `${cell}px ${cell}px`;
		viewport.style.backgroundPosition = `${view.x}px ${view.y}px`;
		/**
		 * 远距离（`FAR_K` 以下）才切「缩略」：节点里只留一个编号 + 标题。
		 * 门槛是 0.4（用户 2026-11-26 定稿）：0.4 以上完整卡片，再往下才抽成一行标题 ——
		 * 而且 `setFar` 要跟着变：连线端点用的是缩略高度，
		 * 只换 class 不换坐标的话，卡片矮了、线还挂在高处。
		 */
		const isFar = view.k < FAR_K;
		if (isFar !== farRef.current) {
			farRef.current = isFar;
			rootRef.current?.classList.toggle("is-far", isFar);
			setFar(isFar);
		}
		if (readoutRef.current) {
			readoutRef.current.textContent = `${view.k.toFixed(2)}×`;
			// x/y 挪到 title：工具栏里那一长串是最容易被压到折行的部分
			readoutRef.current.title = `x ${Math.round(view.x)} · y ${Math.round(view.y)} · ${view.k.toFixed(2)}×`;
		}
	}, []);

	useEffect(() => {
		paint();
	}, [paint]);

	const clampK = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k));

	const zoomAt = useCallback(
		(screenX: number, screenY: number, nextK: number) => {
			const view = viewRef.current;
			const k = clampK(nextK);
			const worldX = (screenX - view.x) / view.k;
			const worldY = (screenY - view.y) / view.k;
			view.k = k;
			view.x = screenX - worldX * k;
			view.y = screenY - worldY * k;
			paint();
		},
		[paint],
	);

	/** 以视口中心为锚缩放一档（+/− 按钮和键盘共用这一个入口） */
	const zoomBy = useCallback(
		(factor: number) => {
			const viewport = viewportRef.current;
			if (!viewport) return;
			zoomAt(viewport.clientWidth / 2, viewport.clientHeight / 2, viewRef.current.k * factor);
		},
		[zoomAt],
	);

	/* ── 参考线（吸附时显示） ───────────────────────────── */
	const hideGuides = useCallback(() => {
		for (const ref of [guideXRef, guideYRef]) {
			if (ref.current) ref.current.style.display = "none";
		}
	}, []);
	const showGuides = useCallback((atX: number | null, atY: number | null) => {
		const view = viewRef.current;
		if (guideXRef.current) {
			if (atX === null) guideXRef.current.style.display = "none";
			else {
				guideXRef.current.style.display = "block";
				guideXRef.current.style.transform = `translateX(${atX * view.k + view.x}px)`;
			}
		}
		if (guideYRef.current) {
			if (atY === null) guideYRef.current.style.display = "none";
			else {
				guideYRef.current.style.display = "block";
				guideYRef.current.style.transform = `translateY(${atY * view.k + view.y}px)`;
			}
		}
	}, []);

	/* ── 平移 / 空格 ───────────────────────────────────── */
	const panRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number } | null>(null);
	const hoverRef = useRef(false);

	/* ── 框选 ─────────────────────────────────────────── */
	const marqueeRefState = useRef<{ id: number; sx: number; sy: number; additive: boolean; moved: boolean } | null>(
		null,
	);

	/* ── 节点拖动（可能多张，带吸附） ─────────────────────── */
	const dragRef = useRef<{
		pointerId: number;
		ids: string[];
		sx: number;
		sy: number;
		origins: Map<string, Pos>;
		moved: boolean;
	} | null>(null);

	const onNodePointerDown = (event: React.PointerEvent<HTMLDivElement>, id: string) => {
		if (event.button !== 0) return;
		// 连线模式（先点了某个圆点）下点另一张卡 = 按点击位置精准连过去；点自己 = 取消
		if (linkPick !== null && !zDownRef.current && !zoomArmedRef.current) {
			event.stopPropagation();
			const hitPort = (event.target as HTMLElement).closest(".canvas-node-port");
			let toSide: CanvasEdgeSide | undefined = hitPort?.classList.contains("is-top")
				? "top"
				: hitPort?.classList.contains("is-bottom")
					? "bottom"
					: hitPort?.classList.contains("is-left")
						? "left"
						: hitPort?.classList.contains("is-right")
							? "right"
							: undefined;
			let toOffset: number | undefined;
			if (toSide === undefined) {
				const rect = rectOfNode(id);
				if (rect) {
					const snapped = snapPointToRectEdge(toWorld(event.clientX, event.clientY), rect, {
						lockMidpoint: event.shiftKey,
						midSnapWorld: 5 / viewRef.current.k,
					});
					toSide = snapped.side;
					toOffset = snapped.offset;
				}
			}
			if (linkPick.from !== id) commitLink(linkPick.from, id, linkPick.fromSide, toSide, toOffset);
			setLinkPick(null);
			return;
		}
		// 时间线 / 清单是按依赖重排出来的只读视图，拖它没有意义
		if (!canDrag) return;
		// 放大工具开着的时候，拖在节点上也应该画放大框 —— 不 stopPropagation，交给视口接管
		if (zDownRef.current || zoomArmedRef.current) return;
		if ((event.target as HTMLElement).closest("button, select")) return;
		event.stopPropagation();

		const additive = event.shiftKey || event.metaKey || event.ctrlKey;
		let ids: string[];
		if (additive) {
			const next = new Set(selectedRef.current);
			if (next.has(id)) {
				next.delete(id);
				setSelected([...next]);
				return;
			}
			next.add(id);
			setSelected([...next]);
			ids = [...next];
		} else if (selectedRef.current.has(id)) {
			ids = [...selectedRef.current];
		} else {
			setSelected([id]);
			ids = [id];
		}

		/**
		 * 起点坐标必须从**当前这一层**取（`level.nodes`）。
		 * 以前这里写的是 `doc.nodes`（主图）：钻进子计划后子节点的 id 在主图里根本找不到，
		 * `origins` 是空的 → 拖动一动不动（用户 2026-11-25 报的「画布拖动不了」）。
		 */
		const origins = new Map<string, Pos>();
		for (const each of ids) {
			const node = level.nodes.find((entry) => entry.id === each);
			if (node) origins.set(each, posOf(node));
		}
		dragRef.current = {
			pointerId: event.pointerId,
			ids: [...origins.keys()],
			sx: event.clientX,
			sy: event.clientY,
			origins,
			moved: false,
		};
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const applyDrag = useCallback(
		(dx: number, dy: number) => {
			const drag = dragRef.current;
			if (drag === null) return;
			const k = viewRef.current.k;
			const tolerance = SNAP_PX / k;

			let minX = Number.POSITIVE_INFINITY;
			let minY = Number.POSITIVE_INFINITY;
			let maxX = Number.NEGATIVE_INFINITY;
			let maxY = Number.NEGATIVE_INFINITY;
			for (const [id, origin] of drag.origins) {
				const element = nodeElsRef.current.get(id);
				const height = element?.offsetHeight ?? heights[id] ?? 84;
				minX = Math.min(minX, origin.x);
				minY = Math.min(minY, origin.y);
				maxX = Math.max(maxX, origin.x + mainNodeWidth);
				maxY = Math.max(maxY, origin.y + height);
			}
			if (!Number.isFinite(minX)) return;

			const targetXs: number[] = [];
			const targetYs: number[] = [];
			for (const node of level.nodes) {
				if (drag.origins.has(node.id)) continue;
				const pos = posOf(node);
				const height = nodeElsRef.current.get(node.id)?.offsetHeight ?? heights[node.id] ?? 84;
				targetXs.push(pos.x, pos.x + mainNodeWidth / 2, pos.x + mainNodeWidth);
				targetYs.push(pos.y, pos.y + height / 2, pos.y + height);
			}

			const snapX = bestSnap([minX + dx, (minX + maxX) / 2 + dx, maxX + dx], targetXs, tolerance);
			const snapY = bestSnap([minY + dy, (minY + maxY) / 2 + dy, maxY + dy], targetYs, tolerance);
			const nextDx = dx + (snapX?.delta ?? 0);
			const nextDy = dy + (snapY?.delta ?? 0);

			for (const id of drag.ids) {
				const element = nodeElsRef.current.get(id);
				if (!element) continue;
				element.style.setProperty("--card-dx", `${nextDx}px`);
				element.style.setProperty("--card-dy", `${nextDy}px`);
			}
			showGuides(snapX?.at ?? null, snapY?.at ?? null);
		},
		[heights, level.nodes, mainNodeWidth, posOf, showGuides],
	);

	/** 框选放大：按住 Z 拖（或点工具条按钮切成常开） */
	const [zoomArmed, setZoomArmed] = useState(false);
	const zoomArmedRef = useRef(false);
	useLayoutEffect(() => {
		zoomArmedRef.current = zoomArmed;
		// 按钮切成的常开模式也要把光标改掉，否则用户看不出現在左键拖是放大
		viewportRef.current?.classList.toggle("can-zoom", zoomArmed || zDownRef.current);
	}, [zoomArmed]);
	const zDownRef = useRef(false);
	const zoomDragRef = useRef<{ id: number; sx: number; sy: number; moved: boolean } | null>(null);

	const onViewportPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement;
		if (target.closest(".canvas-bar")) return;
		/**
		 * 框选放大优先于一切：它是个“工具”模式（Figma 的缩放工具 likewise），
		 * 开着的时候连节点也不拖，左键一律拉框——否则在节点上起不了手，很难用。
		 */
		if (event.button === 0 && (zDownRef.current || zoomArmedRef.current)) {
			zoomDragRef.current = { id: event.pointerId, sx: event.clientX, sy: event.clientY, moved: false };
			viewportRef.current?.classList.add("is-zooming");
			viewportRef.current?.setPointerCapture(event.pointerId);
			return;
		}
		if (target.closest(".canvas-node")) return;
		const wantMarquee = event.shiftKey || event.altKey;
		if (event.button === 1 || (event.button === 0 && !wantMarquee)) {
			panRef.current = {
				id: event.pointerId,
				sx: event.clientX,
				sy: event.clientY,
				ox: viewRef.current.x,
				oy: viewRef.current.y,
			};
			viewportRef.current?.classList.add("is-panning");
			viewportRef.current?.setPointerCapture(event.pointerId);
			return;
		}
		if (event.button !== 0) return;
		marqueeRefState.current = {
			id: event.pointerId,
			sx: event.clientX,
			sy: event.clientY,
			additive: event.metaKey || event.ctrlKey,
			moved: false,
		};
		viewportRef.current?.setPointerCapture(event.pointerId);
	};

	const onViewportPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		const zoomDrag = zoomDragRef.current;
		if (zoomDrag !== null && event.pointerId === zoomDrag.id) {
			const viewport = viewportRef.current;
			const box = marqueeRef.current;
			if (!viewport || !box) return;
			const rect = viewport.getBoundingClientRect();
			const x0 = zoomDrag.sx - rect.left;
			const y0 = zoomDrag.sy - rect.top;
			const x1 = event.clientX - rect.left;
			const y1 = event.clientY - rect.top;
			if (!zoomDrag.moved && Math.hypot(x1 - x0, y1 - y0) < 4) return;
			zoomDrag.moved = true;
			box.classList.add("is-zoom");
			box.style.display = "block";
			box.style.left = `${Math.min(x0, x1)}px`;
			box.style.top = `${Math.min(y0, y1)}px`;
			box.style.width = `${Math.abs(x1 - x0)}px`;
			box.style.height = `${Math.abs(y1 - y0)}px`;
			return;
		}

		const pan = panRef.current;
		if (pan !== null && event.pointerId === pan.id) {
			viewRef.current.x = pan.ox + (event.clientX - pan.sx);
			viewRef.current.y = pan.oy + (event.clientY - pan.sy);
			paint();
			return;
		}

		const drag = dragRef.current;
		if (drag !== null && event.pointerId === drag.pointerId) {
			const screenDx = event.clientX - drag.sx;
			const screenDy = event.clientY - drag.sy;
			if (!drag.moved && Math.hypot(screenDx, screenDy) < DRAG_THRESHOLD) return;
			if (!drag.moved) {
				drag.moved = true;
				for (const id of drag.ids) nodeElsRef.current.get(id)?.classList.add("is-dragging");
			}
			applyDrag(screenDx / viewRef.current.k, screenDy / viewRef.current.k);
			return;
		}

		const marquee = marqueeRefState.current;
		if (marquee !== null && event.pointerId === marquee.id) {
			const viewport = viewportRef.current;
			const box = marqueeRef.current;
			if (!viewport || !box) return;
			const rect = viewport.getBoundingClientRect();
			const x0 = marquee.sx - rect.left;
			const y0 = marquee.sy - rect.top;
			const x1 = event.clientX - rect.left;
			const y1 = event.clientY - rect.top;
			if (!marquee.moved && Math.hypot(x1 - x0, y1 - y0) < DRAG_THRESHOLD) return;
			marquee.moved = true;
			box.style.display = "block";
			box.style.left = `${Math.min(x0, x1)}px`;
			box.style.top = `${Math.min(y0, y1)}px`;
			box.style.width = `${Math.abs(x1 - x0)}px`;
			box.style.height = `${Math.abs(y1 - y0)}px`;
		}
	};

	const commitMarquee = useCallback(
		(additive: boolean) => {
			const viewport = viewportRef.current;
			const box = marqueeRef.current;
			if (!viewport || !box) return;
			const view = viewRef.current;
			const left = Number.parseFloat(box.style.left);
			const top = Number.parseFloat(box.style.top);
			const width = Number.parseFloat(box.style.width);
			const height = Number.parseFloat(box.style.height);
			const worldLeft = (left - view.x) / view.k;
			const worldTop = (top - view.y) / view.k;
			const worldRight = (left + width - view.x) / view.k;
			const worldBottom = (top + height - view.y) / view.k;

			const hits: string[] = [];
			for (const node of level.nodes) {
				const pos = posOf(node);
				const nodeHeight = nodeElsRef.current.get(node.id)?.offsetHeight ?? heights[node.id] ?? 84;
				const overlaps =
					pos.x < worldRight &&
					pos.x + mainNodeWidth > worldLeft &&
					pos.y < worldBottom &&
					pos.y + nodeHeight > worldTop;
				if (overlaps) hits.push(node.id);
			}
			setSelected((current) => (additive ? [...new Set([...current, ...hits])] : hits));
		},
		[heights, level.nodes, mainNodeWidth, posOf],
	);

	/** 把框选出来的那块屏幕矩形放大到铺满视口（框选放大） */
	const applyZoomToRect = useCallback(() => {
		const viewport = viewportRef.current;
		const box = marqueeRef.current;
		if (!viewport || !box) return;
		const view = viewRef.current;
		const left = Number.parseFloat(box.style.left) || 0;
		const top = Number.parseFloat(box.style.top) || 0;
		const width = Number.parseFloat(box.style.width) || 0;
		const height = Number.parseFloat(box.style.height) || 0;
		// 手抖拉出来的几像素小框不当作放大：那会一口气跳到 MAX_K
		if (width < 8 || height < 8) return;
		const worldWidth = width / view.k;
		const worldHeight = height / view.k;
		const worldLeft = (left - view.x) / view.k;
		const worldTop = (top - view.y) / view.k;
		const k = clampK(Math.min(viewport.clientWidth / worldWidth, viewport.clientHeight / worldHeight));
		view.k = k;
		// 把这块世界的中心对齐到视口中心
		view.x = (viewport.clientWidth - worldWidth * k) / 2 - worldLeft * k;
		view.y = (viewport.clientHeight - worldHeight * k) / 2 - worldTop * k;
		paint();
	}, [paint]);

	/** 屏幕坐标 → 世界坐标（和拖动 / 框选用同一套换算：世界 = （屏幕 − view）÷ k） */
	const toWorld = useCallback((clientX: number, clientY: number) => {
		const viewport = viewportRef.current;
		const view = viewRef.current;
		if (viewport === null) return { x: 0, y: 0 };
		const rect = viewport.getBoundingClientRect();
		return { x: (clientX - rect.left - view.x) / view.k, y: (clientY - rect.top - view.y) / view.k };
	}, []);

	/**
	 * 指针下面是哪张卡：用 elementsFromPoint 而不是靠事件冒泡 —— 拖拽期间指针被那颗圆点捕获了。
	 *
	 * 为什么用**列表**：连线层的点击热区（18px）压在卡片上面，落点正好有线经过时
	 * `elementFromPoint` 会给到那条线（closest(".canvas-node") 是 null）—— 于是"明明松手在卡上却没连上"。
	 * 从最上层往下找第一张卡，这类穿透就都不影响了。
	 */
	const nodeUnder = useCallback((clientX: number, clientY: number): string | null => {
		for (const element of document.elementsFromPoint(clientX, clientY)) {
			const card = element.closest(".canvas-node");
			if (card instanceof HTMLElement && card.dataset.nodeId) return card.dataset.nodeId;
		}
		return null;
	}, []);

	/** 取卡片当前世界坐标矩形（用于四边磁吸和临时连线预览） */
	const rectOfNode = useCallback(
		(nodeId: string): EdgeRect | null => {
			const node = level.nodes.find((item) => item.id === nodeId);
			if (!node) return null;
			const pos = posOf(node);
			const h = far ? FAR_NODE_HEIGHT : (nodeElsRef.current.get(node.id)?.offsetHeight ?? heights[node.id] ?? 84);
			return { left: pos.x, top: pos.y, right: pos.x + mainNodeWidth, bottom: pos.y + h };
		},
		[far, heights, level.nodes, mainNodeWidth, posOf],
	);

	/** 指针落点对应的目标卡片及精确落边（点在圆点上锁定中点；落在卡片内或贴近边框外缘时精准落到对应边和位置） */
	const linkTargetAt = useCallback(
		(
			clientX: number,
			clientY: number,
			lockMidpoint = false,
			excludeId?: string,
		): { id: string; toSide?: CanvasEdgeSide; toOffset?: number } | null => {
			const worldPt = toWorld(clientX, clientY);
			const midSnapWorld = 5 / viewRef.current.k;
			let portSide: CanvasEdgeSide | undefined;
			for (const element of document.elementsFromPoint(clientX, clientY)) {
				const port = element.closest(".canvas-node-port");
				if (port instanceof HTMLElement && portSide === undefined) {
					if (port.classList.contains("is-top")) portSide = "top";
					else if (port.classList.contains("is-bottom")) portSide = "bottom";
					else if (port.classList.contains("is-left")) portSide = "left";
					else if (port.classList.contains("is-right")) portSide = "right";
				}
				const card = element.closest(".canvas-node");
				if (card instanceof HTMLElement && card.dataset.nodeId) {
					const id = card.dataset.nodeId;
					if (id === excludeId) continue;
					if (portSide) return { id, toSide: portSide, toOffset: 0.5 };
					const rect = rectOfNode(id);
					if (rect) {
						const snapped = snapPointToRectEdge(worldPt, rect, {
							lockMidpoint,
							midSnapWorld,
							shapeKind: useShapeShell ? nodeKindById.get(id) : undefined,
						});
						return { id, toSide: snapped.side, toOffset: snapped.offset };
					}
					return { id };
				}
			}
			// 鼠标松手在卡片边框外缘几像素处也算精准命中该边，避免明明拖到边上却没连上
			const nearLimit = 18 / viewRef.current.k;
			let nearest: { id: string; dist: number; rect: EdgeRect } | null = null;
			for (const node of level.nodes) {
				if (node.id === excludeId) continue;
				const rect = rectOfNode(node.id);
				if (!rect) continue;
				const dist = distanceToRect(worldPt, rect);
				if (dist <= nearLimit && (nearest === null || dist < nearest.dist)) {
					nearest = { id: node.id, dist, rect };
				}
			}
			if (nearest !== null) {
				const snapped = snapPointToRectEdge(worldPt, nearest.rect, {
					lockMidpoint,
					midSnapWorld,
					shapeKind: useShapeShell ? nodeKindById.get(nearest.id) : undefined,
				});
				return { id: nearest.id, toSide: snapped.side, toOffset: snapped.offset };
			}
			return null;
		},
		[level.nodes, nodeKindById, rectOfNode, toWorld, useShapeShell],
	);

	/** 真的把这条线发出去（拖和点两种入口共用；若两卡已有线，按用户新画的起终点直接更新） */
	const commitLink = useCallback(
		(
			from: string,
			to: string,
			fromSide?: CanvasEdgeSide,
			toSide?: CanvasEdgeSide,
			toOffset?: number,
		) => {
			if (conversationId === null || from === to) return;
			const exists = level.edges.some((edge) => edge.from === from && edge.to === to);
			const normalizedToOffset =
				toOffset === undefined || Math.abs(toOffset - 0.5) < 0.005 ? null : toOffset;
			canvasLink(
				conversationId,
				from,
				to,
				{
					...(fromSide === undefined ? {} : { fromSide, fromOffset: null }),
					...(toSide === undefined ? {} : { toSide, toOffset: normalizedToOffset }),
					...(exists ? { resetCurve: true } : {}),
				},
				parentId ?? undefined,
			);
		},
		[conversationId, level.edges, parentId],
	);

	const beginLink = (
		event: React.PointerEvent<HTMLSpanElement>,
		from: string,
		fromSide: CanvasEdgeSide = "right",
	) => {
		if (event.button !== 0) return;
		if (linkPick !== null) {
			event.preventDefault();
			event.stopPropagation();
			if (linkPick.from !== from) commitLink(linkPick.from, from, linkPick.fromSide, fromSide);
			setLinkPick(null);
			return;
		}
		// 不拦住的话这一下会变成「拖这张卡」
		event.preventDefault();
		event.stopPropagation();
		const point = toWorld(event.clientX, event.clientY);
		setLinking({
			from,
			fromSide,
			x: point.x,
			y: point.y,
			target: null,
			targetSide: null,
			targetOffset: null,
			sx: event.clientX,
			sy: event.clientY,
		});
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const moveLink = (event: React.PointerEvent<HTMLSpanElement>) => {
		if (linking === null) return;
		const point = toWorld(event.clientX, event.clientY);
		const hit = linkTargetAt(event.clientX, event.clientY, event.shiftKey, linking.from);
		const validTarget = hit !== null && hit.id !== linking.from ? hit : null;
		setLinking({
			...linking,
			x: point.x,
			y: point.y,
			target: validTarget?.id ?? null,
			targetSide: validTarget?.toSide ?? null,
			targetOffset: validTarget?.toOffset ?? null,
		});
	};

	const endLink = (event: React.PointerEvent<HTMLSpanElement>) => {
		if (linking === null) return;
		const { from, fromSide, sx, sy } = linking;
		const hit = linkTargetAt(event.clientX, event.clientY, event.shiftKey, from);
		setLinking(null);
		if (hit !== null && hit.id !== from) {
			commitLink(from, hit.id, fromSide, hit.toSide, hit.toOffset);
			return;
		}
		// 没落到别的卡上、而且手几乎没动 → 当成「点了一下」，进连线模式等第二次点击。
		// 手真的拖动过（比如拖到空白处想放弃）就不进，免得平白多出一个"待连线"状态。
		if (Math.hypot(event.clientX - sx, event.clientY - sy) < 6) setLinkPick({ from, fromSide });
	};

	/** 按住选中连线的起点/箭头把手拖动：拖到哪就是哪，同时锁住另一端不自动乱跳；拖到别的卡上可原子换绑 */
	const onEndpointDown = (
		event: React.PointerEvent<HTMLButtonElement>,
		edge: {
			from: string;
			to: string;
			fromSide: CanvasEdgeSide;
			toSide: CanvasEdgeSide;
			fromOffset: number;
			toOffset: number;
		},
		end: "from" | "to",
	) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		const nodeId = end === "from" ? edge.from : edge.to;
		const side = end === "from" ? edge.fromSide : edge.toSide;
		const offset = end === "from" ? edge.fromOffset : edge.toOffset;
		const otherSide = end === "from" ? edge.toSide : edge.fromSide;
		const otherOffset = end === "from" ? edge.toOffset : edge.fromOffset;
		endpointDragRef.current = {
			pointerId: event.pointerId,
			origFrom: edge.from,
			origTo: edge.to,
			end,
			otherSide,
			otherOffset,
		};
		const initial = {
			origFrom: edge.from,
			origTo: edge.to,
			end,
			nodeId,
			side,
			offset,
			otherSide,
			otherOffset,
			snappedToMid: Math.abs(offset - 0.5) < 0.005,
		};
		endpointDraftRef.current = initial;
		setEndpointDraft(initial);
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const onEndpointMove = (event: React.PointerEvent<HTMLButtonElement>) => {
		const drag = endpointDragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		const point = toWorld(event.clientX, event.clientY);
		const origNodeId = drag.end === "from" ? drag.origFrom : drag.origTo;
		const otherNodeId = drag.end === "from" ? drag.origTo : drag.origFrom;

		// 优先看鼠标是否落在了另一张合法卡片上（支持拖端点换绑节点）；否则一直贴合在原卡片四边
		let targetNodeId = origNodeId;
		const under = nodeUnder(event.clientX, event.clientY);
		if (under !== null && under !== otherNodeId) {
			targetNodeId = under;
		} else {
			const origRect = rectOfNode(origNodeId);
			const origDist = origRect ? distanceToRect(point, origRect) : Infinity;
			const switchThreshold = 44 / viewRef.current.k;
			if (origDist > switchThreshold) {
				let bestOther: { id: string; dist: number } | null = null;
				for (const node of level.nodes) {
					if (node.id === otherNodeId || node.id === origNodeId) continue;
					const rect = rectOfNode(node.id);
					if (!rect) continue;
					const d = distanceToRect(point, rect);
					if (d < 20 / viewRef.current.k && (bestOther === null || d < bestOther.dist)) {
						bestOther = { id: node.id, dist: d };
					}
				}
				if (bestOther !== null) targetNodeId = bestOther.id;
			}
		}

		const rect = rectOfNode(targetNodeId);
		if (!rect) return;
		const snapped = snapPointToRectEdge(point, rect, {
			lockMidpoint: event.shiftKey,
			midSnapWorld: 5 / viewRef.current.k,
			shapeKind: useShapeShell ? nodeKindById.get(targetNodeId) : undefined,
		});
		const next = {
			origFrom: drag.origFrom,
			origTo: drag.origTo,
			end: drag.end,
			nodeId: targetNodeId,
			side: snapped.side,
			offset: snapped.offset,
			otherSide: drag.otherSide,
			otherOffset: drag.otherOffset,
			snappedToMid: snapped.snappedToMid,
		};
		endpointDraftRef.current = next;
		setEndpointDraft(next);
	};

	const onEndpointUp = (event: React.PointerEvent<HTMLButtonElement>) => {
		const drag = endpointDragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		endpointDragRef.current = null;
		const draft = endpointDraftRef.current;
		endpointDraftRef.current = null;
		setEndpointDraft(null);
		if (draft === null || conversationId === null) return;

		const nextFrom = draft.end === "from" ? draft.nodeId : drag.origFrom;
		const nextTo = draft.end === "to" ? draft.nodeId : drag.origTo;
		if (nextFrom === nextTo) return;
		const rebound = nextFrom !== drag.origFrom || nextTo !== drag.origTo;
		if (rebound && level.edges.some((edge) => edge.from === nextFrom && edge.to === nextTo)) return;

		const draggedOffset = draft.snappedToMid ? null : draft.offset;
		const lockedOtherOffset = Math.abs(draft.otherOffset - 0.5) < 0.005 ? null : draft.otherOffset;
		// 两端坐标一起固化：你拖起点，终点纹丝不动；你拖终点，起点纹丝不动
		canvasLink(
			conversationId,
			nextFrom,
			nextTo,
			{
				...(draft.end === "from"
					? {
							fromSide: draft.side,
							fromOffset: draggedOffset,
							toSide: draft.otherSide,
							toOffset: lockedOtherOffset,
						}
					: {
							fromSide: draft.otherSide,
							fromOffset: lockedOtherOffset,
							toSide: draft.side,
							toOffset: draggedOffset,
						}),
				...(rebound ? { replaceFrom: drag.origFrom, replaceTo: drag.origTo } : {}),
			},
			parentId ?? undefined,
		);
		if (rebound) setChosenEdge({ from: nextFrom, to: nextTo });
	};

	const endPointer = (event: React.PointerEvent<HTMLDivElement>) => {
		const pan = panRef.current;
		if (pan !== null && event.pointerId === pan.id) {
			panRef.current = null;
			viewportRef.current?.classList.remove("is-panning");
		}

		const zoomDrag = zoomDragRef.current;
		if (zoomDrag !== null && event.pointerId === zoomDrag.id) {
			zoomDragRef.current = null;
			viewportRef.current?.classList.remove("is-zooming");
			if (zoomDrag.moved) applyZoomToRect();
			if (marqueeRef.current) {
				marqueeRef.current.style.display = "none";
				marqueeRef.current.classList.remove("is-zoom");
			}
			// 按钮模式的“用一次就收”：不然下一次左键拖还是放大，人会困惑
			if (zoomArmedRef.current) setZoomArmed(false);
			return;
		}

		const marquee = marqueeRefState.current;
		if (marquee !== null && event.pointerId === marquee.id) {
			marqueeRefState.current = null;
			// 先提交、再隐藏：反过来会让 commitMarquee 读到 display:none
			if (marquee.moved) commitMarquee(marquee.additive);
			else if (!marquee.additive) {
				setSelected([]);
				setChosenEdge(null);
				setLinkPick(null);
			}
			if (marqueeRef.current) marqueeRef.current.style.display = "none";
		}

		const drag = dragRef.current;
		if (drag === null || event.pointerId !== drag.pointerId) return;
		dragRef.current = null;
		hideGuides();
		for (const id of drag.ids) nodeElsRef.current.get(id)?.classList.remove("is-dragging");
		if (!drag.moved) {
			for (const id of drag.ids) {
				const element = nodeElsRef.current.get(id);
				element?.style.removeProperty("--card-dx");
				element?.style.removeProperty("--card-dy");
			}
			return;
		}
		// 松手：先读临时位移、清掉，再把新坐标写进本机覆盖（服务端排的坐标不动）
		const deltas = new Map<string, Pos>();
		for (const id of drag.ids) {
			const element = nodeElsRef.current.get(id);
			if (!element) continue;
			deltas.set(id, {
				x: Number.parseFloat(element.style.getPropertyValue("--card-dx")) || 0,
				y: Number.parseFloat(element.style.getPropertyValue("--card-dy")) || 0,
			});
			element.style.removeProperty("--card-dx");
			element.style.removeProperty("--card-dy");
		}
		const moved: Record<string, Pos> = {};
		const moves: { id: string; x: number; y: number }[] = [];
		for (const [id, delta] of deltas) {
			const origin = drag.origins.get(id);
			if (!origin) continue;
			// 扣除子任务展开时的临时避让偏移，避免把临时位移写进持久化坐标
			const shift = inlineLayout.offsets.get(id);
			const pos = { x: origin.x - (shift?.x ?? 0) + delta.x, y: origin.y - (shift?.y ?? 0) + delta.y };
			moved[id] = pos;
			moves.push({ id, ...pos });
		}
		if (style === "card") {
			// 若首次在旧版顶边坐标图上手拖卡片，把其余卡片已规整的坐标也一并固化，防止其余卡片弹回 y=64
			if (isLegacyCard && cardRelief !== null) {
				for (const node of level.nodes) {
					if (moved[node.id] !== undefined) continue;
					const tidyPos = cardRelief.get(node.id);
					if (tidyPos) {
						moved[node.id] = tidyPos;
						moves.push({ id: node.id, ...tidyPos });
					}
				}
			}
			// 先乐观摆上（不然会闪回原位），再回写服务端；rev 一变就清 pending
			setPending((current) => ({ ...current, ...moved }));
			if (conversationId !== null) canvasMoveNodes(conversationId, moves, parentId ?? undefined);
		} else {
			// 其他样式：只记在本机（按样式分开，不污染服务端那份坐标）
			setMoves((current) => {
				const key = conversationId ?? "";
				const forStyle = { ...current[key]?.[style], ...moved };
				const next = { ...current, [key]: { ...current[key], [style]: forStyle } };
				saveMoves(next);
				return next;
			});
		}
	};

	/* ── 滚轮 ─────────────────────────────────────────── */
	useEffect(() => {
		// 挂在**外层容器**上：空画布时 `.canvas-viewport` 根本不存在，
		// 手势没挂上 → 触摸板双指捏合会被浏览器当成「缩放网页」（用户报过）。
		const root = rootRef.current;
		if (!root) return;
		const onWheel = (event: WheelEvent) => {
			// 整个画布区域内一律拦住默认行为：不拦的话双指捏合会缩放整个网页
			event.preventDefault();
			if (event.ctrlKey || event.metaKey) {
				// 捏合 / ⌘+滚轮：以光标为锚缩放（触控板捏合同样带 ctrlKey）
				const rect = root.getBoundingClientRect();
				const factor = Math.exp(-event.deltaY * 0.0025);
				zoomAt(event.clientX - rect.left, event.clientY - rect.top, viewRef.current.k * factor);
				return;
			}
			// 没内容时平移无意义，但已经 preventDefault 了，不会再动网页
			if (viewportRef.current === null) return;
			viewRef.current.x -= event.deltaX;
			viewRef.current.y -= event.deltaY;
			paint();
		};
		root.addEventListener("wheel", onWheel, { passive: false });
		return () => root.removeEventListener("wheel", onWheel);
	}, [paint, zoomAt]);

	/**
	 * 这几个键只在"画布是当前操作对象"时生效：鼠标悬在画布上，或者焦点已经在画布里
	 * （点过节点 / 点过空白）。
	 *
	 * 之前只认 `hoverRef`：鼠标一挪开，F、+/-、Z 全部静默失效，而底部提示里写着它们，
	 * 按下去像坏了（用户 2026-11-27 报的）。放宽到"焦点在画布"既覆盖了键盘用户，
	 * 又不会把 F、+/- 抢到别的面板去。
	 */
	const ownsKeys = () => {
		// PreviewPanel 切标签是 display:none 保活：隐藏时绝不能抢全站快捷键
		if (!activeRef.current && document.fullscreenElement !== rootRef.current) return false;
		if (hoverRef.current) return true;
		const root = rootRef.current;
		return root !== null && root !== undefined && root.contains(document.activeElement);
	};

	/**
	 * 键盘缩放：`+` / `=` 放大、`-` 缩小、`0` 回到 100%，**带 ⌘/Ctrl 也归画布**。
	 *
	 * 为什么要连 ⌘ 一起拦：macOS 用户习惯按 ⌘+ / ⌘-，不拦的话浏览器就把**整个网页**
	 * 缩放了（用户 2026-11-23 报的「整个网页会放大缩小」）。
	 * 只在**鼠标在画布上**时生效：这几个键在输入框里是正经字符，全局抢会把人搞疯。
	 * 缩放以视口中心为锚（不是左上角）—— 否则按两下就把内容甩出屏幕了。
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!ownsKeys()) return;
			const target = event.target as HTMLElement | null;
			if (target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
			const viewport = viewportRef.current;
			if (!viewport) return;

			const factor =
				event.key === "+" || event.key === "=" ? 1.15 : event.key === "-" || event.key === "_" ? 1 / 1.15 : null;
			if (factor !== null) {
				event.preventDefault();
				zoomBy(factor);
				return;
			}
			if (event.key === "0") {
				event.preventDefault();
				zoomAt(viewport.clientWidth / 2, viewport.clientHeight / 2, 1);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [zoomBy, zoomAt]);

	/**
	 * ⌘Z / ⇧⌘Z 撤回与前进。
	 *
	 * 之前只在按钮 title 和底部提示里写了「⌘Z 撤回」，但**根本没绑**：按下去浏览器去撤销
	 * 别的东西，画布一动不动 —— 用户只能一格一格点那颗小按钮。这里补上，且在输入框里
	 * 让位（改名 / 改说明时 ⌘Z 必须是文本撤销）。
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!ownsKeys()) return;
			if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
			if (event.key !== "z" && event.key !== "Z") return;
			const target = event.target as HTMLElement | null;
			if (target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
			if (event.shiftKey ? !canRedo : !canUndo) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.shiftKey) redoCanvas();
			else undoCanvas();
		};
		window.addEventListener("keydown", onKeyDown, { capture: true });
		return () => window.removeEventListener("keydown", onKeyDown, { capture: true } as EventListenerOptions);
	}, [canRedo, canUndo, undoCanvas, redoCanvas]);

	/**
	 * 框选放大的快捷键：**按住 Z 拖框**（和 Figma 的缩放工具一个手感）。
	 * Esc 取消按钮切的那个常开模式。⌘Z 是撤销，不能抢。
	 */
	useEffect(() => {
		const isTyping = (target: EventTarget | null) => {
			const element = target as HTMLElement | null;
			return element !== null && (element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName));
		};
		const setZ = (down: boolean) => {
			zDownRef.current = down;
			viewportRef.current?.classList.toggle("can-zoom", down || zoomArmedRef.current);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isTyping(event.target)) return;
			if ((event.key === "z" || event.key === "Z") && !event.metaKey && !event.ctrlKey && !event.altKey) {
				if (!ownsKeys()) return;
				setZ(true);
				return;
			}
			if (event.key === "Escape") {
				setZoomArmed(false);
				setZ(false);
			}
		};
		const onKeyUp = (event: KeyboardEvent) => {
			if (event.key === "z" || event.key === "Z") setZ(false);
		};
		const onBlur = () => setZ(false);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("keyup", onKeyUp);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("keyup", onKeyUp);
			window.removeEventListener("blur", onBlur);
		};
	}, []);

	/**
	 * 适应内容：把所有节点的包围盒塞进视口。
	 *   `maxK`   自动算比例时的上限（菜单里的「看全局」用它，别把小图放大填满）
	 *   `exactK` 给了就不再算比例，直接按这个缩放居中 —— 首次打开固定 0.8 走这条，
	 *            否则会被 `FIT_MIN_K`（0.5）那条「别缩太小」的底线吃掉
	 */
	const fit = useCallback(
		(maxK = 1, exactK?: number) => {
			const viewport = viewportRef.current;
			if (!viewport) return;
			if (viewport.clientWidth === 0 || viewport.clientHeight === 0) return;
			const fitNodes = level.nodes;
			if (fitNodes.length === 0) return;
			let minX = Number.POSITIVE_INFINITY;
			let minY = Number.POSITIVE_INFINITY;
			let maxX = Number.NEGATIVE_INFINITY;
			let maxY = Number.NEGATIVE_INFINITY;
			for (const node of fitNodes) {
				const pos = posOf(node);
				const height = nodeElsRef.current.get(node.id)?.offsetHeight ?? heights[node.id] ?? 84;
				minX = Math.min(minX, pos.x);
				minY = Math.min(minY, pos.y);
				maxX = Math.max(maxX, pos.x + mainNodeWidth);
				maxY = Math.max(maxY, pos.y + height);
			}
			for (const band of finalLaneBands) {
				minX = Math.min(minX, band.x);
				minY = Math.min(minY, band.y);
				maxX = Math.max(maxX, band.x + band.w);
				maxY = Math.max(maxY, band.y + band.h);
			}
			for (const group of inlineSubGroups) {
				minX = Math.min(minX, group.box.x);
				minY = Math.min(minY, group.box.y);
				maxX = Math.max(maxX, group.box.x + group.box.w);
				maxY = Math.max(maxY, group.box.y + group.box.h);
			}
			const pad = 40;
			/**
			 * 上限 1（只有两个节点时不要按比例"放大填满"）、下限到 `FIT_MIN_K`。
			 *
			 * 以前这里一路缩到 MIN_K（0.2），节点一多就沦为一堆读不出字的小方块
			 * （用户 2026-11-25：「全局缩小时不要太小」）。现在宁可装不下、靠平移补，
			 * 也不把字缩到看不见 —— 装下的部分居中，装不下的靠左上。
			 */
			const autoK = Math.min(
				maxK,
				Math.max(
					FIT_MIN_K,
					clampK(
						Math.min(
							(viewport.clientWidth - pad * 2) / Math.max(1, maxX - minX),
							(viewport.clientHeight - pad * 2) / Math.max(1, maxY - minY),
						),
					),
				),
			);
			// exactK 是「就按这个比例」，不走自动算的那套下限
			const k = exactK === undefined ? autoK : clampK(exactK);
			viewRef.current.k = k;
			// 装得下就居中；装不下就靠左上（否则"居中"会把最左边那排推到屏幕外）
			const centeredX = (viewport.clientWidth - (maxX - minX) * k) / 2 - minX * k;
			const centeredY = (viewport.clientHeight - (maxY - minY) * k) / 2 - minY * k;
			viewRef.current.x = Math.max(centeredX, pad - minX * k);
			viewRef.current.y = Math.max(centeredY, pad - minY * k);
			paint();
		},
		[finalLaneBands, heights, inlineSubGroups, level.nodes, mainNodeWidth, paint, posOf],
	);

	/** 用户主动切换视图类型后，等新宽度下的高度测量完自动居中框进视口，避免切完看到一片空白 */
	useEffect(() => {
		if (!pendingStyleFitRef.current) return;
		if (level.nodes.length === 0) {
			pendingStyleFitRef.current = false;
			return;
		}
		const timer = window.requestAnimationFrame(() => {
			pendingStyleFitRef.current = false;
			fit(0.95);
		});
		return () => window.cancelAnimationFrame(timer);
	}, [style, heights, fit, level.nodes.length]);

	const reset = useCallback(() => {
		viewRef.current = { x: 0, y: 0, k: 1 };
		paint();
	}, [paint]);

	/**
	 * 一键整理排版：
	 *   - 卡片模式下：按实测高度计算对称重心 DAG 坐标并写入服务端（可 ⌘Z 撤回），同时把被手拉歪的连线复位；
	 *   - 其它视图下：清掉当前视图手拖过的本机偏移，回到干净自动布局并居中适配。
	 */
	const tidyLayoutNow = useCallback(() => {
		if (level.nodes.length === 0) return;
		if (conversationId !== null) {
			setSubOffsets((current) => {
				if (!current[conversationId]) return current;
				const next = { ...current };
				delete next[conversationId];
				saveSubOffsets(next);
				return next;
			});
		}
		if (style === "card") {
			const nextMap = tidyCardLayout(
				level.nodes,
				level.edges,
				(id) =>
					nodeElsRef.current.get(id)?.offsetHeight ??
					heights[id] ??
					estimateNodeHeight(level.nodes.find((n) => n.id === id) ?? level.nodes[0]!),
			);
			const nextPending: Record<string, Pos> = {};
			const batch: { id: string; x: number; y: number }[] = [];
			for (const [id, pos] of nextMap) {
				nextPending[id] = pos;
				batch.push({ id, x: pos.x, y: pos.y });
			}
			setPending(nextPending);
			if (conversationId !== null) {
				canvasMoveNodes(conversationId, batch, parentId ?? undefined);
				for (const edge of level.edges) {
					if (edge.curve !== undefined) {
						canvasCurve(conversationId, edge.from, edge.to, null, parentId ?? undefined);
					}
				}
			}
			pendingStyleFitRef.current = true;
			return;
		}
		if (conversationId !== null) {
			setMoves((current) => {
				if (!current[conversationId]?.[style]) return current;
				const nextForConv = { ...current[conversationId] };
				delete nextForConv[style];
				const next = { ...current, [conversationId]: nextForConv };
				saveMoves(next);
				return next;
			});
		}
		pendingStyleFitRef.current = true;
	}, [conversationId, heights, level.edges, level.nodes, parentId, style]);

	/**
	 * **只把画布全屏**（用户 2026-11-26：「我是要只画布全屏，放到画布里的这个里面」）。
	 *
	 * 用的是元素级 Fullscreen API（对 `rootRef` 这个画布节点），不是整页那套：
	 * 整页全屏会把侧栏和对话一起留下，而这里要的是"这张图占满屏幕、其余全让开"。
	 * 顺便白拿两件事：一个系统级的退出出口（Esc），以及不会踩到祖先 `transform` 的定位坑
	 * （`position: fixed` 那种做法一旦上层的某个祖先有 transform 就会错位）。
	 */
	const [canvasFull, setCanvasFull] = useState(false);
	const toggleCanvasFullscreen = useCallback(() => {
		const element = rootRef.current;
		if (element === null) return;
		if (document.fullscreenElement === element) {
			void document.exitFullscreen?.().catch(() => undefined);
			return;
		}
		void element.requestFullscreen?.({ navigationUI: "hide" }).catch(() => undefined);
	}, []);
	useEffect(() => {
		const onChange = () => {
			setCanvasFull(document.fullscreenElement === rootRef.current);
			// 进出全屏视口尺寸都变了：重排一次，否则连线端点还是按旧尺寸算的
			paint();
			setHover(null);
		};
		document.addEventListener("fullscreenchange", onChange);
		return () => document.removeEventListener("fullscreenchange", onChange);
	}, [paint]);

	/** `F` 也是全屏（和工具条那颗同一套开关）。放进输入框里不算，那是正经字母。 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "f" && event.key !== "F") return;
			if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
			const target = event.target as HTMLElement | null;
			if (target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
			// 只在画布是当前操作对象时抢：全局抢 F 会把人搞疯
			if (!ownsKeys()) return;
			event.preventDefault();
			toggleCanvasFullscreen();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [toggleCanvasFullscreen]);

	/**
	 * 第一次打开这张画布时先缩到 0.8。
	 *
	 * 1:1 打开时一张卡 240px 宽、整张图通常比视口还大，第一眼看到的就是「卡片挤成一堆」
	 * （用户 2026-11-26：「默认打开时可以缩放 0.8 吧」）。只在**这张画布第一次开**时做一次，
	 * 之后视图归用户；换会话 / 钻进子计划算新的一张。
	 */
	const openKey = `${conversationId ?? ""}|${parentId ?? ""}`;
	const openedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!active) return;
		if (openedRef.current === openKey) return;
		const viewport = viewportRef.current;
		// 右栏收起来 / 切到别的标签时视口是 0，这时候 fit 算出来全是 NaN，等它真的显示出来再算
		if (viewport === null || viewport.clientWidth === 0 || viewport.clientHeight === 0) return;
		// 等实测高度回来再算，否则按估算高度居中，量完会跳一下
		if (level.nodes.length === 0) return;
		if (!level.nodes.every((node) => heights[node.id] !== undefined)) return;
		openedRef.current = openKey;
		fit(0.8, 0.8);
	}, [active, fit, heights, level.nodes, openKey]);

	/** 按作用域（当前层或主图就地展开的子计划）取对应的节点与边列表 */
	const resolveScope = useCallback(
		(targetParentId: string | null) => {
			if (targetParentId === null || targetParentId === parentId) {
				return { nodes: level.nodes, edges: level.edges, host: level.host };
			}
			const host = doc?.nodes.find((each) => each.id === targetParentId) ?? null;
			return { nodes: host?.sub?.nodes ?? [], edges: host?.sub?.edges ?? [], host };
		},
		[doc, level.edges, level.host, level.nodes, parentId],
	);

	/** 重命名提交：标题不能为空，说明可以清空（支持主图节点与就地展开子卡） */
	const commitEditing = useCallback(() => {
		const draft = editingRef.current;
		setEditing(null);
		if (draft === null || conversationId === null) return;
		const scope = resolveScope(draft.parentId);
		const node = scope.nodes.find((each) => each.id === draft.id);
		if (node === undefined) return;
		const title = draft.title.trim();
		const detail = draft.detail.trim();
		const patch: { title?: string; detail?: string } = {};
		if (title !== "" && title !== node.title) patch.title = title;
		if (detail !== (node.detail ?? "")) patch.detail = detail;
		if (patch.title !== undefined || patch.detail !== undefined)
			canvasUpdateNode(conversationId, draft.id, patch, draft.parentId ?? undefined);
	}, [conversationId, resolveScope]);

	/** 右边菜单 / 内联编辑要用的"当前编辑值"，提交时不想因为闭包拿不到最新值 */
	const editingRef = useRef<{ id: string; parentId: string | null; title: string; detail: string } | null>(null);
	useLayoutEffect(() => {
		editingRef.current = editing;
	}, [editing]);

	/** 拉一批候选指令（打开输入框时自动拉，「换一批」也走它） */
	const loadSuggestions = useCallback(async () => {
		if (ask === null || conversationId === null) return;
		setSuggesting(true);
		try {
			const effectiveParent = ask.parentId ?? parentId;
			const list = await canvasSuggest(conversationId, ask.nodeIds, effectiveParent ?? undefined);
			setSuggestions(list);
		} finally {
			setSuggesting(false);
		}
	}, [ask, conversationId, parentId]);

	useEffect(() => {
		if (ask === null) {
			setSuggestions([]);
			return;
		}
		void loadSuggestions();
		// 只在"打开输入框"时拉一次；ask.text 变化不该反复打模型
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ask?.nodeIds.join(","), ask?.parentId ?? "", ask !== null]);

	/**
	 * 把「就这几步说两句」弹窗夹进画布可视范围内：
	 * - 初次打开 / 候选建议异步回来撑高 / 文本框被拉高 / 视口缩小时，都按真实宽高自动避让底边与右边；
	 * - 未手动拖动前若下方放不下，优先翻到点击点上方，减少挡住卡片与底部被裁的情况。
	 */
	const clampAskBox = useCallback(
		(anchorX: number, anchorY: number, allowFlip: boolean) => {
			const host = rootRef.current;
			const box = askElRef.current;
			if (host === null || box === null) return;
			const EDGE = 8;
			const frameW = host.clientWidth;
			const frameH = host.clientHeight;
			const w = box.offsetWidth || 288;
			const h = box.offsetHeight || 220;
			const maxX = Math.max(EDGE, frameW - w - EDGE);
			const maxY = Math.max(EDGE, frameH - h - EDGE);
			const clampCoord = (x: number, y: number) => ({
				x: Math.min(Math.max(EDGE, x), maxX),
				y: Math.min(Math.max(EDGE, y), maxY),
			});

			setAskPos((current) => {
				if (!askMovedRef.current || current === null) {
					const rawY =
						allowFlip && anchorY + h > frameH - EDGE && anchorY - h - 10 >= EDGE ? anchorY - h - 10 : anchorY;
					const next = clampCoord(anchorX, rawY);
					if (current !== null && current.x === next.x && current.y === next.y) return current;
					return next;
				}
				const clamped = clampCoord(current.x, current.y);
				if (current.x === clamped.x && current.y === clamped.y) return current;
				return clamped;
			});
		},
		[],
	);

	const askOpenKey = ask === null ? "" : `${ask.x}:${ask.y}:${ask.nodeIds.join(",")}:${ask.parentId ?? ""}`;
	useLayoutEffect(() => {
		if (ask === null) {
			askMovedRef.current = false;
			askDragRef.current = null;
			setAskDragging(false);
			setAskPos(null);
			return;
		}
		askMovedRef.current = false;
		clampAskBox(ask.x, ask.y, true);
		// 打开新弹窗时重置位置并按真实高度避让
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [askOpenKey, clampAskBox]);

	useLayoutEffect(() => {
		if (ask === null) return;
		clampAskBox(ask.x, ask.y, !askMovedRef.current);
		const box = askElRef.current;
		const host = rootRef.current;
		if (typeof ResizeObserver === "undefined" || (box === null && host === null)) return;
		const observer = new ResizeObserver(() => {
			if (askDragRef.current !== null) return;
			clampAskBox(ask.x, ask.y, !askMovedRef.current);
		});
		if (box !== null) observer.observe(box);
		if (host !== null) observer.observe(host);
		return () => observer.disconnect();
		// suggestions 变化或弹窗/画布尺寸变化时持续确保不被挡住
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ask !== null, ask?.x, ask?.y, suggestions.length, suggesting, clampAskBox]);

	const beginAskDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		// 点在按钮、输入框、链接等交互控件上时走原操作，不触发拖拽
		if ((event.target as HTMLElement).closest("button, textarea, input, select, a") !== null) return;
		const host = rootRef.current;
		if (host === null) return;
		const box = event.currentTarget.getBoundingClientRect();
		const frame = host.getBoundingClientRect();
		askDragRef.current = {
			pointerId: event.pointerId,
			dx: event.clientX - box.left,
			dy: event.clientY - box.top,
		};
		askMovedRef.current = true;
		setAskDragging(true);
		setAskPos({ x: box.left - frame.left, y: box.top - frame.top });
		event.currentTarget.setPointerCapture(event.pointerId);
		event.stopPropagation();
	}, []);

	const moveAskDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		const drag = askDragRef.current;
		const host = rootRef.current;
		if (drag === null || drag.pointerId !== event.pointerId || host === null) return;
		const EDGE = 8;
		const frame = host.getBoundingClientRect();
		const box = event.currentTarget.getBoundingClientRect();
		const maxX = Math.max(EDGE, frame.width - box.width - EDGE);
		const maxY = Math.max(EDGE, frame.height - box.height - EDGE);
		setAskPos({
			x: Math.min(Math.max(EDGE, event.clientX - frame.left - drag.dx), maxX),
			y: Math.min(Math.max(EDGE, event.clientY - frame.top - drag.dy), maxY),
		});
		event.stopPropagation();
	}, []);

	const endAskDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		if (askDragRef.current === null || askDragRef.current.pointerId !== event.pointerId) return;
		askDragRef.current = null;
		setAskDragging(false);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
	}, []);

	/** 把「选区 + 我的要求」拼成一条消息发给 agent（带上子计划作用域，并区分当前引擎是否有 canvas 工具） */
	const sendAsk = useCallback(() => {
		if (ask === null || conversationId === null) return;
		const effectiveParent = ask.parentId ?? parentId;
		const scope = resolveScope(effectiveParent);
		const picked = ask.nodeIds
			.map((id) => scope.nodes.find((node) => node.id === id))
			.filter((node): node is CanvasNode => node !== undefined);
		const requirement = ask.text.trim();
		if (picked.length === 0 || requirement === "") return;
		const scopeLine =
			effectiveParent === null
				? `【画布选区】针对这 ${picked.length} 个节点：`
				: `【画布子计划选区（父节点 ${effectiveParent}${scope.host?.title ? ` · ${scope.host.title}` : ""}）】针对这 ${picked.length} 个子步骤：`;
		const parentArg = effectiveParent === null ? "" : `（记得传 parent="${effectiveParent}"）`;
		const tail = hasCanvasTool
			? `只改这几个节点（用 canvas 工具的 update / status / add / remove 定位到上面的 id${parentArg}），别动其他节点；改完一句话说改了什么。`
			: "请围绕上面这几个步骤处理我的要求，完成后用一句话说明结论。";
		const lines = [
			scopeLine,
			...picked.map(
				(node) =>
					`- ${node.id}（${node.status}${node.kind ? `，${node.kind}` : ""}）：${node.title}${node.detail ? ` —— ${node.detail}` : ""}`,
			),
			"",
			`我的要求：${requirement}`,
			"",
			tail,
		];
		// 发出去就是下一段了：上一条回复的朗读别接着响（同回车发送）
		requestInterruptSpeech();
		sendMessage(lines.join("\n"));
		setAsk(null);
	}, [ask, conversationId, hasCanvasTool, parentId, resolveScope]);

	/** 手改节点状态（服务端落盘 + 推快照，这里不做乐观更新：一次往返很快） */
	const setNodeStatus = useCallback(
		(node: CanvasNode, status: CanvasNodeStatus, explicitParentId: string | null = parentId) => {
			if (conversationId === null || status === node.status) return;
			canvasSetStatus(conversationId, node.id, status, explicitParentId ?? undefined);
		},
		[conversationId, parentId],
	);

	/**
	 * 依次做的一条链。
	 *
	 * `order` 是开工时算好的节点顺序，`cursor` 是现在做到第几个，
	 * `hold` = 停下来的原因（不为 null 就是「卡住了，等你拍板」）。
	 * **链只在界面这边推进**：每一步都是真的给 agent 发回合（canvas_start_node），
	 * 等它把状态跑到 done 才轮到下一个 —— 不是“一次性把所有卡片标成已完成”。
	 * （用户 2026-12-01：「还没做就变成了已完成，这是不对的」。）
	 */
	const [chain, setChain] = useState<{
		order: string[];
		parentId: string | null;
		cursor: number;
		hold: "blocked" | "start-failed" | null;
	} | null>(null);
	/** 待确认要依次做哪一步（右键菜单点了之后先问一句，不能偷偷连发好几个回合） */
	const [confirmChain, setConfirmChain] = useState<{ id: string; parentId: string | null } | null>(null);
	/** 这一格是否已经把 start 请求发出去过：快照回来之前状态还是 todo，没它就会重发 */
	const chainFired = useRef<string | null>(null);
	/** 这一格是否已经看到过 doing：区分「刚开跑」和「跑完卡住了」 */
	const chainSeenDoing = useRef(false);

	/** 起跑守卫的定时器：**挂在 ref 上**，不跟着效果重跑被清掉（见下面 armChainGuard 的说明） */
	const chainGuard = useRef<number | null>(null);
	/** 这一格已经试过几次起跑（自动重试一次，再不行才交给人工） */
	const chainAttempt = useRef(0);

	const clearChainGuard = useCallback(() => {
		if (chainGuard.current !== null) {
			window.clearTimeout(chainGuard.current);
			chainGuard.current = null;
		}
	}, []);

	/**
	 * 起跑守卫：发过 start 之后盯着「有没有变成 doing」。
	 *
	 * 为什么必须存在：服务端拒掉一次 start（最常见是「这条会话正在跑别的回合」）只回一条
	 * 异步 reply，链这边收不到；没有守卫的话界面会一直写「正在依次做 2/10」，
	 * 看起来在干活，其实一步都没动（用户 2026-12-02：「不会接着做呢」）。
	 *
	 * 为什么必须放 ref：这个效果依赖 `level.nodes`，流式输出时快照每 60ms 推一次、
	 * 效果跟着重跑一遍，挂在本轮清理函数里的定时器**第一次重跑就被清掉了** ——
	 * 守卫等于不存在。定时器要活得比“这一轮渲染”长，所以放 ref，只在状态真的推进时清。
	 */
	const armChainGuard = useCallback(
		(token: string, currentId: string, chainParentId: string | null) => {
			if (conversationId === null) return;
			clearChainGuard();
			chainGuard.current = window.setTimeout(() => {
				chainGuard.current = null;
				if (chainFired.current !== token || chainSeenDoing.current) return;
				// 没起来就自己再试一次：很多次是上一个回合还差几毫秒才彻底收尾
				if (chainAttempt.current < 2) {
					chainAttempt.current += 1;
					canvasStartNode(conversationId, currentId, chainParentId ?? undefined);
					armChainGuard(token, currentId, chainParentId);
					return;
				}
				setChain((current) =>
					current === null || current.hold !== null || current.order[current.cursor] !== currentId
						? current
						: { ...current, hold: "start-failed" },
				);
			}, CHAIN_START_TIMEOUT_MS);
		},
		[clearChainGuard, conversationId],
	);

	/**
	 * 进度带的位置（相对画布容器的屏幕像素）。`null` = 默认吊在顶上居中。
	 *
	 * 用户 2026-12-02：「这个图你改成可移动位置」—— 顶上那块正好压住图的时候，
	 * 人得能把它拖到空地方去看卡片。拖动的是**屏幕坐标**（它在世界层外面，不跟着缩放）。
	 */
	const [chainPos, setChainPos] = useState<{ x: number; y: number } | null>(null);
	/** 拖拽起点相对进度带左上角的偏移：拖起来才不跳 */
	const chainDrag = useRef<{ dx: number; dy: number } | null>(null);

	const beginChainDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		// 点在按钮上是要按它，不是要拖
		if ((event.target as HTMLElement).closest("button") !== null) return;
		const host = rootRef.current;
		if (host === null) return;
		const box = event.currentTarget.getBoundingClientRect();
		const frame = host.getBoundingClientRect();
		chainDrag.current = { dx: event.clientX - box.left, dy: event.clientY - box.top };
		// 先把它钉到当前位置，之后的样式是绝对 left/top，不再靠 translateX(-50%) 居中
		setChainPos({ x: box.left - frame.left, y: box.top - frame.top });
		event.currentTarget.setPointerCapture(event.pointerId);
		event.stopPropagation();
	}, []);

	const moveChainDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		const drag = chainDrag.current;
		const host = rootRef.current;
		if (drag === null || host === null) return;
		const frame = host.getBoundingClientRect();
		const box = event.currentTarget.getBoundingClientRect();
		// 留住 4px 边距：拖到边上也不会有一半藏在视口外、再也抓不回来
		const maxX = Math.max(4, frame.width - box.width - 4);
		const maxY = Math.max(4, frame.height - box.height - 4);
		setChainPos({
			x: Math.min(Math.max(4, event.clientX - frame.left - drag.dx), maxX),
			y: Math.min(Math.max(4, event.clientY - frame.top - drag.dy), maxY),
		});
		event.stopPropagation();
	}, []);

	const endChainDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
		if (chainDrag.current === null) return;
		chainDrag.current = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
	}, []);

	const startChain = useCallback(() => {
		if (confirmChain === null) return;
		const scope = resolveScope(confirmChain.parentId);
		const node = scope.nodes.find((each) => each.id === confirmChain.id);
		const targetParent = confirmChain.parentId;
		setConfirmChain(null);
		if (node === undefined || conversationId === null) return;
		clearChainGuard();
		chainFired.current = null;
		chainSeenDoing.current = false;
		chainAttempt.current = 0;
		setChain({
			order: downstreamOrder(scope.nodes, scope.edges, node.id),
			parentId: targetParent,
			cursor: 0,
			hold: null,
		});
	}, [confirmChain, conversationId, clearChainGuard, resolveScope]);

	/**
	 * 链的推进器：看当前这一步的状态决定「继续跑 / 等一下 / 停下来问人」。
	 *
	 * 起跑前多一道「这条会话闲下来了吗」：状态刚变 done 的那一刻，上一个回合可能还没彻底
	 * 松开（服务端的回合表比快照晚一拍），这时候发 start 会被拒 —— 就是我们看到的
	 * 「第一步做完，第二步一直不动」。所以先等 run 变成 idle，再发。
	 */
	useEffect(() => {
		if (chain === null || conversationId === null) return;
		if (chain.hold !== null) return;
		const currentId = chain.order[chain.cursor];
		const scope = resolveScope(chain.parentId);
		const node = scope.nodes.find((each) => each.id === currentId);
		if (node === undefined) {
			// 被删了 / 换层了：整条链收摊，不猜它接下来该做什么
			clearChainGuard();
			setChain(null);
			return;
		}
		if (node.status === "done") {
			// 这一步真做完了：停一拍让完成动效演完，再开下一步
			const timer = window.setTimeout(() => {
				clearChainGuard();
				setChain((current) => {
					if (current === null || current.cursor !== chain.cursor) return current;
					const next = current.cursor + 1;
					return next >= current.order.length ? null : { ...current, cursor: next };
				});
				chainFired.current = null;
				chainSeenDoing.current = false;
				chainAttempt.current = 0;
			}, CHAIN_GAP_MS);
			return () => window.clearTimeout(timer);
		}
		if (node.status === "doing") {
			chainSeenDoing.current = true;
			clearChainGuard();
			return;
		}
		if (node.status === "blocked" && chainSeenDoing.current) {
			// 跑过又落到 blocked：停下来等人确认，不自动重试
			clearChainGuard();
			setChain((current) => (current === null || current.hold !== null ? current : { ...current, hold: "blocked" }));
			return;
		}
		// todo（或开跑前就已经是 blocked：那是上一次失败留下的，照样从它开跑）
		const token = `${chain.parentId ?? ""}:${chain.cursor}:${currentId}`;
		if (chainFired.current === token) return;
		// 这条会话还在跑别的回合：等它（run 变化会让这个效果重跑一次）
		if (runBusy) return;
		chainFired.current = token;
		chainAttempt.current = 1;
		canvasStartNode(conversationId, currentId, chain.parentId ?? undefined);
		armChainGuard(token, currentId, chain.parentId);
	}, [chain, conversationId, runBusy, armChainGuard, clearChainGuard, resolveScope]);

	const stopChain = useCallback(() => {
		clearChainGuard();
		setChain(null);
		chainFired.current = null;
		chainSeenDoing.current = false;
		chainAttempt.current = 0;
	}, [clearChainGuard]);
	/** 卡住之后「重试这一步」：清掉暂停位，让推进器再发一次 start */
	const retryChain = useCallback(() => {
		clearChainGuard();
		chainFired.current = null;
		chainSeenDoing.current = false;
		chainAttempt.current = 0;
		setChain((current) => (current === null ? null : { ...current, hold: null }));
	}, [clearChainGuard]);
	/** 卡住之后「跳过这一步」：直接看下一个（它自己停在 blocked，由人后续处理） */
	const skipChain = useCallback(() => {
		clearChainGuard();
		chainFired.current = null;
		chainSeenDoing.current = false;
		chainAttempt.current = 0;
		setChain((current) => {
			if (current === null) return null;
			const next = current.cursor + 1;
			return next >= current.order.length ? null : { ...current, cursor: next, hold: null };
		});
	}, []);
	/**
	 * 卡住之后人工判定「其实做完了」：这一步直接标完成，然后接着往下走。
	 *
	 * 为什么要先把光标推过去、而不是等快照回来看到 done 再推：
	 * 现在 `hold` 还挂着，推进器被它挡住；先清 hold 的话它看到状态还是 blocked 又会立刻停回去。
	 * 先把光标推一位，推进器下一帧看到的就是下一个节点，不会来回抖。
	 */
	const forceDoneChain = useCallback(() => {
		if (conversationId === null || chain === null) return;
		const currentId = chain.order[chain.cursor];
		if (currentId === undefined) return;
		clearChainGuard();
		canvasSetStatus(conversationId, currentId, "done", chain.parentId ?? undefined);
		chainFired.current = null;
		chainSeenDoing.current = false;
		chainAttempt.current = 0;
		const next = chain.cursor + 1;
		setChain(next >= chain.order.length ? null : { ...chain, cursor: next, hold: null });
	}, [chain, conversationId, clearChainGuard]);
	/** 换层 / 换会话就彻底收摊：清掉链与弹层，绝不在另一张图上接着开回合 */
	const prevChainScopeRef = useRef(openKey);
	useEffect(() => {
		if (prevChainScopeRef.current !== openKey) {
			prevChainScopeRef.current = openKey;
			clearChainGuard();
			chainFired.current = null;
			chainSeenDoing.current = false;
			chainAttempt.current = 0;
			setChain(null);
			setConfirmChain(null);
			setConfirmStart(null);
			setAsk(null);
			setEditing(null);
			setMenu(null);
			setArtifactsOf(null);
			setSelected([]);
			setChosenEdge(null);
			setLinkPick(null);
			setLinking(null);
			endpointDragRef.current = null;
			endpointDraftRef.current = null;
			setEndpointDraft(null);
		}
		return () => {
			if (chainGuard.current !== null) window.clearTimeout(chainGuard.current);
			chainGuard.current = null;
			chainFired.current = null;
			chainSeenDoing.current = false;
		};
	}, [openKey, clearChainGuard]);

	/**
	 * 「刚完成」的节点：给卡片加一个落定动画（见 canvas.css 的 `canvas-done-pop`）。
	 *
	 * 只在 **todo / doing / blocked → done** 这**一下**亮：一开始就是 done 的节点不能弹
	 * （每次刷新页面所有已完成的卡片都在抖一遍，那就成了噪声）。
	 * 换会话或进出子计划时先把上一张图的记录清掉，防止同名 `n1` 误弹。
	 */
	const [justDone, setJustDone] = useState<ReadonlySet<string>>(() => new Set());
	const prevTones = useRef(new Map<string, CanvasNodeStatus>());
	const prevToneScopeRef = useRef(openKey);
	const doneTimers = useRef(new Map<string, number>());
	useEffect(() => {
		if (prevToneScopeRef.current !== openKey) {
			prevToneScopeRef.current = openKey;
			prevTones.current.clear();
			for (const timer of doneTimers.current.values()) window.clearTimeout(timer);
			doneTimers.current.clear();
			setJustDone((current) => (current.size === 0 ? current : new Set()));
		}
		const flipped: string[] = [];
		const seen = new Set<string>();
		for (const node of level.nodes) {
			seen.add(node.id);
			const before = prevTones.current.get(node.id);
			prevTones.current.set(node.id, node.status);
			if (before !== undefined && before !== "done" && node.status === "done") flipped.push(node.id);
			if (parentId === null && node.sub !== undefined) {
				for (const subNode of node.sub.nodes) {
					const key = subNodeKey(node.id, subNode.id);
					seen.add(key);
					const subBefore = prevTones.current.get(key);
					prevTones.current.set(key, subNode.status);
					if (subBefore !== undefined && subBefore !== "done" && subNode.status === "done") flipped.push(key);
				}
			}
		}
		for (const id of prevTones.current.keys()) {
			if (!seen.has(id)) prevTones.current.delete(id);
		}
		if (flipped.length === 0) return;
		setJustDone((current) => {
			const next = new Set(current);
			for (const id of flipped) next.add(id);
			return next;
		});
		for (const id of flipped) {
			const running = doneTimers.current.get(id);
			if (running !== undefined) window.clearTimeout(running);
			const timer = window.setTimeout(() => {
				doneTimers.current.delete(id);
				setJustDone((current) => {
					if (!current.has(id)) return current;
					const next = new Set(current);
					next.delete(id);
					return next;
				});
			}, DONE_POP_MS);
			doneTimers.current.set(id, timer);
		}
	}, [level.nodes, openKey]);
	/**
	 * 主图节点的「子步刚推进」提示：子计划里每完成一个子步，主图上的进度胶囊轻弹并扫过一道微光，
	 * 让用户在主图视角也能立刻感知子级完成变化（全完成时还会叠加父节点的 `justDone` 落定绿光）。
	 */
	const [justSubTick, setJustSubTick] = useState<ReadonlySet<string>>(() => new Set());
	const prevSubDone = useRef(new Map<string, number>());
	const prevSubScopeRef = useRef(openKey);
	const subTimers = useRef(new Map<string, number>());
	useEffect(() => {
		if (prevSubScopeRef.current !== openKey) {
			prevSubScopeRef.current = openKey;
			prevSubDone.current.clear();
			for (const timer of subTimers.current.values()) window.clearTimeout(timer);
			subTimers.current.clear();
			setJustSubTick((current) => (current.size === 0 ? current : new Set()));
		}
		const ticked: string[] = [];
		for (const node of level.nodes) {
			const done = node.sub ? node.sub.nodes.filter((each) => each.status === "done").length : 0;
			const before = prevSubDone.current.get(node.id);
			prevSubDone.current.set(node.id, done);
			if (before !== undefined && done > before) ticked.push(node.id);
		}
		for (const id of prevSubDone.current.keys()) {
			if (!level.nodes.some((node) => node.id === id)) prevSubDone.current.delete(id);
		}
		if (ticked.length === 0) return;
		setJustSubTick((current) => {
			const next = new Set(current);
			for (const id of ticked) next.add(id);
			return next;
		});
		for (const id of ticked) {
			const running = subTimers.current.get(id);
			if (running !== undefined) window.clearTimeout(running);
			const timer = window.setTimeout(() => {
				subTimers.current.delete(id);
				setJustSubTick((current) => {
					if (!current.has(id)) return current;
					const next = new Set(current);
					next.delete(id);
					return next;
				});
			}, DONE_POP_MS);
			subTimers.current.set(id, timer);
		}
	}, [level.nodes, openKey]);
	useEffect(() => {
		return () => {
			for (const timer of subTimers.current.values()) window.clearTimeout(timer);
			subTimers.current.clear();
		};
	}, []);
	/** 当前层级完成进度：用于子计划面包屑计数与「全部完成」收官提示条 */
	const levelProgress = useMemo(() => {
		const total = level.nodes.length;
		const done = level.nodes.filter((each) => each.status === "done").length;
		return { done, total, allDone: total > 0 && done === total };
	}, [level.nodes]);
	const [subBannerDismissedFor, setSubBannerDismissedFor] = useState<string | null>(null);
	useEffect(() => {
		if (!levelProgress.allDone) setSubBannerDismissedFor(null);
	}, [levelProgress.allDone, openKey]);

	useEffect(() => {
		return () => {
			for (const timer of doneTimers.current.values()) window.clearTimeout(timer);
			doneTimers.current.clear();
		};
	}, []);

	/**
	 * 改节点类型（任务 / 里程碑 / 风险 / 参考 / 决策）。
	 *
	 * 用户 2026-12-02：「风险或是决策卡住等，如果解决了，能换正常的吗？」——
	 * 状态能改回待办/已完成，但**类型**之前是建节点时定死的，处理完的风险卡想变回普通卡
	 * 只能删了重画。类型和状态一样只是显示层的东西，补个入口。
	 */
	const setNodeKind = useCallback(
		(node: CanvasNode, kind: string, explicitParentId: string | null = parentId) => {
			if (conversationId === null || kindOf(node) === kind) return;
			canvasUpdateNode(conversationId, node.id, { kind }, explicitParentId ?? undefined);
		},
		[conversationId, parentId],
	);

	/** 删一个节点（连带它上面的线由服务端处理） */
	const deleteNode = useCallback(
		(node: CanvasNode, explicitParentId: string | null = parentId) => {
			if (conversationId === null) return;
			canvasDeleteNodes(conversationId, [node.id], explicitParentId ?? undefined);
			if (explicitParentId === parentId) {
				setSelected((current) => current.filter((id) => id !== node.id));
			}
			setHover((current) =>
				current?.id === node.id && (current.parentId ?? null) === (explicitParentId ?? null) ? null : current,
			);
		},
		[conversationId, parentId],
	);

	/** 产出清单（预览卡和「N 项产出」弹层共用一份） */
	const renderArtifacts = useCallback(
		(node: CanvasNode) => {
			const list = node.artifacts ?? [];
			if (list.length === 0) return null;
			return (
				<div className="canvas-preview-artifacts">
					<div className="canvas-preview-artifacts-head">{t("这一步的产出", "Artifacts")}</div>
					{list.map((artifact, index) => {
						const canOpen = artifact.kind === "file" && artifact.detail !== "工作区外";
						return (
							<button
								type="button"
								key={`${artifact.kind}-${index}-${artifact.label}`}
								className={`canvas-artifact is-${artifact.kind}${canOpen ? " can-open" : ""}`}
								title={artifact.detail ?? artifact.label}
								onClick={() => {
									if (canOpen) {
										onOpenFile(artifact.label);
										setArtifactsOf(null);
									}
								}}
							>
								<span className="canvas-artifact-icon">
									{artifact.kind === "file" ? "▤" : artifact.kind === "command" ? ">_" : "✎"}
								</span>
								<span className="canvas-artifact-label">{artifact.label}</span>
								{artifact.detail ? <span className="canvas-artifact-detail">{artifact.detail}</span> : null}
							</button>
						);
					})}
				</div>
			);
		},
		[t, onOpenFile],
	);

	/**
	 * 双击节点 = 让 agent 开始做这一步。
	 *
	 * 交给宿主的 `canvas_start_node`，而不是自己发一句话：宿主会把它标成「正在做」，
	 * 并记住这一轮干的是哪个节点，回合结束自动推到 done（失败则 blocked）。
	 */
	const startNode = useCallback(
		(node: CanvasNode, explicitParentId: string | null = parentId) => {
			if (conversationId === null) return;
			canvasStartNode(conversationId, node.id, explicitParentId ?? undefined);
		},
		[conversationId, parentId],
	);

	const nodes = level.nodes;
	const chosen = useMemo(() => new Set(selected), [selected]);
	/** 确认框要显示的那个节点（支持主图与就地展开子卡；被删/被重画掉时为 null，框自己收起） */
	const confirmNode =
		confirmStart === null
			? null
			: (resolveScope(confirmStart.parentId).nodes.find((node) => node.id === confirmStart.id) ?? null);

	/** 二次确认里点了「开始做」：真开跑（节点可能在这一瞬间已经被删/被重画掉，找不到就当没点） */
	const startConfirmed = useCallback(() => {
		if (confirmStart === null) return;
		const targetParent = confirmStart.parentId;
		const node = resolveScope(targetParent).nodes.find((each) => each.id === confirmStart.id);
		setConfirmStart(null);
		if (node !== undefined) startNode(node, targetParent);
	}, [confirmStart, resolveScope, startNode]);

	/**
	 * 确认框的键盘：Enter = 开始做，Esc = 取消。
	 * 挂 window 而不是挂弹窗自己：双击之后焦点还在画布上，不挂 window 的话按 Enter 没反应。
	 */
	useEffect(() => {
		if (confirmStart === null) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setConfirmStart(null);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				startConfirmed();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [confirmStart, startConfirmed]);

	/** 依次做的确认框：和单个节点一样，Enter 开跑 / Esc 收摊 */
	useEffect(() => {
		if (confirmChain === null) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setConfirmChain(null);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				startChain();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [confirmChain, startChain]);

	/** 悬停的节点（缩得很小时弹一张不缩放的预览卡，否则字永远看不清） */
	const [hover, setHover] = useState<{
		id: string;
		parentId: string | null;
		x: number;
		y: number;
		w: number;
		h: number;
	} | null>(null);
	/** 任意缩放下鼠标正指着哪张卡（主卡 id 或子卡组合键）：用来提亮关联连线、柔和淡化无关线 */
	const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
	const hoverNode =
		hover === null ? null : (resolveScope(hover.parentId).nodes.find((node) => node.id === hover.id) ?? null);
	/**
	 * 鼠标从节点移到预览卡上时，节点的 pointerleave 会先把卡清掉 —— 那就点不到「放大看」了。
	 * 所以离场不是立刻清，而是挂一个短延时；进到卡上就取消它。
	 */
	const hoverTimer = useRef<number | null>(null);
	const keepHover = useCallback(() => {
		if (hoverTimer.current !== null) {
			window.clearTimeout(hoverTimer.current);
			hoverTimer.current = null;
		}
	}, []);
	const dropHover = useCallback(() => {
		keepHover();
		setHover(null);
	}, [keepHover]);
	const scheduleDropHover = useCallback(() => {
		keepHover();
		hoverTimer.current = window.setTimeout(() => {
			hoverTimer.current = null;
			setHover(null);
		}, 160);
	}, [keepHover]);

	/** 把一个节点放大到铺满视口（预览卡 / 右键菜单上的「聚焦」按钮） */
	const zoomToBox = useCallback(
		(pos: Pos, width: number, height: number) => {
			const viewport = viewportRef.current;
			if (!viewport) return;
			const pad = 60;
			const k = clampK(
				Math.min(
					(viewport.clientWidth - pad * 2) / Math.max(1, width),
					(viewport.clientHeight - pad * 2) / Math.max(1, height),
				),
			);
			viewRef.current.k = k;
			viewRef.current.x = viewport.clientWidth / 2 - (pos.x + width / 2) * k;
			viewRef.current.y = viewport.clientHeight / 2 - (pos.y + height / 2) * k;
			paint();
			setHover(null);
		},
		[paint],
	);

	const zoomToNode = useCallback(
		(node: CanvasNode, explicitParentId: string | null = parentId) => {
			if (explicitParentId !== null && explicitParentId !== parentId) {
				const item = inlineSubByKey.get(subNodeKey(explicitParentId, node.id));
				if (item) {
					const height = nodeElsRef.current.get(item.key)?.offsetHeight ?? item.height;
					zoomToBox(item.pos, SUB_NODE_WIDTH, height);
					return;
				}
				const host = level.nodes.find((each) => each.id === explicitParentId);
				if (host) {
					const hostPos = posOf(host);
					const hostH = nodeElsRef.current.get(host.id)?.offsetHeight ?? heights[host.id] ?? 84;
					zoomToBox(hostPos, mainNodeWidth, hostH);
				}
				return;
			}
			const pos = posOf(node);
			const height = nodeElsRef.current.get(node.id)?.offsetHeight ?? heights[node.id] ?? 84;
			zoomToBox(pos, mainNodeWidth, height);
		},
		[heights, inlineSubByKey, mainNodeWidth, parentId, posOf, zoomToBox],
	);

	/** 预览卡的位置：优先放节点右侧，右侧放不下就翻到左侧；纵向夹在视口内 */
	const previewLayout = useMemo(() => {
		if (hover === null) return null;
		const width = 300;
		const viewportWidth = viewportRef.current?.clientWidth ?? 600;
		const viewportHeight = viewportRef.current?.clientHeight ?? 600;
		const left =
			hover.x + hover.w + 12 + width > viewportWidth ? Math.max(8, hover.x - width - 12) : hover.x + hover.w + 12;
		const top = Math.max(8, Math.min(hover.y, viewportHeight - 170));
		return { left, top, width };
	}, [hover]);

	/** 连线：分区板/清单视图隐藏跨栏杂线；纵向流程图/架构层走上下端口；其余横向视图走左右端口 */
	const edges = useMemo(() => {
		if (doc === null || level.edges.length === 0) return [];
		if (isBoardLayout) return [];
		const posById = new Map(level.nodes.map((node) => [node.id, posOf(node)]));
		const heightById = new Map(level.nodes.map((node) => [node.id, far ? FAR_NODE_HEIGHT : (heights[node.id] ?? 84)]));
		const statusById = new Map(level.nodes.map((node) => [node.id, node.status]));
		const boxes = [
			...level.nodes.map((node) => {
				const pos = posById.get(node.id) ?? { x: node.x, y: node.y };
				const h = heightById.get(node.id) ?? 84;
				return { id: node.id, left: pos.x, right: pos.x + mainNodeWidth, top: pos.y, bottom: pos.y + h };
			}),
			...inlineSubGroups.map((group) => ({
				id: `sub-group:${group.host.id}`,
				left: group.box.x,
				right: group.box.x + group.box.w,
				top: group.box.y,
				bottom: group.box.y + group.box.h,
			})),
		];
		return level.edges
			.map((edge) => {
				if (!posById.has(edge.from) || !posById.has(edge.to)) return null;
				const fromStatus = statusById.get(edge.from) ?? "todo";
				const toStatus = statusById.get(edge.to) ?? "todo";
				const tone =
					toStatus === "done"
						? "done"
						: toStatus === "blocked"
							? "blocked"
							: toStatus === "doing" && fromStatus === "done"
								? "active"
								: "idle";
				const draft =
					curveDraft !== null && curveDraft.from === edge.from && curveDraft.to === edge.to ? curveDraft : null;
				const endDraft =
					endpointDraft !== null && endpointDraft.origFrom === edge.from && endpointDraft.origTo === edge.to
						? endpointDraft
						: null;
				const liveFromId = endDraft?.end === "from" ? endDraft.nodeId : edge.from;
				const liveToId = endDraft?.end === "to" ? endDraft.nodeId : edge.to;
				const liveFrom = posById.get(liveFromId);
				const liveTo = posById.get(liveToId);
				if (!liveFrom || !liveTo) return null;
				const liveFromHeight = heightById.get(liveFromId) ?? 84;
				const liveToHeight = heightById.get(liveToId) ?? 84;

				// 自由「卡片」视图保留手拉弧度与四边锚点；其它派生视图若用户手动设过四边锚点同样尊重
				const useSavedCurve = style === "card";
				const curve = draft !== null ? { dx: draft.dx, dy: draft.dy } : useSavedCurve ? edge.curve : undefined;
				const manualFromSide =
					endDraft !== null ? (endDraft.end === "from" ? endDraft.side : endDraft.otherSide) : edge.fromSide;
				const manualToSide =
					endDraft !== null ? (endDraft.end === "to" ? endDraft.side : endDraft.otherSide) : edge.toSide;
				const manualFromOffset =
					endDraft !== null ? (endDraft.end === "from" ? endDraft.offset : endDraft.otherOffset) : edge.fromOffset;
				const manualToOffset =
					endDraft !== null ? (endDraft.end === "to" ? endDraft.offset : endDraft.otherOffset) : edge.toOffset;

				const geom = computeEdgeGeometry({
					fromId: liveFromId,
					toId: liveToId,
					fromRect: {
						left: liveFrom.x,
						top: liveFrom.y,
						right: liveFrom.x + mainNodeWidth,
						bottom: liveFrom.y + liveFromHeight,
					},
					toRect: {
						left: liveTo.x,
						top: liveTo.y,
						right: liveTo.x + mainNodeWidth,
						bottom: liveTo.y + liveToHeight,
					},
					fromSide: manualFromSide,
					toSide: manualToSide,
					fromOffset: manualFromOffset,
					toOffset: manualToOffset,
					fromShapeKind: useShapeShell ? nodeKindById.get(liveFromId) : undefined,
					toShapeKind: useShapeShell ? nodeKindById.get(liveToId) : undefined,
					curve,
					preferVertical: style === "flowchart" || style === "arch",
					arrowGap: ARROW_GAP,
					boxes,
					nodeWidth: mainNodeWidth,
				});
				const hasManual =
					edge.fromSide !== undefined ||
					edge.toSide !== undefined ||
					edge.fromOffset !== undefined ||
					edge.toOffset !== undefined ||
					edge.curve !== undefined;
				return {
					key: `${edge.from}->${edge.to}`,
					from: edge.from,
					to: edge.to,
					d: geom.d,
					label: edge.label,
					tone,
					mid: geom.mid,
					kill: geom.kill,
					ends: geom.ends,
					joint: geom.joint,
					fromSide: geom.fromSide,
					toSide: geom.toSide,
					fromOffset: geom.fromOffset,
					toOffset: geom.toOffset,
					hasManual,
				};
			})
			.filter(
				(
					edge,
				): edge is {
					key: string;
					from: string;
					to: string;
					d: string;
					label: string | undefined;
					tone: string;
					mid: Pos;
					kill: Pos;
					ends: { sx: number; sy: number; ex: number; ey: number };
					joint: { x: number; y: number; side: CanvasEdgeSide };
					fromSide: CanvasEdgeSide;
					toSide: CanvasEdgeSide;
					fromOffset: number;
					toOffset: number;
					manualFromSide: CanvasEdgeSide | undefined;
					manualToSide: CanvasEdgeSide | undefined;
					hasManual: boolean;
				} => edge !== null,
			);
	}, [
		curveDraft,
		doc,
		endpointDraft,
		far,
		heights,
		inlineSubGroups,
		level,
		mainNodeWidth,
		nodeKindById,
		posOf,
		style,
		useShapeShell,
	]);

	/** 当前聚焦节点（鼠标悬停优先，其次单选中的节点）：用于连线关联高亮与无关线淡化 */
	const focusNodeId = hoveredNodeId ?? (selected.length === 1 ? (selected[0] ?? null) : null);

	/**
	 * 连线层的视口范围（世界坐标）。
	 *
	 * 为什么不再用一个 1×1 的 svg：**SVG 只在自己的视口范围内接指针事件**，
	 * 而线全画在视口外面 —— 于是鼠标永远碰不到线，「悬停出现 ✕」一次也没生效过
	 * （用户 2026-11-26：「无法删除连线」）。现在按内容包围盒给视口，再把内容整体平移进去，
	 * 线既能看见、也能点中；四周留 400 的世界空余，手画到视口外也不会被裁。
	 */
	const edgeFrame = useMemo(() => {
		const pad = 400;
		let minX = 0;
		let minY = 0;
		let maxX = mainNodeWidth;
		let maxY = 200;
		for (const node of level.nodes) {
			const pos = posOf(node);
			const height = heights[node.id] ?? 84;
			minX = Math.min(minX, pos.x);
			minY = Math.min(minY, pos.y);
			maxX = Math.max(maxX, pos.x + mainNodeWidth);
			maxY = Math.max(maxY, pos.y + height);
		}
		for (const band of finalLaneBands) {
			minX = Math.min(minX, band.x);
			minY = Math.min(minY, band.y);
			maxX = Math.max(maxX, band.x + band.w);
			maxY = Math.max(maxY, band.y + band.h);
		}
		for (const group of inlineSubGroups) {
			minX = Math.min(minX, group.box.x);
			minY = Math.min(minY, group.box.y);
			maxX = Math.max(maxX, group.box.x + group.box.w);
			maxY = Math.max(maxY, group.box.y + group.box.h);
		}
		return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
	}, [finalLaneBands, heights, inlineSubGroups, level.nodes, mainNodeWidth, posOf]);

	/* 空状态：还没有画布 */
	if (doc === null || nodes.length === 0) {
		return (
			<div
				className="canvas-view canvas-empty"
				ref={rootRef}
				onPointerEnter={() => {
					hoverRef.current = true;
				}}
				onPointerLeave={() => {
					hoverRef.current = false;
				}}
			>
				<div className="canvas-empty-card">
					<div className="canvas-empty-title">{t("画布还空着", "The canvas is empty")}</div>
					<div className="canvas-empty-body">
						{hasCanvasTool
							? t(
									"在左边对话里说一句你要做什么，比如「我要做一个签到活动，帮我把要做的事画出来」，agent 会把它拆成一张图放到这里。",
									"Tell the agent what you want to build (e.g. “I'm shipping a check-in campaign — map out what needs to happen”), and it will lay the work out here.",
								)
							: t(
									"当前引擎没有内置 canvas 绘图工具；可切到 Pi / Antigravity / Claude Code / Opencode 等支持画布的引擎让它直接画出来，画好后任意引擎都能双击步骤执行。",
									"The current engine does not include the built-in canvas planning tool. Switch to Pi, Antigravity, Claude Code, or Opencode to generate a plan, then run its steps with any engine.",
								)}
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className={`canvas-view style-${style}`} ref={rootRef}>
			<div
				className="canvas-viewport"
				ref={viewportRef}
				onPointerDown={onViewportPointerDown}
				onContextMenu={(event) => {
					// 点在节点上的已经 stopPropagation 了，能冒到这儿的就是空白区
					event.preventDefault();
					setMenu(openMenuAt(event));
				}}
				onPointerMove={onViewportPointerMove}
				onPointerUp={endPointer}
				onPointerCancel={endPointer}
				onPointerEnter={() => {
					hoverRef.current = true;
				}}
				onPointerLeave={() => {
					hoverRef.current = false;
					viewportRef.current?.classList.remove("can-pan");
				}}
			>
				<div className="canvas-world" ref={worldRef}>
					{/* 视图分区带：看板四列、时间线阶段轴、核对清单纸、并行泳道 */}
					{finalLaneBands.map((band) => (
						<div
							className={`canvas-lane is-${band.variant}${band.tone ? ` tone-${band.tone}` : ""}`}
							key={band.key}
							style={{ left: band.x, top: band.y, width: band.w, height: band.h }}
						>
							{band.variant === "kanban" || band.variant === "matrix" || band.variant === "grouped" ? (
								<div className="canvas-kanban-head">
									<span className={`canvas-kanban-dot is-${band.tone ?? "todo"}`} />
									<span className="canvas-kanban-title">{band.label}</span>
									<span className="canvas-kanban-count">{band.count ?? 0}</span>
								</div>
							) : band.variant === "timeline" || band.variant === "gantt" ? (
								<div className="canvas-timeline-head">
									<span className="canvas-timeline-step">{String(band.stepNum ?? 1).padStart(2, "0")}</span>
									<span className="canvas-timeline-title">{band.label}</span>
									{band.total !== undefined ? (
										<span className="canvas-timeline-count">
											{band.count ?? 0}/{band.total}
										</span>
									) : null}
								</div>
							) : band.variant === "arch" ? (
								<div className="canvas-arch-head">
									<span className="canvas-arch-badge">L{band.stepNum ?? 1}</span>
									<span className="canvas-arch-title">{band.label}</span>
									{band.total !== undefined ? (
										<span className="canvas-arch-count">
											{band.count ?? 0}/{band.total}
										</span>
									) : null}
								</div>
							) : band.variant === "radial" ? (
								<span className="canvas-radial-label">{band.label}</span>
							) : band.variant === "checklist" ? (
								<div className="canvas-checklist-head">
									<span className="canvas-checklist-title">{band.label}</span>
									{band.total !== undefined && band.total > 0 ? (
										<>
											<span className="canvas-checklist-bar" aria-hidden="true">
												<span style={{ width: `${Math.round(((band.count ?? 0) / band.total) * 100)}%` }} />
											</span>
											<span className="canvas-checklist-count">
												{band.count ?? 0}/{band.total}
											</span>
										</>
									) : null}
								</div>
							) : (
								<span className="canvas-lane-label">{band.label}</span>
							)}
						</div>
					))}
					{/* 就地展开的子步骤分组底框：按住标题栏或空白处可整组自由拖动，带「归位 / 单开 / 收起」 */}
					{inlineSubGroups.map((group) => {
						const isDraggingGroup = liveSubDrag?.kind === "group" && liveSubDrag.targetKey === group.host.id;
						return (
							<div
								key={`sub-group-${group.host.id}`}
								className={`canvas-sub-group${group.allDone ? " is-complete" : ""}${isDraggingGroup ? " is-dragging" : ""}`}
								style={{
									left: group.box.x,
									top: group.box.y,
									width: group.box.w,
									height: group.box.h,
								}}
								title={t("按住可拖动整组子步骤到任意位置", "Drag to move this sub-steps group anywhere")}
								onPointerDown={(event) => beginSubDrag(event, "group", group.host.id)}
								onPointerMove={moveSubDrag}
								onPointerUp={endSubDrag}
								onPointerCancel={endSubDrag}
							>
								<div className="canvas-sub-group-head">
									<span className="canvas-sub-group-grip" aria-hidden="true">
										⋮⋮
									</span>
									<span className="canvas-sub-group-badge">{t("子步", "SUB")}</span>
									<span className="canvas-sub-group-title" title={group.host.title}>
										{group.host.title}
									</span>
									<span className={`canvas-sub-group-count${group.allDone ? " is-complete" : ""}`}>
										{group.allDone ? "✓ " : ""}
										{group.done}/{group.total}
									</span>
									{group.hasCustomOffset ? (
										<button
											type="button"
											className="canvas-sub-group-btn"
											title={t("还原到默认展开位置", "Reset position")}
											onPointerDown={(event) => event.stopPropagation()}
											onClick={() => resetSubGroupOffset(group.host.id)}
										>
											{t("归位", "Reset")}
										</button>
									) : null}
									<button
										type="button"
										className="canvas-sub-group-btn"
										title={t("单独打开子图", "Open standalone sub-plan")}
										onPointerDown={(event) => event.stopPropagation()}
										onClick={() => setPath([group.host.id])}
									>
										{t("单开", "Focus")}
									</button>
									<button
										type="button"
										className="canvas-sub-group-btn is-collapse"
										title={t("收起这组子步骤", "Collapse sub-steps")}
										onPointerDown={(event) => event.stopPropagation()}
										onClick={() => toggleSubExpand(group.host.id)}
									>
										{t("收起", "Hide")}
									</button>
								</div>
							</div>
						);
					})}
					{/* 主图连线层（z-index: 1）：放在子步骤底框（z-index: 2）下方，连往别处的背景线会被展开的子步骤自然盖住 */}
					{edges.length > 0 || linking !== null ? (
						<svg
							className="canvas-edges"
							style={{
								left: edgeFrame.x,
								top: edgeFrame.y,
								width: edgeFrame.width,
								height: edgeFrame.height,
							}}
						>
							{/* 内容整体平移进视口：世界里坐标有正有负，而 svg 自己的坐标原点在左上角 */}
							<g transform={`translate(${-edgeFrame.x} ${-edgeFrame.y})`}>
								{/*
								 * 方向箭头：只要一个瘦瘦的 V，跟着线自己的颜色走。
								 * 没有它的时候，弯线从卡片右侧出发绕到下一张，看着像"接反了"
								 * （用户 2026-11-26：「带上一个小箭头我看看方向，不要太明显」）。
								 */}
								<defs>
									{(["idle", "active", "done", "blocked"] as const).map((tone) => (
										<marker
											key={tone}
											id={`canvas-arrow-${tone}`}
											className={`canvas-arrow is-${tone}`}
											viewBox="0 0 8 8"
											refX="6.6"
											refY="4"
											markerWidth="6"
											markerHeight="6"
											orient="auto"
										>
											<path d="M 2 1.6 L 6.6 4 L 2 6.4" />
										</marker>
									))}
								</defs>
								{edges.map((edge) => {
									const isChosen = chosenEdge?.from === edge.from && chosenEdge?.to === edge.to;
									const isHover = hoverEdge === edge.key;
									const hasFocus = focusNodeId !== null || chosenEdge !== null || hoverEdge !== null;
									const isRelated =
										isChosen ||
										isHover ||
										(focusNodeId !== null && (edge.from === focusNodeId || edge.to === focusNodeId));
									const isDim = hasFocus && !isRelated;
									const markerTone = isChosen || (edge.tone === "idle" && isRelated) ? "active" : edge.tone;
									const showFlowPulse = !far && !isDim && (edge.tone === "active" || isRelated || isChosen);
									return (
										<g key={edge.key} className="canvas-edge-group">
											<path
												className={`is-${edge.tone}${isChosen ? " is-chosen" : ""}${isRelated ? " is-related" : ""}${isDim ? " is-dim" : ""}`}
												d={edge.d}
												markerEnd={`url(#canvas-arrow-${markerTone})`}
											/>
											{showFlowPulse ? (
												<>
													<path
														className={`canvas-edge-pulse-glow is-${edge.tone}${isChosen ? " is-chosen" : ""}`}
														d={edge.d}
														pathLength={100}
													/>
													<path
														className={`canvas-edge-pulse-core is-${edge.tone}${isChosen ? " is-chosen" : ""}`}
														d={edge.d}
														pathLength={100}
													/>
												</>
											) : null}
										</g>
									);
								})}
								{/*
								 * 线上的可点热区：透明、加宽到 14px。
								 * 只为了让鼠标「碰到线」：预览里的线只有 1.4px，直接去悬停它是在碰运气。
								 */}
								{edges.map((edge) => (
									<path
										key={`hit-${edge.key}`}
										className="canvas-edge-hit"
										d={edge.d}
										onPointerEnter={() => keepEdge(edge.key)}
										onPointerLeave={() => dropEdge(edge.key)}
										/* 不让视口把这一下当成平移：指针被视口捕获后 click 会落到视口上，线就永远选不中 */
										onPointerDown={(event) => event.stopPropagation()}
										/* 点一下 = 选中这条线（选中之后 ✕ / Delete / 右键都能删），同时清掉卡片选区 */
										onClick={(event) => {
											event.stopPropagation();
											setSelected([]);
											setChosenEdge({ from: edge.from, to: edge.to });
										}}
										/* 右键直接删：和思维导图里一样，线没有别的可改的东西 */
										onContextMenu={(event) => {
											event.preventDefault();
											event.stopPropagation();
											unlink(edge.from, edge.to);
										}}
									/>
								))}
								{/* 正在手画的那一条：四边法线虚线跟着指针跑，悬停目标卡时实时磁吸预览 */}
								{linking !== null
									? (() => {
											const fromRect = rectOfNode(linking.from);
											if (fromRect === null) return null;
											const targetRect = linking.target ? rectOfNode(linking.target) : null;
											const targetSnap =
												targetRect && linking.targetSide
													? {
															side: linking.targetSide,
															point: anchorPoint(
																targetRect,
																linking.targetSide,
																linking.targetOffset ?? 0.5,
																0,
																useShapeShell && linking.target ? nodeKindById.get(linking.target) : undefined,
															),
														}
													: null;
											const d = computeTempLinkPath({
												fromRect,
												fromSide: linking.fromSide,
												fromShapeKind: useShapeShell ? nodeKindById.get(linking.from) : undefined,
												cursor: { x: linking.x, y: linking.y },
												targetSnap,
											});
											return (
												<>
													<path className="canvas-edge-temp" d={d} />
													{targetRect && linking.targetSide ? (() => {
														const seg = edgeSegmentOfRect(targetRect, linking.targetSide);
														return (
															<line
																className="canvas-edge-snap-bar"
																x1={seg.x1}
																y1={seg.y1}
																x2={seg.x2}
																y2={seg.y2}
															/>
														);
													})() : null}
												</>
											);
										})()
									: null}
								{/* 拖动选中连线的起点/箭头时：高亮当前磁吸的卡片边与中点刻度 */}
								{endpointDraft !== null
									? (() => {
											const rect = rectOfNode(endpointDraft.nodeId);
											if (rect === null) return null;
											const seg = edgeSegmentOfRect(rect, endpointDraft.side);
											const midPt = anchorPoint(rect, endpointDraft.side, 0.5, 0);
											return (
												<>
													<line
														className="canvas-edge-snap-bar"
														x1={seg.x1}
														y1={seg.y1}
														x2={seg.x2}
														y2={seg.y2}
													/>
													<circle
														className={`canvas-edge-snap-mid${endpointDraft.snappedToMid ? " is-hit" : ""}`}
														cx={midPt.x}
														cy={midPt.y}
														r={endpointDraft.snappedToMid ? 4.2 : 2.6}
													/>
												</>
											);
										})()
									: null}
							</g>
						</svg>
					) : null}
					{/* 子步骤专属连线层（z-index: 3）：靛紫虚线引出线（○╌╌●）+ 子步骤内部细短虚线，与主流程实线鲜明区分 */}
					{allSubTethers.length > 0 || allBranchEdges.length > 0 ? (
						<svg
							className="canvas-edges is-sub-edges"
							style={{
								left: edgeFrame.x,
								top: edgeFrame.y,
								width: edgeFrame.width,
								height: edgeFrame.height,
							}}
						>
							<g transform={`translate(${-edgeFrame.x} ${-edgeFrame.y})`}>
								<defs>
									{(["idle", "active", "done", "blocked"] as const).map((tone) => (
										<marker
											key={tone}
											id={`canvas-sub-arrow-${tone}`}
											className={`canvas-sub-arrow is-${tone}`}
											viewBox="0 0 8 8"
											refX="6.4"
											refY="4"
											markerWidth="5.4"
											markerHeight="5.4"
											orient="auto"
										>
											<path d="M 2.2 1.8 L 6.4 4 L 2.2 6.2" />
										</marker>
									))}
								</defs>
								{allSubTethers.map((tether) => {
									const hasFocus = focusNodeId !== null || chosenEdge !== null || hoverEdge !== null;
									const isRelated =
										focusNodeId !== null &&
										(focusNodeId === tether.hostId || focusNodeId.startsWith(`${tether.hostId}::`));
									const isDim = hasFocus && !isRelated;
									return (
										<g
											key={tether.key}
											className={`canvas-sub-tether-wrap${isRelated ? " is-related" : ""}${isDim ? " is-dim" : ""}`}
										>
											<path className={`canvas-sub-tether is-${tether.tone}`} d={tether.d} />
											<circle
												className={`canvas-sub-tether-ring is-${tether.tone}`}
												cx={tether.start.x}
												cy={tether.start.y}
												r={3.2}
											/>
											<circle
												className={`canvas-sub-tether-dot is-${tether.tone}`}
												cx={tether.end.x}
												cy={tether.end.y}
												r={2.8}
											/>
										</g>
									);
								})}
								{allBranchEdges.map((edge) => {
									const hasFocus = focusNodeId !== null || chosenEdge !== null || hoverEdge !== null;
									const isRelated =
										focusNodeId !== null &&
										(edge.fromKey === focusNodeId || edge.toKey === focusNodeId || edge.hostId === focusNodeId);
									const isDim = hasFocus && !isRelated;
									const markerTone = edge.tone === "idle" && isRelated ? "active" : edge.tone;
									return (
										<path
											key={edge.key}
											className={`canvas-sub-branch is-${edge.tone}${isRelated ? " is-related" : ""}${isDim ? " is-dim" : ""}`}
											d={edge.d}
											markerEnd={`url(#canvas-sub-arrow-${markerTone})`}
										/>
									);
								})}
							</g>
						</svg>
					) : null}
					{nodes.map((node, index) => {
						const pos = posOf(node);
						const state = statusOf(node);
						const nodeKind = kindOf(node);
						const isSelected = chosen.has(node.id);
						const isEditingThis = editing !== null && editing.id === node.id && editing.parentId === parentId;
						const nodeHeight = far ? FAR_NODE_HEIGHT : (heights[node.id] ?? estimateNodeHeight(node));
						/** 这一轮正在干的就是它：把「跑到哪了」直接写在节点上 */
						const isLive = runningNodeId === node.id && run !== undefined && run.status !== "idle";
						const liveText = isLive ? describeRun(run, t) : null;
						return (
							<div
								className={`canvas-node${useShapeShell ? " has-shell" : ""} is-${state.tone} kind-${nodeKind}${rootNodeIds.has(node.id) ? " is-mind-root" : ""}${isSelected ? " is-selected" : ""}${isEditingThis ? " is-editing" : ""}${isLive ? " is-live" : ""}${justDone.has(node.id) ? " is-just-done" : ""}${linking?.from === node.id ? " is-link-source" : ""}${linking?.target === node.id ? " is-link-target" : ""}`}
								key={node.id}
								data-node-id={node.id}
								ref={(element) => {
									if (element) nodeElsRef.current.set(node.id, element);
									else nodeElsRef.current.delete(node.id);
								}}
								style={
									{
										left: pos.x,
										top: pos.y,
										"--node-enter-delay": `${Math.min(index, 10) * 34}ms`,
									} as CSSProperties
								}
								onPointerDown={(event) => onNodePointerDown(event, node.id)}
								onContextMenu={(event) => {
									event.preventDefault();
									event.stopPropagation();
									setMenu(openMenuAt(event, node.id));
								}}
								onPointerEnter={() => {
									setHoveredNodeId(node.id);
									// 只在小尺度（已切缩略）时弹预览：放大到看得清的时候弹反而是干扰
									if (viewRef.current.k >= FAR_K) {
										setHover(null);
										return;
									}
									const view = viewRef.current;
									const height = nodeElsRef.current.get(node.id)?.offsetHeight ?? 84;
									setHover({
										id: node.id,
										parentId,
										x: pos.x * view.k + view.x,
										y: pos.y * view.k + view.y,
										w: mainNodeWidth * view.k,
										h: height * view.k,
									});
								}}
								onPointerLeave={() => {
									setHoveredNodeId((current) => (current === node.id ? null : current));
									scheduleDropHover();
								}}
								onDoubleClick={() => {
									// 主图节点有子计划 → 像思维导图一样就地展开/收起；否则问一句再开跑
									if (parentId === null && node.sub !== undefined && node.sub.nodes.length > 0) {
										toggleSubExpand(node.id);
									} else if (node.sub !== undefined && node.sub.nodes.length > 0) {
										setPath([node.id]);
									} else {
										setConfirmStart({ id: node.id, parentId });
									}
								}}
								title={
									parentId === null && node.sub !== undefined && node.sub.nodes.length > 0
										? t("双击在当前画布展开/收起子步骤", "Double-click to expand or collapse sub-steps inline")
										: t(
												"双击让 agent 开始做这一步（会先确认）",
												"Double-click to have the agent start this step (asks first)",
											)
								}
							>
								{/* 异形矢量外壳层（定位在底层，pointer-events: none，不遮挡内容也不裁掉外置连线圆点） */}
								{useShapeShell ? (
									<CanvasNodeShell
										kind={nodeKind}
										width={mainNodeWidth}
										height={nodeHeight}
										isDoing={state.tone === "doing"}
										isLive={isLive}
										isSelected={isSelected}
										isJustDone={justDone.has(node.id)}
										isLinkTarget={linking?.target === node.id}
									/>
								) : null}
								{/* 缩略时的顺序号：标题也一起留在卡上（见 canvas.css 的 is-far 那一段），编号负责对顺序 */}
								<span className="canvas-node-index">{index + 1}</span>
								{/*
								 * 四边锚点圆点（上 / 右 / 下 / 左）：平时隐藏，悬停卡片或连线时浮现；
								 * 从哪条边拖出去，线就沿该边外法线干净出射。
								 */}
								{canDrag && !isBoardLayout ? (
									<>
										{(
											[
												{ side: "top", zh: "从上边连出一条线", en: "Link from the top edge" },
												{ side: "right", zh: "从右边连出一条线", en: "Link from the right edge" },
												{ side: "bottom", zh: "从下边连出一条线", en: "Link from the bottom edge" },
												{ side: "left", zh: "从左边连出一条线", en: "Link from the left edge" },
											] as const
										).map((port) => (
											<span
												key={port.side}
												className={`canvas-node-port is-${port.side}`}
												role="button"
												tabIndex={-1}
												title={t(port.zh, port.en)}
												onPointerDown={(event) => beginLink(event, node.id, port.side)}
												onPointerMove={moveLink}
												onPointerUp={endLink}
												onPointerCancel={() => setLinking(null)}
												onDoubleClick={(event) => event.stopPropagation()}
												aria-label={t(port.zh, port.en)}
											/>
										))}
									</>
								) : null}
								{editing !== null && editing.id === node.id && editing.parentId === parentId ? (
									/* 重命名：标题一行输入 + 说明多行输入，Enter 保存 / Esc 取消 */
									<div className="canvas-node-edit">
										<input
											className="canvas-node-edit-title"
											value={editing.title}
											autoFocus
											onChange={(event) => setEditing({ ...editing, title: event.target.value })}
											onKeyDown={(event) => {
												if (event.key === "Enter") {
													event.preventDefault();
													commitEditing();
												}
												if (event.key === "Escape") setEditing(null);
											}}
										/>
										<textarea
											className="canvas-node-edit-detail"
											value={editing.detail}
											rows={2}
											placeholder={t("说明（可留空）", "Detail (optional)")}
											onChange={(event) => setEditing({ ...editing, detail: event.target.value })}
											onKeyDown={(event) => {
												if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
													event.preventDefault();
													commitEditing();
												}
												if (event.key === "Escape") setEditing(null);
											}}
										/>
										<div className="canvas-node-edit-actions">
											<button type="button" onClick={commitEditing}>
												{t("保存", "Save")}
											</button>
											<button type="button" onClick={() => setEditing(null)}>
												{t("取消", "Cancel")}
											</button>
										</div>
									</div>
								) : (
									<>
										<div className="canvas-node-head">
											{style === "checklist" ? (
												<button
													type="button"
													className={`canvas-check-box is-${state.tone}`}
													title={
														node.status === "done" ? t("标回待办", "Mark as to do") : t("打勾完成", "Mark as done")
													}
													aria-label={t("切换完成状态", "Toggle done")}
													onPointerDown={(event) => event.stopPropagation()}
													onDoubleClick={(event) => event.stopPropagation()}
													onClick={() => setNodeStatus(node, node.status === "done" ? "todo" : "done")}
												>
													{node.status === "done" ? "✓" : node.status === "blocked" ? "!" : ""}
												</button>
											) : null}
											{/* 普通待办（task）连类型图标也不渲染，图标只给「非默认类型」当提醒。 */}
											{KIND_META[kindOf(node)].icon === "" ? null : (
												<span
													className={`canvas-node-kind kind-${kindOf(node)}`}
													title={t(KIND_META[kindOf(node)].zh, KIND_META[kindOf(node)].en)}
												>
													{KIND_META[kindOf(node)].icon}
												</span>
											)}
											<span className="canvas-node-title">{node.title}</span>
										</div>
										{node.detail ? <div className="canvas-node-detail">{renderDetailLines(node.detail)}</div> : null}
										{/* 清单 / 看板视图下：点开子步直接在卡片内展开缩进子任务列表，不往外弹框撑裂行距 */}
										{embedSubsInCard &&
										parentId === null &&
										expandedSubs.has(node.id) &&
										node.sub !== undefined &&
										node.sub.nodes.length > 0 ? (
											<div className="canvas-embed-subs">
												{node.sub.nodes.map((subNode) => {
													const subState = statusOf(subNode);
													const subKey = subNodeKey(node.id, subNode.id);
													const subLive =
														runningParentId === node.id &&
														rawRunningNodeId === subNode.id &&
														run !== undefined &&
														run.status !== "idle";
													return (
														<div
															key={subKey}
															className={`canvas-embed-sub is-${subState.tone}${subLive ? " is-live" : ""}${justDone.has(subKey) ? " is-just-done" : ""}`}
															onPointerDown={(event) => event.stopPropagation()}
															onDoubleClick={(event) => {
																event.stopPropagation();
																setConfirmStart({ id: subNode.id, parentId: node.id });
															}}
															onContextMenu={(event) => {
																event.preventDefault();
																event.stopPropagation();
																setMenu(openMenuAt(event, subNode.id, node.id));
															}}
															title={t(
																"点击左侧打勾 · 双击开始做 · 右键更多操作",
																"Click box to toggle · double-click to start · right-click for menu",
															)}
														>
															<button
																type="button"
																className={`canvas-check-box is-mini is-${subState.tone}`}
																onPointerDown={(event) => event.stopPropagation()}
																onDoubleClick={(event) => event.stopPropagation()}
																onClick={() =>
																	setNodeStatus(subNode, subNode.status === "done" ? "todo" : "done", node.id)
																}
																aria-label={t("切换子步骤完成状态", "Toggle sub-step done")}
															>
																{subNode.status === "done" ? "✓" : subNode.status === "blocked" ? "!" : ""}
															</button>
															<div className="canvas-embed-sub-body">
																<div className="canvas-embed-sub-title">
																	{KIND_META[kindOf(subNode)].icon ? (
																		<span className={`canvas-node-kind is-mini kind-${kindOf(subNode)}`}>
																			{KIND_META[kindOf(subNode)].icon}
																		</span>
																	) : null}
																	<span>{subNode.title}</span>
																</div>
																{subNode.detail ? (
																	<div className="canvas-embed-sub-detail">{renderDetailLines(subNode.detail)}</div>
																) : null}
															</div>
														</div>
													);
												})}
											</div>
										) : null}
									</>
								)}
								{isLive && liveText !== null ? (
									<div className="canvas-node-live">
										<span className="canvas-live-dot" />
										<span className="canvas-live-text">{liveText}</span>
									</div>
								) : null}
								<div className={`canvas-node-state is-${state.tone}`}>
									<span className={`canvas-state-pill is-${state.tone}`}>
										{state.tone === "done" ? (
											<span className="canvas-state-check" aria-hidden="true">
												✓
											</span>
										) : (
											<span className={`canvas-state-dot is-${state.tone}`} aria-hidden="true" />
										)}
										<span>{t(state.zh, state.en)}</span>
									</span>
									{node.sub !== undefined && node.sub.nodes.length > 0
										? (() => {
												const subTotal = node.sub.nodes.length;
												const subDone = node.sub.nodes.filter((each) => each.status === "done").length;
												const subBlocked = node.sub.nodes.filter((each) => each.status === "blocked").length;
												const subAllDone = subDone === subTotal;
												const subPct = Math.round((subDone / subTotal) * 100);
												const isExpanded = parentId === null && expandedSubs.has(node.id);
												const subTone = subAllDone
													? " is-complete"
													: subBlocked > 0
														? " is-blocked"
														: subDone > 0
															? " is-active"
															: "";
												return (
													<button
														type="button"
														className={`canvas-node-sub${subTone}${isExpanded ? " is-expanded" : ""}${justSubTick.has(node.id) ? " is-tick" : ""}`}
														aria-expanded={parentId === null ? isExpanded : undefined}
														title={
															parentId === null
																? isExpanded
																	? t("点击收起子步骤", "Click to collapse sub-steps")
																	: subAllDone
																		? t("子步骤已全部完成，点击就地展开查看", "All sub-steps done — click to expand")
																		: t("点击在当前画布展开子步骤", "Click to expand sub-steps inline")
																: t("看这一步的子计划", "Open its sub-plan")
														}
														onPointerDown={(event) => event.stopPropagation()}
														onDoubleClick={(event) => event.stopPropagation()}
														onClick={() => {
															if (parentId === null) toggleSubExpand(node.id);
															else setPath([node.id]);
														}}
													>
														<span className="canvas-node-sub-chevron" aria-hidden="true">
															{isExpanded ? "▾" : "▸"}
														</span>
														<span className="canvas-node-sub-bar" aria-hidden="true">
															<span style={{ width: `${subPct}%` }} />
														</span>
														<span>
															{subAllDone ? "✓ " : ""}
															{subDone}/{subTotal} {t("子步", "sub")}
														</span>
													</button>
												);
											})()
										: null}
									{node.artifacts !== undefined && node.artifacts.length > 0 ? (
										<button
											type="button"
											className="canvas-node-artifacts"
											title={t("看这一步的产出", "See artifacts")}
											onPointerDown={(event) => event.stopPropagation()}
											onClick={() => {
												const view = viewRef.current;
												setArtifactsOf({
													id: node.id,
													parentId,
													x: pos.x * view.k + view.x,
													y: (pos.y + 40) * view.k + view.y,
												});
											}}
										>
											{node.artifacts.length} {t("项产出", "artifacts")}
										</button>
									) : null}
								</div>
							</div>
						);
					})}
					{/* 就地展开的思维导图子任务卡片：支持右键全部操作、双击开工、实时运行态与完成动效 */}
					{inlineSubGroups.flatMap((group) =>
						group.items.map((item) => {
							const subNode = item.node;
							const state = statusOf(subNode);
							const isLive =
								runningParentId === item.hostId &&
								rawRunningNodeId === subNode.id &&
								run !== undefined &&
								run.status !== "idle";
							const liveText = isLive ? describeRun(run, t) : null;
							const subKind = kindOf(subNode);
							const subHeight = far ? FAR_NODE_HEIGHT : (heights[item.key] ?? item.height);
							const isEditingThis = editing !== null && editing.id === subNode.id && editing.parentId === item.hostId;
							const isDraggingItem = liveSubDrag?.kind === "item" && liveSubDrag.targetKey === item.key;
							return (
								<div
									key={item.key}
									data-sub-node-key={item.key}
									className={`canvas-node is-sub-node${useShapeShell ? " has-shell" : ""} is-${state.tone} kind-${subKind}${isEditingThis ? " is-editing" : ""}${isLive ? " is-live" : ""}${isDraggingItem ? " is-dragging" : ""}${justDone.has(item.key) ? " is-just-done" : ""}`}
									ref={(element) => {
										if (element) nodeElsRef.current.set(item.key, element);
										else nodeElsRef.current.delete(item.key);
									}}
									style={{ left: item.pos.x, top: item.pos.y }}
									onPointerDown={(event) => beginSubDrag(event, "item", item.key)}
									onPointerMove={moveSubDrag}
									onPointerUp={endSubDrag}
									onPointerCancel={endSubDrag}
									onContextMenu={(event) => {
										event.preventDefault();
										event.stopPropagation();
										setMenu(openMenuAt(event, subNode.id, item.hostId));
									}}
									onPointerEnter={() => {
										setHoveredNodeId(item.key);
										if (viewRef.current.k >= FAR_K) {
											setHover(null);
											return;
										}
										const view = viewRef.current;
										const height = nodeElsRef.current.get(item.key)?.offsetHeight ?? item.height;
										setHover({
											id: subNode.id,
											parentId: item.hostId,
											x: item.pos.x * view.k + view.x,
											y: item.pos.y * view.k + view.y,
											w: SUB_NODE_WIDTH * view.k,
											h: height * view.k,
										});
									}}
									onPointerLeave={() => {
										setHoveredNodeId((current) => (current === item.key ? null : current));
										scheduleDropHover();
									}}
									onDoubleClick={(event) => {
										event.stopPropagation();
										setConfirmStart({ id: subNode.id, parentId: item.hostId });
									}}
									title={t(
										"双击让 agent 开始做这个子步骤（会先确认）",
										"Double-click to have the agent start this sub-step (asks first)",
									)}
								>
									{useShapeShell ? (
										<CanvasNodeShell
											kind={subKind}
											width={SUB_NODE_WIDTH}
											height={subHeight}
											isDoing={state.tone === "doing"}
											isLive={isLive}
											isSelected={false}
											isJustDone={justDone.has(item.key)}
											isLinkTarget={false}
										/>
									) : null}
									<span className="canvas-node-index">{item.index + 1}</span>
									{isEditingThis ? (
										<div className="canvas-node-edit">
											<input
												className="canvas-node-edit-title"
												value={editing.title}
												autoFocus
												onChange={(event) => setEditing({ ...editing, title: event.target.value })}
												onKeyDown={(event) => {
													if (event.key === "Enter") {
														event.preventDefault();
														commitEditing();
													}
													if (event.key === "Escape") setEditing(null);
												}}
											/>
											<textarea
												className="canvas-node-edit-detail"
												value={editing.detail}
												rows={2}
												placeholder={t("说明（可留空）", "Detail (optional)")}
												onChange={(event) => setEditing({ ...editing, detail: event.target.value })}
												onKeyDown={(event) => {
													if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
														event.preventDefault();
														commitEditing();
													}
													if (event.key === "Escape") setEditing(null);
												}}
											/>
											<div className="canvas-node-edit-actions">
												<button type="button" onClick={commitEditing}>
													{t("保存", "Save")}
												</button>
												<button type="button" onClick={() => setEditing(null)}>
													{t("取消", "Cancel")}
												</button>
											</div>
										</div>
									) : (
										<>
											<div className="canvas-node-head">
												{KIND_META[kindOf(subNode)].icon === "" ? null : (
													<span
														className={`canvas-node-kind kind-${kindOf(subNode)}`}
														title={t(KIND_META[kindOf(subNode)].zh, KIND_META[kindOf(subNode)].en)}
													>
														{KIND_META[kindOf(subNode)].icon}
													</span>
												)}
												<span className="canvas-node-title">{subNode.title}</span>
											</div>
											{subNode.detail ? (
												<div className="canvas-node-detail">{renderDetailLines(subNode.detail)}</div>
											) : null}
										</>
									)}
									{isLive && liveText !== null ? (
										<div className="canvas-node-live">
											<span className="canvas-live-dot" />
											<span className="canvas-live-text">{liveText}</span>
										</div>
									) : null}
									<div className={`canvas-node-state is-${state.tone}`}>
										<span className={`canvas-state-pill is-${state.tone}`}>
											{state.tone === "done" ? (
												<span className="canvas-state-check" aria-hidden="true">
													✓
												</span>
											) : (
												<span className={`canvas-state-dot is-${state.tone}`} aria-hidden="true" />
											)}
											<span>{t(state.zh, state.en)}</span>
										</span>
										{subNode.artifacts !== undefined && subNode.artifacts.length > 0 ? (
											<button
												type="button"
												className="canvas-node-artifacts"
												title={t("看这一步的产出", "See artifacts")}
												onPointerDown={(event) => event.stopPropagation()}
												onClick={() => {
													const view = viewRef.current;
													setArtifactsOf({
														id: subNode.id,
														parentId: item.hostId,
														x: item.pos.x * view.k + view.x,
														y: (item.pos.y + 40) * view.k + view.y,
													});
												}}
											>
												{subNode.artifacts.length} {t("项产出", "artifacts")}
											</button>
										) : null}
									</div>
								</div>
							);
						}),
					)}
					{/*
					 * 选中连线的交互控件：
					 *   1. 起点 / 箭头两端把手：拖它沿卡片四边磁吸换边与滑动微调（按 Shift 锁中点），拖到别的卡可换绑；
					 *   2. 中点弧度把手：拖它弯折曲线（双击复位）；
					 *   3. 极简悬浮方向条：一键切换起点/终点的 自动/上/下/左/右、复位或删除。
					 */}
					{edges.map((edge) => {
						const isChosen = chosenEdge?.from === edge.from && chosenEdge?.to === edge.to;
						if (!isChosen) return null;
						const isDraggingEndpoint =
							endpointDraft !== null && endpointDraft.origFrom === edge.from && endpointDraft.origTo === edge.to;
						const isDraggingCurve =
							curveDraft !== null && curveDraft.from === edge.from && curveDraft.to === edge.to;
						const resetEdge = () => {
							if (conversationId === null) return;
							canvasLink(
								conversationId,
								edge.from,
								edge.to,
								{ fromSide: null, toSide: null, fromOffset: null, toOffset: null, resetCurve: true },
								parentId ?? undefined,
							);
						};
						return (
							<div key={`controls-${edge.key}`} className="canvas-edge-controls-layer">
								{canDrag && !isBoardLayout ? (
									<>
										<button
											type="button"
											className={`canvas-edge-endpoint is-start${isDraggingEndpoint && endpointDraft?.end === "from" ? " is-dragging" : ""}`}
											style={{ left: edge.ends.sx, top: edge.ends.sy }}
											title={t("按住拖动：把起点移到卡片上/下/左/右任意边", "Drag to move start to any card edge")}
											onPointerDown={(event) => onEndpointDown(event, edge, "from")}
											onPointerMove={onEndpointMove}
											onPointerUp={onEndpointUp}
											onPointerCancel={() => {
												endpointDragRef.current = null;
												endpointDraftRef.current = null;
												setEndpointDraft(null);
											}}
											onPointerEnter={() => keepEdge(edge.key)}
											onPointerLeave={() => dropEdge(edge.key)}
											aria-label={t("拖动调整连线起点位置", "Drag edge start anchor")}
										/>
										<button
											type="button"
											className={`canvas-edge-endpoint is-end${isDraggingEndpoint && endpointDraft?.end === "to" ? " is-dragging" : ""}`}
											style={{ left: edge.joint.x, top: edge.joint.y }}
											title={t("按住拖动：把箭头移到卡片上/下/左/右任意边", "Drag to move arrow to any card edge")}
											onPointerDown={(event) => onEndpointDown(event, edge, "to")}
											onPointerMove={onEndpointMove}
											onPointerUp={onEndpointUp}
											onPointerCancel={() => {
												endpointDragRef.current = null;
												endpointDraftRef.current = null;
												setEndpointDraft(null);
											}}
											onPointerEnter={() => keepEdge(edge.key)}
											onPointerLeave={() => dropEdge(edge.key)}
											aria-label={t("拖动调整连线箭头位置", "Drag edge end anchor")}
										/>
									</>
								) : null}
								{!isDraggingEndpoint ? (
									<button
										type="button"
										className="canvas-edge-curve"
										style={{ left: edge.mid.x, top: edge.mid.y }}
										title={t("拖动调整弯度（双击恢复默认）", "Drag to bend (double-click to reset)")}
										onPointerDown={(event) => onCurveDown(event, edge)}
										onPointerMove={onCurveMove}
										onPointerUp={onCurveUp}
										onPointerCancel={() => {
											curveDragRef.current = null;
											setCurveDraft(null);
										}}
										onDoubleClick={(event) => {
											event.stopPropagation();
											if (conversationId !== null)
												canvasCurve(conversationId, edge.from, edge.to, null, parentId ?? undefined);
										}}
										onPointerEnter={() => keepEdge(edge.key)}
										onPointerLeave={() => dropEdge(edge.key)}
										aria-label={t("调整线的弧度", "Bend the line")}
									/>
								) : null}
								{!isDraggingEndpoint && !isDraggingCurve && !isBoardLayout ? (
									<div
										className="canvas-edge-toolbar"
										style={{ left: edge.mid.x, top: edge.mid.y }}
										onPointerDown={(event) => event.stopPropagation()}
										onClick={(event) => event.stopPropagation()}
										onPointerEnter={() => keepEdge(edge.key)}
										onPointerLeave={() => dropEdge(edge.key)}
										role="toolbar"
										aria-label={t("连线操作", "Edge actions")}
									>
										{edge.hasManual ? (
											<>
												<button
													type="button"
													className="canvas-edge-tb-btn"
													title={t("恢复自动选边和默认弯度", "Reset to auto routing")}
													onClick={resetEdge}
												>
													{t("↺ 恢复自动", "↺ Auto")}
												</button>
												<span className="canvas-edge-tb-sep" aria-hidden="true" />
											</>
										) : null}
										<button
											type="button"
											className="canvas-edge-tb-btn is-danger"
											title={t("删掉这条依赖线", "Delete this edge")}
											onClick={() => unlink(edge.from, edge.to)}
										>
											{t("✕ 删除", "✕ Delete")}
										</button>
									</div>
								) : null}
							</div>
						);
					})}
					{edges.map((edge) => {
						const isChosen = chosenEdge?.from === edge.from && chosenEdge?.to === edge.to;
						return hoverEdge === edge.key && !isChosen ? (
							<button
								key={`kill-${edge.key}`}
								type="button"
								className="canvas-edge-kill"
								style={{ left: edge.kill.x, top: edge.kill.y }}
								title={t("删掉这条依赖线", "Remove this dependency")}
								onPointerEnter={() => keepEdge(edge.key)}
								onPointerLeave={() => dropEdge(edge.key)}
								onPointerDown={(event) => event.stopPropagation()}
								onClick={() => unlink(edge.from, edge.to)}
							>
								✕
							</button>
						) : null;
					})}
				</div>
				{linkPick !== null ? (
					<div className="canvas-link-hint" role="status">
						{t("点一张卡连过去 · Esc 取消", "Click a card to link it · Esc to cancel")}
					</div>
				) : null}
				<div className="canvas-marquee" ref={marqueeRef} />
				<div className="canvas-guide canvas-guide-x" ref={guideXRef} />
				<div className="canvas-guide canvas-guide-y" ref={guideYRef} />
			</div>
			{/* 悬停预览：**不在世界里**，所以不会被缩放 —— 缩到 0.36 时它是唯一能看清字的入口 */}
			{hover !== null && hoverNode !== null && previewLayout !== null ? (
				<div
					className={`canvas-preview is-${statusOf(hoverNode).tone}`}
					style={{ left: previewLayout.left, top: previewLayout.top, width: previewLayout.width }}
					onPointerEnter={keepHover}
					onPointerLeave={dropHover}
				>
					<div className="canvas-preview-head">
						<span className={`canvas-dot is-${statusOf(hoverNode).tone}`} />
						<span className="canvas-preview-title">{hoverNode.title}</span>
					</div>
					{hoverNode.detail ? <div className="canvas-preview-detail">{renderDetailLines(hoverNode.detail)}</div> : null}
					{renderArtifacts(hoverNode)}

					<div className="canvas-preview-foot">
						<span className={`canvas-node-state is-${statusOf(hoverNode).tone}`}>
							{t(statusOf(hoverNode).zh, statusOf(hoverNode).en)}
						</span>
						<button type="button" className="canvas-preview-zoom" onClick={() => zoomToNode(hoverNode, hover.parentId)}>
							{t("放大看", "Zoom in")}
						</button>
					</div>
				</div>
			) : null}
			{/* 子计划全部完成时的收官提示条：明确给出「子级已全部完成，父步同步完成」的正反馈与一键回主图 */}
			{parentId !== null && chain === null && levelProgress.allDone && subBannerDismissedFor !== openKey ? (
				<div className="canvas-sub-done-banner" role="status">
					<span className="canvas-sub-done-check" aria-hidden="true">
						✓
					</span>
					<span className="canvas-sub-done-text">
						{t(
							`「${level.host?.title ?? parentId}」的 ${levelProgress.total} 个子步已全部完成`,
							`All ${levelProgress.total} sub-steps in “${level.host?.title ?? parentId}” are done`,
						)}
					</span>
					<button type="button" className="canvas-sub-done-back" onClick={() => setPath([])}>
						{t("返回主图", "Back to main")}
					</button>
					<button
						type="button"
						className="canvas-sub-done-close"
						aria-label={t("关闭提示", "Dismiss")}
						onClick={() => setSubBannerDismissedFor(openKey)}
					>
						✕
					</button>
				</div>
			) : null}
			{/* 依次做：跑起来了就在画布顶上挂一条进度带，卡住时变成「等你确认」 */}
			{chain !== null
				? (() => {
						const currentId = chain.order[chain.cursor];
						const chainScope = resolveScope(chain.parentId);
						const current = chainScope.nodes.find((each) => each.id === currentId) ?? null;
						const total = chain.order.length;
						const held = chain.hold !== null;
						/**
						 * 还没轮到写「正在做」的时候：这一步还是 todo，而且这条会话正被上一个回合占着。
						 * 那一刻链什么都没干，界面要是写「正在依次做」就是骗人（用户 2026-12-02 看到的正是这个）。
						 */
						const waiting =
							chain.hold === null &&
							runBusy &&
							current !== null &&
							current.status !== "doing" &&
							current.status !== "done";
						return (
							<div
								className={`canvas-chain${held ? " is-held" : ""}`}
								role="status"
								title={t("按住可以拖到别的地方", "Drag me somewhere else")}
								style={chainPos === null ? undefined : { left: chainPos.x, top: chainPos.y, transform: "none" }}
								onPointerDown={beginChainDrag}
								onPointerMove={moveChainDrag}
								onPointerUp={endChainDrag}
								onPointerCancel={endChainDrag}
							>
								<div className="canvas-chain-main">
									<span className="canvas-chain-dot" />
									<span className="canvas-chain-text">
										{chain.hold === "blocked"
											? t(`第 ${chain.cursor + 1}/${total} 步卡住了：`, `Step ${chain.cursor + 1}/${total} got stuck: `)
											: chain.hold === "start-failed"
												? t(
														`第 ${chain.cursor + 1}/${total} 步没能开跑：`,
														`Step ${chain.cursor + 1}/${total} could not start: `,
													)
												: waiting
													? t(
															`等当前回合收尾就开第 ${chain.cursor + 1}/${total} 步：`,
															`Next up (${chain.cursor + 1}/${total}) once this turn ends: `,
														)
													: t(
															`正在依次做 ${chain.cursor + 1}/${total}：`,
															`Working through ${chain.cursor + 1}/${total}: `,
														)}
										<b>{current?.title ?? t("（这一步不在了）", "(step is gone)")}</b>
									</span>
								</div>
								<div className="canvas-chain-bar" aria-hidden="true">
									<span style={{ width: `${Math.round((chain.cursor / Math.max(1, total)) * 100)}%` }} />
								</div>
								<div className="canvas-chain-actions">
									{held ? (
										<>
											<button type="button" className="is-primary" onClick={retryChain}>
												{t("重试这一步", "Retry this step")}
											</button>
											{/* 卡住不等于没做成：agent 可能就差点尾巴。人看一眼判「其实完了」就手工放行 */}
											<button
												type="button"
												title={t("标成已完成，然后接着做下一步", "Mark it done and move on")}
												onClick={forceDoneChain}
											>
												{t("改成已完成", "Mark done")}
											</button>
											<button type="button" onClick={skipChain}>
												{t("跳过，做下一步", "Skip to next")}
											</button>
										</>
									) : null}
									<button type="button" onClick={stopChain}>
										{t(held ? "结束这一串" : "停下", held ? "End the run" : "Stop")}
									</button>
								</div>
							</div>
						);
					})()
				: null}
			{/* 「N 项产出」弹层 */}
			{artifactsOf !== null
				? (() => {
						const node = resolveScope(artifactsOf.parentId).nodes.find((each) => each.id === artifactsOf.id);
						if (node === undefined) return null;
						return (
							<>
								<div className="canvas-menu-backdrop" onPointerDown={() => setArtifactsOf(null)} />
								<div
									className="canvas-ask"
									style={{
										left: Math.min(artifactsOf.x, (viewportRef.current?.clientWidth ?? 600) - 300),
										top: Math.min(artifactsOf.y, (viewportRef.current?.clientHeight ?? 600) - 160),
									}}
								>
									<div className="canvas-ask-head">{node.title}</div>
									{renderArtifacts(node)}
								</div>
							</>
						);
					})()
				: null}
			{/* 「就这几步说两句」：一个小输入框，正文里带上节点 id 和现状发给 agent；支持按住标题栏或空白处随意拖动 */}
			{ask !== null ? (
				<>
					<div className="canvas-menu-backdrop" onPointerDown={() => setAsk(null)} />
					<div
						ref={askElRef}
						className={`canvas-ask is-draggable${askDragging ? " is-dragging" : ""}`}
						style={{
							left: askPos?.x ?? Math.max(8, Math.min(ask.x, (rootRef.current?.clientWidth ?? 600) - 296)),
							top: askPos?.y ?? Math.max(8, Math.min(ask.y, (rootRef.current?.clientHeight ?? 600) - 260)),
						}}
						onPointerDown={beginAskDrag}
						onPointerMove={moveAskDrag}
						onPointerUp={endAskDrag}
						onPointerCancel={endAskDrag}
					>
						<div className="canvas-ask-head" title={t("按住可拖动位置", "Drag to move")}>
							<span className="canvas-ask-head-title">
								<span className="canvas-ask-grip" aria-hidden="true">
									⋮⋮
								</span>
								<span>{t(`对这 ${ask.nodeIds.length} 步说：`, `About these ${ask.nodeIds.length}:`)}</span>
							</span>
							<button
								type="button"
								className="canvas-ask-refresh"
								disabled={suggesting}
								onClick={() => void loadSuggestions()}
							>
								{suggesting ? t("正在想…", "Thinking…") : t("换一批", "Shuffle")}
							</button>
						</div>
						{/* 候选指令：不想自己打字就点一条（也是提示"能说什么"） */}
						{suggestions.length > 0 ? (
							<div className="canvas-ask-chips">
								{suggestions.map((text) => (
									<button
										type="button"
										key={text}
										className="canvas-ask-chip"
										onClick={() => setAsk((current) => (current === null ? current : { ...current, text }))}
									>
										{text}
									</button>
								))}
							</div>
						) : null}
						<textarea
							className="canvas-ask-input"
							value={ask.text}
							autoFocus
							rows={3}
							placeholder={t(
								"比如：这几步太粗，拆细一点 / 合并成一步 / 顺序不对",
								"e.g. too coarse — split them / merge / wrong order",
							)}
							onChange={(event) => setAsk({ ...ask, text: event.target.value })}
							onKeyDown={(event) => {
								if (event.key === "Enter" && !event.shiftKey) {
									event.preventDefault();
									sendAsk();
								}
								if (event.key === "Escape") setAsk(null);
							}}
						/>
						<div className="canvas-ask-actions">
							<button type="button" className="is-primary" onClick={sendAsk}>
								{t("发给 agent", "Send")}
							</button>
							<button type="button" onClick={() => setAsk(null)}>
								{t("取消", "Cancel")}
							</button>
						</div>
					</div>
				</>
			) : null}
			{/* 双击节点的二次确认：先说清楚「会发消息让 agent 动手」，再让人自己按开始 */}
			{confirmNode !== null ? (
				<>
					<div className="canvas-menu-backdrop" onPointerDown={() => setConfirmStart(null)} />
					<div
						className="canvas-confirm"
						role="dialog"
						aria-modal="true"
						aria-label={t("开始做这一步", "Start this step")}
					>
						<div className="canvas-confirm-title">{t("开始做这一步？", "Start this step?")}</div>
						<div className="canvas-confirm-node">{confirmNode.title}</div>
						<div className="canvas-confirm-body">
							{t(
								"会给 agent 发一条消息让它动手做，这一步会标成「正在做」，跑完自动标完成。",
								"The agent gets a message and starts working; this step turns into “Doing” and finishes as done.",
							)}
						</div>
						<div className="canvas-confirm-actions">
							<button type="button" className="is-primary" onClick={startConfirmed} autoFocus>
								{confirmNode.status === "done"
									? t("重新做一遍", "Run it again")
									: confirmNode.status === "doing"
										? t("重新开始", "Restart")
										: confirmNode.status === "blocked"
											? t("重试这一步", "Retry")
											: t("开始做", "Start")}
							</button>
							<button type="button" onClick={() => setConfirmStart(null)}>
								{t("取消", "Cancel")}
							</button>
						</div>
						<div className="canvas-confirm-hint">{t("Enter 开始 · Esc 取消", "Enter to start · Esc to cancel")}</div>
					</div>
				</>
			) : null}
			{/* 依次做的开工确认：会连着发好几个回合（花 token、会真的改代码），所以得先说清楚 */}
			{confirmChain !== null
				? (() => {
						const chainScope = resolveScope(confirmChain.parentId);
						const start = chainScope.nodes.find((each) => each.id === confirmChain.id);
						if (start === undefined) return null;
						const order = downstreamOrder(chainScope.nodes, chainScope.edges, start.id).filter((id) => {
							const each = chainScope.nodes.find((item) => item.id === id);
							return each !== undefined && each.status !== "done";
						});
						return (
							<>
								<div className="canvas-menu-backdrop" onPointerDown={() => setConfirmChain(null)} />
								<div
									className="canvas-confirm"
									role="dialog"
									aria-modal="true"
									aria-label={t("依次做这些步骤", "Work through these steps")}
								>
									<div className="canvas-confirm-title">
										{t(`依次做 ${order.length} 步？`, `Work through ${order.length} steps?`)}
									</div>
									<div className="canvas-confirm-node">{start.title}</div>
									<div className="canvas-confirm-body">
										{t(
											"从这一步开始，做完一步才会开下一步（每步都是agent 真的在干活，不是直接标完成）。哪一步没做成就会停下来等你确认。",
											"Starts here and moves on only after each step is really done by the agent — nothing is marked done upfront. If a step fails, it stops and waits for you.",
										)}
									</div>
									<div className="canvas-confirm-actions">
										<button type="button" className="is-primary" onClick={startChain} autoFocus>
											{t("开始依次做", "Start")}
										</button>
										<button type="button" onClick={() => setConfirmChain(null)}>
											{t("取消", "Cancel")}
										</button>
									</div>
									<div className="canvas-confirm-hint">
										{t("Enter 开始 · Esc 取消", "Enter to start · Esc to cancel")}
									</div>
								</div>
							</>
						);
					})()
				: null}
			{/* 右键菜单：点空白和点节点是两套项 */}
			{menu !== null ? (
				<>
					<div
						className="canvas-menu-backdrop"
						onPointerDown={closeMenu}
						onContextMenu={(event) => {
							event.preventDefault();
							closeMenu();
						}}
					/>
					{/* 右键落点标示：一个扩散的圈，让人看清自己到底点在哪儿 */}
					<span
						key={`${menu.x}-${menu.y}`}
						className="canvas-rt-marker"
						style={{ left: menu.x, top: menu.y }}
						aria-hidden="true"
					/>
					<div
						className={`canvas-menu${menuBox?.flipX ? " is-flip-x" : ""}${menuBox?.flipY ? " is-flip-y" : ""}`}
						ref={menuElRef}
						style={{
							// 落点是上面那个 effect **量出来**的：装不下就往左上翻，小三角跟着翻过去
							left: menuBox?.left ?? menu.x,
							top: menuBox?.top ?? menu.y,
							// 还没量到就先藏着，别让人看到它先闪一下再跳位置
							visibility: menuBox === null ? "hidden" : "visible",
						}}
					>
						{menu.nodeId === null ? (
							<>
								<div className="canvas-menu-label">{t("视角与排版", "View & Tidy")}</div>
								<div className="canvas-menu-pills is-4">
									<button
										type="button"
										className="canvas-menu-pill"
										onClick={() => {
											closeMenu();
											tidyLayoutNow();
										}}
									>
										{t("整理", "Tidy")}
									</button>
									<button
										type="button"
										className="canvas-menu-pill"
										onClick={() => {
											closeMenu();
											fit();
										}}
									>
										{t("看全局", "Fit")}
									</button>
									<button
										type="button"
										className="canvas-menu-pill"
										onClick={() => {
											closeMenu();
											reset();
										}}
									>
										100%
									</button>
									<button
										type="button"
										className={`canvas-menu-pill${zoomArmed ? " is-on" : ""}`}
										onClick={() => {
											closeMenu();
											setZoomArmed((value) => !value);
										}}
									>
										{t("框选放大", "Zoom")}
									</button>
								</div>
								{selected.length > 0 ? (
									<>
										<div className="canvas-menu-sep" />
										<button
											type="button"
											className="canvas-menu-item is-accent"
											onClick={() => {
												setAsk({ x: menu.x, y: menu.y, nodeIds: [...selected], parentId, text: "" });
												closeMenu();
											}}
										>
											{t(`就这 ${selected.length} 步说两句…`, `Ask about these ${selected.length}…`)}
										</button>
									</>
								) : null}
								<div className="canvas-menu-sep" />
								<div className="canvas-menu-label">{t("视图模式", "Diagram view")}</div>
								<div className="canvas-menu-pills is-4">
									<button
										type="button"
										className={`canvas-menu-pill${manualStyle === null ? " is-on" : ""}`}
										title={
											docSuggestedStyle !== null
												? t(
														`跟随本次规划建议视图（${LAYOUT_SPECS.find((s) => s.value === docSuggestedStyle)?.zh ?? docSuggestedStyle}）`,
														`Use planner's suggested view (${LAYOUT_SPECS.find((s) => s.value === docSuggestedStyle)?.en ?? docSuggestedStyle})`,
													)
												: t(
														`按内容自动定位：${autoRec.reasonZh}`,
														`Auto-selected by content: ${autoRec.reasonEn}`,
													)
										}
										onClick={() => {
											closeMenu();
											changeStyle("auto");
										}}
									>
										{t("自动", "Auto")}
									</button>
									{LAYOUT_SPECS.map((spec) => (
										<button
											type="button"
											key={spec.value}
											className={`canvas-menu-pill${manualStyle === spec.value ? " is-on" : ""}`}
											title={t(spec.hintZh, spec.hintEn)}
											onClick={() => {
												closeMenu();
												changeStyle(spec.value);
											}}
										>
											{t(spec.zh, spec.en)}
										</button>
									))}
								</div>
							</>
						) : null}
						{menu.nodeId !== null
							? (() => {
									const targetParentId = menu.subParentId ?? parentId;
									const isInlineSub = menu.subParentId !== undefined && menu.subParentId !== null;
									const menuScope = resolveScope(targetParentId);
									const node = menuScope.nodes.find((each) => each.id === menu.nodeId);
									if (node === undefined) return null;
									const hasSub =
										!isInlineSub && parentId === null && node.sub !== undefined && node.sub.nodes.length > 0;
									const isSubExpanded = hasSub && expandedSubs.has(node.id);
									const padreHint = (() => {
										const parents = menuScope.edges.filter((edge) => edge.to === node.id).map((edge) => edge.from);
										if (parents.length === 0) return null;
										const pendingParents = parents.filter(
											(id) => (menuScope.nodes.find((each) => each.id === id)?.status ?? "todo") !== "done",
										);
										if (pendingParents.length === 0) return null;
										return t(
											`前置还有 ${pendingParents.length} 步没完成`,
											`${pendingParents.length} earlier step(s) not done yet`,
										);
									})();
									const chainPending = downstreamOrder(menuScope.nodes, menuScope.edges, node.id).filter((id) => {
										const each = menuScope.nodes.find((item) => item.id === id);
										return each !== undefined && each.status !== "done";
									});
									const pickedIds =
										!isInlineSub && selected.includes(node.id) && selected.length > 0 ? selected : [node.id];
									return (
										<>
											<button
												type="button"
												className="canvas-menu-item is-accent"
												onClick={() => {
													setAsk({ x: menu.x, y: menu.y, nodeIds: pickedIds, parentId: targetParentId, text: "" });
													closeMenu();
												}}
											>
												{pickedIds.length > 1
													? t(`就这 ${pickedIds.length} 步说两句…`, `Ask about these ${pickedIds.length}…`)
													: t("就这一步说两句…", "Ask about this step…")}
											</button>
											{hasSub ? (
												<div className="canvas-menu-pills is-2">
													<button
														type="button"
														className={`canvas-menu-pill${isSubExpanded ? " is-on" : ""}`}
														onClick={() => {
															closeMenu();
															toggleSubExpand(node.id);
														}}
													>
														{isSubExpanded ? t("收起子步骤", "Collapse sub") : t("展开子步骤", "Expand sub")}
													</button>
													<button
														type="button"
														className="canvas-menu-pill"
														onClick={() => {
															closeMenu();
															setPath([node.id]);
														}}
													>
														{t("单独查看子图", "Open sub-plan")}
													</button>
												</div>
											) : null}
											<button
												type="button"
												className="canvas-menu-item"
												onClick={() => {
													closeMenu();
													startNode(node, targetParentId);
												}}
											>
												{node.status === "done"
													? t("重新做一遍", "Run it again")
													: node.status === "doing"
														? t("重新开始这一步", "Restart this step")
														: node.status === "blocked"
															? t("重试这一步", "Retry this step")
															: t("开始做这一步", "Start this step")}
											</button>
											{node.status === "doing" ? (
												<button
													type="button"
													className="canvas-menu-item"
													onClick={() => {
														closeMenu();
														if (conversationId !== null) interrupt(conversationId);
													}}
												>
													{t("停下来", "Stop it")}
												</button>
											) : null}
											{chainPending.length > 1 ? (
												<button
													type="button"
													className="canvas-menu-item is-accent"
													title={t(
														"从上到下连着做：做完一步自动开下一步，卡住就停下等你",
														"Work through them in order: each step starts the next; stops if one gets stuck",
													)}
													onClick={() => {
														closeMenu();
														setConfirmChain({ id: node.id, parentId: targetParentId });
													}}
												>
													{t(
														`依次做这步及后续 ${chainPending.length - 1} 步`,
														`Run this + ${chainPending.length - 1} next`,
													)}
												</button>
											) : null}
											{padreHint !== null ? <div className="canvas-menu-hint">{padreHint}</div> : null}
											<div className="canvas-menu-sep" />
											<div className="canvas-menu-label">{t("状态", "Status")}</div>
											<div className="canvas-menu-pills is-4">
												{(
													[
														["todo", t("待办", "To do")],
														["doing", t("进行", "Doing")],
														["done", t("完成", "Done")],
														["blocked", t("卡住", "Blocked")],
													] as [CanvasNodeStatus, string][]
												).map(([value, label]) => (
													<button
														type="button"
														key={value}
														className={`canvas-menu-pill is-status-${value}${node.status === value ? " is-on" : ""}`}
														onClick={() => {
															closeMenu();
															setNodeStatus(node, value, targetParentId);
														}}
													>
														{label}
													</button>
												))}
											</div>
											<div className="canvas-menu-label">{t("类型", "Type")}</div>
											<div className="canvas-menu-pills">
												{(
													[
														["task", t("任务", "Task")],
														["milestone", t("里程碑", "Milestone")],
														["risk", t("风险", "Risk")],
														["doc", t("参考", "Doc")],
														["decision", t("决策", "Decision")],
													] as [CanvasNodeShapeKind, string][]
												).map(([value, label]) => (
													<button
														type="button"
														key={value}
														className={`canvas-menu-pill${kindOf(node) === value ? " is-on" : ""}`}
														onClick={() => {
															closeMenu();
															setNodeKind(node, value, targetParentId);
														}}
													>
														{KIND_META[value]?.icon ? `${KIND_META[value].icon} ` : ""}
														{label}
													</button>
												))}
											</div>
											<div className="canvas-menu-sep" />
											<div className="canvas-menu-foot">
												<button
													type="button"
													className="canvas-menu-item"
													onClick={() => {
														closeMenu();
														setEditing({
															id: node.id,
															parentId: targetParentId,
															title: node.title,
															detail: node.detail ?? "",
														});
													}}
												>
													{t("编辑", "Edit")}
												</button>
												<button
													type="button"
													className="canvas-menu-item"
													onClick={() => {
														closeMenu();
														zoomToNode(node, targetParentId);
													}}
												>
													{t("聚焦", "Zoom")}
												</button>
												<button
													type="button"
													className="canvas-menu-item is-danger"
													onClick={() => {
														closeMenu();
														deleteNode(node, targetParentId);
													}}
												>
													{t("删除", "Delete")}
												</button>
											</div>
										</>
									);
								})()
							: null}
					</div>
				</>
			) : null}
			<div className="canvas-bar">
				{/* 钻进子计划时：面包屑直接放工具条里（独立浮层会挡住第一个节点） */}
				{parentId !== null ? (
					<span className="canvas-crumbs">
						<button type="button" onClick={() => setPath([])} title={t("回到全部", "Back to all")}>
							‹ {t("全部", "All")}
						</button>
						<span className="canvas-crumbs-sep">›</span>
						<span className="canvas-crumbs-current">{level.host?.title ?? parentId}</span>
						{levelProgress.total > 0 ? (
							<span
								className={`canvas-crumbs-progress${levelProgress.allDone ? " is-complete" : ""}`}
								title={t(
									`子步完成进度 ${levelProgress.done}/${levelProgress.total}`,
									`Sub-step progress ${levelProgress.done}/${levelProgress.total}`,
								)}
							>
								{levelProgress.allDone ? "✓ " : ""}
								{levelProgress.done}/{levelProgress.total}
							</span>
						) : null}
					</span>
				) : null}
				{/* 撤回 / 前进：放在工具条最左（编辑器惯例）。置灰 = 栈到头了 */}
				<button
					type="button"
					className="canvas-icon-btn"
					onClick={undoCanvas}
					disabled={!canUndo}
					title={t(
						`撤回（⌘Z）· 还能退 ${snapshot?.canvasHistory?.undo ?? 0} 步`,
						`Undo (⌘Z) · ${snapshot?.canvasHistory?.undo ?? 0} step(s) back`,
					)}
					aria-label={t("撤回", "Undo")}
				>
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<path
							d="M5.6 2.8 2.4 6l3.2 3.2M2.4 6h6.2a3.6 3.6 0 0 1 0 7.2H5.6"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</button>
				<button
					type="button"
					className="canvas-icon-btn"
					onClick={redoCanvas}
					disabled={!canRedo}
					title={t(
						`前进（⇧⌘Z）· 还能进 ${snapshot?.canvasHistory?.redo ?? 0} 步`,
						`Redo (⇧⌘Z) · ${snapshot?.canvasHistory?.redo ?? 0} step(s) forward`,
					)}
					aria-label={t("前进", "Redo")}
				>
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<path
							d="M10.4 2.8 13.6 6l-3.2 3.2M13.6 6H7.4a3.6 3.6 0 0 0 0 7.2h3"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</button>
				<span className="canvas-bar-sep" aria-hidden="true" />
				{/* 图标按钮：面板窄的时候文字会折成竖排单字，图标 + title 更稳 */}
				<button
					type="button"
					className="canvas-icon-btn"
					onClick={tidyLayoutNow}
					title={t("一键整理排版（对齐行列并顺直连线，可 ⌘Z 撤回）", "Auto-tidy layout (⌘Z to undo)")}
					aria-label={t("整理排版", "Auto-tidy layout")}
				>
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<rect x="2" y="2.2" width="4.6" height="3.8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
						<rect x="2" y="10" width="4.6" height="3.8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
						<rect x="9.4" y="6.1" width="4.6" height="3.8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
						<path
							d="M6.6 4.1h1.4v3.9h1.4M6.6 11.9h1.4V8"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.3"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</button>
				<button
					type="button"
					className="canvas-icon-btn"
					onClick={() => fit()}
					title={t("看全局（尽量都装下；装不下就平移看）", "Fit all (as much as stays readable; pan for the rest)")}
					aria-label={t("看全局", "Fit all")}
				>
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<path
							d="M2.2 6V2.2H6M13.8 6V2.2H10M2.2 10v3.8H6M13.8 10v3.8H10"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</button>
				<button
					type="button"
					className="canvas-icon-btn canvas-icon-text"
					onClick={reset}
					title={t("回到 100%（重置视角）", "Back to 100%")}
					aria-label={t("重置视角", "Reset view")}
				>
					1:1
				</button>
				{/*
				 * 画布全屏 / 退出全屏。图标刻意跟左边那颗「看全局」区分开：
				 * 那颗是四个角括号（装下全部），这颗是**对角双箭头**（铺满整屏）。
				 */}
				{typeof document !== "undefined" && document.fullscreenEnabled ? (
					<button
						type="button"
						className={`canvas-icon-btn${canvasFull ? " is-on" : ""}`}
						onClick={toggleCanvasFullscreen}
						aria-pressed={canvasFull}
						title={
							canvasFull
								? t("退出全屏（Esc / F）", "Exit full screen (Esc / F)")
								: t("画布全屏（F）", "Full screen canvas (F)")
						}
						aria-label={canvasFull ? t("退出全屏", "Exit full screen") : t("画布全屏", "Full screen canvas")}
					>
						<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
							{/* 退出态：两支对角箭头朝外（拉满全屏）；进入态：两支朝内。
							 * 刻意不用四角括号——那是左边的「看全局」，13px 下两套括号长得一模一样。 */}
							<path
								d={
									canvasFull
										? "M2.67 9.33h4v4M13.33 6.67h-4V2.67M9.33 6.67L14 2M2 14l4.67-4.67"
										: "M10 2h4v4M6 14H2v-4M14 2L9.33 6.67M2 14l4.67-4.67"
								}
								fill="none"
								stroke="currentColor"
								strokeWidth="1.45"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</button>
				) : null}
				<button
					type="button"
					className={`canvas-icon-btn${zoomArmed ? " is-on" : ""}`}
					aria-pressed={zoomArmed}
					onClick={() => setZoomArmed((value) => !value)}
					title={t("框选放大（也可以按住 Z 拖）", "Zoom to area")}
					aria-label={t("框选放大", "Zoom to area")}
				>
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<rect
							x="1.8"
							y="1.8"
							width="7.6"
							height="7.6"
							rx="1.2"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.35"
							strokeDasharray="2 1.6"
						/>
						<circle cx="10.6" cy="10.6" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
						<path d="M12.8 12.8 14.8 14.8" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
					</svg>
				</button>
				<span className="canvas-bar-sep" aria-hidden="true" />
				<CanvasStylePicker
					style={style}
					manualStyle={manualStyle}
					effectiveAutoStyle={effectiveAutoStyle}
					isPlannerSuggested={docSuggestedStyle !== null}
					autoReason={
						docSuggestedStyle !== null
							? t(
									"采用本次画图规划建议的展示视图，切到其它视图即可手动锁定",
									"Using the view suggested by the planner — pick any view below to lock",
								)
							: t(autoRec.reasonZh, autoRec.reasonEn)
					}
					specs={LAYOUT_SPECS}
					groups={LAYOUT_GROUPS}
					onSelect={changeStyle}
					t={t}
				/>
				{/* 缩放胶囊：把 − / 比例读数 / + 收成一组，像 Figma / Miro 一样清爽易读 */}
				<span className="canvas-zoom">
					<button
						type="button"
						onClick={() => zoomBy(1 / 1.15)}
						title={t("缩小", "Zoom out")}
						aria-label={t("缩小", "Zoom out")}
					>
						−
					</button>
					<span ref={readoutRef} className="canvas-readout" title={t("当前缩放", "Current zoom")} />
					<button
						type="button"
						onClick={() => zoomBy(1.15)}
						title={t("放大", "Zoom in")}
						aria-label={t("放大", "Zoom in")}
					>
						+
					</button>
				</span>
				<span className="canvas-count" title={t(`共 ${nodes.length} 个步骤`, `${nodes.length} steps`)}>
					{nodes.length} {t("步", "steps")}
				</span>
				{selected.length > 0 ? (
					<span className="canvas-bar-sel-chip" title={t(`已选 ${selected.length} 步`, `${selected.length} selected`)}>
						<span>{t(`已选 ${selected.length}`, `${selected.length} sel`)}</span>
						<button
							type="button"
							className="canvas-bar-sel-clear"
							onClick={() => setSelected([])}
							title={t("取消选择", "Clear selection")}
							aria-label={t("取消选择", "Clear selection")}
						>
							✕
						</button>
					</span>
				) : null}
			</div>
			{/* 原来这里还有一条左下角的目标句（.canvas-goal，用户 2026-11-27：「底部这个不要了」）：
			 * 只显示一句被 ellipsis 截断的 doc.goal，看图的人压根读不到，已去掉。 */}
			{(() => {
				const hintText = t(
					"拖空白平移 · Shift+拖框选 · Z+拖框选放大 · +/- 缩放、0 重置 · F 全屏 · ⌘Z/⇧⌘Z 撤回前进 · 双击节点开工（鼠标在画布上或点过画布时生效）",
					"Drag to pan · Shift+drag to box-select · Z+drag to zoom · +/- to zoom · F for full screen · ⌘Z to undo · double-click to start",
				);
				return (
					<div className="canvas-hint" title={hintText}>
						<div className="canvas-hint-viewport">
							<div className="canvas-hint-track">
								<span>{hintText}</span>
								<span aria-hidden="true">{hintText}</span>
							</div>
						</div>
					</div>
				);
			})()}
		</div>
	);
}
