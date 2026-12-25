/**
 * Antigravity 引擎适配 —— `agy acp` 客户端实现 EnginePort（与 Antigravity 桌面端互通会话）。
 *
 * 映射一览（实测依据见 agy-transport.ts / agy-map.ts / agy-sessions.ts）：
 *   建会话   → `session/new {cwd, mcpServers, _meta:{antigravity:{systemPrompt:{append}}}}`
 *   续接     → `session/resume {sessionId, cwd, mcpServers}`（不重放历史；失败退回 `session/load`）
 *   说话     → `session/prompt`，期间收 `session/update`（正文 / 思考 / 工具 / 配置更新）
 *   打断     → `session/cancel`（通知）
 *   换模型   → `session/set_config_option {configId:"model", value}`
 *   思考档   → `session/set_config_option {configId:"thought_level", value}`
 *   权限     → 服务端请求 `session/request_permission`（字符串 id）→ 宿主审批弹窗
 *   暂离     → `session/close`（释放活跃会话，Antigravity 桌面端可随时无缝接手同一条会话）
 *   历史/统计 → 直接只读 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`
 */
import type {
	ApprovalHandler,
	EngineEvent,
	EngineMessage,
	EngineModelInfo,
	EngineOpenOptions,
	EnginePort,
	EngineSessionOptions,
	ModelProbeResult,
} from "./port.js";
import {
	currentModelId,
	currentThinkingLevel,
	formatAgyModelId,
	friendlyAgyError,
	isAgyMetaTool,
	isFinalToolStatus,
	modelOptions,
	modelValueFor,
	parseAgyModelId,
	permissionApprovalRequest,
	permissionOptionId,
	stopReasonToTurnEnd,
	textEventOf,
	thinkingConfigId,
	thinkingLevels,
	toolEndEvent,
	toolFactsOf,
	toolStartEvent,
	usageEventOf,
	type AgyConfigOption,
	type AgyPermissionRequest,
	type AgyPromptResult,
	type AgyUpdate,
	type ToolFacts,
} from "./agy-map.js";
import {
	deleteAgySession,
	readAgyTranscript,
	renameAgySession,
	sessionModelOf,
	transcriptStats,
	transcriptToTranscript,
	transcriptToUiMessages,
} from "./agy-sessions.js";
import { createAgyClient, resolveAgyDataLocation, type AgyClient, type AgyDataLocation } from "./agy-transport.js";
import { syncAgySessionProject } from "./agy-project-sync.js";
import { withProbeCwd } from "./catalog-probe.js";
import { sanitizeHistoricalActions } from "../markers/actions.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { NARRATE_GUIDANCE } from "./narrate-guidance.js";
import { CANVAS_AGENT_GUIDANCE } from "../session/canvas-exec.js";
import { BACKGROUND_TASK_GUIDANCE } from "../session/background-task-exec.js";
import { SETTINGS_AGENT_GUIDANCE } from "../session/settings-tool.js";
import { isScratchCwd } from "./scratch.js";
import { suggestionGuidance } from "./suggestion-guidance.js";
import { agySubagentGuidance, type SubagentPolicy } from "../subagents/policy.js";
import { createAgySubagents } from "./agy-subagents.js";
import { collectContextFiles, formatContextFiles, formatPromptSections } from "./system-prompt-helpers.js";

type Binding = {
	engineSessionId: string;
	cwd: string;
	live: boolean;
	ephemeral?: boolean;
	config: AgyConfigOption[];
	/** 本次建会话 / resume 实际通过 `_meta.antigravity.systemPrompt.append` 注入的附加系统提示词 */
	appendPrompt?: string;
};

type ActiveTurn = {
	onEvent: (event: EngineEvent) => void;
	ended: boolean;
	settled: Promise<void>;
	started: Set<string>;
	finished: Set<string>;
};

type AgyEngineOptions = {
	client?: AgyClient;
	bin?: string;
	appDataDir?: string | null;
	args?: string[];
	model?: string | null;
	thinkCount?: () => number;
	subagentPolicy?: () => SubagentPolicy;
	mcpServers?: (conversationId: string) => unknown[];
	aliasSession?: (fromId: string, toId: string) => void;
	log?: (text: string) => void;
};

