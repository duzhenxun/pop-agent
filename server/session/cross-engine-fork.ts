/**
 * 跨引擎分叉编排（2026-12-09）：把一条会话（到分叉点为止）带到**另一个引擎**的新会话里接着聊。
 *
 * 为什么不是原生分叉：各引擎的会话文件格式互不相认（pi 的会话树 / Claude 的 JSONL / Codex 的 thread），
 * 只能把对话整理成文字交过去。流程：
 *   1. 找到源会话所在引擎的 Runtime，读出**完整**消息并截到分叉点；
 *   2. 校验：目标引擎存在且已启用、工作目录还在、源会话这一轮没在生成、确实有内容可带；
 *   3. 整理成交接文本（全量保留，不截断，见 handoff-transcript.ts）；
 *   4. 把发起分叉的那个标签页切到目标引擎，在**同一个工作目录**下新建会话；
 *   5. 登记「待注入上下文」（落盘），用户发第一条消息时拼在前面（见 handoff-store.ts / turn-send.ts）。
 *
 * 原会话一个字不动；源引擎继续在后台运行（多引擎池，切引擎不清状态）。
 */
import type { ProtocolError } from "../protocol.js";
import { prepareCarriedMessages } from "./handoff-store.js";
import { buildHandoffTranscript, selectTurnsForHandoff, sliceForHandoff } from "./handoff-transcript.js";
import type { Result, Runtime } from "./runtime-types.js";

export type CrossEngineForkPayload = {
	conversationId: string;
	messageId?: string;
	startMessageId?: string;
	targetEngine: string;
	/** 挑选轮次分叉（0-based 轮次索引列表）；给了时允许同引擎交接新建干净会话 */
	selectedTurns?: number[];
};

export type CrossEngineForkResult =
	{ ok: true; conversationId: string; workspace: string; engine: string } | { ok: false; error: ProtocolError };

type SourceRuntime = Pick<Runtime, "state" | "readMessagesForHandoff" | "conversationInfoOf">;
type TargetRuntime = Pick<Runtime, "newConversation" | "setPendingHandoff" | "notify">;

export type CrossEngineForkDeps = {
	/** 源会话归哪个已实例化的 Runtime（找不到就退回发起者当前在看的那个） */
	sourceOf: (conversationId: string, clientId?: string) => SourceRuntime | null;
	/** 取目标引擎的 Runtime 并等它初始化好（引擎不存在 / 起不来就抛错） */
	targetOf: (engine: string) => Promise<TargetRuntime>;
	/** 引擎注册名 → 规范名 + 显示名；不认识返回 null */
	engineInfo: (engine: string) => { name: string; label: string } | null;
	/** 把这个标签页的视图切到目标引擎（= 顶栏切引擎，只动这一个标签页） */
	switchClient: (clientId: string, engine: string) => Promise<Result>;
	/** 工作目录还在不在（被删 / 被移走就不分叉，绝不悄悄换目录） */
	dirExists: (path: string) => boolean;
	now: () => number;
};

const fail = (code: string, message: string): CrossEngineForkResult => ({ ok: false, error: { code, message } });

