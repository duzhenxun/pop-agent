/**
 * Antigravity（`agy acp`）ACP 的**纯映射**（不碰网络/子进程/磁盘）。
 *
 * 实测依据（agy 1.5.22，`agy acp --app-data-dir antigravity`）：
 *   - `session/new` / `session/resume` 同时给 `models`（模型×档位笛卡尔积）与 `configOptions`：
 *       `{id:"model", category:"model"}`（纯净的基础模型：`gemini-4-neon`、`claude-opus-5-5`…）、
 *       `{id:"thought_level", category:"thought_level"}`（`low|medium|high|xhigh`；Orchestrator 模型无此项）、
 *       `{id:"mode", category:"mode"}`。
 *     用 `configOptions` + `session/set_config_option` 管模型和思考档最干净：模型与档位正交，
 *     切到不支持推理档位的模型时 `thought_level` 项自动消失，界面同步隐藏档位控件。
 *   - `_meta.antigravity.systemPrompt.append` 原生支持在 `session/new` 追加系统提示词（「想想」引导）。
 *   - 工具第一条 `tool_call` 就带齐 `name`（如 `read_file` / `write_file` / `run_command`）与 `args`/`rawInput`；
 *     `update_focus` / `update_steps` 是界面状态伪工具，不画成工具卡片（与 Claude 的 `TodoWrite` 同口径）。
 *   - `session/request_permission` 的 JSON-RPC `id` 是字符串（`"1"`），选项按 `kind` 匹配。
 *   - `session/prompt` 返回 `{stopReason, usage:{inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens}}`。
 */
import type { ApprovalRequest, EngineEvent, EngineModelInfo } from "./port.js";
import { missingEngineMessage } from "./engine-specs.js";

type AgyChoice = { value: string; name?: string; description?: string; group?: string };

export type AgyConfigOption = {
	id: string;
	name?: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: Array<AgyChoice | { group: string; name?: string; options: AgyChoice[] }>;
};

export type AgyPromptUsage = {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
};

export type AgyPromptResult = {
	stopReason?: string;
	usage?: AgyPromptUsage;
};

/** Antigravity 内部状态伪工具：不展示成对话流里的工具卡片 */
export const AGY_META_TOOLS = new Set(["update_focus", "update_steps", "task_boundary"]);

export function isAgyMetaTool(name: string | undefined): boolean {
	return typeof name === "string" && AGY_META_TOOLS.has(name.trim().toLowerCase());
}

/** 裸模型 id → `provider/model`（`claude-*` 归 `anthropic`，其余归 `google`） */
export function formatAgyModelId(rawValue: string): string {
	const trimmed = rawValue.trim();
	if (trimmed === "") return "";
	if (trimmed.includes("/")) return trimmed;
	const provider = trimmed.toLowerCase().startsWith("claude-") ? "anthropic" : "google";
	return `${provider}/${trimmed}`;
}

/** `google/gemini-4-carbon` → `{ provider: "google", model: "gemini-4-carbon" }` */
export function parseAgyModelId(value: string | undefined | null): { provider: string; model: string } | null {
	const formatted = value ? formatAgyModelId(value) : "";
	if (formatted === "") return null;
	const index = formatted.indexOf("/");
	if (index <= 0 || index === formatted.length - 1) return null;
	return { provider: formatted.slice(0, index), model: formatted.slice(index + 1) };
}

/**
 * `transcript.jsonl` 里记录的 `model` 带档位后缀（如 `gemini-4-carbon-medium`），
 * 去掉尾部的推理档位后缀，和 `configOptions` 的基础模型 id 对齐。
 */
export function normalizeTranscriptModel(
	rawModel: string | undefined | null,
): { provider: string; model: string } | null {
	const trimmed = (rawModel ?? "").trim();
	if (trimmed === "") return null;
	const stripped = trimmed.replace(/-(low|medium|high|xhigh|max)$/i, "");
	return parseAgyModelId(stripped || trimmed);
}

