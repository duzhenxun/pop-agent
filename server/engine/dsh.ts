/**
 * DSH（DeepSeek Harness）引擎适配 —— ACP 客户端实现 EnginePort（ADR-0037）。
 *
 * 映射一览（细节与实测依据见 dsh-map.ts 文件头）：
 *   建会话   → `session/new {cwd}`            → sessionId + configOptions（模型 / 思考档）
 *   续接     → `session/resume {sessionId, cwd}`（ACP 要求带 cwd；不重放历史）
 *   说话     → `session/prompt`，期间收 `session/update`（正文 / 思考 / 工具 / 配置）
 *   打断     → `session/cancel`
 *   换模型   → `session/set_config_option {configId:"model"}`
 *   思考档   → `session/set_config_option {configId:"reasoning_effort"}`
 *   权限     → 服务端请求 `session/request_permission` → 我们的审批弹窗
 *   不看了   → `session/close`（释放写句柄，DSH 自己的 web/tui 才能打开这条会话）
 *
 * 已知边界（step 1）：
 *   - **历史回放还没有**（ACP 不支持 `session/load`）：`readUiMessages` 返回空，
 *     历史列表也暂不提供 —— 下一步从 `~/.dsh` 的 v4 日志里读（ADR-0037 §下一步）；
 *   - token 统计暂缺（ACP 只给 `usage_update {used,size}`，没有 input/output 分桶）。
 */
import type {
	ApprovalHandler,
	EngineEvent,
	EngineMessage,
	EngineModelInfo,
	EngineOpenOptions,
	EnginePort,
	EngineSessionOptions,
} from "./port.js";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createDshClient, type DshClient } from "./dsh-transport.js";
import { withProbeCwd } from "./catalog-probe.js";
import {
	deleteDshSession,
	extractDshSystemPrompt,
	forkDshSessionLog,
	locateSessionFile,
	readSessionHeader,
	readSessionLog,
	renameDshSession,
} from "./dsh-log.js";
import { collectContextFiles, formatContextFiles, formatPromptSections } from "./system-prompt-helpers.js";
import { lastTurnUsageFromLog, logToTranscript, logToUiMessages, statsFromLog } from "./dsh-history.js";
import { sanitizeHistoricalActions } from "../markers/actions.js";
import type { SubagentPolicy } from "../subagents/policy.js";
import { createAcpSubagents } from "./acp-subagents.js";
import {
	currentModelId,
	currentThinkingLevel,
	friendlyDshError,
	modelOptions,
	modelValueFor,
	parseModelValue,
	permissionApprovalRequest,
	permissionOptionId,
	pickDefaultModelValue,
	stopReasonToTurnEnd,
	thinkingLevels,
	updateToEvent,
	type DshConfigOption,
	type DshPermissionRequest,
	type DshUpdate,
} from "./dsh-map.js";

type Binding = { sessionId: string; cwd: string; live: boolean; ephemeral?: boolean; config: DshConfigOption[] };
type ActiveTurn = {
	onEvent: (event: EngineEvent) => void;
	ended: boolean;
	/**
	 * 这一轮真的落定了（`session/prompt` resolve / reject 后）。
	 *
	 * 插队要用它：ACP 同一会话只能挂一条 prompt（在飞时再发会被对端拒），
	 * 所以必须等上一条 settle 才能发下一条。
	 */
	settled: Promise<void>;
};
type ToolFact = { title?: string; rawInput?: unknown };

type DshEngineOptions = {
	/** 共享的 ACP 客户端（将来会话清单也复用同一个进程） */
	client?: DshClient;
	bin?: string;
	home?: string;
	/** 新会话优先用的模型路由（`provider/model`），默认挑账号路由 */
	model?: string | null | (() => string | null);
	subagentPolicy?: () => SubagentPolicy;
	/** 首轮尚未落盘时返回工作台注入到 dsh `--patch` 里的附加系统提示词 */
	systemPromptFallback?: () => string;
	mcpServers?: (conversationId: string) => unknown[];
	aliasSession?: (fromId: string, toId: string) => void;
	log?: (text: string) => void;
};

type DshEngine = EnginePort & { client: DshClient };

const MAX_TOOL_FACTS = 200;
/**
 * 插队打断后等「这一轮真的落定」的上限（ADR-0054）。
 *
 * 实测（dsh 0.2.0-rc.2）：`session/cancel` 到本轮 settle 约 21ms，且会补一个 failed 的 tool_end。
 * 5 秒纯粋是兜底：超了就交回调用方降级成排队。
 */
