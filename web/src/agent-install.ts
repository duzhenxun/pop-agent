/**
 * 全局 Agent 安装 / 卸载串行队列状态机（与 `toast.ts` / `image-viewer.ts` 同构）。
 *
 * 设计要点：
 *   1. 顶层 Host 挂在 `App.tsx`，最小化到后台或关闭设置页时 PTY 不会被卸载；
 *   2. `confirm`（确认弹窗）与 `items`（执行队列）完全分离：已有任务正在后台跑时，
 *      再点其他 Agent 的安装/卸载只弹出排队确认提示，绝不打断或杀掉正在进行的安装；
 *   3. 队列严格 FIFO 串行执行：当前任务命令结束（或用户手动确认完成 / 停止）后自动推进下一项，
 *      排队中的任意一项都可以随时单独取消。
 */
export type AgentInstallMode = "install" | "uninstall" | "login";
export type AgentInstallStatus = "running" | "queued" | "done" | "failed";

export type AgentInstallRequest = {
	engine: { name: string; label: string };
	mode: AgentInstallMode;
	command: string;
	afterInstall?: string;
	/** 仅在当前没有任何运行中任务时生效；有任务在跑时一律先弹排队提示确认 */
	autoStart?: boolean;
};

export type AgentInstallItem = {
	id: string;
	/** 写入终端完成标记的短 token，用于准确匹配命令退出码 */
	token: string;
	engine: { name: string; label: string };
	mode: AgentInstallMode;
	command: string;
	afterInstall?: string;
	status: AgentInstallStatus;
	exitCode?: number;
};

export type AgentInstallState = {
	/** 待确认弹窗（不会影响正在运行的队列任务） */
	confirm: Omit<AgentInstallRequest, "autoStart"> | null;
	/** 队列列表：最多 1 个 running，其余为 queued / done / failed */
	items: AgentInstallItem[];
	/** 终端窗口当前显示的 finished 项 id（全部跑完且窗口未最小化时保留输出供查看） */
	viewingId: string | null;
	/** 终端窗口是否最小化为右下角悬浮胶囊 */
	minimized: boolean;
	/** 右下角胶囊的排队列表浮层是否展开 */
	queueOpen: boolean;
	/** 重复点击当前运行中项时递增，触发恢复窗口 */
	restoreSeq: number;
};

type StateListener = (state: AgentInstallState) => void;
type ChangedListener = () => void;

let state: AgentInstallState = {
	confirm: null,
	items: [],
	viewingId: null,
	minimized: false,
	queueOpen: false,
	restoreSeq: 0,
};

const stateListeners = new Set<StateListener>();
const changedListeners = new Set<ChangedListener>();

function emitState(): void {
	for (const listener of stateListeners) listener(state);
}

function setState(patch: Partial<AgentInstallState>): void {
	state = { ...state, ...patch };
	emitState();
}