function flattenChoices(option: AgyConfigOption | undefined): AgyChoice[] {
	if (!option?.options) return [];
	const out: AgyChoice[] = [];
	for (const entry of option.options) {
		if ("options" in entry && Array.isArray(entry.options)) {
			for (const choice of entry.options) out.push({ ...choice, group: choice.group ?? entry.group ?? entry.name });
		} else {
			out.push(entry as AgyChoice);
		}
	}
	return out;
}

const modelOptionOf = (config: AgyConfigOption[] | undefined): AgyConfigOption | undefined =>
	(config ?? []).find((entry) => entry.category === "model" || entry.id === "model");

export function modelOptions(config: AgyConfigOption[] | undefined): EngineModelInfo[] {
	const option = modelOptionOf(config);
	const current = option?.currentValue;
	const seen = new Set<string>();
	const models: EngineModelInfo[] = [];
	for (const choice of flattenChoices(option)) {
		const raw = choice.value?.trim();
		if (!raw || seen.has(raw)) continue;
		seen.add(raw);
		models.push({
			id: formatAgyModelId(raw),
			label: (choice.name ?? raw).trim(),
			...(raw === current ? { current: true } : {}),
		});
	}
	return models;
}

export function currentModelId(config: AgyConfigOption[] | undefined): string | null {
	const raw = modelOptionOf(config)?.currentValue?.trim() ?? "";
	return raw === "" ? null : formatAgyModelId(raw);
}

/** 工作台里的模型标识（`google/gemini-4-carbon` 或裸名）→ `session/set_config_option` 的 value */
export function modelValueFor(config: AgyConfigOption[] | undefined, wanted: string): string | null {
	const trimmed = wanted.trim();
	if (trimmed === "") return null;
	const bare = trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
	for (const choice of flattenChoices(modelOptionOf(config))) {
		if (choice.value === bare || choice.value === trimmed || choice.name === trimmed) return choice.value;
	}
	return null;
}

function thinkingOptionOf(config: AgyConfigOption[] | undefined): AgyConfigOption | undefined {
	return (config ?? []).find(
		(entry) => entry.category === "thought_level" || entry.id === "thought_level" || entry.id === "effort",
	);
}

export function thinkingLevels(config: AgyConfigOption[] | undefined): string[] {
	return flattenChoices(thinkingOptionOf(config))
		.map((choice) => choice.value)
		.filter((value): value is string => typeof value === "string" && value !== "");
}

export function currentThinkingLevel(config: AgyConfigOption[] | undefined): string | null {
	return thinkingOptionOf(config)?.currentValue ?? null;
}

export function thinkingConfigId(config: AgyConfigOption[] | undefined): string {
	return thinkingOptionOf(config)?.id ?? "thought_level";
}

// ---------------------------------------------------------------------------
// session/update → EngineEvent
// ---------------------------------------------------------------------------

export type AgyUpdate = {
	sessionUpdate?: string;
	content?: unknown;
	toolCallId?: string;
	name?: string;
	args?: unknown;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
	rawOutput?: unknown;
	configOptions?: unknown;
};

export function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((item) => textOfContent(item))
			.filter((text) => text !== "")
			.join("");
	}
	if (content !== null && typeof content === "object") {
		const entry = content as { type?: unknown; text?: unknown; content?: unknown; path?: unknown; newText?: unknown };
		if (typeof entry.text === "string" && (entry.type === undefined || entry.type === "text")) return entry.text;
		if (entry.type === "content" && entry.content !== undefined) return textOfContent(entry.content);
		if (entry.type === "diff" && typeof entry.path === "string") return `已写入 ${entry.path}`;
	}
	return "";
}

export function textEventOf(update: AgyUpdate): EngineEvent | null {
	if (update.sessionUpdate === "agent_message_chunk") {
		const text = textOfContent(update.content);
		return text === "" ? null : { type: "text_delta", text };
	}
	if (update.sessionUpdate === "agent_thought_chunk") {
		const text = textOfContent(update.content);
		return text === "" ? null : { type: "thinking_delta", text };
	}
	return null;
}

export type ToolFacts = {
	toolCallId: string;
	toolName?: string;
	title?: string;
	kind?: string;
	rawInput?: unknown;
};

