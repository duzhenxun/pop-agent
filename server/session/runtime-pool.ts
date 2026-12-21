/**
 * 多引擎独立 Runtime 池 + 每标签页独立引擎视图。
 *
 * 目标：
 *   1. 每个引擎（pi / codex / agy / dsh / opencode / claude）各自拥有独立的
 *      Runtime 实例、状态机、在飞回合与审批队列 —— 切引擎不再拒绝、不再 dispose 旧引擎、
 *      也不清空旧引擎状态；原引擎继续在后台运行，切回去无缝接着看；
 *   2. 每个浏览器标签页（按 `clientId` 区分，ADR-0033）各自记住自己正在看哪个引擎 ——
 *      两个标签页可以同时看不同引擎、同时跑任务，互不抢视图、不串事件；
 *   3. 跨引擎运行态感知：任何引擎的「运行中会话数 / 是否等待审批」变化时，都会同步给
 *      其它有在线客户端的引擎，让顶栏切换器实时标出后台在跑或待审批的引擎。
 */
import type { EngineCatalog, EngineEntry } from "../engine/catalog.js";
import { createEngineVersionProber } from "../engine/engine-versions.js";
import type { Sink } from "../http/live-routes.js";
import type { Snapshot } from "../protocol.js";
import { createSender, type OutFrame } from "../snapshot/sender.js";
import type { ServerState } from "../snapshot/state.js";
import { canonicalCwd } from "../util/canonical-cwd.js";
import type { Result, Runtime, RuntimeEmit } from "./runtime-types.js";

type WorkspaceBusyChecker = (mainCheckoutPath: string, excludeConversationId?: string) => boolean;

/** 每个由 RuntimePool 创建的 Runtime 实例对应的跨引擎主仓占用检查器 */
const workspaceBusyCheckers = new WeakMap<Runtime, WorkspaceBusyChecker>();

/** 纯函数：检查单个 ServerState 里是否有其它正在运行回合的会话精确占用指定主仓路径 */
export function isMainCheckoutRunningInState(
	state: ServerState,
	repoRoot: string,
	excludeConversationId?: string,
): boolean {
	const target = canonicalCwd(repoRoot);
	if (target === "") return false;
	for (const [convId, entry] of Object.entries(state.runningByConversation)) {
		if (excludeConversationId !== undefined && convId === excludeConversationId) continue;
		if (entry.status === "idle") continue;
		const conv = state.conversations.find((item) => item.id === convId);
		const convWs = conv?.workspace ?? state.filesRootByConversation[convId];
		if (!convWs) continue;
		if (canonicalCwd(convWs) === target) return true;
	}
	return false;
}

/** 供 Runtime 内部调用：若已绑定 RuntimePool 则跨全部引擎检查主仓占用，否则只检查自身状态 */
export function isWorkspaceRunningForRuntime(
	runtime: Runtime | null,
	fallbackState: ServerState,
	repoRoot: string,
	excludeConversationId?: string,
): boolean {
	const checker = runtime ? workspaceBusyCheckers.get(runtime) : undefined;
	if (checker) return checker(repoRoot, excludeConversationId);
	return isMainCheckoutRunningInState(fallbackState, repoRoot, excludeConversationId);
}

const MAX_CLIENT_ENGINES = 200;

type Sender = ReturnType<typeof createSender>;

type EngineSlot = {
	name: string;
	entry: EngineEntry;
	runtime: Runtime;
	sender: Sender;
	initPromise: Promise<void> | null;
	initialized: boolean;
};

type SlowSnapshotInfo = {
	engine: string;
	clients: number;
	bytes: number;
	ms: number;
	messages: number;
	conversationId: string | null;
};

