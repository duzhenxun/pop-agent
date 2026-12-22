/**
 * 通用 ACP 引擎适配层 —— 用一份实现驱动所有遵循标准 ACP（Agent Client Protocol）的 CLI Agent。
 *
 * 兼容两代 ACP 协议形态（不同厂商 CLI 实现进度不同，这里自动识别）：
 *   1. **模型与思考档**：
 *      - 新版 `configOptions`（`category: "model"` / `"thought_level"`，`session/set_config_option`）；
 *      - 经典 `models`（`{ availableModels: [{ modelId, name }], currentModelId }`，`session/set_model`）。
 *   2. **会话续接与历史回放**：
 *      - 优先 `session/resume`（不重放历史），不支持则退回 `session/load`（顺手捕获重放的
 *        `user_message_chunk` / `agent_message_chunk` / `tool_call` 作为历史消息）；
 *      - 进程内亦为当前活跃会话缓存一版轻量消息记录，确保即使某 CLI 未实现 `session/load` 也不会丢对话显示。
 *   3. **工具、审批、打断、子代理卡片、画布 MCP**：
 *      - 工具卡片与权限弹窗直接复用 `opencode-map.ts` 经多轮实测打磨过的标准 ACP 映射；
 *      - 子代理卡片复用 `acp-subagents.ts`；
 *      - `pop-canvas` / `app_settings` / `background_task` MCP 自动通过 `session/new.mcpServers` 注入。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { MessageBlock, PiProject, PiSessionSummary, ToolBlock, UiMessage } from "../protocol.js";
import { sanitizeHistoricalActions } from "../markers/actions.js";
import type { SubagentPolicy } from "../subagents/policy.js";
import { withProbeCwd } from "./catalog-probe.js";
import { createAcpSubagents } from "./acp-subagents.js";
import { missingEngineMessage } from "./engine-specs.js";
import {
	currentModelId as configCurrentModelId,
	currentThinkingLevel,
	flattenChoices,
	hasUsableToolFacts,
	isFinalToolStatus,
	modelOptions as configModelOptions,
	modelValueFor as configModelValueFor,
	permissionApprovalRequest,
	permissionOptionId,
	stopReasonToTurnEnd,
	textEventOf,
	textOfContent,
	thinkingConfigId,
	thinkingLevels,
	toolEndEvent,
	toolStartEvent,
	usageEventOf,
	type OpencodeConfigOption,
	type OpencodePermissionRequest,
	type OpencodePromptResult,
	type OpencodeUpdate,
	type ToolFacts,
} from "./opencode-map.js";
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
import { isScratchCwd } from "./scratch.js";
import { collectContextFiles, formatContextFiles, formatPromptSections } from "./system-prompt-helpers.js";
import { resolveGlobalInstructionFiles, type GenericAcpAgentSpec } from "./acp-catalog.js";
import { createFreehandNativeModelStore, type GenericAcpNativeModelStore } from "./freehand-config.js";
import {
	createGenericAcpClient,
	defaultModelFromEnv,
	resolveGenericAcpBin,
	type GenericAcpClient,
} from "./acp-generic-transport.js";

/** 经典 ACP `models` 结构（Gemini CLI / Claude ACP / Goose / Kiro 等使用） */
type LegacyAcpModels = {
	currentModelId?: string;
	availableModels?: Array<{ modelId?: string; id?: string; name?: string; description?: string }>;
};

type AcpSessionInitResponse = {
	sessionId?: string;
	configOptions?: OpencodeConfigOption[];
	models?: LegacyAcpModels;
};

type Binding = {
	engineSessionId: string;
	cwd: string;
	live: boolean;
	config: OpencodeConfigOption[];
	legacyModels: LegacyAcpModels | null;
};

type ActiveTurn = {
	onEvent: (event: EngineEvent) => void;
	ended: boolean;
	settled: Promise<void>;
	started: Set<string>;
	finished: Set<string>;
	/** 记录当前回合的助理输出，用于进程内历史兜底 */
	assistantText: string;
	assistantThinking: string;
	tools: Map<string, ToolBlock>;
};

type ReplayCapture = {
	messages: UiMessage[];
	currentRole: "user" | "assistant" | null;
	blocks: MessageBlock[];
	tools: Map<string, ToolBlock>;
};

export type GenericAcpEngineOptions = {
	client?: GenericAcpClient;
	bin?: string;
	args?: string[];
	model?: string | null;
	subagentPolicy?: () => SubagentPolicy;
	mcpServers?: (conversationId: string) => unknown[];
	aliasSession?: (fromId: string, toId: string) => void;
	nativeModels?: GenericAcpNativeModelStore;
	log?: (text: string) => void;
};

export type GenericAcpEngine = EnginePort & { client: GenericAcpClient };

const MAX_TOOL_FACTS = 200;
const INTERRUPT_SETTLE_MS = 5000;
const LIST_TIMEOUT_MS = 15_000;

function legacyModelOptions(models: LegacyAcpModels | null | undefined): EngineModelInfo[] {
	if (!models?.availableModels?.length) return [];
	const current = models.currentModelId;
	const seen = new Set<string>();
	const out: EngineModelInfo[] = [];
	for (const entry of models.availableModels) {
		const id = (entry.modelId ?? entry.id ?? "").trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push({
			id,
			label: entry.name?.trim() || id,
			...(id === current ? { current: true } : {}),
		});
	}
	return out;
}