export function toolFactsOf(update: AgyUpdate): ToolFacts | null {
	const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
	if (toolCallId === "") return null;
	const facts: ToolFacts = { toolCallId };
	if (typeof update.name === "string" && update.name !== "") facts.toolName = update.name;
	if (typeof update.title === "string" && update.title !== "") facts.title = update.title;
	if (typeof update.kind === "string" && update.kind !== "") facts.kind = update.kind;
	const input = update.rawInput ?? update.args;
	if (input !== undefined) facts.rawInput = input;
	return facts;
}

/** 从工具参数里挑最有代表性的一行（兼容 Antigravity 的大驼峰参数名 CommandLine / Path） */
export function summarizeToolInput(toolName: string | undefined, rawInput: unknown): string {
	const input = rawInput !== null && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : null;
	const pick = (...keys: string[]): string | null => {
		for (const key of keys) {
			const value = input?.[key];
			if (typeof value === "string" && value.trim() !== "") return value;
		}
		return null;
	};
	const name = (toolName ?? "").toLowerCase();
	if (name === "run_command" || name === "bash" || name === "shell") {
		const command = pick("CommandLine", "command", "cmd");
		if (command) return command;
	}
	if (["read_file", "write_file", "edit_file", "read", "write", "edit"].includes(name)) {
		const path = pick("Path", "file_path", "path", "TargetFile");
		if (path) return path;
	}
	if (name === "search_web" || name === "webfetch" || name === "websearch") {
		const query = pick("query", "url");
		if (query) return query;
	}
	if (name === "invoke_subagent" || name === "task") {
		const role = pick("Role", "description", "Prompt", "prompt");
		if (role) return role;
	}
	if (
		name === "background_task" ||
		name.endsWith("__background_task") ||
		name.endsWith(":background_task") ||
		name.endsWith("/background_task")
	) {
		const action = pick("action");
		const target = pick("label", "command", "id");
		if (action) return target ? `${action} · ${target}` : action;
	}
	if (name === "canvas" || name.endsWith("__canvas") || name.endsWith(":canvas") || name.endsWith("/canvas")) {
		const action = pick("action");
		const target = pick("goal", "title", "id");
		if (action) return target ? `${action} · ${target}` : action;
	}
	const generic = pick(
		"CommandLine",
		"Path",
		"command",
		"file_path",
		"path",
		"query",
		"pattern",
		"url",
		"Prompt",
		"prompt",
	);
	return generic ?? safeJson(rawInput);
}

function hasSpareArgs(rawInput: unknown, summary: string): boolean {
	if (rawInput === null || typeof rawInput !== "object") return false;
	const keys = Object.keys(rawInput as Record<string, unknown>);
	if (keys.length === 0) return false;
	if (keys.length > 1) return true;
	const only = (rawInput as Record<string, unknown>)[keys[0] as string];
	return typeof only === "string" ? only !== summary : true;
}

export function toolStartEvent(facts: ToolFacts): EngineEvent {
	const name = (facts.toolName ?? "").trim() || (facts.title ?? "").trim() || facts.kind || "tool";
	const summary = summarizeToolInput(facts.toolName, facts.rawInput);
	const full = facts.rawInput === undefined ? "" : safeJson(facts.rawInput);
	return {
		type: "tool_start",
		toolCallId: facts.toolCallId,
		name,
		argsSummary: summary.length > 300 ? `${summary.slice(0, 300)}…` : summary,
		...(hasSpareArgs(facts.rawInput, summary) ? { argsFull: full } : {}),
	};
}

export function isFinalToolStatus(status: string | undefined): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

export function toolEndEvent(update: AgyUpdate): EngineEvent {
	const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "agy-tool";
	const fromRaw = outputTextOf(update.rawOutput);
	const output = fromRaw !== "" ? fromRaw : textOfContent(update.content);
	return {
		type: "tool_end",
		toolCallId,
		status: update.status === "completed" ? "ok" : "failed",
		output,
	};
}

function outputTextOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.map((item) => outputTextOf(item))
			.filter((text) => text !== "")
			.join("\n");
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (Object.keys(record).length === 0) return "";
		if (typeof record.output === "string") return record.output;
		if (typeof record.text === "string") return record.text;
		if (record.content !== undefined) return outputTextOf(record.content);
		const stdout = typeof record.stdout === "string" ? record.stdout : "";
		const stderr = typeof record.stderr === "string" ? record.stderr : "";
		if (stdout !== "" || stderr !== "") return [stdout, stderr].filter((text) => text !== "").join("\n");
		return safeJson(value);
	}
	return "";
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

