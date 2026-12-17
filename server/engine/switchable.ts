/**
 * 可热切换的引擎槽（顶栏「智能体引擎」切换 + 跨引擎常驻 Bot 路由底座）。
 *
 * 职责：
 *   1. `createSwitchableEngine`：向 runtime 下游暴露稳定的 `EnginePort` 代理；普通会话走当前主引擎，
 *      常驻 Bot 会话按该会话/Bot 配置的引擎名（默认 `pi`，也可指定 `agy`/`codex`/`claude`/`opencode`/`dsh`）
 *      透明路由到对应引擎；
 *   2. `createSharedBotEngine`：多个主引擎 Runtime 共享同一底层引擎实例时的审批多路复用器，
 *      按发起会话与群聊 `approvalConversationId` 将审批回调精准路由回所属 Runtime，避免互相覆盖。
 */
import type { ApprovalHandler, EngineOpenOptions, EnginePort, EngineSessionOptions } from "./port.js";

export type SwitchableEngine = {
	/** 恒定引用：传给所有下游模块的就是它 */
	port: EnginePort;
	/** 换掉背后真正的主引擎（调用方持有的引用不变；常驻 botEngine 不受影响） */
	use: (engine: EnginePort) => void;
	/** 当前主引擎（诊断 / 需要身份比较时用） */
	current: () => EnginePort;
	/** 独立常驻默认 Bot 引擎（Pi，未配置时为 null） */
	botEngine: () => EnginePort | null;
	/** 按引擎名解析 Bot 可用的执行引擎（未指定或为 pi 时返回默认 botEngine） */
	botEngineFor: (engineName?: string | null) => EnginePort | null;
};

export type SwitchableEngineOptions = {
	/** 独立常驻默认 Bot 引擎（Pi）：不随顶栏主引擎切换而释放或重建 */
	botEngine?: EnginePort | null;
	/** 按引擎名解析任意引擎的 per-runtime 代理（支持 Agy / Codex / Claude / OpenCode / DSH 等跨引擎 Bot） */
	botEngineFor?: (engineName: string) => EnginePort | null;
	/** 判断给定 sessionId 是否属于常驻 Bot 会话 */
	isBotSession?: (sessionId: string) => boolean;
	/** 根据 botId 解析该 Bot 配置的目标执行引擎名（缺省 "pi"） */
	engineNameForBotId?: (botId: string) => string;
	/** 根据已存在 Bot 会话的 sessionId 解析其绑定的执行引擎名（缺省 "pi"） */
	engineNameForBotSession?: (sessionId: string) => string;
	/** 新建 Bot 会话时立刻登记 sessionId、botId 与目标引擎名 */
	onBotSessionCreated?: (sessionId: string, botId: string, engineName: string) => void;
};

/** 第一个参数就是 sessionId 的 EnginePort 方法集合：命中 isBotSession 时自动路由到对应 Bot 引擎 */
const SESSION_FIRST_ARG_METHODS = new Set<string | symbol>([
	"sendMessage",
	"interrupt",
	"readTranscript",
	"readUiMessages",
	"closeSession",
	"parkSession",
	"deleteSession",
	"renameSession",
	"moveSession",
	"persistSession",
	"switchModel",
	"currentModel",
	"sessionModel",
	"sessionStats",
	"setThinkingLevel",
	"getThinkingLevel",
	"listThinkingLevels",
	"currentThinkingLevel",
	"availableThinkingLevels",
	"refreshResources",
	"inspectSystemPrompt",
	"exportHtml",
]);

