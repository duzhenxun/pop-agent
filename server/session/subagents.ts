/**
 * 子代理桥（宿主侧）：引擎的运行记录 → 服务端状态 → 快照。
 *
 * 分工纪律（和审批桥 / 模型控制器一致）：
 *   - 引擎只知道「跑了什么、什么时候跑完」；
 *   - 宿主决定「面板上显示哪些、并发上限是多少、模板存在哪」；
 *   - 快照只带**当前会话**的运行记录（别的会话的子代理不该占这一帧的体积）。
 *
 * 模板与开关落 `~/.pop-agent/agents`（见 subagents/profile-store.ts）：
 * 面板改完立刻对**新建的**子代理生效（已经在跑的不动）。
 */
import type { SubagentProfileView, SubagentRunView, SubagentSettingsView } from "../protocol.js";
import type { EnginePort } from "../engine/port.js";
import type { ServerState } from "../snapshot/state.js";
import {
	deleteSubagentProfile,
	listSubagentProfileViews,
	readSubagentSettings,
	saveSubagentProfile,
	writeSubagentSettings,
} from "../subagents/profile-store.js";

type SubagentBridge = {
	/** 读模板 + 开关；订阅当前引擎的运行事件（建 runtime 时调一次） */
	init(): void;
	/** 切引擎之后：旧引擎的子代理已经作废，重新订阅新引擎 */
	engineChanged(): void;
	/** 把当前会话的子代理全部停掉（删会话 / 关引擎时用） */
	stopAll(conversationId: string): Promise<void>;
	/** 写入/更新一条宿主编排的外部子代理运行记录（例如跨引擎交叉验证卡片），并可选注册停止回调 */
	upsertExternal(run: SubagentRunView, onInterrupt?: () => Promise<void> | void): void;
	interrupt(runId: string): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
	steer(runId: string, text: string): Promise<Result>;
	saveProfile(
		profile: SubagentProfileView,
	): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
	deleteProfile(profileId: string): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
	applySettings(
		patch: Partial<SubagentSettingsView>,
	): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
	/** 只刷新模板与开关（外部改了 md 文件时用） */
	reload(): void;
	dispose(): void;
};

type Result = { ok: true } | { ok: false; error: { code: string; message: string } };

function fail(code: string, message: string): Result {
	return { ok: false, error: { code, message } };
}

/** 保留最近多少条运行记录（面板要「刚才那个跑完了」这类上下文，但不要无限涨） */
const KEEP_PER_CONVERSATION = 30;