export type RuntimePoolOptions = {
	defaultEngine: string;
	catalog: EngineCatalog;
	sinks: Map<string, Sink>;
	windowMs?: number;
	createForEngine: (entry: EngineEntry, emit: RuntimeEmit) => Runtime;
	onSlowSnapshot?: (info: SlowSnapshotInfo) => void;
	onStartupInfo?: (text: string) => void;
	/** 用户切换引擎后通知宿主持久化默认引擎，重启时自动沿用 */
	onDefaultEngineChange?: (engineName: string) => void;
};

export type RuntimePool = {
	/** 启动初始化默认引擎 + 后台探测一次全引擎 CLI 版本 */
	initDefault(): Promise<Runtime>;
	/** 按引擎名取（或懒建）对应 Runtime；不触发初始化以外的副作用 */
	forEngine(engineName: string): Runtime;
	/** 按引擎名取对应 Runtime 并等待初始化完成（用于跨引擎定时任务执行与候选项查询；不存在时抛错不回落） */
	readyEngine(engineName: string): Promise<Runtime>;
	/** 查该客户端当前绑定了哪个引擎 */
	engineOf(clientId?: string): string;
	/** 按客户端取它当前所看引擎的 Runtime */
	forClient(clientId?: string): Runtime;
	/** 当前所有已实例化的 Runtime */
	all(): Runtime[];
	/** 按会话 id 反查它归属哪个已实例化引擎（给后台任务通知、画布、工作区查询用） */
	findByConversation(conversationId: string): Runtime | null;
	/** 跨全池检查指定主仓库路径当前是否有其它会话正在运行回合（不含独立 linked worktree 会话） */
	isRepoBusyAcrossPool(repoRoot: string, excludeConversationId?: string): boolean;
	/** WS/SSE 建立连接时调用：按 `?engine=` 绑定客户端引擎视图（不覆盖已有会话） */
	bindClientEngine(clientId: string, requestedEngine?: string | null): void;
	/** 单个客户端切换引擎：只切这个标签页的视图，不动其它标签页，也不停旧引擎 */
	setClientEngine(
		clientId: string | undefined,
		targetName: string,
		options?: { push?: boolean },
	): Promise<Result>;
	/** 生成带全池实时版本 / 运行态 / 待审批角标的客户端快照 */
	snapshotFor(clientId: string): Snapshot;
	/** 客户端连接追踪器（给 WS / SSE 路由用） */
	clientTracker: {
		bindEngine: (clientId: string, engine: string | null) => void;
		setSlim: (clientId: string, slim: boolean) => void;
		drop: (clientId: string) => void;
	};
	/** 某引擎改了全局设置后，同步内存副本给其它已创建引擎 */
	syncSettingsFrom(sourceEngine: string): void;
	/** 某引擎增删改 Bot 模板或 Bot 会话后，跨全池同步设置、模板与 Bot 会话清单 */
	syncBotsFrom(sourceEngine: string): void;
	/** 刷新所有已创建引擎的模型规格 */
	refreshAllModelSpecs(): Promise<void>;
	/** 向所有已创建且有在线客户端的引擎推一帧快照（画布/后台任务变更用） */
	pushAllSnapshots(): void;
	/** 向指定客户端发送该引擎的最新一帧快照（给 get_state 用） */
	pushSnapshotForClient(clientId?: string): void;
	/** 立即刷出指定客户端所在引擎的待发快照 */
	flushForClient(clientId: string | undefined, now: number): void;
	/** 驱动全部引擎的快照节流器 */
	tick(now: number): void;
	/** 关机前把所有引擎待发快照刷出 */
	flush(now: number): void;
	/** 优雅关闭所有已创建引擎资源 */
	disposeAll(): Promise<void>;
};