export function usageEventOf(result: AgyPromptResult | undefined): EngineEvent | null {
	const usage = result?.usage;
	if (!usage) return null;
	const input = Number(usage.inputTokens ?? 0);
	const output = Number(usage.outputTokens ?? 0) + Number(usage.thoughtTokens ?? 0);
	const cacheRead = Number(usage.cachedReadTokens ?? 0);
	const cacheWrite = Number(usage.cachedWriteTokens ?? 0);
	if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;
	return { type: "usage", input, output, cacheRead, cacheWrite, final: true };
}

export function stopReasonToTurnEnd(reason: string | undefined): "done" | "interrupted" | "error" {
	if (reason === "cancelled") return "interrupted";
	if (reason === "refusal") return "error";
	return "done";
}

// ---------------------------------------------------------------------------
// 权限请求
// ---------------------------------------------------------------------------

type AgyPermissionOption = { optionId?: string; name?: string; kind?: string };

export type AgyPermissionRequest = {
	sessionId?: string;
	toolCall?: { toolCallId?: string; name?: string; title?: string; kind?: string; args?: unknown; rawInput?: unknown };
	options?: AgyPermissionOption[];
};

export function permissionApprovalRequest(request: AgyPermissionRequest, tool?: ToolFacts): ApprovalRequest {
	const toolName =
		(request.toolCall?.name ?? tool?.toolName ?? "").trim() ||
		(request.toolCall?.title ?? tool?.title ?? "").trim() ||
		"Antigravity 工具调用";
	const args = request.toolCall?.rawInput ?? request.toolCall?.args ?? tool?.rawInput;
	const summary = args === undefined ? "" : summarizeToolInput(toolName, args);
	const kind = request.toolCall?.kind ?? tool?.kind ?? "";
	const riskNote =
		kind === "execute" || /run_command|bash|shell/i.test(toolName)
			? "Antigravity 请求执行这条终端命令；是否放行由你决定"
			: kind === "edit" || /write_file|edit_file/i.test(toolName)
				? "Antigravity 请求修改这个文件；是否放行由你决定"
				: "Antigravity 请求执行这个操作；是否放行由你决定";
	return {
		toolName,
		argsSummary: summary.length > 300 ? `${summary.slice(0, 300)}…` : summary,
		scopeKey: `agy|${toolName}`,
		scopeHint: toolName,
		riskNote,
	};
}

export function permissionOptionId(
	options: AgyPermissionOption[] | undefined,
	decision: "once" | "always" | "deny",
): string {
	const list = (options ?? []).filter(
		(option): option is { optionId: string; kind?: string } => typeof option.optionId === "string",
	);
	const byKind = (kinds: string[]): string | null => {
		for (const kind of kinds) {
			const hit = list.find((option) => option.kind === kind);
			if (hit) return hit.optionId;
		}
		return null;
	};
	const picked =
		decision === "deny"
			? (byKind(["reject_once", "reject_always"]) ??
				list.find((option) => /reject|deny|cancel/i.test(option.optionId))?.optionId)
			: (byKind(decision === "always" ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"]) ??
				list.find((option) => /allow|accept|approve/i.test(option.optionId))?.optionId);
	return picked ?? list[0]?.optionId ?? (decision === "deny" ? "deny" : "allow");
}

export function friendlyAgyError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/ENOENT|spawn .* ENOENT|command not found/i.test(message)) {
		return missingEngineMessage("agy");
	}
	if (/not signed in|authentication|unauthor|401|403|login/i.test(message)) {
		return "Antigravity 还没登录或凭据已失效：先打开 Antigravity 桌面端（或终端跑 `agy acp --login`）登录一次";
	}
	if (/Session not found|trajectory.*not found|cascade.*not found/i.test(message)) {
		return "Antigravity 里找不到这条会话（可能已被清理）：新建一条即可";
	}
	return message;
}