export function createSubagentBridge(options: {
	agentDir: string;
	/** 可热切换的引擎代理：切引擎后 `engine.subagents` 指向新引擎 */
	engine: EnginePort;
	state: ServerState;
	pushSnapshot: () => void;
	/** 子代理失败时给界面一条提示（面板关着也看得见） */
	onNotice?: (text: string, level: "info" | "warn" | "error") => void;
}): SubagentBridge {
	const { state } = options;
	let unsubscribe: (() => void) | null = null;
	/** 宿主外部编排子代理（如跨引擎交叉验证）的停止回调：runId -> stop */
	const externalInterrupts = new Map<string, () => Promise<void> | void>();

	const reload = (): void => {
		state.subagentProfiles = listSubagentProfileViews(options.agentDir);
		state.subagentSettings = readSubagentSettings(options.agentDir);
		const port = options.engine.subagents;
		port?.setConcurrency(state.subagentSettings.enabled ? state.subagentSettings.concurrency : 1);
		// 引擎能真正关掉委派时（codex / claude / opencode / dsh / agy）就把开关传下去
		port?.setEnabled?.(state.subagentSettings.enabled);
		port?.reload?.();
	};

	/** 一条运行记录的变化：按会话落进 state，只保留最近 N 条 */
	const applyRun = (run: SubagentRunView): void => {
		const list = state.subagentsByConversation[run.conversationId] ?? [];
		const previous = list.find((item) => item.id === run.id);
		// 只在「本轮实时运行刚变成失败」的那一下提示一次（打开历史会话还原旧记录时不弹告警）
		const wasLive =
			previous?.status === "running" ||
			previous?.status === "queued" ||
			(previous === undefined && Date.now() - (run.endedAt ?? run.startedAt) < 15_000);
		if (run.status === "failed" && previous?.status !== "failed" && wasLive) {
			options.onNotice?.(`子代理「${run.label}」失败：${run.error ?? "未知错误"}`, "warn");
		}
		// 已存在的运行记录原地更新，绝不因为收到流式/工具更新就挪到队首（避免多张并行卡片互换位置）
		const existingIndex = list.findIndex((item) => item.id === run.id);
		const next =
			existingIndex >= 0
				? list.map((item, idx) => (idx === existingIndex ? run : item))
				: [run, ...list].slice(0, KEEP_PER_CONVERSATION);
		state.subagentsByConversation = { ...state.subagentsByConversation, [run.conversationId]: next };
		options.pushSnapshot();
	};

	const attach = (): void => {
		unsubscribe?.();
		unsubscribe = null;
		const port = options.engine.subagents;
		// 引擎没有子代理也要读模板：面板要能看见并管理那 3 个内置模板（只是跑不了）
		if (!port) {
			reload();
			options.pushSnapshot();
			return;
		}
		unsubscribe = port.subscribe(applyRun);
		reload();
		options.pushSnapshot();
	};

	return {
		init() {
			reload();
			attach();
		},

		engineChanged() {
			// 换引擎：旧引擎的子代理不会再推事件，画面上留着只会误导
			state.subagentsByConversation = {};
			attach();
		},

		async stopAll(conversationId) {
			const list = state.subagentsByConversation[conversationId] ?? [];
			for (const run of list) {
				if (run.status !== "running" && run.status !== "queued") continue;
				const ext = externalInterrupts.get(run.id);
				if (ext) {
					externalInterrupts.delete(run.id);
					await Promise.resolve(ext()).catch(() => undefined);
				} else {
					await options.engine.subagents?.interrupt(run.id).catch(() => undefined);
				}
			}
			const { [conversationId]: _dropped, ...rest } = state.subagentsByConversation;
			state.subagentsByConversation = rest;
		},

		upsertExternal(run, onInterrupt) {
			if (run.status === "running" || run.status === "queued") {
				if (onInterrupt) externalInterrupts.set(run.id, onInterrupt);
			} else {
				externalInterrupts.delete(run.id);
			}
			applyRun(run);
		},

		async interrupt(runId) {
			const ext = externalInterrupts.get(runId);
			if (ext) {
				externalInterrupts.delete(runId);
				await Promise.resolve(ext());
				return { ok: true };
			}
			const port = options.engine.subagents;
			if (!port) return fail("subagent.unsupported", "当前引擎没有子代理");
			const known = Object.values(state.subagentsByConversation)
				.flat()
				.some((run) => run.id === runId);
			if (!known) return fail("subagent.not_found", `没有这个子代理：${runId}`);
			await port.interrupt(runId);
			return { ok: true };
		},

		async steer(runId, text) {
			const trimmed = text.trim();
			if (!trimmed) return fail("subagent.invalid_steer", "纠偏指令不能为空");
			const known = Object.values(state.subagentsByConversation)
				.flat()
				.find((run) => run.id === runId);
			if (!known) return fail("subagent.not_found", `没有这个子代理：${runId}`);
			if (externalInterrupts.has(runId)) {
				return fail("subagent.steer_unsupported", "当前引擎不支持对运行中的子代理单独纠偏（可在 Pi 引擎中使用）");
			}
			const port = options.engine.subagents;
			if (!port?.steer) {
				return fail(
					"subagent.steer_unsupported",
					"当前引擎不支持对运行中的子代理单独纠偏（可在 Pi 引擎中使用）",
				);
			}
			if (known.status !== "running") {
				return fail("subagent.not_running", "该子代理当前不在运行中，无法纠偏");
			}
			try {
				await port.steer(runId, trimmed);
				return { ok: true };
			} catch (error) {
				return fail("subagent.steer_failed", error instanceof Error ? error.message : String(error));
			}
		},

		async saveProfile(profile) {
			try {
				saveSubagentProfile(options.agentDir, profile);
			} catch (error) {
				return fail("subagent.invalid_profile", error instanceof Error ? error.message : String(error));
			}
			reload();
			options.pushSnapshot();
			return { ok: true };
		},

		async deleteProfile(profileId) {
			try {
				deleteSubagentProfile(options.agentDir, profileId);
			} catch (error) {
				return fail("subagent.delete_failed", error instanceof Error ? error.message : String(error));
			}
			reload();
			options.pushSnapshot();
			return { ok: true };
		},

		async applySettings(patch) {
			try {
				state.subagentSettings = writeSubagentSettings(options.agentDir, patch);
			} catch (error) {
				return fail("subagent.settings_failed", error instanceof Error ? error.message : String(error));
			}
			reload();
			options.pushSnapshot();
			return { ok: true };
		},

		reload,

		dispose() {
			unsubscribe?.();
			unsubscribe = null;
			externalInterrupts.clear();
		},
	};
}