export function createSwitchableEngine(
	first: EnginePort,
	options: SwitchableEngineOptions = {},
): SwitchableEngine {
	let current = first;
	const bot = options.botEngine ?? null;
	let approvalHandler: ApprovalHandler | null = null;
	const resolvedBotEngines = new Map<string, EnginePort>();
	const boundApprovalEngines = new WeakSet<EnginePort>();

	const bindApprovalIfNeeded = (target: EnginePort | null): void => {
		if (!target || !approvalHandler || boundApprovalEngines.has(target)) return;
		boundApprovalEngines.add(target);
		target.setApprovalHandler(approvalHandler);
	};

	const resolveBotEngine = (rawEngineName?: string | null): EnginePort | null => {
		const name = (rawEngineName ?? "").trim().toLowerCase() || "pi";
		if (name === "pi") {
			bindApprovalIfNeeded(bot);
			return bot;
		}
		const cached = resolvedBotEngines.get(name);
		if (cached) {
			bindApprovalIfNeeded(cached);
			return cached;
		}
		const target = options.botEngineFor?.(name) ?? null;
		if (target) {
			resolvedBotEngines.set(name, target);
			bindApprovalIfNeeded(target);
			return target;
		}
		bindApprovalIfNeeded(bot);
		return bot;
	};

	const isBot = (sessionId: unknown): boolean =>
		(bot !== null || options.botEngineFor !== undefined) &&
		typeof sessionId === "string" &&
		sessionId !== "" &&
		Boolean(options.isBotSession?.(sessionId));

	const targetForBotSession = (sessionId: string): EnginePort => {
		const engineName = options.engineNameForBotSession?.(sessionId) ?? "pi";
		return resolveBotEngine(engineName) ?? current;
	};

	const port = new Proxy({} as EnginePort, {
		get(_target, property) {
			if (bot !== null || options.botEngineFor !== undefined) {
				if (property === "createSession") {
					return async (opts: EngineSessionOptions) => {
						if (opts?.botId) {
							const engineName = (options.engineNameForBotId?.(opts.botId) ?? "pi").trim().toLowerCase() || "pi";
							const target = resolveBotEngine(engineName) ?? current;
							const res = await target.createSession(opts);
							const actualId = res.sessionId ?? opts.sessionId;
							options.onBotSessionCreated?.(actualId, opts.botId, engineName);
							return res;
						}
						return current.createSession(opts);
					};
				}
				if (property === "openSession") {
					return (opts: EngineOpenOptions) => {
						const target = isBot(opts?.sessionId) ? targetForBotSession(opts.sessionId) : current;
						return target.openSession(opts);
					};
				}
				if (property === "setApprovalHandler") {
					return (handler: ApprovalHandler) => {
						approvalHandler = handler;
						current.setApprovalHandler(handler);
						boundApprovalEngines.add(current);
						if (bot && bot !== current) {
							bot.setApprovalHandler(handler);
							boundApprovalEngines.add(bot);
						}
						for (const engine of resolvedBotEngines.values()) {
							if (engine !== current && engine !== bot) {
								engine.setApprovalHandler(handler);
								boundApprovalEngines.add(engine);
							}
						}
					};
				}
				if (SESSION_FIRST_ARG_METHODS.has(property)) {
					const mainVal = (current as unknown as Record<string | symbol, unknown>)[property];
					const botVal = bot ? (bot as unknown as Record<string | symbol, unknown>)[property] : undefined;
					if (typeof mainVal !== "function" && typeof botVal !== "function" && !options.botEngineFor) {
						return mainVal;
					}
					return (...args: unknown[]) => {
						const target = isBot(args[0]) ? targetForBotSession(args[0] as string) : current;
						const fn = (target as unknown as Record<string | symbol, unknown>)[property];
						// 该集合内全是异步 EnginePort 方法：目标引擎未实现时返回已兑现的 Promise，
						// 避免调用方 `.catch(...)` 报 Cannot read properties of undefined (reading 'catch')。
						if (typeof fn !== "function") return Promise.resolve(undefined);
						return (fn as (...a: unknown[]) => unknown).apply(target, args);
					};
				}
			}
			const value = (current as unknown as Record<string | symbol, unknown>)[property];
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(current) : value;
		},
		has: (_target, property) => property in (current as unknown as object),
		ownKeys: () => Reflect.ownKeys(current as unknown as object),
		getOwnPropertyDescriptor: (_target, property) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(current as unknown as object, property);
			return descriptor ? { ...descriptor, configurable: true } : undefined;
		},
	});
	return {
		port,
		use: (engine) => {
			current = engine;
			bindApprovalIfNeeded(current);
		},
		current: () => current,
		botEngine: () => bot,
		botEngineFor: resolveBotEngine,
	};
}

export type SharedBotEngine = {
	/** 为单个引擎 Runtime 生成独立的代理视图，避免多引擎互相覆盖审批回调 */
	forRuntime: () => EnginePort;
};

/**
 * 多引擎 Runtime 池共享同一底层引擎实例时的审批多路复用器：
 *
 * 多个主引擎（pi / agy / codex / claude …）各自创建一份 `Runtime` 与审批桥，
 * 既可能是共享唯一 `botEngine`，也可能是 A 引擎标签页里的 Bot/群聊跨引擎调用 B 引擎。
 * 这里按发起会话与群聊 `approvalConversationId` 自动把审批回调精准路由回所属 `Runtime` 的审批桥，
 * 并统一将临时执行句柄 ID 归一化回真实群会话 ID。
 */
