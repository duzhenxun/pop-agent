/**
 * ACP 引擎通用子代理追踪器（`claude` / `opencode` / `dsh` 共用）。
 *
 * 这三家引擎通过父会话的工具调用发起子代理：
 *   - `claude`：`Task` / `Agent`（入参 `{subagent_type, description, prompt, model}`）
 *   - `opencode`：`task`（入参 `{subagent_type, description, prompt}`）
 *   - `dsh`：`subagent` / `subagent_fork`（入参 `{description, prompt, provider, model, reasoning_effort, run_in_background}`）
 *
 * 职责：
 *   1. 在 `tool_call` / `tool_call_update` 到达时立即推送 `running` 卡片到对话区下方；
 *   2. 工具收口时回填结果正文、耗时与状态（`completed` / `failed` / `aborted`）；
 *   3. 支持在卡片上点「停止」取消在飞子代理，并在打开历史会话时从历史 `ToolBlock` 还原卡片。
 */
import type { SubagentRunView, SubagentStatus, UiMessage } from "../protocol.js";
import type { SubagentEnginePort, SubagentRequest } from "./port.js";

const MAX_RUNS = 60;
const RESULT_CHARS = 4000;
const SUBAGENT_TOOL_NAMES = new Set(["task", "agent", "subagent", "subagent_fork"]);

const BUILTIN_LABELS: Record<string, string> = {
	readonly: "Read-only",
	execute: "Execute",
	explore: "Explore",
	plan: "Plan",
	coder: "Coder",
	ui: "UI",
	qa: "QA",
	"general-purpose": "General purpose",
	general: "General",
	subagent: "Subagent",
	fork: "Fork",
};

type TrackedRun = {
	view: SubagentRunView;
	toolCallId: string;
	backgroundPending: boolean;
	settled: boolean;
};

function asObject(raw: unknown): Record<string, unknown> | null {
	if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
		return raw as Record<string, unknown>;
	}
	if (typeof raw === "string" && raw.trim().startsWith("{")) {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			return null;
		}
	}
	return null;
}

function pickString(record: Record<string, unknown> | null, ...keys: string[]): string {
	if (!record) return "";
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return "";
}

/** 判定一次工具调用是否为子代理委派（兼容 opencode 第二阶段将 title 改写为任务描述的行为） */
export function isAcpSubagentTool(
	toolName: string | undefined,
	title: string | undefined,
	rawInput: unknown,
): boolean {
	const name = (toolName ?? "").trim().toLowerCase();
	if (SUBAGENT_TOOL_NAMES.has(name)) return true;
	const normalizedTitle = (title ?? "").trim().toLowerCase();
	if (SUBAGENT_TOOL_NAMES.has(normalizedTitle)) return true;
	const input = asObject(rawInput);
	if (!input) return false;
	return typeof input.subagent_type === "string" && typeof input.prompt === "string";
}

function defaultProfileOf(toolName: string | undefined, title: string | undefined, input: Record<string, unknown> | null): string {
	const explicit = pickString(input, "role", "subagent_type", "agent", "type");
	if (explicit) return explicit;
	const lower = ((toolName ?? title) ?? "").trim().toLowerCase();
	if (lower === "subagent_fork") return "fork";
	if (lower === "subagent") return "subagent";
	return "execute";
}

function modelOfInput(input: Record<string, unknown> | null): string | undefined {
	const provider = pickString(input, "provider");
	const model = pickString(input, "model");
	if (!model || model === "inherit") return undefined;
	return provider && !model.includes("/") ? `${provider}/${model}` : model;
}

export type AcpSubagentsTracker = SubagentEnginePort & {
	onToolStart(
		conversationId: string,
		input: { toolCallId: string; toolName?: string; title?: string; rawInput?: unknown },
	): void;
	onToolEnd(
		conversationId: string,
		input: { toolCallId: string; status: "ok" | "failed"; output: string },
	): void;
	onTurnEnd(conversationId: string, reason: "done" | "interrupted" | "error"): void;
	restoreFromMessages(conversationId: string, messages: readonly UiMessage[]): void;
	concurrency(): number;
	enabled(): boolean;
};