function makeToken(): string {
	return `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
}

function makeItem(req: Omit<AgentInstallRequest, "autoStart">, status: "running" | "queued"): AgentInstallItem {
	const token = makeToken();
	return {
		id: `agent-${req.mode}-${req.engine.name}-${token}`,
		token,
		engine: req.engine,
		mode: req.mode,
		command: req.command,
		afterInstall: req.afterInstall,
		status,
	};
}

/** 构造带退出码哨兵的终端命令（printf 模板不含实际 token，不会误匹配命令回显） */
export function buildWrappedInstallCommand(command: string, token: string): string {
	return `${command}; printf '\\n[pop-agent:%s] exit=%d\\n' '${token}' "$?"`;
}

export function getRunningInstall(s: AgentInstallState = state): AgentInstallItem | null {
	return s.items.find((item) => item.status === "running") ?? null;
}

export function getQueuedInstalls(s: AgentInstallState = state): AgentInstallItem[] {
	return s.items.filter((item) => item.status === "queued");
}

export function getAgentInstallState(): AgentInstallState {
	return state;
}

export function subscribeAgentInstall(listener: StateListener): () => void {
	stateListeners.add(listener);
	return () => {
		stateListeners.delete(listener);
	};
}

/** 安装 / 卸载结束或重新检测通过后广播，让设置页 / 引擎面板静默刷新 `/api/engines` */
export function notifyAgentInstallChanged(): void {
	for (const listener of changedListeners) listener();
}

export function onAgentInstallChanged(listener: ChangedListener): () => void {
	changedListeners.add(listener);
	return () => {
		changedListeners.delete(listener);
	};
}

/**
 * 发起安装 / 卸载请求：
 *   - 若该 Agent 正在运行（同模式）：直接唤起它的终端窗口，绝不重开；
 *   - 若该 Agent 已在排队中：展开队列列表展示位置，不重复入队；
 *   - 若当前无运行中任务且 `autoStart` 为真：直接开始运行；
 *   - 否则打开确认弹窗（当前有任务在跑时会提示将排在队尾，不打断前一个）。
 */
export function requestAgentInstall(req: AgentInstallRequest): void {
	const running = getRunningInstall();
	if (running && running.engine.name === req.engine.name && running.mode === req.mode) {
		setState({
			confirm: null,
			minimized: false,
			queueOpen: false,
			viewingId: running.id,
			restoreSeq: state.restoreSeq + 1,
		});
		return;
	}
	const alreadyQueued = state.items.find(
		(item) => item.status === "queued" && item.engine.name === req.engine.name && item.mode === req.mode,
	);
	if (alreadyQueued) {
		setState({
			confirm: null,
			queueOpen: state.minimized ? true : state.queueOpen,
			restoreSeq: state.restoreSeq + 1,
		});
		return;
	}
	if (!running && req.autoStart) {
		const item = makeItem(req, "running");
		// 清理上一轮已经结束且无人查看的旧记录，保持列表清爽
		const activeOnly = state.items.filter((x) => x.status === "running" || x.status === "queued");
		setState({
			confirm: null,
			items: [...activeOnly, item],
			viewingId: item.id,
			minimized: false,
			queueOpen: false,
		});
		return;
	}
	setState({
		confirm: {
			engine: req.engine,
			mode: req.mode,
			command: req.command,
			afterInstall: req.afterInstall,
		},
	});
}

/** 关闭确认弹窗（不影响后台队列） */
export function dismissAgentInstallConfirm(): void {
	if (!state.confirm) return;
	setState({ confirm: null });
}

/** 用户在确认弹窗点「安装 / 确认卸载 / 加入队列」 */
export function confirmAgentInstall(): void {
	const req = state.confirm;
	if (!req) return;
	const running = getRunningInstall();
	if (running) {
		// 再次去重防御
		const dup = state.items.find(
			(item) =>
				(item.status === "running" || item.status === "queued") &&
				item.engine.name === req.engine.name &&
				item.mode === req.mode,
		);
		if (dup) {
			setState({ confirm: null });
			return;
		}
		const queuedItem = makeItem(req, "queued");
		setState({
			confirm: null,
			items: [...state.items, queuedItem],
		});
		return;
	}
	const item = makeItem(req, "running");
	const activeOnly = state.items.filter((x) => x.status === "running" || x.status === "queued");
	setState({
		confirm: null,
		items: [...activeOnly, item],
		viewingId: item.id,
		minimized: false,
		queueOpen: false,
	});
}

/** 取消队列中尚未开始的某一项（绝不影响当前正在执行的任务） */
export function cancelQueuedInstall(itemId: string): void {
	const target = state.items.find((item) => item.id === itemId && item.status === "queued");
	if (!target) return;
	const nextItems = state.items.filter((item) => item.id !== itemId);
	setState({ items: nextItems });
}

/** 将下一项 queued 推进为 running（若有）；返回新 running 项 id 或 null */
function promoteNext(items: AgentInstallItem[]): { items: AgentInstallItem[]; nextRunningId: string | null } {
	const nextIdx = items.findIndex((item) => item.status === "queued");
	if (nextIdx === -1) return { items, nextRunningId: null };
	const promoted: AgentInstallItem = { ...items[nextIdx]!, status: "running" };
	const nextItems = items.slice();
	nextItems[nextIdx] = promoted;
	return { items: nextItems, nextRunningId: promoted.id };
}

/** 当前运行中的任务命令已结束（检测到退出码或用户点「完成，重新检测」通过） */
export function finishRunningInstall(itemId: string, exitCode: number): void {
	const idx = state.items.findIndex((item) => item.id === itemId && item.status === "running");
	if (idx === -1) return;
	const updated: AgentInstallItem = {
		...state.items[idx]!,
		status: exitCode === 0 ? "done" : "failed",
		exitCode,
	};
	const draft = state.items.slice();
	draft[idx] = updated;
	const { items, nextRunningId } = promoteNext(draft);
	setState({
		items,
		// 有下一项时自动切到下一项执行（维持当前最小化状态，不突然弹窗打断用户）；
		// 全部结束时若窗口正开着，保留当前这项的终端输出供用户看清结果
		viewingId: nextRunningId ?? (state.minimized ? null : updated.id),
	});
	notifyAgentInstallChanged();
}

/** 停止当前正在运行的任务（如有排队项，自动开始下一项；无排队项则收尾关闭） */
export function stopRunningInstall(itemId?: string): void {
	const running = itemId
		? state.items.find((item) => item.id === itemId && item.status === "running")
		: getRunningInstall();
	if (!running) {
		closeAgentInstallModal();
		return;
	}
	const remaining = state.items.filter((item) => item.id !== running.id);
	const { items, nextRunningId } = promoteNext(remaining);
	const hasAny = items.length > 0;
	setState({
		items,
		viewingId: nextRunningId,
		minimized: hasAny ? state.minimized : false,
		queueOpen: hasAny ? state.queueOpen : false,
	});
	notifyAgentInstallChanged();
}

/** 关闭终端窗口（若没有正在运行或排队的项，顺便清空已结束列表） */
export function closeAgentInstallModal(): void {
	const hasActive = state.items.some((item) => item.status === "running" || item.status === "queued");
	if (hasActive) {
		setState({ minimized: true });
		return;
	}
	setState({
		items: [],
		viewingId: null,
		minimized: false,
		queueOpen: false,
	});
	notifyAgentInstallChanged();
}

/** 清空所有已结束记录（或在无运行项时关闭整个胶囊） */
export function dismissFinishedInstalls(): void {
	const activeOnly = state.items.filter((item) => item.status === "running" || item.status === "queued");
	setState({
		items: activeOnly,
		viewingId: activeOnly.find((item) => item.status === "running")?.id ?? null,
		minimized: activeOnly.length > 0 ? state.minimized : false,
		queueOpen: activeOnly.length > 0 ? state.queueOpen : false,
	});
}

export function setAgentInstallMinimized(minimized: boolean): void {
	const running = getRunningInstall();
	setState({
		minimized,
		queueOpen: minimized ? state.queueOpen : false,
		viewingId: !minimized ? (running?.id ?? state.viewingId ?? state.items[state.items.length - 1]?.id ?? null) : state.viewingId,
	});
}

export function setAgentInstallQueueOpen(queueOpen: boolean): void {
	setState({ queueOpen });
}