function legacyModelValueFor(models: LegacyAcpModels | null | undefined, wanted: string): string | null {
	if (!models?.availableModels?.length) return null;
	for (const entry of models.availableModels) {
		const id = (entry.modelId ?? entry.id ?? "").trim();
		if (!id) continue;
		if (id === wanted || entry.name?.trim() === wanted) return id;
	}
	return null;
}

function parseProviderAndModel(spec: GenericAcpAgentSpec, rawId: string | null): { provider: string; model: string } | null {
	if (!rawId) return null;
	const trimmed = rawId.trim();
	if (!trimmed) return null;
	const slash = trimmed.indexOf("/");
	if (slash > 0 && slash < trimmed.length - 1) {
		return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
	}
	return { provider: spec.key, model: trimmed };
}

function providerConfigOption(config: OpencodeConfigOption[]): OpencodeConfigOption | undefined {
	return config.find((item) => item.id === "provider" || item.category === "_provider");
}

function activeProviderIdOf(config: OpencodeConfigOption[]): string | null {
	const value = providerConfigOption(config)?.currentValue?.trim();
	return value ? value : null;
}

function qualifyModelId(providerId: string | null, rawId: string): string {
	const trimmed = rawId.trim();
	if (!trimmed) return trimmed;
	if (!providerId || trimmed.includes("/")) return trimmed;
	return `${providerId}/${trimmed}`;
}

/** 读取 Goose 原生 custom_providers/*.json，把所有已配置的自定义厂商及模型合并到会话可选列表 */
function readGooseCustomProviderModels(home?: string): EngineModelInfo[] {
	const xdg = !home ? process.env.XDG_CONFIG_HOME?.trim() : "";
	const customDir = xdg
		? join(xdg, "goose", "custom_providers")
		: join(home ?? homedir(), ".config", "goose", "custom_providers");
	if (!existsSync(customDir)) return [];
	const out: EngineModelInfo[] = [];
	const seen = new Set<string>();
	let files: string[];
	try {
		files = readdirSync(customDir).sort();
	} catch {
		return [];
	}
	for (const name of files) {
		if (!name.endsWith(".json")) continue;
		try {
			const doc = JSON.parse(readFileSync(join(customDir, name), "utf8")) as {
				name?: unknown;
				models?: unknown;
			};
			const provId =
				typeof doc.name === "string" && doc.name.trim() !== ""
					? doc.name.trim()
					: name.replace(/\.json$/, "");
			if (!provId || !Array.isArray(doc.models)) continue;
			for (const entry of doc.models) {
				const modelName =
					entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
						? (entry as { name: string }).name.trim()
						: "";
				if (!modelName) continue;
				const fullId = modelName.includes("/") ? modelName : `${provId}/${modelName}`;
				if (seen.has(fullId)) continue;
				seen.add(fullId);
				out.push({ id: fullId, label: modelName });
			}
		} catch {
			// 忽略损坏的自定义文件
		}
	}
	return out;
}

function friendlyAcpError(spec: GenericAcpAgentSpec, error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	if (/ENOENT|spawn .* ENOENT/i.test(raw)) {
		return missingEngineMessage(spec.key);
	}
	return raw;
}

function appendTextBlock(blocks: MessageBlock[], kind: "text" | "thinking", delta: string): void {
	if (!delta) return;
	const last = blocks.at(-1);
	if (last && last.kind === kind) {
		last.text += delta;
	} else {
		blocks.push({ kind, text: delta });
	}
}

function flushReplayMessage(capture: ReplayCapture): void {
	if (!capture.currentRole || capture.blocks.length === 0) return;
	capture.messages.push({
		id: `acp-replay-${capture.messages.length + 1}`,
		role: capture.currentRole,
		ts: Date.now(),
		blocks: capture.blocks,
	});
	capture.currentRole = null;
	capture.blocks = [];
	capture.tools.clear();
}