export function createRuntimePool(options: RuntimePoolOptions): RuntimePool {
	const slots = new Map<string, EngineSlot>();
	/** clientId → 当前所看引擎名（断线保留，LRU 上限 200） */
	const clientEngines = new Map<string, string>();
	/** 开启 slim=1 的在线客户端集合（切引擎时自动同步给目标 Runtime） */
	const slimClients = new Set<string>();
	/** 各引擎最近一次推送时的运行摘要 `${runningCount}:${pendingApproval ? 1 : 0}` */
	const activityKeys = new Map<string, string>();
	/** 进程内唯一一份版本表（避免每个引擎 Runtime 重复 spawn `--version`） */
	const engineVersions = createEngineVersionProber({
		descriptors: () => options.catalog.descriptors(),
		onLog: (text) => options.onStartupInfo?.(text),
	});
	let versionCache: Record<string, string | null> = {};
	/** 新打开且没带 `?engine=` 的标签页默认进入哪个引擎 */
	let preferredDefault = options.defaultEngine;

	const rememberClientEngine = (clientId: string, engineName: string): void => {
		clientEngines.delete(clientId);
		clientEngines.set(clientId, engineName);
		if (clientEngines.size > MAX_CLIENT_ENGINES) {
			const oldest = clientEngines.keys().next().value;
			if (oldest !== undefined) clientEngines.delete(oldest);
		}
	};

	const engineOf = (clientId?: string): string => {
		if (!clientId) return preferredDefault;
		const existing = clientEngines.get(clientId);
		if (existing && options.catalog.get(existing)) return existing;
		rememberClientEngine(clientId, preferredDefault);
		return preferredDefault;
	};

	const clientsViewing = (engineName: string): string[] => {
		const ids: string[] = [];
		for (const clientId of options.sinks.keys()) {
			if (engineOf(clientId) === engineName) ids.push(clientId);
		}
		return ids;
	};

	const syncHandshakeVersion = (slot: EngineSlot): void => {
		const live = slot.runtime.state().versions.engine ?? slot.entry.engine.version?.() ?? null;
		if (!live) return;
		engineVersions.remember(slot.name, live);
		if (versionCache[slot.name] !== live) {
			versionCache = { ...versionCache, [slot.name]: live };
		}
	};

	const activityOf = (slot: EngineSlot): { runningCount: number; pendingApproval: boolean } => {
		const state = slot.runtime.state();
		return {
			runningCount: Object.keys(state.runningByConversation).length,
			pendingApproval: state.pendingApproval !== null,
		};
	};

	const decorateSnapshot = (snapshot: Snapshot): Snapshot => {
		const engines = snapshot.engines.map((item) => {
			const slot = slots.get(item.name);
			const liveVersion = slot ? (slot.runtime.state().versions.engine ?? slot.entry.engine.version?.() ?? null) : null;
			const version = liveVersion ?? versionCache[item.name] ?? item.version ?? null;
			const activity = slot ? activityOf(slot) : { runningCount: 0, pendingApproval: false };
			return {
				...item,
				version,
				runningCount: activity.runningCount,
				pendingApproval: activity.pendingApproval,
			};
		});
		return { ...snapshot, engines };
	};

	const fanOutForEngine = (engineName: string, fallbackSnapshot: Snapshot): void => {
		const slot = slots.get(engineName);
		if (!slot) return;
		syncHandshakeVersion(slot);
		const viewers = clientsViewing(engineName);
		if (viewers.length === 0) return;

		const startedAt = performance.now();
		let bytes = 0;
		for (const clientId of viewers) {
			const sink = options.sinks.get(clientId);
			if (!sink) continue;
			const snapshot = decorateSnapshot(slot.runtime.snapshotFor(clientId));
			const payload = JSON.stringify({ type: "event", event: "snapshot", snapshot });
			bytes += payload.length;
			sink(payload);
		}
		const ms = Math.round(performance.now() - startedAt);
		options.onSlowSnapshot?.({
			engine: engineName,
			clients: viewers.length,
			bytes,
			ms,
			messages: fallbackSnapshot.active.messages.length,
			conversationId: fallbackSnapshot.active.conversationId,
		});
	};

	const broadcastForEngine = (engineName: string, payload: string): void => {
		for (const clientId of clientsViewing(engineName)) {
			options.sinks.get(clientId)?.(payload);
		}
	};

	const notifyOtherEnginesIfActivityChanged = (engineName: string, slot: EngineSlot): void => {
		const { runningCount, pendingApproval } = activityOf(slot);
		const key = `${runningCount}:${pendingApproval ? 1 : 0}`;
		if (activityKeys.get(engineName) === key) return;
		activityKeys.set(engineName, key);
		for (const [otherName, otherSlot] of slots) {
			if (otherName === engineName) continue;
			if (clientsViewing(otherName).length === 0) continue;
			otherSlot.sender.pushSnapshot(otherSlot.runtime.snapshotFor(undefined));
		}
	};

	const isRepoBusyAcrossPool = (repoRoot: string, excludeConversationId?: string): boolean => {
		const target = canonicalCwd(repoRoot);
		if (target === "") return false;
		for (const slot of slots.values()) {
			if (isMainCheckoutRunningInState(slot.runtime.state(), target, excludeConversationId)) {
				return true;
			}
		}
		return false;
	};

	const ensureSlot = (requestedName: string): EngineSlot => {
		const existing = slots.get(requestedName);
		if (existing) return existing;

		const entry = options.catalog.get(requestedName) ?? options.catalog.get(options.defaultEngine);
		if (!entry) throw new Error(`引擎目录里找不到引擎：${requestedName}`);
		const name = entry.descriptor.name;
		const resolvedExisting = slots.get(name);
		if (resolvedExisting) return resolvedExisting;

		const sender = createSender({
			...(options.windowMs !== undefined ? { windowMs: options.windowMs } : {}),
			send: (frame: OutFrame) => {
				if (frame.kind === "snapshot") fanOutForEngine(name, frame.snapshot);
			},
		});

		const slotRef: { current: EngineSlot | null } = { current: null };
		const emit: RuntimeEmit = {
			snapshot: (snapshot) => {
				const slot = slotRef.current;
				if (slot) {
					syncHandshakeVersion(slot);
					notifyOtherEnginesIfActivityChanged(name, slot);
				}
				if (clientsViewing(name).length > 0) sender.pushSnapshot(snapshot);
			},
			event: (event) => {
				broadcastForEngine(name, JSON.stringify(event));
			},
		};

		const runtime = options.createForEngine(entry, emit);
		workspaceBusyCheckers.set(runtime, isRepoBusyAcrossPool);
		const slot: EngineSlot = {
			name,
			entry,
			runtime,
			sender,
			initPromise: null,
			initialized: false,
		};
		slotRef.current = slot;
		slots.set(name, slot);
		activityKeys.set(name, "0:0");
		syncHandshakeVersion(slot);
		return slot;
	};

	const ensureInit = (slot: EngineSlot): Promise<void> => {
		if (slot.initPromise) return slot.initPromise;
		slot.initPromise = slot.runtime
			.init()
			.then(() => {
				slot.initialized = true;
				syncHandshakeVersion(slot);
				// 初始化完毕（模型、历史会话就绪）：推给正在看这个引擎的客户端
				if (clientsViewing(slot.name).length > 0) {
					slot.sender.pushSnapshot(slot.runtime.snapshotFor(undefined));
				}
			})
			.catch((error) => {
				// 初始化失败允许下次切换再重试
				slot.initPromise = null;
				const message = error instanceof Error ? error.message : String(error);
				slot.runtime.notify(`初始化 ${slot.entry.descriptor.label} 失败：${message}`, "warn");
			});
		return slot.initPromise;
	};

	const pushSnapshotToClient = (clientId: string, slot: EngineSlot): void => {
		const sink = options.sinks.get(clientId);
		if (!sink) return;
		const snapshot = decorateSnapshot(slot.runtime.snapshotFor(clientId));
		sink(JSON.stringify({ type: "event", event: "snapshot", snapshot }));
	};

	const syncSlimToSlot = (clientId: string, slot: EngineSlot): void => {
		if (slimClients.has(clientId)) slot.runtime.clientView.setSlim(clientId, true);
	};

	const bindClientEngine = (clientId: string, requestedEngine?: string | null): void => {
		const trimmed = typeof requestedEngine === "string" ? requestedEngine.trim() : "";
		if (trimmed !== "" && options.catalog.get(trimmed)) {
			rememberClientEngine(clientId, trimmed);
			const slot = ensureSlot(trimmed);
			syncSlimToSlot(clientId, slot);
			void ensureInit(slot);
			return;
		}
		const target = engineOf(clientId);
		const slot = ensureSlot(target);
		syncSlimToSlot(clientId, slot);
		void ensureInit(slot);
	};

	return {
		async initDefault() {
			const slot = ensureSlot(options.defaultEngine);
			await ensureInit(slot);
			// 全引擎 CLI 版本只在进程级后台探测一次；探完推给所有在线客户端
			void engineVersions
				.refresh()
				.then((map) => {
					versionCache = { ...map, ...versionCache };
					for (const each of slots.values()) {
						if (clientsViewing(each.name).length > 0) {
							each.sender.pushSnapshot(each.runtime.snapshotFor(undefined));
						}
					}
				})
				.catch(() => undefined);
			return slot.runtime;
		},

		forEngine(engineName) {
			const slot = ensureSlot(engineName);
			void ensureInit(slot);
			return slot.runtime;
		},

		async readyEngine(engineName) {
			const entry = options.catalog.get(engineName);
			if (!entry) throw new Error(`找不到所属 Agent：${engineName}`);
			const slot = ensureSlot(entry.descriptor.name);
			await ensureInit(slot);
			if (!slot.initialized) throw new Error(`初始化 ${entry.descriptor.label} 失败`);
			return slot.runtime;
		},

		engineOf,

		forClient(clientId) {
			const slot = ensureSlot(engineOf(clientId));
			void ensureInit(slot);
			return slot.runtime;
		},

		all() {
			return [...slots.values()].map((slot) => slot.runtime);
		},

		findByConversation(conversationId) {
			for (const slot of slots.values()) {
				const state = slot.runtime.state();
				if (state.conversations.some((item) => item.id === conversationId)) return slot.runtime;
				if (state.filesRootByConversation[conversationId]) return slot.runtime;
			}
			for (const slot of slots.values()) {
				const state = slot.runtime.state();
				if (state.piProjects.some((project) => project.sessions.some((session) => session.id === conversationId))) {
					return slot.runtime;
				}
				if (state.botSessions.some((session) => session.id === conversationId)) {
					return slot.runtime;
				}
				if (state.botGroupSessions.some((session) => session.id === conversationId)) {
					return slot.runtime;
				}
			}
			return null;
		},

		isRepoBusyAcrossPool,

		bindClientEngine,

		async setClientEngine(clientId, targetName, switchOptions) {
			const entry = options.catalog.get(targetName);
			if (!entry) {
				return { ok: false, error: { code: "engine.unknown", message: `没有这个引擎：${targetName}` } };
			}
			const prevEngineName = clientId ? engineOf(clientId) : null;
			const prevSlot = prevEngineName ? slots.get(prevEngineName) : null;
			const prevBotConvId =
				clientId && prevSlot
					? (() => {
							const active = prevSlot.runtime.clientView.activeFor(clientId, null);
							return active && prevSlot.runtime.isBotSession(active) ? active : null;
						})()
					: null;
			const resolvedName = entry.descriptor.name;
			const slot = ensureSlot(resolvedName);
			preferredDefault = resolvedName;
			options.onDefaultEngineChange?.(resolvedName);

			if (clientId) {
				rememberClientEngine(clientId, resolvedName);
				// 只清 slim/projectsSent 缓存，保留该标签页在这个引擎原本看过的 active 会话；
				// 下一步推首帧时会自动带上新引擎完整的 piProjects。
				slot.runtime.clientView.drop(clientId);
				syncSlimToSlot(clientId, slot);
			}

			// 若切引擎前该标签页正在看一条常驻 Bot 会话：在目标引擎里平滑承接同一条 Bot 会话，做到画面零跳变
			if (clientId && prevBotConvId) {
				if (!slot.initialized) await ensureInit(slot);
				await slot.runtime.switchConversation(prevBotConvId, clientId).catch(() => undefined);
			}

			// 立刻推一帧给该标签页（不阻塞 UI），同时后台确保初始化 / 刷新会话清单；
			// 跨引擎分叉等紧接着要建新会话并写入带入消息的场景可传 `push: false`，避免先推一帧 active=null 的空白快照。
			if (clientId && switchOptions?.push !== false) pushSnapshotToClient(clientId, slot);

			if (!slot.initialized) {
				void ensureInit(slot);
			} else {
				void slot.runtime.refreshPiSessions().catch(() => undefined);
			}

			return { ok: true };
		},

		snapshotFor(clientId) {
			const slot = ensureSlot(engineOf(clientId));
			syncSlimToSlot(clientId, slot);
			void ensureInit(slot);
			return decorateSnapshot(slot.runtime.snapshotFor(clientId));
		},

		clientTracker: {
			bindEngine: (clientId, engine) => bindClientEngine(clientId, engine),
			setSlim: (clientId, slim) => {
				if (slim) slimClients.add(clientId);
				else slimClients.delete(clientId);
				const slot = ensureSlot(engineOf(clientId));
				slot.runtime.clientView.setSlim(clientId, slim);
			},
			drop: (clientId) => {
				slimClients.delete(clientId);
				const engineName = clientEngines.get(clientId);
				if (engineName) slots.get(engineName)?.runtime.clientView.drop(clientId);
			},
		},

		syncSettingsFrom(sourceEngine) {
			const source = slots.get(sourceEngine);
			if (!source) return;
			const nextSettings = source.runtime.state().settings;
			for (const [name, slot] of slots) {
				if (name === sourceEngine) continue;
				slot.runtime.syncSettings(nextSettings);
			}
		},

		syncBotsFrom(sourceEngine) {
			const source = slots.get(sourceEngine);
			if (source) {
				const nextSettings = source.runtime.state().settings;
				for (const [name, slot] of slots) {
					if (name !== sourceEngine) slot.runtime.syncSettings(nextSettings);
					slot.runtime.syncSubagentProfiles();
					void slot.runtime.refreshBotSessions();
				}
			}
		},

		async refreshAllModelSpecs() {
			await Promise.all([...slots.values()].map((slot) => slot.runtime.refreshModelSpecs().catch(() => undefined)));
		},

		pushAllSnapshots() {
			for (const slot of slots.values()) {
				if (clientsViewing(slot.name).length > 0) {
					slot.sender.pushSnapshot(slot.runtime.snapshotFor(undefined));
				}
			}
		},

		pushSnapshotForClient(clientId) {
			const slot = ensureSlot(engineOf(clientId));
			if (clientId && options.sinks.has(clientId)) {
				pushSnapshotToClient(clientId, slot);
				return;
			}
			slot.sender.pushSnapshot(slot.runtime.snapshotFor(clientId));
		},

		flushForClient(clientId, now) {
			const slot = slots.get(engineOf(clientId));
			slot?.sender.flush(now);
		},

		tick(now) {
			for (const slot of slots.values()) slot.sender.tick(now);
		},

		flush(now) {
			for (const slot of slots.values()) slot.sender.flush(now);
		},

		async disposeAll() {
			await Promise.all(
				[...slots.values()].map((slot) => Promise.resolve(slot.entry.engine.dispose?.()).catch(() => undefined)),
			);
		},
	};
}
