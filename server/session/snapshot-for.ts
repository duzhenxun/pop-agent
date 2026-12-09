/**
 * 「给某个客户端生成一份快照」（从 runtime 抽出来：400 行护栏，ADR-0010）。
 *
 * 两件事按客户端各算一份（ADR-0033）：
 *   1. `active` 用这个客户端自己选中的会话；
 *   2. pi 会话清单（上百 KB、几乎不变）只在这个客户端需要时才带 —— 见 client-view.ts。
 */
import type { BackgroundTaskView, CanvasDoc, PendingHandoffView, Snapshot } from "../protocol.js";
import { buildSnapshot, type ServerState } from "../snapshot/state.js";
import type { ClientView } from "./client-view.js";

type SnapshotForDeps = {
	state: ServerState;
	clientView: ClientView;
	now: () => number;
	/** 取当前会话的画布（宿主侧带缓存，见 `session/canvas-store.ts`） */
	canvasOf?: (conversationId: string | null) => CanvasDoc | null;
	/** 取「这一轮在干画布上的哪个节点」（节点据此显示实时进度） */
	canvasRunningNodeOf?: (conversationId: string | null) => string | null;
	/** 正在跑的画布节点所属的子计划父节点（`null` = 主图） */
	canvasRunningParentOf?: (conversationId: string | null) => string | null;
	/** 画布撤回 / 前进还剩几步（按钮置灰） */
	canvasHistoryOf?: (conversationId: string | null) => { undo: number; redo: number };
	/** 当前会话的受管后台任务列表（按会话强隔离） */
	backgroundTasksOf?: (conversationId: string | null) => BackgroundTaskView[];
	/** 各会话正在运行的后台任务数量 */
	backgroundTaskCounts?: () => Record<string, number>;
	/** 当前会话待带入的交接上下文摘要（跨引擎分叉） */
	pendingHandoffOf?: (conversationId: string | null) => PendingHandoffView | null;
};

export function createSnapshotFor(deps: SnapshotForDeps): (clientId: string | undefined) => Snapshot {
	const {
		state,
		clientView,
		now,
		canvasOf,
		canvasRunningNodeOf,
		canvasRunningParentOf,
		canvasHistoryOf,
		backgroundTasksOf,
		backgroundTaskCounts,
		pendingHandoffOf,
	} = deps;
	return (clientId) =>
		buildSnapshot(state, undefined, clientView.activeFor(clientId, state.activeId), {
			includeProjects: clientView.needsProjects(clientId, state.piProjectsVersion, now()),
			...(canvasOf ? { canvasOf } : {}),
			...(canvasRunningNodeOf ? { canvasRunningNodeOf } : {}),
			...(canvasRunningParentOf ? { canvasRunningParentOf } : {}),
			...(canvasHistoryOf ? { canvasHistoryOf } : {}),
			...(backgroundTasksOf ? { backgroundTasksOf } : {}),
			...(backgroundTaskCounts ? { backgroundTaskCounts } : {}),
			...(pendingHandoffOf ? { pendingHandoffOf } : {}),
		});
}