export function createCrossEngineFork(deps: CrossEngineForkDeps) {
	return async (payload: CrossEngineForkPayload, clientId?: string): Promise<CrossEngineForkResult> => {
		const isSelective = Array.isArray(payload.selectedTurns) && payload.selectedTurns.length > 0;
		if (payload.startMessageId && !isSelective) {
			return fail("fork.unsupported", "分叉到其它引擎暂不支持「从某条消息开始」，请从某条回复或会话菜单分叉");
		}
		const target = deps.engineInfo(payload.targetEngine);
		if (!target) return fail("fork.engine_unknown", `没有这个引擎：${payload.targetEngine}`);

		const source = deps.sourceOf(payload.conversationId, clientId);
		if (!source) return fail("session.not_found", `会话不存在：${payload.conversationId}`);
		const sourceState = source.state();
		const sourceEngine = sourceState.engine;
		const sameEngine = target.name === sourceEngine;
		if (sameEngine && !isSelective) {
			return fail("fork.same_engine", "这条会话本来就在这个引擎里，请用「在当前引擎分叉」");
		}
		const enabled = sourceState.settings.enabledEngines ?? [];
		if (!sameEngine && enabled.length > 0 && !enabled.includes(target.name)) {
			return fail("fork.engine_disabled", `${target.label} 没有启用，先在设置里启用它`);
		}

		const info = source.conversationInfoOf(payload.conversationId);
		if (!info) return fail("session.not_found", `会话不存在：${payload.conversationId}`);
		if (!deps.dirExists(info.workspace)) {
			return fail("fork.workspace_missing", `工作目录不存在了：${info.workspace}（被删除或移动过），无法分叉`);
		}

		const messages = await source.readMessagesForHandoff(payload.conversationId);
		if (messages === null) return fail("session.open_failed", "打不开源会话，无法分叉");
		const running = (sourceState.runningByConversation[payload.conversationId]?.status ?? "idle") !== "idle";
		const sliced = isSelective
			? selectTurnsForHandoff(messages, payload.selectedTurns!, running)
			: sliceForHandoff(messages, payload.messageId, running);
		if (!sliced.ok) return fail(sliced.code, sliced.message);
		const { transcript, turns } = buildHandoffTranscript(sliced.messages);
		if (transcript.trim() === "") return fail("fork.empty", "选中的轮次里没有可带过去的内容");

		let targetRuntime: TargetRuntime;
		try {
			targetRuntime = await deps.targetOf(target.name);
		} catch (error) {
			return fail(
				"fork.engine_unavailable",
				`${target.label} 启动失败：${error instanceof Error ? error.message : String(error)}`,
			);
		}

		// 跨引擎时先切视图、再建会话；同引擎挑选轮次分叉已在当前引擎，不需要切引擎视图并保留源会话模型
		if (clientId && !sameEngine) {
			const switched = await deps.switchClient(clientId, target.name);
			if (!switched.ok) return switched;
		}
		const sourceModel = sameEngine
			? (sourceState.modelByConversation?.[payload.conversationId] ??
				[...messages].reverse().find((msg) => msg.role === "assistant" && msg.model)?.model ??
				sourceState.model ??
				undefined)
			: undefined;
		const created = await targetRuntime.newConversation(
			info.workspace,
			clientId,
			sourceModel ? { model: sourceModel } : undefined,
		);
		if (!created.ok) return created;

		const sourceLabel = deps.engineInfo(sourceEngine)?.label ?? sourceEngine;
		const carriedMessages = prepareCarriedMessages(sliced.messages, sourceEngine, sourceLabel);
		targetRuntime.setPendingHandoff(created.conversationId, {
			fromEngine: sourceEngine,
			fromLabel: sourceLabel,
			sourceConversationId: payload.conversationId,
			sourceTitle: info.title,
			turns,
			transcript,
			messages: carriedMessages,
			...(sameEngine ? { sameEngine: true } : {}),
			createdAt: deps.now(),
		});
		targetRuntime.notify(
			sameEngine
				? `🌱 已挑选 ${turns} 轮对话新建干净会话（原会话不变）：上方已展示保留的记录，发第一条消息时会同步上下文给 ${target.label}`
				: isSelective
					? `🌱 已挑选 ${turns} 轮对话从 ${sourceLabel} 分叉到 ${target.label}（原会话不变）：发第一条消息时会同步上下文给 ${target.label}`
					: `🌱 已从 ${sourceLabel} 分叉到 ${target.label}：原对话「${info.title}」的 ${turns} 轮完整记录已展示在上方，发第一条消息时会同步上下文给 ${target.label}（原会话不变）`,
			"info",
		);
		return { ok: true, conversationId: created.conversationId, workspace: info.workspace, engine: target.name };
	};
}