type AgyEngine = EnginePort & { client: AgyClient; location: AgyDataLocation };

const MAX_TOOL_FACTS = 200;
const SETTLE_MS = 2500;
const PROJECT_RESYNC_DELAY_MS = 3000;
/**
 * 插队打断后等 `session/prompt` 落定的上限：`agy acp` 撤销远端推理/思考流常需 5~10 秒，
 * 过短会在 cancel 即将生效前误弹超时提示，放宽到 15 秒。
 */
const INTERRUPT_SETTLE_MS = 15_000;
const PROBE_TIMEOUT_MS = 45_000;
const PROBE_PROMPT = "Reply with OK only. Do not call any tools.";

export function createAgyEngine(options: AgyEngineOptions = {}): AgyEngine {
	const bin = options.bin ?? "agy";
	const location = resolveAgyDataLocation({ appDataDir: options.appDataDir });
	const client =
		options.client ??
		createAgyClient({
			bin,
			appDataDir: options.appDataDir,
			args: options.args,
			log: options.log ?? (() => {}),
		});

	const bindings = new Map<string, Binding>();
	const byEngineSession = new Map<string, string>();
	/** 分叉新会话在首次落盘 transcript.jsonl 前的内存快照，保证切过去立刻看到原完整历史 */
	const forkSeedEntries = new Map<string, ReturnType<typeof readAgyTranscript>>();
	const active = new Map<string, ActiveTurn>();
	const probes = new Map<string, { firstAt: number | null }>();
	const oneShots = new Map<string, string[]>();
	const toolFacts = new Map<string, ToolFacts>();
	const settledAt = new Map<string, number>();
	const syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
	let approvalHandler: ApprovalHandler | null = null;
	let lastError: string | null = null;
	let lastConfig: AgyConfigOption[] = [];
	let catalogProbed = false;

	const currentPolicy = (): SubagentPolicy =>
		options.subagentPolicy?.() ?? { enabled: subagents.enabled(), concurrency: subagents.concurrency(), profiles: [] };

	const subagents = createAgySubagents({
		dataRoot: location.dataRoot,
		cancelSession: (engineSessionId) => client.notify("session/cancel", { sessionId: engineSessionId }),
		profileLabel: (id) => options.subagentPolicy?.().profiles.find((p) => p.id === id)?.label ?? null,
		resolveParentTranscript: (conversationId) => entriesOf(conversationId),
	});

	const rememberTool = (facts: ToolFacts): void => {
		const previous = toolFacts.get(facts.toolCallId);
		toolFacts.set(facts.toolCallId, { ...previous, ...facts });
		if (toolFacts.size > MAX_TOOL_FACTS) {
			const oldest = toolFacts.keys().next().value;
			if (oldest) toolFacts.delete(oldest);
		}
	};

	const applyConfig = (binding: Binding | undefined, config: unknown): void => {
		if (!Array.isArray(config) || config.length === 0) return;
		lastConfig = config as AgyConfigOption[];
		if (binding) binding.config = lastConfig;
	};

	const bindingOf = (conversationId: string): Binding | null => bindings.get(conversationId) ?? null;

	const clearSyncTimer = (conversationId: string): void => {
		const existing = syncTimers.get(conversationId);
		if (!existing) return;
		clearTimeout(existing);
		syncTimers.delete(conversationId);
	};

	/** 把 pop-agent 建出/更新过的会话补写桌面端 project_id，并可选延迟复检（防异步标题刷新覆写回空串） */
	const syncProject = async (
		conversationId: string,
		engineSessionId: string,
		cwd: string,
		scheduleFollowUp = false,
	): Promise<void> => {
		clearSyncTimer(conversationId);
		if (!cwd || isScratchCwd(cwd)) return;
		await syncAgySessionProject(location, engineSessionId, cwd, { log: options.log });
		if (!scheduleFollowUp) return;
		const timer = setTimeout(() => {
			syncTimers.delete(conversationId);
			if (active.has(conversationId)) return;
			void syncAgySessionProject(location, engineSessionId, cwd, { log: options.log });
		}, PROJECT_RESYNC_DELAY_MS);
		timer.unref?.();
		syncTimers.set(conversationId, timer);
	};

	const anyConfig = (conversationId?: string): AgyConfigOption[] => {
		const binding = conversationId ? bindingOf(conversationId) : undefined;
		if (binding && binding.config.length > 0) return binding.config;
		return [...bindings.values()].find((item) => item.config.length > 0)?.config ?? lastConfig;
	};

	const entriesOf = (conversationId: string) => {
		const engineSessionId = bindingOf(conversationId)?.engineSessionId ?? conversationId;
		const disk = readAgyTranscript(location.dataRoot, engineSessionId);
		if (disk.length > 0) {
			forkSeedEntries.delete(engineSessionId);
			return disk;
		}
		return forkSeedEntries.get(engineSessionId) ?? [];
	};

	const warmCatalog = async (): Promise<void> => {
		if (catalogProbed || lastConfig.length > 0) return;
		catalogProbed = true;
		await withProbeCwd(async (cwd) => {
			const created = await client.request<{ sessionId?: string; configOptions?: AgyConfigOption[] }>("session/new", {
				cwd,
				mcpServers: [],
			});
			const probeId = created?.sessionId;
			if (!probeId) return;
			applyConfig(undefined, created.configOptions);
			await client.request("session/close", { sessionId: probeId }).catch(() => undefined);
			await deleteAgySession(bin, location, probeId, { log: options.log, probeOnly: true }).catch(() => undefined);
		});
	};

	const buildAppendPrompt = (hasMcp: boolean): string =>
		[
			suggestionGuidance(options.thinkCount?.() ?? null),
			NARRATE_GUIDANCE,
			...(hasMcp ? [CANVAS_AGENT_GUIDANCE, BACKGROUND_TASK_GUIDANCE, SETTINGS_AGENT_GUIDANCE] : []),
			...(options.subagentPolicy ? [agySubagentGuidance(currentPolicy())] : []),
		]
			.filter((part) => part.trim() !== "")
			.join("\n\n");

	const ensureLive = async (conversationId: string): Promise<Binding | null> => {
		const binding = bindingOf(conversationId);
		if (!binding) return null;
		if (binding.live) return binding;
		const mcpServers = options.mcpServers?.(conversationId) ?? [];
		const appendPrompt = buildAppendPrompt(mcpServers.length > 0);
		const params = {
			sessionId: binding.engineSessionId,
			cwd: binding.cwd,
			mcpServers,
			...(appendPrompt ? { _meta: { antigravity: { systemPrompt: { append: appendPrompt } } } } : {}),
		};
		try {
			const resumed = await client.request<{ configOptions?: AgyConfigOption[] }>("session/resume", params, {
				timeoutMs: 120_000,
			});
			applyConfig(binding, resumed?.configOptions);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/method not found|not implemented|-32601/i.test(message)) throw error;
			const loaded = await client.request<{ configOptions?: AgyConfigOption[] }>("session/load", params, {
				timeoutMs: 120_000,
			});
			applyConfig(binding, loaded?.configOptions);
		}
		binding.appendPrompt = appendPrompt;
		binding.live = true;
		return binding;
	};

	const setOption = async (conversationId: string, configId: string, value: string): Promise<boolean> => {
		lastError = null;
		try {
			const binding = await ensureLive(conversationId);
			if (!binding) {
				lastError = "先打开一个会话";
				return false;
			}
			const result = await client.request<{ configOptions?: AgyConfigOption[] }>("session/set_config_option", {
				sessionId: binding.engineSessionId,
				configId,
				value,
			});
			applyConfig(binding, result?.configOptions);
			return true;
		} catch (error) {
			lastError = friendlyAgyError(error);
			return false;
		}
	};

	const handleToolUpdate = (conversationId: string, update: AgyUpdate): void => {
		const facts = toolFactsOf(update);
		if (!facts) return;
		rememberTool(facts);
		const merged = toolFacts.get(facts.toolCallId) ?? facts;
		const turn = active.get(conversationId);
		const turnActive = Boolean(turn && !turn.ended);
		const finalStatus = isFinalToolStatus(update.status);

		// 仅在活跃回合才允许创建/更新子代理追踪，避免 session/load 历史重放或回合结束后误建僵尸 running 卡片
		if (turnActive) {
			subagents.onToolStart(conversationId, merged);
		}

		// 若该 toolCallId 已在追踪且收到终态 tool_call_update，无论回合是否已结束都要通知 subagents.onToolEnd
		if (finalStatus && (!turn || !turn.finished.has(facts.toolCallId))) {
			const ended = toolEndEvent(update);
			if (ended.type === "tool_end") {
				subagents.onToolEnd(conversationId, facts.toolCallId, ended.status, ended.output, update.rawOutput);
			}
			if (isAgyMetaTool(merged.toolName) || !turnActive || !turn) return;
			if (!turn.started.has(facts.toolCallId)) {
				turn.started.add(facts.toolCallId);
				turn.onEvent(toolStartEvent(merged));
			}
			turn.finished.add(facts.toolCallId);
			turn.onEvent(ended);
			return;
		}

		if (isAgyMetaTool(merged.toolName) || !turnActive || !turn) return;

		if (!turn.started.has(facts.toolCallId)) {
			turn.started.add(facts.toolCallId);
			turn.onEvent(toolStartEvent(merged));
		}
	};

	const handleNotification = (notification: { method: string; params: Record<string, unknown> }): void => {
		if (notification.method !== "session/update") return;
		const params = notification.params;
		const engineSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
		const update = (params.update ?? {}) as AgyUpdate;

		const probe = probes.get(engineSessionId);
		if (
			probe &&
			probe.firstAt === null &&
			(update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")
		) {
			probe.firstAt = Date.now();
		}
		const oneShot = oneShots.get(engineSessionId);
		if (oneShot && update.sessionUpdate === "agent_message_chunk") {
			const chunk = textEventOf(update);
			if (chunk && chunk.type === "text_delta") oneShot.push(chunk.text);
		}

		const conversationId = byEngineSession.get(engineSessionId);
		if (!conversationId) return;
		if (update.sessionUpdate === "config_option_update") {
			applyConfig(bindingOf(conversationId) ?? undefined, update.configOptions);
			return;
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			handleToolUpdate(conversationId, update);
			return;
		}
		const event = textEventOf(update);
		if (!event) return;
		const turn = active.get(conversationId);
		if (turn && !turn.ended) turn.onEvent(event);
	};

	const handlePermission = async (id: number | string, params: AgyPermissionRequest): Promise<void> => {
		const toolCallId = params.toolCall?.toolCallId;
		const facts = typeof toolCallId === "string" ? toolFacts.get(toolCallId) : undefined;
		const owner = params.sessionId ? byEngineSession.get(params.sessionId) : undefined;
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
			void handlePermission(request.id, request.params as AgyPermissionRequest);
			return;
		}
		client.respondError(request.id, -32601, `pop-agent 未实现的服务端请求：${request.method}`);
	});

	const engine: AgyEngine = {
		client,
		location,
		subagents,
		version: () => client.version(),

		async prewarm() {
			await client.ensureStarted();
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`agy：读取模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		async reloadModels() {
			lastConfig = [];
			catalogProbed = false;
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`agy：重读模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		async createSession(sessionOptions: EngineSessionOptions) {
			const isolated = sessionOptions.ephemeral === true || sessionOptions.readOnly === true;
			const mcpServers = isolated ? [] : (options.mcpServers?.(sessionOptions.sessionId) ?? []);
			const appendPrompt = isolated ? "" : buildAppendPrompt(mcpServers.length > 0);

			// ── 原生分叉：agy acp 的 `session/fork` 仅支持整会话分叉（无步数/消息截断参数）──
			// 保持如实原则：点末尾消息或从标题/侧栏分叉时走原生 `session/fork`；点中间消息明确提示不支持中间截断
			if (sessionOptions.fork) {
				const sourceId = sessionOptions.fork.sourceSessionId;
				const sourceEngineId = bindingOf(sourceId)?.engineSessionId ?? sourceId;
				const sourceEntries = entriesOf(sourceId);
				const sourceUi = sanitizeHistoricalActions(transcriptToUiMessages(sourceEntries));
				if (sourceUi.length === 0) {
					throw new Error("这条会话还没有已落盘的对话记录，不能从它派生分支");
				}
				if (sessionOptions.fork.leafId) {
					const lastAssistantId = [...sourceUi].reverse().find((msg) => msg.role === "assistant")?.id;
					const lastMessageId = sourceUi.at(-1)?.id;
					if (sessionOptions.fork.leafId !== lastAssistantId && sessionOptions.fork.leafId !== lastMessageId) {
						throw new Error("Antigravity 原生仅支持整会话分叉，请从最后一条回复或会话菜单分叉");
					}
				}
				const forked = await client
					.request<{ sessionId?: string; configOptions?: AgyConfigOption[] }>(
						"session/fork",
						{
							sessionId: sourceEngineId,
							cwd: sessionOptions.workspace,
							mcpServers,
							...(appendPrompt ? { _meta: { antigravity: { systemPrompt: { append: appendPrompt } } } } : {}),
						},
						{ timeoutMs: 120_000 },
					)
					.catch((error: unknown) => {
						throw new Error(friendlyAgyError(error));
					});
				const forkedEngineId = forked?.sessionId;
				if (!forkedEngineId) throw new Error("Antigravity session/fork 没有返回新 sessionId");
				if (!isolated) options.aliasSession?.(sessionOptions.sessionId, forkedEngineId);
				forkSeedEntries.set(forkedEngineId, sourceEntries);
				const forkedBinding: Binding = {
					engineSessionId: forkedEngineId,
					cwd: sessionOptions.workspace,
					live: true,
					config: forked.configOptions ?? [],
					appendPrompt,
				};
				bindings.set(forkedEngineId, forkedBinding);
				byEngineSession.set(forkedEngineId, forkedEngineId);
				applyConfig(forkedBinding, forked.configOptions);
				await syncProject(forkedEngineId, forkedEngineId, sessionOptions.workspace, false);
				return { sessionPath: null, engineSessionId: forkedEngineId, sessionId: forkedEngineId };
			}

			const created = await client
				.request<{ sessionId?: string; configOptions?: AgyConfigOption[] }>(
					"session/new",
					{
						cwd: sessionOptions.workspace,
						mcpServers,
						...(appendPrompt ? { _meta: { antigravity: { systemPrompt: { append: appendPrompt } } } } : {}),
					},
					{ timeoutMs: 120_000 },
				)
				.catch((error: unknown) => {
					throw new Error(friendlyAgyError(error));
				});
			const engineSessionId = created?.sessionId;
			if (!engineSessionId) throw new Error("Antigravity 没有返回 sessionId");
			if (!isolated) options.aliasSession?.(sessionOptions.sessionId, engineSessionId);
			const binding: Binding = {
				engineSessionId,
				cwd: sessionOptions.workspace,
				live: true,
				...(sessionOptions.ephemeral ? { ephemeral: true } : {}),
				config: created.configOptions ?? [],
				appendPrompt,
			};
			bindings.set(engineSessionId, binding);
			byEngineSession.set(engineSessionId, engineSessionId);
			applyConfig(binding, created.configOptions);

			// 只读交叉验证：如 ACP 暴露了 mode=plan 选项，切到 plan 模式从引擎侧禁止编辑/写操作
			if (sessionOptions.readOnly === true) {
				const modeOpt = binding.config.find((item) => item.category === "mode" || item.id === "mode");
				const modeChoices = (modeOpt?.options ?? []).flatMap((entry) => ("options" in entry ? entry.options : [entry]));
				const planChoice = modeChoices.find((choice) => choice.value.toLowerCase() === "plan");
				if (modeOpt && planChoice && modeOpt.currentValue !== planChoice.value) {
					await setOption(engineSessionId, modeOpt.id, planChoice.value).catch(() => undefined);
				}
			}

			// 一次性交叉验证提速：若默认思考档为 high/xhigh/max 且模型支持 medium，降一档到 medium 减少每轮工具前等待
			if (sessionOptions.ephemeral === true) {
				const levels = thinkingLevels(binding.config);
				const currentLevel = (currentThinkingLevel(binding.config) ?? "").toLowerCase();
				const medium = levels.find((level) => level.toLowerCase() === "medium");
				if (medium && (currentLevel === "high" || currentLevel === "xhigh" || currentLevel === "max")) {
					await setOption(engineSessionId, thinkingConfigId(binding.config), medium).catch(() => undefined);
				}
			}

			const wanted = sessionOptions.model?.trim() || options.model?.trim();
			let appliedModel: string | undefined;
			if (wanted) {
				const value = modelValueFor(binding.config, wanted);
				const formattedWanted = value ? formatAgyModelId(value) : "";
				if (value && currentModelId(binding.config) !== formattedWanted) {
					const ok = await setOption(engineSessionId, "model", value);
					if (ok) appliedModel = currentModelId(binding.config) ?? formattedWanted;
				} else if (value) {
					appliedModel = currentModelId(binding.config) ?? formattedWanted;
				} else if (!sessionOptions.model) {
					options.log?.(`agy：默认模型不在可选列表里，已忽略：${wanted}`);
				}
			}
			if (!binding.ephemeral) {
				await syncProject(engineSessionId, engineSessionId, sessionOptions.workspace, false);
			}
			return {
				sessionPath: null,
				engineSessionId,
				sessionId: engineSessionId,
				...(appliedModel ? { appliedModel } : {}),
			};
		},

		async openSession(openOptions: EngineOpenOptions) {
			const engineSessionId = openOptions.engineSessionId ?? openOptions.sessionPath ?? openOptions.sessionId;
			const binding: Binding = {
				engineSessionId,
				cwd: openOptions.cwd ?? "",
				live: false,
				config: [],
			};
			bindings.set(openOptions.sessionId, binding);
			byEngineSession.set(engineSessionId, openOptions.sessionId);
		},

		async sendMessage(sessionId, text, onEvent, sendOptions) {
			const binding = await ensureLive(sessionId).catch((error: unknown) => {
				throw new Error(friendlyAgyError(error));
			});
			if (!binding) throw new Error("Antigravity 会话还没准备好（先新建一个会话）");
			if (active.has(sessionId)) throw new Error("这个会话已经有回合在跑：Antigravity 同一会话同时只能跑一条 prompt");
			clearSyncTimer(sessionId);

			let finish = (): void => {};
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const turn: ActiveTurn = {
				onEvent,
				ended: false,
				settled: finished,
				started: new Set(),
				finished: new Set(),
			};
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
				const result = await client.request<AgyPromptResult>(
					"session/prompt",
					{ sessionId: binding.engineSessionId, prompt },
					{ timeoutMs: 30 * 60 * 1000 },
				);
				settledAt.set(sessionId, Date.now());
				const usage = usageEventOf(result);
				if (usage && !turn.ended) onEvent(usage);
				const reason = stopReasonToTurnEnd(result?.stopReason);
				subagents.onTurnEnd(sessionId, reason, entriesOf(sessionId));
				if (!turn.ended) onEvent({ type: "turn_end", reason });
			} catch (error) {
				subagents.onTurnEnd(sessionId, "error", entriesOf(sessionId));
				throw new Error(friendlyAgyError(error));
			} finally {
				turn.ended = true;
				finish();
				active.delete(sessionId);
				if (!binding.ephemeral) {
					await syncProject(sessionId, binding.engineSessionId, binding.cwd, true);
				}
			}
		},

		async interrupt(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding) return;
			client.notify("session/cancel", { sessionId: binding.engineSessionId });
		},

		async interruptAndSettle(sessionId) {
			const binding = bindingOf(sessionId);
			const turn = active.get(sessionId);
			if (!binding || !turn) return true;
			client.notify("session/cancel", { sessionId: binding.engineSessionId });
			return await Promise.race([
				turn.settled.then(() => true),
				new Promise<boolean>((resolve) => {
					const timer = setTimeout(() => resolve(false), INTERRUPT_SETTLE_MS);
					timer.unref?.();
				}),
			]);
		},

		async parkSession(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding || !binding.live) return;
			binding.live = false;
			await client.request("session/close", { sessionId: binding.engineSessionId }).catch(() => undefined);
			if (!binding.ephemeral) {
				await syncProject(sessionId, binding.engineSessionId, binding.cwd, false);
			}
		},

		async closeSession(sessionId) {
			await engine.parkSession?.(sessionId);
			clearSyncTimer(sessionId);
			const binding = bindingOf(sessionId);
			bindings.delete(sessionId);
			if (binding) byEngineSession.delete(binding.engineSessionId);
		},

		async dispose() {
			for (const timer of syncTimers.values()) clearTimeout(timer);
			syncTimers.clear();
			bindings.clear();
			byEngineSession.clear();
			active.clear();
			probes.clear();
			toolFacts.clear();
			settledAt.clear();
			catalogProbed = false;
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
				lastError = `这个模型不在 Antigravity 的可选列表里：${modelId}`;
				return false;
			}
			return setOption(sessionId, "model", value);
		},

		async currentModel(sessionId) {
			const binding = bindingOf(sessionId);
			if (binding && !binding.live && binding.config.length === 0) {
				const persisted = sessionModelOf(entriesOf(sessionId));
				if (persisted) return persisted;
			}
			return parseAgyModelId(currentModelId(anyConfig(sessionId)));
		},

		async sessionModel(sessionId) {
			const persisted = sessionModelOf(entriesOf(sessionId));
			if (persisted) return persisted;
			return engine.currentModel ? engine.currentModel(sessionId) : null;
		},

		async listThinkingLevels(sessionId) {
			return thinkingLevels(anyConfig(sessionId));
		},

		async getThinkingLevel(sessionId) {
			return currentThinkingLevel(anyConfig(sessionId));
		},

		async setThinkingLevel(sessionId, level) {
			return setOption(sessionId, thinkingConfigId(anyConfig(sessionId)), level);
		},

		lastError: () => lastError,

		async probeModel(modelId): Promise<ModelProbeResult> {
			try {
				await client.ensureStarted();
				await warmCatalog();
				const target = modelValueFor(lastConfig, modelId);
				if (!target) return { ok: false, message: `Antigravity 里没有这个模型：${modelId}` };
				return await withProbeCwd(async (cwd) => {
					const created = await client.request<{ sessionId?: string; configOptions?: AgyConfigOption[] }>(
						"session/new",
						{ cwd, mcpServers: [] },
					);
					const probeId = created?.sessionId;
					if (!probeId) return { ok: false, message: "Antigravity 没有返回 sessionId" };
					try {
						await client.request("session/set_config_option", {
							sessionId: probeId,
							configId: "model",
							value: target,
						});
						const startedAt = Date.now();
						probes.set(probeId, { firstAt: null });
						const result = await client.request<AgyPromptResult>(
							"session/prompt",
							{ sessionId: probeId, prompt: [{ type: "text", text: PROBE_PROMPT }] },
							{ timeoutMs: PROBE_TIMEOUT_MS },
						);
						const endedAt = Date.now();
						const firstAt = probes.get(probeId)?.firstAt ?? null;
						const totalMs = Math.max(1, endedAt - startedAt);
						const ttftMs = firstAt !== null ? Math.max(1, firstAt - startedAt) : null;
						const outputTokens = Number(result?.usage?.outputTokens ?? 0) + Number(result?.usage?.thoughtTokens ?? 0);
						const genWindowMs = firstAt !== null ? endedAt - firstAt : 0;
						const tps =
							outputTokens >= 5 && genWindowMs >= 500
								? Math.round((outputTokens / genWindowMs) * 1000 * 10) / 10
								: null;
						const averageTps = outputTokens > 0 ? Math.round((outputTokens / totalMs) * 1000 * 10) / 10 : null;
						return { ok: true, ttftMs, totalMs, outputTokens, tps, averageTps };
					} finally {
						probes.delete(probeId);
						await client.notify("session/cancel", { sessionId: probeId });
						await client.request("session/close", { sessionId: probeId }).catch(() => undefined);
						await deleteAgySession(bin, location, probeId, { log: options.log }).catch(() => undefined);
					}
				});
			} catch (error) {
				return { ok: false, message: friendlyAgyError(error) };
			}
		},

		async completeText(_sessionId, prompt, systemPrompt) {
			try {
				await client.ensureStarted();
				return await withProbeCwd(async (cwd) => {
					const created = await client.request<{ sessionId?: string; configOptions?: AgyConfigOption[] }>(
						"session/new",
						{
							cwd,
							mcpServers: [],
							_meta: {
								antigravity: {
									systemPrompt: {
										append: `${systemPrompt}\n\nIMPORTANT: Do NOT call any tools or read any files. Output plain text only.`,
									},
								},
							},
						},
						{ timeoutMs: 20_000 },
					);
					const probeId = created?.sessionId;
					if (!probeId) return null;
					oneShots.set(probeId, []);
					try {
						const effortId = thinkingConfigId(created.configOptions);
						const levels = thinkingLevels(created.configOptions);
						if (levels.includes("low")) {
							await client
								.request("session/set_config_option", { sessionId: probeId, configId: effortId, value: "low" })
								.catch(() => undefined);
						}
						await client.request<AgyPromptResult>(
							"session/prompt",
							{ sessionId: probeId, prompt: [{ type: "text", text: prompt }] },
							{ timeoutMs: 25_000 },
						);
						const out = (oneShots.get(probeId) ?? []).join("").trim();
						return out === "" ? null : out;
					} finally {
						oneShots.delete(probeId);
						await client.notify("session/cancel", { sessionId: probeId });
						await client.request("session/close", { sessionId: probeId }).catch(() => undefined);
						await deleteAgySession(bin, location, probeId, { log: options.log }).catch(() => undefined);
					}
				});
			} catch {
				return null;
			}
		},

		async readUiMessages(sessionId) {
			const entries = entriesOf(sessionId);
			subagents.restoreFromTranscript(sessionId, entries);
			return sanitizeHistoricalActions(transcriptToUiMessages(entries));
		},

		async readTranscript(sessionId): Promise<EngineMessage[]> {
			return transcriptToTranscript(entriesOf(sessionId));
		},

		async readSystemPrompt(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding) return null;
			const mcpServers = binding.ephemeral ? [] : (options.mcpServers?.(sessionId) ?? []);
			const appendPrompt = binding.appendPrompt ?? buildAppendPrompt(mcpServers.length > 0);
			const contextFiles = collectContextFiles(binding.cwd, {
				globalFiles: [join(homedir(), ".gemini", "GEMINI.md")],
				workspaceFiles: ["GEMINI.md", "AGENTS.md"],
				workspaceRuleDirs: [".agent/rules", ".agents/rules"],
			});
			const cfg = anyConfig(sessionId);
			const model = currentModelId(cfg);
			const thinking = currentThinkingLevel(cfg);
			const metaLines = [
				binding.cwd ? `Working directory: ${binding.cwd}` : "",
				model ? `Model: ${model}` : "",
				thinking ? `Thinking level: ${thinking}` : "",
			].filter(Boolean);
			const prompt = formatPromptSections([
				{
					title: "说明",
					body: "Antigravity（agy acp）的官方内置基础系统提示词未通过 ACP 对外暴露；以下展示本会话通过 _meta.antigravity.systemPrompt.append 注入的附加系统提示词与上下文规则文件。",
				},
				...(metaLines.length > 0 ? [{ title: "会话上下文", body: metaLines.join("\n") }] : []),
				{ title: "附加系统提示词 (_meta.antigravity.systemPrompt.append)", body: appendPrompt },
				{ title: "上下文与规则文件 (GEMINI.md / AGENTS.md / rules)", body: formatContextFiles(contextFiles) },
			]);
			return prompt !== "" ? prompt : null;
		},

		async sessionStats(sessionId) {
			const at = settledAt.get(sessionId);
			const settling = at !== undefined && Date.now() - at < SETTLE_MS;
			const first = transcriptStats(entriesOf(sessionId));
			if (!settling) return first;
			let last = first;
			for (let attempt = 0; attempt < 3; attempt += 1) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				last = transcriptStats(entriesOf(sessionId));
				if (last.contextTokens !== 0 || last.assistantMessages !== first.assistantMessages) break;
			}
			return last;
		},

		async renameSession(handle, name) {
			await renameAgySession(location, handle, name, { log: options.log });
		},

		async deleteSession(handle) {
			await deleteAgySession(bin, location, handle, { log: options.log });
		},
	};

	return engine;
}

export { isScratchCwd };