export function createAcpSubagents(options: {
	engineLabel: string;
	cancelSession: (conversationId: string) => void;
	profileLabel?: (id: string) => string | null;
	onConfigMutated?: () => void;
	now?: () => number;
}): AcpSubagentsTracker {
	const now = options.now ?? Date.now;
	const runs = new Map<string, TrackedRun>();
	const order: string[] = [];
	const byCallKey = new Map<string, string>();
	const listeners = new Set<(run: SubagentRunView) => void>();
	let limit = 4;
	let enabled = true;

	const resolveLabel = (profileId: string): string => {
		const trimmed = profileId.trim();
		if (!trimmed) return "Subagent";
		return (
			options.profileLabel?.(trimmed) ??
			BUILTIN_LABELS[trimmed.toLowerCase()] ??
			trimmed
		);
	};

	const emit = (view: SubagentRunView): void => {
		const copy: SubagentRunView = { ...view };
		for (const listener of listeners) {
			try {
				listener(copy);
			} catch {
				// 宿主异常不影响引擎流
			}
		}
	};

	const trim = (): void => {
		while (order.length > MAX_RUNS) {
			const oldest = order.shift();
			if (!oldest) break;
			const item = runs.get(oldest);
			if (item && item.view.status === "running") {
				order.push(oldest);
				break;
			}
			if (item) byCallKey.delete(item.toolCallId);
			runs.delete(oldest);
		}
	};

	const record = (item: TrackedRun): void => {
		if (!runs.has(item.view.id)) order.push(item.view.id);
		runs.set(item.view.id, item);
		byCallKey.set(item.toolCallId, item.view.id);
		trim();
	};

	return {
		concurrency: () => limit,
		enabled: () => enabled,
		setConcurrency(next) {
			const clamped = Math.max(1, Math.min(12, Math.round(next)));
			if (clamped !== limit) {
				limit = clamped;
				options.onConfigMutated?.();
			}
		},
		setEnabled(value) {
			if (value !== enabled) {
				enabled = value;
				options.onConfigMutated?.();
			}
		},
		reload() {
			options.onConfigMutated?.();
		},

		onToolStart(conversationId, info) {
			const callKey = `${conversationId}:${info.toolCallId}`;
			const existingId = byCallKey.get(callKey);
			const existing = existingId ? runs.get(existingId) : undefined;
			if (!existing && !isAcpSubagentTool(info.toolName, info.title, info.rawInput)) return;

			const parsed = asObject(info.rawInput);
			const profileId = defaultProfileOf(info.toolName, info.title, parsed);
			const label = resolveLabel(profileId);
			const cleanTitle =
				info.title && !SUBAGENT_TOOL_NAMES.has(info.title.trim().toLowerCase()) ? info.title.trim() : "";
			const description = pickString(parsed, "description") || cleanTitle || label;
			const prompt = pickString(parsed, "prompt");
			const model = modelOfInput(parsed);

			if (existing) {
				existing.view = {
					...existing.view,
					...(profileId ? { profile: profileId, label } : {}),
					...(description ? { description } : {}),
					...(prompt ? { task: prompt } : {}),
					...(model ? { model } : {}),
				};
				emit(existing.view);
				return;
			}

			const id = `acp:${conversationId}:${info.toolCallId}`;
			const tracked: TrackedRun = {
				view: {
					id,
					conversationId,
					profile: profileId,
					label,
					description,
					status: "running",
					task: prompt,
					startedAt: now(),
					...(model ? { model } : {}),
				},
				toolCallId: callKey,
				backgroundPending: false,
				settled: false,
			};
			record(tracked);
			emit(tracked.view);
		},

		onToolEnd(conversationId, info) {
			const callKey = `${conversationId}:${info.toolCallId}`;
			const runId = byCallKey.get(callKey);
			if (!runId) return;
			const tracked = runs.get(runId);
			if (!tracked || tracked.settled) return;

			const trimmed = info.output.trim();
			// DSH continuable 模式返回 `started subagent <id>`，真正在回合内后台继续跑，等回合落定再收口
			if (info.status === "ok" && /^started (?:background )?subagent (?:job )?\S+$/i.test(trimmed)) {
				tracked.backgroundPending = true;
				return;
			}

			tracked.settled = true;
			if (info.status === "ok") {
				tracked.view = {
					...tracked.view,
					status: "completed",
					endedAt: now(),
					activeTool: undefined,
					...(trimmed ? { result: trimmed.slice(0, RESULT_CHARS) } : {}),
				};
			} else {
				tracked.view = {
					...tracked.view,
					status: "failed",
					endedAt: now(),
					activeTool: undefined,
					error: trimmed.slice(0, 300) || "子代理执行失败",
				};
			}
			emit(tracked.view);
		},

		onTurnEnd(conversationId, reason) {
			for (const item of runs.values()) {
				if (item.view.conversationId !== conversationId || item.settled) continue;
				item.settled = true;
				const status: SubagentStatus =
					reason === "interrupted" ? "aborted" : reason === "error" ? "failed" : "completed";
				item.view = {
					...item.view,
					status,
					endedAt: now(),
					activeTool: undefined,
					...(status === "aborted" ? { error: "已停止" } : {}),
					...(status === "failed" && !item.view.error ? { error: "回合已中断" } : {}),
				};
				emit(item.view);
			}
		},

		restoreFromMessages(conversationId, messages) {
			for (const message of messages) {
				if (message.role !== "assistant") continue;
				for (const block of message.blocks) {
					if (block.kind !== "tool") continue;
					const parsed = asObject(block.argsFull ?? block.argsSummary);
					if (!isAcpSubagentTool(block.name, block.name, parsed)) continue;

					const id = `acp:${conversationId}:${block.toolCallId}`;
					if (runs.has(id)) continue;

					const profileId = defaultProfileOf(block.name, block.name, parsed);
					const label = resolveLabel(profileId);
					const cleanName = !SUBAGENT_TOOL_NAMES.has(block.name.trim().toLowerCase()) ? block.name.trim() : "";
					const description = pickString(parsed, "description") || cleanName || label;
					const prompt = pickString(parsed, "prompt");
					const model = modelOfInput(parsed) ?? message.model;
					const finished = block.status !== "running" || message.endedAt !== undefined;
					const status: SubagentStatus =
						block.status === "failed" ? "failed" : finished ? "completed" : "running";
					const output = block.outputExcerpt.trim();

					const tracked: TrackedRun = {
						view: {
							id,
							conversationId,
							profile: profileId,
							label,
							description,
							status,
							task: prompt,
							startedAt: block.startedAt || message.ts,
							...(finished ? { endedAt: block.endedAt ?? message.endedAt ?? block.startedAt ?? message.ts } : {}),
							...(model ? { model } : {}),
							...(status === "completed" && output ? { result: output.slice(0, RESULT_CHARS) } : {}),
							...(status === "failed" ? { error: output.slice(0, 300) || "子代理执行失败" } : {}),
						},
						toolCallId: `${conversationId}:${block.toolCallId}`,
						backgroundPending: false,
						settled: status !== "running",
					};
					record(tracked);
					emit(tracked.view);
				}
			}
		},

		async start(_request: SubagentRequest) {
			throw new Error(`${options.engineLabel} 的子代理由模型在对话中自动委派（面板用于配置模板、查看进度与停止）`);
		},

		async interrupt(runId) {
			const tracked = runs.get(runId);
			if (!tracked || tracked.settled) return;
			tracked.settled = true;
			options.cancelSession(tracked.view.conversationId);
			tracked.view = {
				...tracked.view,
				status: "aborted",
				endedAt: now(),
				activeTool: undefined,
				error: "已停止",
			};
			emit(tracked.view);
		},

		get(runId) {
			const item = runs.get(runId);
			return item ? { ...item.view } : null;
		},

		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		dispose() {
			listeners.clear();
			runs.clear();
			order.length = 0;
			byCallKey.clear();
		},
	};
}