export function createSharedBotEngine(base: EnginePort): SharedBotEngine {
	let seq = 0;
	let installed = false;
	let lastRuntimeId: number | null = null;
	const handlers = new Map<number, ApprovalHandler>();
	const sessionOwners = new Map<string, number>();
	const conversationOwners = new Map<string, number>();
	const approvalConvBySession = new Map<string, string>();

	const dispatchApproval: ApprovalHandler = async (request) => {
		const rawCid = request.conversationId;
		const mappedCid = rawCid ? (approvalConvBySession.get(rawCid) ?? rawCid) : undefined;
		const ownerId =
			(rawCid ? sessionOwners.get(rawCid) : undefined) ??
			(mappedCid ? (sessionOwners.get(mappedCid) ?? conversationOwners.get(mappedCid)) : undefined) ??
			lastRuntimeId;
		const handler = ownerId !== null && ownerId !== undefined ? handlers.get(ownerId) : undefined;
		const normalizedReq = mappedCid && mappedCid !== rawCid ? { ...request, conversationId: mappedCid } : request;
		if (handler) return handler(normalizedReq);
		const fallback = handlers.values().next().value;
		return fallback ? fallback(normalizedReq) : "deny";
	};

	const ensureInstalled = (): void => {
		if (installed) return;
		installed = true;
		base.setApprovalHandler(dispatchApproval);
	};

	return {
		forRuntime() {
			const runtimeId = ++seq;
			return new Proxy({} as EnginePort, {
				get(_target, property) {
					if (property === "setApprovalHandler") {
						return (handler: ApprovalHandler) => {
							handlers.set(runtimeId, handler);
							if (lastRuntimeId === null) lastRuntimeId = runtimeId;
							ensureInstalled();
						};
					}
					if (property === "createSession") {
						return async (opts: EngineSessionOptions) => {
							lastRuntimeId = runtimeId;
							if (opts?.sessionId) sessionOwners.set(opts.sessionId, runtimeId);
							if (opts?.approvalConversationId) {
								conversationOwners.set(opts.approvalConversationId, runtimeId);
								if (opts.sessionId) approvalConvBySession.set(opts.sessionId, opts.approvalConversationId);
							}
							const res = await base.createSession(opts);
							const actualId = res.sessionId ?? opts?.sessionId;
							if (actualId) {
								sessionOwners.set(actualId, runtimeId);
								if (opts?.approvalConversationId) approvalConvBySession.set(actualId, opts.approvalConversationId);
							}
							return res;
						};
					}
					if (property === "openSession") {
						return (opts: EngineOpenOptions) => {
							lastRuntimeId = runtimeId;
							if (opts?.sessionId) sessionOwners.set(opts.sessionId, runtimeId);
							return base.openSession(opts);
						};
					}
					if (property === "sendMessage") {
						return (sessionId: string, ...rest: unknown[]) => {
							lastRuntimeId = runtimeId;
							if (typeof sessionId === "string" && sessionId) sessionOwners.set(sessionId, runtimeId);
							return (base.sendMessage as (...args: unknown[]) => unknown)(sessionId, ...rest);
						};
					}
					if (property === "closeSession" || property === "deleteSession") {
						const fn = (base as unknown as Record<string | symbol, unknown>)[property];
						if (typeof fn !== "function") return undefined;
						return (sessionId: string, ...rest: unknown[]) => {
							if (sessionOwners.get(sessionId) === runtimeId) sessionOwners.delete(sessionId);
							approvalConvBySession.delete(sessionId);
							return (fn as (...args: unknown[]) => unknown).call(base, sessionId, ...rest);
						};
					}
					const value = (base as unknown as Record<string | symbol, unknown>)[property];
					return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(base) : value;
				},
				has: (_target, property) => property in (base as unknown as object),
				ownKeys: () => Reflect.ownKeys(base as unknown as object),
				getOwnPropertyDescriptor: (_target, property) => {
					const descriptor = Reflect.getOwnPropertyDescriptor(base as unknown as object, property);
					return descriptor ? { ...descriptor, configurable: true } : undefined;
				},
			});
		},
	};
}