const INTERRUPT_SETTLE_MS = 5000;

export function createDshEngine(options: DshEngineOptions = {}): DshEngine {
	/** DSH_HOME（会话日志与投影缓存都在它下面）；测试可覆盖 */
	const home = options.home ?? process.env.DSH_HOME?.trim() ?? join(homedir(), ".dsh");
	const sessionsRoot = join(home, "sessions");
	const client =
		options.client ?? createDshClient({ bin: options.bin, home: options.home, log: options.log ?? (() => {}) });
	const bindings = new Map<string, Binding>();
	const bySession = new Map<string, string>();
	const active = new Map<string, ActiveTurn>();
	/** toolCallId → 工具事实（权限请求只带 id，名字/参数得从这里补） */
	const toolFacts = new Map<string, ToolFact>();
	let approvalHandler: ApprovalHandler | null = null;
	let lastError: string | null = null;
	/**
	 * 最近一次拿到的 configOptions（模型/思考档目录）。
	 * 历史会话在 resume 之前没有 config，但选择器不该是空的 —— 用它兜底；
	 * 真正切模型时仍会先 resume（拿不到就报可读错误）。
	 */
	let lastConfig: DshConfigOption[] = [];
	/** 目录探针跑过没有（每个实例只探一次；`reloadModels` / `dispose` 重置） */
	let catalogProbed = false;

	const recycleIfIdle = (): void => {
		if (active.size > 0 || !client.isReady()) return;
		for (const binding of bindings.values()) binding.live = false;
		client.close();
	};

	const subagents = createAcpSubagents({
		engineLabel: "DSH",
		cancelSession: (conversationId) => {
			const binding = bindings.get(conversationId);
			if (binding) client.notify("session/cancel", { sessionId: binding.sessionId });
		},
		profileLabel: (id) => options.subagentPolicy?.().profiles.find((p) => p.id === id)?.label ?? null,
		onConfigMutated: recycleIfIdle,
	});

	const rememberTool = (id: string, update: DshUpdate): void => {
		toolFacts.set(id, { title: update.title, rawInput: update.rawInput });
		if (toolFacts.size > MAX_TOOL_FACTS) {
			const oldest = toolFacts.keys().next().value;
			if (oldest) toolFacts.delete(oldest);
		}
	};

	const applyConfig = (binding: Binding | undefined, config: unknown): void => {
		if (!Array.isArray(config) || config.length === 0) return;
		lastConfig = config as DshConfigOption[];
		if (binding) binding.config = lastConfig;
	};

	const bindingOf = (conversationId: string): Binding | null => bindings.get(conversationId) ?? null;

	/** 会话 id → 日志文件；cwd 未知时按 id 扫一层（历史会话第一次打开就是这条路径） */
	const logFileOf = (binding: Binding | null, sessionId: string): string | null => {
		const id = binding?.sessionId ?? sessionId;
		const file = locateSessionFile(sessionsRoot, id, binding?.cwd || undefined);
		if (!file) return null;
		// 顺手把 cwd 补上：`session/resume` 必须带 cwd，而历史会话的 cwd 只在 header 里
		if (binding && binding.cwd === "") {
			const header = readSessionHeader(file);
			if (typeof header?.cwd === "string") binding.cwd = header.cwd;
		}
		return file;
	};
	const anyConfig = (conversationId?: string): DshConfigOption[] => {
		const binding = conversationId ? bindingOf(conversationId) : undefined;
		if (binding && binding.config.length > 0) return binding.config;
		return [...bindings.values()].find((item) => item.config.length > 0)?.config ?? lastConfig;
	};

	/**
	 * 没有会话时把模型目录弄进来（原因与代价见 catalog-probe.ts 文件头）：
	 * DSH 的目录只在 `session/new` 的 `configOptions` 里 → 开个临时会话抄一份，
	 * 然后 `session/close` 并删掉它在 `~/.dsh` 里的会话目录（不在 DSH 自己的历史里留空会话）。
	 */
	const warmCatalog = async (): Promise<void> => {
		if (catalogProbed || lastConfig.length > 0) return;
		catalogProbed = true;
		await withProbeCwd(async (cwd) => {
			const created = await client.request<{ sessionId?: string; configOptions?: DshConfigOption[] }>("session/new", {
				cwd,
				mcpServers: [],
			});
			const probeId = created?.sessionId;
			if (!probeId) return;
			applyConfig(undefined, created.configOptions);
			await client.request("session/close", { sessionId: probeId }).catch(() => undefined);
			if (!deleteDshSession(sessionsRoot, probeId, cwd)) {
				options.log?.(`dsh：模型目录探针会话没删掉（${probeId}），侧栏不会显示（临时目录）`);
			}
		});
	};

	/** 历史会话首次使用时才 resume（ACP 的 resume 会拿到写句柄，所以按需） */
	const ensureLive = async (conversationId: string): Promise<Binding | null> => {
		const binding = bindingOf(conversationId);
		if (!binding) return null;
		if (binding.live) return binding;
		const mcpServers = options.mcpServers?.(conversationId) ?? [];
		const result = await client.request<{ configOptions?: DshConfigOption[] }>("session/resume", {
			sessionId: binding.sessionId,
			cwd: binding.cwd,
			mcpServers,
		});
		binding.live = true;
		applyConfig(binding, result?.configOptions);
		return binding;
	};

	const setOption = async (
		conversationId: string,
		configId: "model" | "reasoning_effort",
		value: string,
	): Promise<boolean> => {
		lastError = null;
		try {
			const binding = await ensureLive(conversationId);
			if (!binding) {
				lastError = "先打开一个会话";
				return false;
			}
			const result = await client.request<{ configOptions?: DshConfigOption[] }>("session/set_config_option", {
				sessionId: binding.sessionId,
				configId,
				value,
			});
			applyConfig(binding, result?.configOptions);
			return true;
		} catch (error) {
			lastError = friendlyDshError(error);
			return false;
		}
	};

	const handleNotification = (notification: { method: string; params: Record<string, unknown> }): void => {
		if (notification.method !== "session/update") return;
		const params = notification.params;
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
		const conversationId = bySession.get(sessionId);
		if (!conversationId) return;
		const binding = bindingOf(conversationId);
		const update = (params.update ?? {}) as DshUpdate;
		if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string") {
			rememberTool(update.toolCallId, update);
			if (!binding?.ephemeral) {
				subagents.onToolStart(conversationId, {
					toolCallId: update.toolCallId,
					toolName: update.title,
					title: update.title,
					rawInput: update.rawInput,
				});
			}
		}
		if (update.sessionUpdate === "config_option_update") {
			applyConfig(binding ?? undefined, (update as { configOptions?: unknown }).configOptions);
		}
		const event = updateToEvent(update);
		if (event?.type === "tool_end" && typeof update.toolCallId === "string" && !binding?.ephemeral) {
			subagents.onToolEnd(conversationId, {
				toolCallId: update.toolCallId,
				status: event.status,
				output: event.output,
			});
		}
		const turn = active.get(conversationId);
		if (event && turn && !turn.ended) turn.onEvent(event);
	};

	const handlePermission = async (id: number | string, params: DshPermissionRequest): Promise<void> => {
		const facts = params.toolCall?.toolCallId ? toolFacts.get(params.toolCall.toolCallId) : undefined;
		// 带上会话归属：宿主收尾时只收这个会话的审批（不然会误伤并行会话，见 approval-bridge）
		const owner = params.sessionId ? bySession.get(params.sessionId) : undefined;
		const request = { ...permissionApprovalRequest(params, facts), ...(owner ? { conversationId: owner } : {}) };
		let decision: "once" | "always" | "deny" = "deny";
		if (approvalHandler) {
			try {
				decision = await approvalHandler(request);
			} catch {
				decision = "deny";
			}
		}
		client.respond(id, { outcome: { outcome: "selected", optionId: permissionOptionId(params.options, decision) } });
	};

	client.onNotification(handleNotification);
	client.onServerRequest((request) => {
		if (request.method === "session/request_permission") {
			void handlePermission(request.id, request.params as DshPermissionRequest);
			return;
		}
		// 认不出的服务端请求必须回包，否则 DSH 那一轮会一直等
		client.respondError(request.id, -32601, `pop-agent 未实现的服务端请求：${request.method}`);
	});

	return {
		client,
		subagents,
		version: () => client.version(),

		async prewarm() {
			await client.ensureStarted();
			// 顺手把模型目录也弄进来：否则切过来、还没开会话时下拉是空的（见 catalog-probe.ts）
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`dsh：读取模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		/** 重读模型表（改完 dsh 自己的 provider / 模型配置后）：清掉快照，重新探一次 */
		async reloadModels() {
			lastConfig = [];
			catalogProbed = false;
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`dsh：重读模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		async createSession(sessionOptions: EngineSessionOptions) {
			const isolated = sessionOptions.ephemeral === true || sessionOptions.readOnly === true;
			const mcpServers = isolated ? [] : (options.mcpServers?.(sessionOptions.sessionId) ?? []);

			// ── 原生日志分叉：截取 v4.jsonl.zstd 至点击轮次 turn/end 写出新会话目录，续聊时由 ACP `session/resume` 接管 ──
			if (sessionOptions.fork) {
				const sourceId = sessionOptions.fork.sourceSessionId;
				const sourceBinding = bindingOf(sourceId);
				const sourceEngineId = sourceBinding?.sessionId ?? sourceId;
				const sourceFile = logFileOf(sourceBinding, sourceId);
				if (!sourceFile) {
					throw new Error("找不到 DSH 源会话的日志文件（会话可能尚未落盘）");
				}
				const { sessionId: forkedId, sessionFile } = forkDshSessionLog({
					sessionRoot: sessionsRoot,
					dshHome: home,
					sourceFile,
					sourceSessionId: sourceEngineId,
					cwd: sessionOptions.workspace,
					leafUiMessageId: sessionOptions.fork.leafId,
				});
				if (!isolated) options.aliasSession?.(sessionOptions.sessionId, forkedId);
				const forkedBinding: Binding = {
					sessionId: forkedId,
					cwd: sessionOptions.workspace,
					live: false,
					config: [],
				};
				bindings.set(forkedId, forkedBinding);
				bySession.set(forkedId, forkedId);
				return { sessionPath: sessionFile, engineSessionId: forkedId, sessionId: forkedId };
			}

			const created = await client.request<{ sessionId?: string; configOptions?: DshConfigOption[] }>("session/new", {
				cwd: sessionOptions.workspace,
				mcpServers,
			});
			const sessionId = created?.sessionId;
			if (!sessionId) throw new Error("dsh 没有返回 sessionId");
			const canonicalId = isolated ? sessionOptions.sessionId : sessionId;
			if (!isolated) options.aliasSession?.(sessionOptions.sessionId, sessionId);
			const binding: Binding = {
				sessionId,
				cwd: sessionOptions.workspace,
				live: true,
				...(sessionOptions.ephemeral ? { ephemeral: true } : {}),
				config: created.configOptions ?? [],
			};
			bindings.set(canonicalId, binding);
			bySession.set(sessionId, canonicalId);

			// 默认模型：优先「账号路由」，否则第一次 prompt 会报 no API key（见 pickDefaultModelValue）
			const wantedModel = typeof options.model === "function" ? options.model() : options.model;
			const wanted = pickDefaultModelValue(binding.config, wantedModel);
			const current = currentModelId(binding.config);
			if (wanted && parseModelValue(wanted)) {
				const wantedId = modelOptions(binding.config).find(
					(model) => modelValueFor(binding.config, model.id) === wanted,
				);
				if (!current || (wantedId && wantedId.id !== current)) {
					await setOption(canonicalId, "model", wanted);
				}
			}
			return {
				sessionPath: null,
				engineSessionId: sessionId,
				...(isolated ? {} : { sessionId }),
			};
		},

		async openSession(openOptions: EngineOpenOptions) {
			const sessionId = openOptions.engineSessionId ?? openOptions.sessionPath ?? openOptions.sessionId;
			const binding: Binding = { sessionId, cwd: openOptions.cwd ?? "", live: false, config: [] };
			bindings.set(openOptions.sessionId, binding);
			bySession.set(sessionId, openOptions.sessionId);
		},

		async sendMessage(sessionId, text, onEvent, sendOptions) {
			const binding = await ensureLive(sessionId).catch((error: unknown) => {
				throw new Error(friendlyDshError(error));
			});
			if (!binding) throw new Error("DSH 会话还没准备好（先新建一个会话）");
			/**
			 * 单飞守卫（ADR-0054）：同一会话已经有 prompt 在飞就自己拒掉。
			 *
			 * 对端也会拒（`Invalid params: a prompt is already in flight for this session`），
			 * 但那是要等一次往返才拒、而且文案是协议原文；自己拦一下：快、能说人话。
			 */
			if (active.has(sessionId)) throw new Error("这个会话已经有回合在跑：DSH 同一会话同时只能跑一条 prompt");

			let finish = (): void => {};
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const turn: ActiveTurn = { onEvent, ended: false, settled: finished };
			active.set(sessionId, turn);

			const model = currentModelId(binding.config);
			if (model) onEvent({ type: "model", model });

			const prompt: Array<Record<string, unknown>> = [];
			if (text.trim() !== "") prompt.push({ type: "text", text });
			for (const image of sendOptions?.images ?? []) {
				prompt.push({ type: "image", data: image.data, mimeType: image.mimeType });
			}
			if (prompt.length === 0) {
				active.delete(sessionId);
				throw new Error("这条消息是空的（没有文本也没有图片）");
			}

			try {
				const result = await client.request<{ stopReason?: string }>(
					"session/prompt",
					{ sessionId: binding.sessionId, prompt },
					// 一轮跑很久是正常的（有工具调用）：给 30 分钟，别用默认 30 秒掐掉
					{ timeoutMs: 30 * 60 * 1000 },
				);
				if (!binding.ephemeral && !turn.ended) {
					const file = logFileOf(binding, sessionId);
					if (file) {
						try {
							const turnInfo = lastTurnUsageFromLog(readSessionLog(file));
							if (turnInfo?.model) onEvent({ type: "model", model: turnInfo.model });
							if (
								turnInfo &&
								(turnInfo.usage.input > 0 ||
									turnInfo.usage.output > 0 ||
									turnInfo.usage.cacheRead > 0 ||
									turnInfo.usage.cacheWrite > 0)
							) {
								onEvent({ type: "usage", ...turnInfo.usage, final: true });
							}
						} catch {
							// 日志尚未刷完或不可读时不阻塞回合正常收尾
						}
					}
				}
				const reason = stopReasonToTurnEnd(result?.stopReason);
				if (!binding.ephemeral) subagents.onTurnEnd(sessionId, reason);
				if (!turn.ended) onEvent({ type: "turn_end", reason });
			} catch (error) {
				if (!binding.ephemeral) subagents.onTurnEnd(sessionId, "error");
				throw error;
			} finally {
				turn.ended = true;
				// 兜底兑现 `settled`：不管正常结束、被打断还是抛错，等它的 interruptAndSettle 都不能永远挂着
				finish();
				active.delete(sessionId);
			}
		},

		async interrupt(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding) return;
			// ACP 里 cancel 是**通知**（无 id）：发成请求会被当成未知方法丢掉 → 停止按钮没反应
			client.notify("session/cancel", { sessionId: binding.sessionId });
		},

		/**
		 * 打断 + 等落定（ADR-0054 的插队用它）。
		 *
		 * 实测（dsh 0.2.0-rc.2）：cancel 后 21ms 内这轮 settle 成 interrupted，并补一个 failed 的 tool_end，
		 * 之后 717ms 内就能正常发下一轮。
		 */
		async interruptAndSettle(sessionId) {
			const binding = bindingOf(sessionId);
			const turn = active.get(sessionId);
			// 没有在飞的回合 = 已经落定，调用方可以立刻发
			if (!binding || !turn) return true;
			client.notify("session/cancel", { sessionId: binding.sessionId });
			return await Promise.race([
				turn.settled.then(() => true),
				new Promise<boolean>((resolve) => {
					const timer = setTimeout(() => resolve(false), INTERRUPT_SETTLE_MS);
					timer.unref?.();
				}),
			]);
		},

		/** 不看了：关掉会话释放写句柄（DSH 自己的 web/tui 才能打开它） */
		async parkSession(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding || !binding.live) return;
			binding.live = false;
			await client.request("session/close", { sessionId: binding.sessionId }).catch(() => undefined);
		},

		async closeSession(sessionId) {
			await this.parkSession?.(sessionId);
			const binding = bindingOf(sessionId);
			bindings.delete(sessionId);
			if (binding) bySession.delete(binding.sessionId);
		},

		async dispose() {
			lastConfig = [];
			catalogProbed = false;
			bindings.clear();
			bySession.clear();
			active.clear();
			toolFacts.clear();
			subagents.dispose?.();
			client.close();
		},

		setApprovalHandler(handler) {
			approvalHandler = handler;
		},

		async listModels(sessionId): Promise<EngineModelInfo[]> {
			return modelOptions(anyConfig(sessionId));
		},

		async switchModel(sessionId, modelId) {
			const value = modelValueFor(anyConfig(sessionId), modelId);
			if (!value) {
				lastError = `这个模型不在 DSH 的可选列表里：${modelId}`;
				return false;
			}
			return setOption(sessionId, "model", value);
		},

		async currentModel(sessionId) {
			const parsed = parseModelValue(anyConfig(sessionId).find((option) => option.id === "model")?.currentValue);
			return parsed;
		},

		async sessionModel(sessionId) {
			return this.currentModel?.(sessionId) ?? null;
		},

		async listThinkingLevels(sessionId) {
			return thinkingLevels(anyConfig(sessionId));
		},

		async getThinkingLevel(sessionId) {
			return currentThinkingLevel(anyConfig(sessionId));
		},

		async setThinkingLevel(sessionId, level) {
			return setOption(sessionId, "reasoning_effort", level);
		},

		lastError: () => lastError,

		/**
		 * 历史回放：ACP 不支持 `session/load`，所以读 DSH 自己的 v4 日志
		 * （多帧 zstd → 事件流 → 消息块；规则见 dsh-history.ts）。
		 */
		async readUiMessages(sessionId) {
			const file = logFileOf(bindingOf(sessionId), sessionId);
			if (!file) return [];
			const messages = sanitizeHistoricalActions(logToUiMessages(readSessionLog(file)));
			subagents.restoreFromMessages(sessionId, messages);
			return messages;
		},

		async readTranscript(sessionId): Promise<EngineMessage[]> {
			const file = logFileOf(bindingOf(sessionId), sessionId);
			if (!file) return [];
			return logToTranscript(readSessionLog(file));
		},

		async readSystemPrompt(sessionId) {
			const binding = bindingOf(sessionId);
			const file = logFileOf(binding, sessionId);
			if (file) {
				try {
					const prompt = extractDshSystemPrompt(readSessionLog(file));
					if (prompt) return prompt;
				} catch {
					// 日志尚在写入或不可读时走下方兜底展示
				}
			}
			if (!binding && !file) return null;
			const injected = options.systemPromptFallback?.().trim() ?? "";
			const contextFiles = collectContextFiles(binding?.cwd, {
				workspaceFiles: ["AGENTS.md", "CLAUDE.md"],
			});
			const fallback = formatPromptSections([
				{
					title: "说明",
					body: "本会话尚未产生首轮系统消息落盘（session.v4.jsonl.zstd），发出第一条消息后此处将直接展示 DeepSeek Harness 实际发给模型的完整系统提示词。",
				},
				{ title: "工作台注入的附加系统提示词 (dsh --patch)", body: injected },
				{ title: "上下文指令文件", body: formatContextFiles(contextFiles) },
			]);
			return fallback !== "" ? fallback : null;
		},

		/** 用量统计：四桶来自 `assistant/message.data.usage`，不依赖 ACP 的 usage_update */
		async sessionStats(sessionId) {
			const file = logFileOf(bindingOf(sessionId), sessionId);
			if (!file) return null;
			return statsFromLog(readSessionLog(file));
		},

		/** 原生改名：若会话处于活跃写锁先 park 释放，再向 v4 日志追加 `session/title` 帧并同步投影缓存 */
		async renameSession(handle, name) {
			if (!/^[A-Za-z0-9_-]{8,120}$/.test(handle)) {
				throw new Error(`非法的 DSH 会话 id：${handle}`);
			}
			const ownerId = bySession.get(handle) ?? handle;
			if (active.has(ownerId) || active.has(handle)) {
				throw new Error("本轮回复正在进行中，请等回复结束后再改名");
			}
			const binding = bindings.get(ownerId) ?? bindings.get(handle) ?? null;
			if (binding?.live) {
				await this.parkSession?.(ownerId);
			}
			renameDshSession({
				sessionRoot: sessionsRoot,
				dshHome: home,
				sessionId: handle,
				cwd: binding?.cwd || undefined,
				title: name,
			});
		},

		/** 删除 DSH 会话目录及投影缓存（先释放当前进程的活跃句柄，避免写回） */
		async deleteSession(handle) {
			if (!/^[A-Za-z0-9_-]{8,120}$/.test(handle)) {
				throw new Error(`非法的 DSH 会话 id：${handle}`);
			}
			const ownerId = bySession.get(handle) ?? handle;
			const binding = bindings.get(ownerId) ?? bindings.get(handle) ?? null;
			if (binding) {
				await this.closeSession?.(ownerId);
			}
			const removedDir = deleteDshSession(sessionsRoot, handle, binding?.cwd);
			const projCacheFile = join(home, "storages", "session_projcache", "sessions", `${handle}.json`);
			let removedCache = false;
			if (existsSync(projCacheFile)) {
				rmSync(projCacheFile, { force: true });
				removedCache = true;
			}
			if (!removedDir && !removedCache) {
				throw new Error(`找不到这条会话：${handle}`);
			}
		},
	};
}