export function createGenericAcpEngine(
	spec: GenericAcpAgentSpec,
	options: GenericAcpEngineOptions = {},
): GenericAcpEngine {
	const bin = options.bin?.trim() || resolveGenericAcpBin(spec);
	const client = options.client ?? createGenericAcpClient(spec, { bin, args: options.args, log: options.log });
	const nativeModels =
		options.nativeModels ?? (spec.key === "freehand" ? createFreehandNativeModelStore() : null);
	const bindings = new Map<string, Binding>();
	const byEngineSession = new Map<string, string>();
	const active = new Map<string, ActiveTurn>();
	const toolFacts = new Map<string, ToolFacts>();
	const cachedMessages = new Map<string, UiMessage[]>();
	const replayCaptures = new Map<string, ReplayCapture>();
	let approvalHandler: ApprovalHandler | null = null;
	let lastError: string | null = null;
	let lastConfig: OpencodeConfigOption[] = [];
	let lastLegacyModels: LegacyAcpModels | null = null;
	let catalogProbed = false;

	const subagents = createAcpSubagents({
		engineLabel: spec.label,
		cancelSession: (conversationId) => {
			const binding = bindings.get(conversationId);
			if (binding) client.notify("session/cancel", { sessionId: binding.engineSessionId });
		},
		profileLabel: (id) => options.subagentPolicy?.().profiles.find((p) => p.id === id)?.label ?? null,
	});

	const bindingOf = (conversationId: string): Binding | null => bindings.get(conversationId) ?? null;

	const rememberTool = (facts: ToolFacts): void => {
		const previous = toolFacts.get(facts.toolCallId);
		toolFacts.set(facts.toolCallId, { ...previous, ...facts });
		if (toolFacts.size > MAX_TOOL_FACTS) {
			const oldest = toolFacts.keys().next().value;
			if (oldest) toolFacts.delete(oldest);
		}
	};

	const applySessionMeta = (
		binding: Binding | undefined,
		payload: { configOptions?: unknown; models?: unknown } | undefined,
	): void => {
		if (!payload) return;
		if (Array.isArray(payload.configOptions) && payload.configOptions.length > 0) {
			lastConfig = payload.configOptions as OpencodeConfigOption[];
			if (binding) binding.config = lastConfig;
		}
		if (payload.models && typeof payload.models === "object") {
			const models = payload.models as LegacyAcpModels;
			if (Array.isArray(models.availableModels) && models.availableModels.length > 0) {
				lastLegacyModels = models;
				if (binding) binding.legacyModels = models;
			}
		}
	};

	const anyConfig = (conversationId?: string): OpencodeConfigOption[] => {
		const binding = conversationId ? bindingOf(conversationId) : undefined;
		if (binding && binding.config.length > 0) return binding.config;
		return [...bindings.values()].find((item) => item.config.length > 0)?.config ?? lastConfig;
	};

	const anyLegacyModels = (conversationId?: string): LegacyAcpModels | null => {
		const binding = conversationId ? bindingOf(conversationId) : undefined;
		if (binding?.legacyModels?.availableModels?.length) return binding.legacyModels;
		return [...bindings.values()].find((item) => item.legacyModels?.availableModels?.length)?.legacyModels ?? lastLegacyModels;
	};

	const activeModelIdOf = (conversationId?: string): string | null => {
		const cfg = anyConfig(conversationId);
		const fromCfg = configCurrentModelId(cfg);
		if (fromCfg) return qualifyModelId(activeProviderIdOf(cfg), fromCfg);
		const fromLegacy = anyLegacyModels(conversationId)?.currentModelId ?? null;
		if (fromLegacy) return fromLegacy;
		if (!nativeModels) return null;
		const binding = conversationId ? bindingOf(conversationId) : undefined;
		return nativeModels.currentModelId(binding?.engineSessionId);
	};

	const warmCatalog = async (): Promise<void> => {
		// 使用本地原生模型存储的引擎（如 FreeHand）无需通过 session/new 探测模型，避免产生空白临时会话
		if (nativeModels) {
			catalogProbed = true;
			return;
		}
		if (catalogProbed || lastConfig.length > 0 || (lastLegacyModels?.availableModels?.length ?? 0) > 0) return;
		catalogProbed = true;
		await withProbeCwd(async (cwd) => {
			const created = await client.request<AcpSessionInitResponse>("session/new", { cwd, mcpServers: [] });
			applySessionMeta(undefined, created);
			if (created?.sessionId && client.capabilities().sessionClose) {
				await client.request("session/close", { sessionId: created.sessionId }).catch(() => undefined);
			}
		});
	};

	const ensureLive = async (conversationId: string): Promise<Binding | null> => {
		const binding = bindingOf(conversationId);
		if (!binding) return null;
		if (binding.live) return binding;
		const mcpServers = options.mcpServers?.(conversationId) ?? [];
		const caps = client.capabilities();

		// 优先走 session/resume（不重放历史）；不支持则走 session/load 并捕获历史消息
		const tryLoad = async (): Promise<void> => {
			const capture: ReplayCapture = { messages: [], currentRole: null, blocks: [], tools: new Map() };
			replayCaptures.set(binding.engineSessionId, capture);
			try {
				const result = await client.request<AcpSessionInitResponse>("session/load", {
					sessionId: binding.engineSessionId,
					cwd: binding.cwd || process.cwd(),
					mcpServers,
				});
				flushReplayMessage(capture);
				if (capture.messages.length > 0) {
					cachedMessages.set(conversationId, sanitizeHistoricalActions(capture.messages));
				}
				binding.live = true;
				applySessionMeta(binding, result);
			} finally {
				replayCaptures.delete(binding.engineSessionId);
			}
		};

		if (caps.sessionResume) {
			try {
				const result = await client.request<AcpSessionInitResponse>("session/resume", {
					sessionId: binding.engineSessionId,
					cwd: binding.cwd || process.cwd(),
					mcpServers,
				});
				binding.live = true;
				applySessionMeta(binding, result);
				return binding;
			} catch {
				if (caps.loadSession) {
					await tryLoad();
					return binding;
				}
				throw new Error(`无法恢复 ${spec.label} 会话`);
			}
		}

		if (caps.loadSession) {
			await tryLoad();
			return binding;
		}

		// 某些轻量 ACP 实现不宣告 resume/load：按顺序尝试 resume → load → 直接标记 live
		try {
			const result = await client.request<AcpSessionInitResponse>("session/resume", {
				sessionId: binding.engineSessionId,
				cwd: binding.cwd || process.cwd(),
				mcpServers,
			});
			binding.live = true;
			applySessionMeta(binding, result);
			return binding;
		} catch {
			try {
				await tryLoad();
				return binding;
			} catch {
				binding.live = true;
				return binding;
			}
		}
	};

	const setConfigOption = async (conversationId: string, configId: string, value: string): Promise<boolean> => {
		lastError = null;
		try {
			const binding = await ensureLive(conversationId);
			if (!binding) {
				lastError = "先打开一个会话";
				return false;
			}
			const result = await client.request<{ configOptions?: OpencodeConfigOption[] }>("session/set_config_option", {
				sessionId: binding.engineSessionId,
				configId,
				value,
			});
			applySessionMeta(binding, result);
			return true;
		} catch (error) {
			lastError = friendlyAcpError(spec, error);
			return false;
		}
	};

	const handleReplayUpdate = (capture: ReplayCapture, update: OpencodeUpdate): void => {
		const kind = update.sessionUpdate;
		if (kind === "user_message_chunk") {
			if (capture.currentRole !== "user") {
				flushReplayMessage(capture);
				capture.currentRole = "user";
			}
			appendTextBlock(capture.blocks, "text", textOfContent(update.content));
			return;
		}
		if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
			if (capture.currentRole !== "assistant") {
				flushReplayMessage(capture);
				capture.currentRole = "assistant";
			}
			appendTextBlock(
				capture.blocks,
				kind === "agent_thought_chunk" ? "thinking" : "text",
				textOfContent(update.content),
			);
			return;
		}
		if (kind === "tool_call" || kind === "tool_call_update") {
			if (capture.currentRole !== "assistant") {
				flushReplayMessage(capture);
				capture.currentRole = "assistant";
			}
			const id = update.toolCallId;
			if (typeof id !== "string" || !id) return;
			const existing = capture.tools.get(id);
			if (!existing) {
				const started = toolStartEvent({
					toolCallId: id,
					title: update.title,
					kind: update.kind,
					rawInput: update.rawInput,
				});
				if (started.type === "tool_start") {
					const block: ToolBlock = {
						kind: "tool",
						toolCallId: started.toolCallId,
						name: started.name,
						argsSummary: started.argsSummary,
						...(started.argsFull ? { argsFull: started.argsFull } : {}),
						status: "running",
						outputExcerpt: "",
						truncated: false,
						startedAt: Date.now(),
					};
					capture.tools.set(id, block);
					capture.blocks.push(block);
				}
			}
			if (isFinalToolStatus(update.status)) {
				const ended = toolEndEvent(update);
				const target = capture.tools.get(id);
				if (target && ended.type === "tool_end") {
					target.status = ended.status;
					if (ended.output) target.outputExcerpt = ended.output;
					target.endedAt = Date.now();
				}
			}
		}
	};

	const handleToolUpdate = (conversationId: string, update: OpencodeUpdate): void => {
		const toolCallId = update.toolCallId;
		if (typeof toolCallId !== "string" || toolCallId === "") return;
		const facts: ToolFacts = { toolCallId };
		if (typeof update.title === "string") facts.title = update.title;
		if (typeof update.kind === "string") facts.kind = update.kind;
		if (update.rawInput !== undefined) facts.rawInput = update.rawInput;
		rememberTool(facts);
		const merged = toolFacts.get(toolCallId) ?? facts;
		subagents.onToolStart(conversationId, {
			toolCallId,
			title: merged.title,
			rawInput: merged.rawInput,
		});

		const turn = active.get(conversationId);
		if (!turn || turn.ended) return;

		if (!turn.started.has(toolCallId)) {
			const final = isFinalToolStatus(update.status);
			if (!hasUsableToolFacts(merged) && !final) return;
			turn.started.add(toolCallId);
			const started = toolStartEvent(merged);
			if (started.type === "tool_start") {
				turn.tools.set(toolCallId, {
					kind: "tool",
					toolCallId: started.toolCallId,
					name: started.name,
					argsSummary: started.argsSummary,
					...(started.argsFull ? { argsFull: started.argsFull } : {}),
					status: "running",
					outputExcerpt: "",
					truncated: false,
					startedAt: Date.now(),
				});
			}
			turn.onEvent(started);
		}
		if (!isFinalToolStatus(update.status) || turn.finished.has(toolCallId)) return;
		turn.finished.add(toolCallId);
		const ended = toolEndEvent(update);
		if (ended.type === "tool_end") {
			const block = turn.tools.get(toolCallId);
			if (block) {
				block.status = ended.status;
				if (ended.output) block.outputExcerpt = ended.output;
				block.endedAt = Date.now();
			}
			subagents.onToolEnd(conversationId, {
				toolCallId,
				status: ended.status,
				output: ended.output,
			});
		}
		turn.onEvent(ended);
	};

	const handleNotification = (notification: { method: string; params: Record<string, unknown> }): void => {
		if (notification.method !== "session/update") return;
		const params = notification.params;
		const engineSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
		const update = (params.update ?? {}) as OpencodeUpdate;

		// `session/load` 重放阶段：捕获历史消息，不往活跃回合推送
		const capture = replayCaptures.get(engineSessionId);
		if (capture) {
			handleReplayUpdate(capture, update);
			return;
		}

		const conversationId = byEngineSession.get(engineSessionId);
		if (!conversationId) return;

		if (update.sessionUpdate === "config_option_update") {
			applySessionMeta(bindingOf(conversationId) ?? undefined, { configOptions: update.configOptions });
			return;
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			handleToolUpdate(conversationId, update);
			return;
		}
		const event = textEventOf(update);
		if (!event) return;
		const turn = active.get(conversationId);
		if (!turn || turn.ended) return;
		if (event.type === "text_delta") turn.assistantText += event.text;
		if (event.type === "thinking_delta") turn.assistantThinking += event.text;
		turn.onEvent(event);
	};

	const handlePermission = async (id: number | string, params: OpencodePermissionRequest): Promise<void> => {
		const facts = params.toolCall?.toolCallId ? toolFacts.get(params.toolCall.toolCallId) : undefined;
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
			void handlePermission(request.id, request.params as OpencodePermissionRequest);
			return;
		}
		client.respondError(request.id, -32601, `pop-agent 未实现的服务端请求：${request.method}`);
	});

	const recordTurnToCache = (conversationId: string, userText: string, turn: ActiveTurn): void => {
		const history = cachedMessages.get(conversationId) ?? [];
		const next = [...history];
		const now = Date.now();
		if (userText.trim()) {
			next.push({
				id: `acp-u-${next.length + 1}`,
				role: "user",
				ts: now,
				blocks: [{ kind: "text", text: userText }],
			});
		}
		const assistantBlocks: MessageBlock[] = [];
		if (turn.assistantThinking.trim()) {
			assistantBlocks.push({ kind: "thinking", text: turn.assistantThinking });
		}
		for (const tool of turn.tools.values()) assistantBlocks.push(tool);
		if (turn.assistantText.trim()) {
			assistantBlocks.push({ kind: "text", text: turn.assistantText });
		}
		if (assistantBlocks.length > 0) {
			next.push({
				id: `acp-a-${next.length + 1}`,
				role: "assistant",
				ts: now,
				endedAt: now,
				blocks: assistantBlocks,
			});
		}
		cachedMessages.set(conversationId, sanitizeHistoricalActions(next));
	};

	const reloadLiveSessionSilently = async (conversationId: string, binding: Binding): Promise<void> => {
		if (!binding.live || !client.capabilities().loadSession) return;
		const mcpServers = options.mcpServers?.(conversationId) ?? [];
		const discard: ReplayCapture = { messages: [], currentRole: null, blocks: [], tools: new Map() };
		replayCaptures.set(binding.engineSessionId, discard);
		try {
			const result = await client.request<AcpSessionInitResponse>("session/load", {
				sessionId: binding.engineSessionId,
				cwd: binding.cwd || process.cwd(),
				mcpServers,
			});
			applySessionMeta(binding, result);
		} finally {
			replayCaptures.delete(binding.engineSessionId);
		}
	};

	const switchModelInternal = async (sessionId: string, modelId: string): Promise<boolean> => {
		const cfg = anyConfig(sessionId);
		const modelCfgId = cfg.find((item) => item.category === "model" || item.id === "model")?.id ?? "model";
		const provOpt = providerConfigOption(cfg);
		const slash = modelId.indexOf("/");
		if (provOpt && slash > 0 && slash < modelId.length - 1) {
			const targetProv = modelId.slice(0, slash).trim();
			const targetBare = modelId.slice(slash + 1).trim();
			const curProv = provOpt.currentValue?.trim() ?? "";
			const provChoices = flattenChoices(provOpt);
			const canSwitchProv = targetProv === curProv || provChoices.some((c) => c.value === targetProv);
			if (canSwitchProv) {
				if (targetProv !== curProv) {
					const okProv = await setConfigOption(sessionId, provOpt.id, targetProv);
					if (!okProv) return false;
				}
				const cfgAfter = anyConfig(sessionId);
				const nextModelCfgId = cfgAfter.find((item) => item.category === "model" || item.id === "model")?.id ?? modelCfgId;
				const bareVal = configModelValueFor(cfgAfter, targetBare) ?? targetBare;
				return setConfigOption(sessionId, nextModelCfgId, bareVal);
			}
		}
		const cfgVal = configModelValueFor(cfg, modelId);
		if (cfgVal) {
			return setConfigOption(sessionId, modelCfgId, cfgVal);
		}
		const legacy = anyLegacyModels(sessionId);
		const legacyVal = legacyModelValueFor(legacy, modelId);
		if (legacyVal) {
			lastError = null;
			try {
				const binding = await ensureLive(sessionId);
				if (!binding) {
					lastError = "先打开一个会话";
					return false;
				}
				await client.request("session/set_model", {
					sessionId: binding.engineSessionId,
					modelId: legacyVal,
				});
				if (binding.legacyModels) binding.legacyModels = { ...binding.legacyModels, currentModelId: legacyVal };
				if (lastLegacyModels) lastLegacyModels = { ...lastLegacyModels, currentModelId: legacyVal };
				return true;
			} catch (error) {
				lastError = friendlyAcpError(spec, error);
				return false;
			}
		}
		if (nativeModels) {
			lastError = null;
			const binding = bindingOf(sessionId);
			const res = nativeModels.switchModel(modelId, binding?.engineSessionId);
			if (!res.ok) {
				lastError = res.error ?? `切换模型失败：${modelId}`;
				return false;
			}
			if (res.reloadSession && binding?.live) {
				try {
					await reloadLiveSessionSilently(sessionId, binding);
				} catch (error) {
					lastError = friendlyAcpError(spec, error);
					return false;
				}
			}
			return true;
		}
		lastError = `这个模型不在 ${spec.label} 的可选列表里：${modelId}`;
		return false;
	};

	const engine: GenericAcpEngine = {
		client,
		subagents,
		version: () => client.version(),

		async prewarm() {
			await client.ensureStarted();
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`${spec.key}：读取模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		async reloadModels() {
			for (const binding of bindings.values()) {
				binding.live = false;
				binding.config = [];
				binding.legacyModels = null;
			}
			lastConfig = [];
			lastLegacyModels = null;
			catalogProbed = false;
			await warmCatalog().catch((error: unknown) => {
				options.log?.(`${spec.key}：重读模型目录失败：${error instanceof Error ? error.message : String(error)}`);
			});
		},

		async createSession(sessionOptions: EngineSessionOptions) {
			const isolated = sessionOptions.ephemeral === true || sessionOptions.readOnly === true;
			const mcpServers = isolated ? [] : (options.mcpServers?.(sessionOptions.sessionId) ?? []);
			const created = await client
				.request<AcpSessionInitResponse>("session/new", {
					cwd: sessionOptions.workspace,
					mcpServers,
				})
				.catch((error: unknown) => {
					throw new Error(friendlyAcpError(spec, error));
				});
			const engineSessionId = created?.sessionId;
			if (!engineSessionId) throw new Error(`${spec.label} 没有返回 sessionId`);

			const canonicalId = isolated ? sessionOptions.sessionId : engineSessionId;
			if (!isolated) options.aliasSession?.(sessionOptions.sessionId, engineSessionId);
			const binding: Binding = {
				engineSessionId,
				cwd: sessionOptions.workspace,
				live: true,
				config: created.configOptions ?? [],
				legacyModels: created.models ?? null,
			};
			bindings.set(canonicalId, binding);
			byEngineSession.set(engineSessionId, canonicalId);
			applySessionMeta(binding, created);

			const wanted = (options.model ?? defaultModelFromEnv(spec))?.trim();
			if (wanted && wanted !== activeModelIdOf(canonicalId)) {
				await switchModelInternal(canonicalId, wanted);
			}
			return {
				sessionPath: null,
				engineSessionId,
				...(isolated ? {} : { sessionId: engineSessionId }),
			};
		},

		async openSession(openOptions: EngineOpenOptions) {
			const engineSessionId = openOptions.engineSessionId ?? openOptions.sessionPath ?? openOptions.sessionId;
			const binding: Binding = {
				engineSessionId,
				cwd: openOptions.cwd ?? "",
				live: false,
				config: [],
				legacyModels: null,
			};
			bindings.set(openOptions.sessionId, binding);
			byEngineSession.set(engineSessionId, openOptions.sessionId);
		},

		async sendMessage(sessionId, text, onEvent, sendOptions) {
			const binding = await ensureLive(sessionId).catch((error: unknown) => {
				throw new Error(friendlyAcpError(spec, error));
			});
			if (!binding) throw new Error(`${spec.label} 会话还没准备好（先新建一个会话）`);
			if (active.has(sessionId)) throw new Error(`这个会话已经有回合在跑：${spec.label} 同一会话同时只能跑一条 prompt`);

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
				assistantText: "",
				assistantThinking: "",
				tools: new Map(),
			};
			active.set(sessionId, turn);

			const model = activeModelIdOf(sessionId);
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
				const result = await client.request<OpencodePromptResult>(
					"session/prompt",
					{ sessionId: binding.engineSessionId, prompt },
					{ timeoutMs: 30 * 60 * 1000 },
				);
				recordTurnToCache(sessionId, text, turn);
				const usage = usageEventOf(result);
				if (usage && !turn.ended) onEvent(usage);
				const reason = stopReasonToTurnEnd(result?.stopReason);
				subagents.onTurnEnd(sessionId, reason);
				if (!turn.ended) onEvent({ type: "turn_end", reason });
			} catch (error) {
				subagents.onTurnEnd(sessionId, "error");
				throw new Error(friendlyAcpError(spec, error));
			} finally {
				turn.ended = true;
				finish();
				active.delete(sessionId);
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
			if (client.capabilities().sessionClose) {
				await client.request("session/close", { sessionId: binding.engineSessionId }).catch(() => undefined);
			}
		},

		async closeSession(sessionId) {
			await engine.parkSession?.(sessionId);
			const binding = bindingOf(sessionId);
			bindings.delete(sessionId);
			if (binding) byEngineSession.delete(binding.engineSessionId);
		},

		async dispose() {
			bindings.clear();
			byEngineSession.clear();
			active.clear();
			toolFacts.clear();
			replayCaptures.clear();
			lastConfig = [];
			lastLegacyModels = null;
			catalogProbed = false;
			subagents.dispose?.();
			client.close();
		},

		setApprovalHandler(handler) {
			approvalHandler = handler;
		},

		async listModels(sessionId): Promise<EngineModelInfo[]> {
			const cfg = anyConfig(sessionId);
			const activeProv = activeProviderIdOf(cfg);
			const fromConfig = configModelOptions(cfg).map((item) => ({
				...item,
				id: qualifyModelId(activeProv, item.id),
			}));
			if (fromConfig.length > 0) {
				if (spec.key === "goose") {
					const seen = new Set(fromConfig.map((m) => m.id));
					for (const extra of readGooseCustomProviderModels()) {
						if (!seen.has(extra.id)) {
							seen.add(extra.id);
							fromConfig.push(extra);
						}
					}
				}
				return fromConfig;
			}
			const fromLegacy = legacyModelOptions(anyLegacyModels(sessionId));
			if (fromLegacy.length > 0) return fromLegacy;
			if (spec.key === "goose") {
				const custom = readGooseCustomProviderModels();
				if (custom.length > 0) return custom;
			}
			if (nativeModels) {
				const binding = sessionId ? bindingOf(sessionId) : undefined;
				return nativeModels.listModels(binding?.engineSessionId);
			}
			return [];
		},

		async switchModel(sessionId, modelId) {
			return switchModelInternal(sessionId, modelId);
		},

		async currentModel(sessionId) {
			return parseProviderAndModel(spec, activeModelIdOf(sessionId));
		},

		async sessionModel(sessionId) {
			return engine.currentModel?.(sessionId) ?? null;
		},

		async listThinkingLevels(sessionId) {
			const fromConfig = thinkingLevels(anyConfig(sessionId));
			if (fromConfig.length > 0) return fromConfig;
			if (nativeModels) {
				const binding = sessionId ? bindingOf(sessionId) : undefined;
				return nativeModels.listThinkingLevels(binding?.engineSessionId);
			}
			return [];
		},

		async getThinkingLevel(sessionId) {
			const fromConfig = currentThinkingLevel(anyConfig(sessionId));
			if (fromConfig) return fromConfig;
			if (nativeModels) {
				const binding = sessionId ? bindingOf(sessionId) : undefined;
				return nativeModels.getThinkingLevel(binding?.engineSessionId);
			}
			return null;
		},

		async setThinkingLevel(sessionId, level) {
			const cfg = anyConfig(sessionId);
			if (thinkingLevels(cfg).length > 0) {
				return setConfigOption(sessionId, thinkingConfigId(cfg), level);
			}
			if (nativeModels) {
				lastError = null;
				const binding = bindingOf(sessionId);
				const res = nativeModels.setThinkingLevel(level, binding?.engineSessionId);
				if (!res.ok) {
					lastError = res.error ?? `切换思考档位失败：${level}`;
					return false;
				}
				if (res.reloadSession && binding?.live) {
					try {
						await reloadLiveSessionSilently(sessionId, binding);
					} catch (error) {
						lastError = friendlyAcpError(spec, error);
						return false;
					}
				}
				return true;
			}
			return setConfigOption(sessionId, thinkingConfigId(cfg), level);
		},

		lastError: () => lastError,

		async readUiMessages(sessionId) {
			const cached = cachedMessages.get(sessionId);
			if (cached && cached.length > 0) {
				subagents.restoreFromMessages(sessionId, cached);
				return cached;
			}
			const binding = bindingOf(sessionId);
			if (binding && !binding.live && client.capabilities().loadSession) {
				await ensureLive(sessionId).catch(() => undefined);
			}
			const after = cachedMessages.get(sessionId) ?? [];
			subagents.restoreFromMessages(sessionId, after);
			return after;
		},

		async readTranscript(sessionId): Promise<EngineMessage[]> {
			const messages = await engine.readUiMessages(sessionId);
			return messages.map((message) => ({
				role: message.role,
				ts: message.ts,
				text: message.blocks
					.filter((b): b is { kind: "text"; text: string } => b.kind === "text")
					.map((b) => b.text)
					.join("\n"),
			}));
		},

		async readSystemPrompt(sessionId) {
			const binding = bindingOf(sessionId);
			if (!binding) return null;
			const cwd = binding.cwd || "";
			const contextFiles = collectContextFiles(cwd, {
				globalFiles: resolveGlobalInstructionFiles(spec),
				workspaceFiles: spec.workspaceInstructionFiles ?? ["AGENTS.md", "CLAUDE.md"],
			});
			const metaLines = [
				cwd ? `Working directory: ${cwd}` : "",
				activeModelIdOf(sessionId) ? `Model: ${activeModelIdOf(sessionId)}` : "",
				currentThinkingLevel(anyConfig(sessionId)) ? `Thinking level: ${currentThinkingLevel(anyConfig(sessionId))}` : "",
			].filter(Boolean);
			const sections: Array<{ title: string; body: string }> = [
				{
					title: "说明",
					body: `${spec.label} 的内置核心系统提示词封装在 CLI 内部，ACP 协议不直接返回全文；以下展示当前会话的上下文信息与本地指令文件。`,
				},
				...(metaLines.length > 0 ? [{ title: "会话上下文", body: metaLines.join("\n") }] : []),
				{ title: "上下文指令文件", body: formatContextFiles(contextFiles) },
			];
			const prompt = formatPromptSections(sections);
			return prompt !== "" ? prompt : null;
		},

		async probeModel(modelId): Promise<ModelProbeResult> {
			const startedAt = Date.now();
			let firstTokenAt: number | null = null;
			let chars = 0;
			let sessionId = "";
			try {
				const result = await withProbeCwd(async (cwd) => {
					const created = await client.request<AcpSessionInitResponse>("session/new", { cwd, mcpServers: [] });
					sessionId = created?.sessionId ?? "";
					if (!sessionId) throw new Error(`${spec.label} 未返回临时会话 id`);
					const tempId = `probe:${spec.key}:${Date.now()}`;
					const binding: Binding = {
						engineSessionId: sessionId,
						cwd,
						live: true,
						config: created.configOptions ?? [],
						legacyModels: created.models ?? null,
					};
					bindings.set(tempId, binding);
					byEngineSession.set(sessionId, tempId);
					try {
						if (modelId && modelId !== activeModelIdOf(tempId)) {
							await switchModelInternal(tempId, modelId);
						}
						await engine.sendMessage(tempId, "Reply with just: ok", (event) => {
							if (event.type === "text_delta" && event.text) {
								if (firstTokenAt === null) firstTokenAt = Date.now();
								chars += event.text.length;
							}
						});
						const totalMs = Math.max(1, Date.now() - startedAt);
						const ttftMs = firstTokenAt !== null ? Math.max(1, firstTokenAt - startedAt) : totalMs;
						const outputTokens = Math.max(1, Math.round(chars / 3));
						const genSec = Math.max(0.001, (totalMs - ttftMs) / 1000);
						const totalSec = Math.max(0.001, totalMs / 1000);
						return {
							ok: true as const,
							ttftMs,
							totalMs,
							outputTokens,
							tps: firstTokenAt !== null ? Number((outputTokens / genSec).toFixed(1)) : null,
							averageTps: Number((outputTokens / totalSec).toFixed(1)),
						};
					} finally {
						await engine.closeSession?.(tempId).catch(() => undefined);
					}
				});
				return result;
			} catch (error) {
				return { ok: false, message: friendlyAcpError(spec, error) };
			}
		},
	};

	return engine;
}

type AcpSessionListRow = {
	sessionId?: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
};

/**
 * 通用 ACP 历史会话清单提供者：
 * - 若客户端已启动且支持 `session/list`，按标准 ACP 拉取历史并按目录分组为 `PiProject[]`；
 * - 若该 CLI 尚未启动（未切换到它）、未安装或未实现 `session/list`，静默返回空数组，不拖慢启动。
 */
export function createGenericAcpSessionsProvider(
	spec: GenericAcpAgentSpec,
	options: {
		client: GenericAcpClient;
		workspace: string;
		log?: (text: string) => void;
	},
): () => Promise<PiProject[]> {
	return async () => {
		try {
			await options.client.ensureStarted();
		} catch {
			return [];
		}
		let rows: AcpSessionListRow[] = [];
		try {
			const res = await options.client.request<{ sessions?: AcpSessionListRow[] }>(
				"session/list",
				{},
				{ timeoutMs: LIST_TIMEOUT_MS },
			);
			rows = Array.isArray(res?.sessions) ? res.sessions : [];
		} catch {
			// 部分 ACP 实现要求带 cwd 参数才返回会话列表
			try {
				const res = await options.client.request<{ sessions?: AcpSessionListRow[] }>(
					"session/list",
					{ cwd: options.workspace },
					{ timeoutMs: LIST_TIMEOUT_MS },
				);
				rows = Array.isArray(res?.sessions) ? res.sessions : [];
			} catch {
				return [];
			}
		}

		const byCwd = new Map<string, PiSessionSummary[]>();
		for (const row of rows) {
			const id = row.sessionId?.trim();
			const cwd = row.cwd?.trim() || options.workspace;
			if (!id || isScratchCwd(cwd)) continue;
			const updatedAt = row.updatedAt ? Date.parse(row.updatedAt) : 0;
			const summary: PiSessionSummary = {
				id,
				engineSessionId: id,
				cwd,
				title: row.title?.trim() || id.slice(0, 12),
				startedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
				updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
				model: null,
			};
			const list = byCwd.get(cwd) ?? [];
			list.push(summary);
			byCwd.set(cwd, list);
		}

		const projects: PiProject[] = [];
		for (const [cwd, sessions] of byCwd.entries()) {
			sessions.sort((a, b) => b.updatedAt - a.updatedAt);
			projects.push({
				cwd,
				name: basename(cwd) || cwd,
				sessions,
			});
		}
		projects.sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
		return projects;
	};
}
