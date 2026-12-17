/**
 * 多 Bot 群聊核心调度器（4 种调度模式 + 5 道防互怼护栏 + 实时流式投影）：
 *
 * 调度优先级：
 *   1. 显式 `@Bot` / `@all` 最高优先（无视群默认模式，按 `@` 顺序依次唤醒）；
 *   2. `mention`：未 `@` 任何人时仅发轻提示，不误触发；
 *   3. `router`（默认）：调用轻量智能路由挑选 1~2 位最对口成员；
 *   4. `all`：全员按序发言（后一位看见前一位结论，减少重复）；
 *   5. `relay`：严格按群配置里成员排列顺序 `A → B → C` 接力推进。
 *
 * 5 道防互怼 / 防烧爆 Token 护栏：
 *   1. 跳数硬上限（`maxHops`，默认 0，上限 6）；
 *   2. 反自叫过滤（Bot `@` 自己直接忽略）；
 *   3. Ping-Pong 互怼熔断（同一对 `A ↔ B` 往返达 2 次或总发言数达 `min(N*2, 8)` 立刻停并提示）；
 *   4. 一键停止全部（`interrupt` 中断当前 Bot 并清空剩余队列）；
 *   5. 用户插话接管（新消息到达自动取消旧接力队列并打断当前 Bot）。
 */
import type { EnginePort } from "../engine/port.js";
import { createMarkerStreamFilter, reduceActionMarkers } from "../markers/actions.js";
import type {
	BotGroupSpec,
	GroupTurnQueueView,
	ProtocolError,
	RunningState,
	UiMessage,
} from "../protocol.js";
import type { CompleteTextInput, TextCompletion } from "../session/one-shot.js";
import { resolveUiLanguage } from "../session/settings.js";
import { applyEngineEvent, type TurnEventContext } from "../session/turn-events.js";
import { setRunning } from "../session/turn-finish.js";
import { settleTurnMarkers } from "../session/turn-markers.js";
import { appendText, createMessage } from "../snapshot/messages.js";
import { actionsOf, emptyRunning, setActionsOf, type ServerState } from "../snapshot/state.js";
import type { SubagentProfileSpec } from "../subagents/profile-store.js";
import { buildBotGuidance, buildGroupTurnPrompt } from "./guidance.js";
import { parseGroupMentions } from "./group-mentions.js";
import { routeGroupSpeakers } from "./group-router.js";
import type { BotGroupStore } from "./group-store.js";

const MAX_TRANSCRIPT_MESSAGES = 16;
const MAX_TRANSCRIPT_CHARS = 12_000;

type ActiveGroupRun = {
	token: number;
	aborted: boolean;
	activeExecSessionId: string | null;
	activeExecEngine: EnginePort | null;
	activeMessageId: string | null;
};

type QueuedSpeaker = {
	botId: string;
	hop: number;
	triggerText: string;
	triggeredByLabel?: string;
};

export type GroupDispatcherDeps = {
	state: ServerState;
	botEngine: () => EnginePort | null;
	/** 按成员配置的引擎名解析执行引擎（支持同一个群内不同 Bot 混用 pi / agy / codex / claude 等引擎） */
	engineForBot?: (engineName: string) => EnginePort | null;
	groupStore: BotGroupStore;
	profileOf: (botId: string) => SubagentProfileSpec | null;
	now: () => number;
	nextId: (prefix: string) => string;
	titleChars: number;
	turnContext: TurnEventContext;
	completeText?: (input: CompleteTextInput) => Promise<TextCompletion>;
	notice: (text: string, level?: "info" | "warn" | "error", key?: string, conversationId?: string) => void;
	touchConversation: (conversationId: string, patch?: { title?: string }) => void;
	refreshGroupSessions: () => void;
	pushSnapshot: () => void;
	/** 群回合中断或结束时收尾该群挂起的待审批请求，防止弹窗卡死 */
	cancelPendingApproval?: (conversationId: string) => void;
	onGroupTurnFinished?: (info: {
		conversationId: string;
		title: string;
		workspace: string;
		failed: boolean;
		interrupted: boolean;
	}) => void;
};

export type BotGroupDispatcher = {
	send(conversationId: string, text: string): Promise<{ ok: true } | { ok: false; error: ProtocolError }>;
	interrupt(conversationId: string): Promise<boolean>;
	isRunning(conversationId: string): boolean;
};

function textOfMessage(message: UiMessage): string {
	return message.blocks
		.filter((block) => block.kind === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function formatGroupTranscript(
	messages: readonly UiMessage[],
	labelOf: (botId: string) => string,
	maxMessages = MAX_TRANSCRIPT_MESSAGES,
): string {
	const recent = messages.slice(-maxMessages);
	const lines: string[] = [];
	let total = 0;
	for (const msg of recent) {
		const body = textOfMessage(msg);
		if (!body) continue;
		const who = msg.role === "user" ? "用户" : msg.senderBotId ? labelOf(msg.senderBotId) : "助手";
		const clipped = body.length > 1500 ? `${body.slice(0, 1500)}…` : body;
		const line = `[${who}]: ${clipped}`;
		if (total + line.length > MAX_TRANSCRIPT_CHARS && lines.length > 0) break;
		lines.push(line);
		total += line.length;
	}
	return lines.join("\n\n");
}

function detectPingPong(spokenIds: readonly string[], nextBotId: string): boolean {
	if (spokenIds.length < 3) return false;
	const last = spokenIds[spokenIds.length - 1];
	const prev = spokenIds[spokenIds.length - 2];
	const prev2 = spokenIds[spokenIds.length - 3];
	// 已经形成 A → B → A，下一跳又是 B（连续往返 2 次）
	return prev2 === nextBotId && prev === last && last !== nextBotId;
}

export function createBotGroupDispatcher(deps: GroupDispatcherDeps): BotGroupDispatcher {
	const activeRuns = new Map<string, ActiveGroupRun>();
	let runSeq = 0;

	const setQueueView = (conversationId: string, view: GroupTurnQueueView | null): void => {
		const next = { ...deps.state.groupTurnQueue };
		if (view) next[conversationId] = view;
		else delete next[conversationId];
		deps.state.groupTurnQueue = next;
	};

	const clearRunning = (conversationId: string): void => {
		setQueueView(conversationId, null);
		setRunning(deps.state, conversationId, null);
		if (deps.state.running.conversationId === conversationId) {
			deps.state.running = emptyRunning();
		}
	};

	const interrupt = async (conversationId: string): Promise<boolean> => {
		const run = activeRuns.get(conversationId);
		if (!run) return false;
		run.aborted = true;
		deps.cancelPendingApproval?.(conversationId);
		const engine = run.activeExecEngine ?? deps.botEngine();
		if (run.activeExecSessionId && engine) {
			await engine.interrupt(run.activeExecSessionId).catch(() => undefined);
		}
		if (run.activeMessageId) {
			const list = deps.state.messages[conversationId] ?? [];
			deps.state.messages[conversationId] = list.map((m) =>
				m.id === run.activeMessageId ? { ...m, stopped: true, endedAt: deps.now() } : m,
			);
		}
		clearRunning(conversationId);
		deps.pushSnapshot();
		return true;
	};

	return {
		isRunning: (conversationId) => activeRuns.has(conversationId),
		interrupt,

		async send(conversationId, rawText) {
			const text = rawText.trim();
			if (!text) return { ok: false, error: { code: "group.empty", message: "消息内容不能为空" } };
			if (!deps.botEngine() && !deps.engineForBot) {
				return { ok: false, error: { code: "bot.unavailable", message: "常驻 Bot 运行时未就绪" } };
			}
			const groupId = deps.state.settings.botPrefs?.sessionGroupMap?.[conversationId];
			const group: BotGroupSpec | null =
				(groupId ? deps.state.settings.botPrefs?.groups?.find((g) => g.id === groupId) : null) ?? null;
			if (!group) {
				return { ok: false, error: { code: "group.not_found", message: "找不到该会话所属的 Bot 群组" } };
			}
			const members = group.memberBotIds
				.map((id) => deps.profileOf(id))
				.filter((profile): profile is SubagentProfileSpec => profile !== null);
			if (members.length === 0) {
				return { ok: false, error: { code: "group.empty_members", message: "该群组里暂无可用的 Bot 成员" } };
			}
			const memberMap = new Map(members.map((m) => [m.id, m]));
			const labelOf = (id: string) => memberMap.get(id)?.label ?? id;

			// 护栏 5：用户插话夺回控制权 —— 若旧接力还在跑，立即打断并清空旧队列
			if (activeRuns.has(conversationId)) {
				await interrupt(conversationId);
			}

			// 确保历史消息已载入内存
			if (!deps.state.messages[conversationId]) {
				deps.state.messages[conversationId] = deps.groupStore.readMessages(conversationId);
			}

			const ts = deps.now();
			const userMessage = appendText(createMessage(deps.nextId("msg"), "user", ts), text);
			const isFirst = (deps.state.messages[conversationId] ?? []).length === 0;
			if (isFirst) {
				const nextTitle = text.replace(/\s+/g, " ").trim().slice(0, deps.titleChars) || group.name;
				deps.touchConversation(conversationId, { title: nextTitle });
				deps.groupStore.rename(conversationId, nextTitle, ts);
			}
			deps.state.messages[conversationId] = [...(deps.state.messages[conversationId] ?? []), userMessage];
			deps.groupStore.appendMessage(conversationId, userMessage, ts);
			setActionsOf(deps.state, conversationId, []);
			deps.touchConversation(conversationId);
			deps.pushSnapshot();

			// 第一步：决定首批发言队列（显式 @ > 群调度模式）
			const explicit = parseGroupMentions(text, members);
			let initialBotIds: string[] = [];
			if (explicit.botIds.length > 0) {
				initialBotIds = explicit.botIds;
			} else if (group.dispatchMode === "mention") {
				deps.notice(
					"当前群为「仅 @ 点名」模式：请在消息中 @群成员 指定回复者，或在顶部切换为智能路由 / 全员模式。",
					"info",
					"group-mention-hint",
					conversationId,
				);
				deps.pushSnapshot();
				return { ok: true };
			} else if (group.dispatchMode === "all" || group.dispatchMode === "relay") {
				initialBotIds = members.map((m) => m.id);
			} else {
				// router 模式：轻量智能路由挑选 1~2 位最对口成员
				const recentContext = formatGroupTranscript(deps.state.messages[conversationId] ?? [], labelOf, 6);
				initialBotIds = await routeGroupSpeakers({
					group,
					members,
					recentContext,
					userMessage: text,
					completeText: deps.completeText,
				});
			}

			const maxHops = Math.min(6, Math.max(0, Math.round(group.maxHops ?? 0)));
			const maxTotalReplies = Math.min(Math.max(members.length * 2, 2), 8);
			const queue: QueuedSpeaker[] = initialBotIds.map((botId) => ({ botId, hop: 0, triggerText: text }));

			const run: ActiveGroupRun = {
				token: ++runSeq,
				aborted: false,
				activeExecSessionId: null,
				activeExecEngine: null,
				activeMessageId: null,
			};
			activeRuns.set(conversationId, run);

			const workspace =
				deps.state.conversations.find((c) => c.id === conversationId)?.workspace ??
				deps.groupStore.getHeader(conversationId)?.workspace ??
				deps.state.workspace;
			const lang = resolveUiLanguage(deps.state.settings);
			const spokenIds: string[] = [];
			let failedAny = false;
			let guardrailTripped: string | null = null;

			try {
				while (queue.length > 0 && !run.aborted) {
					if (spokenIds.length >= maxTotalReplies) {
						guardrailTripped = `本轮群回复已达上限（${maxTotalReplies} 条），已自动暂停接力；如需继续请手动 @ 成员。`;
						break;
					}
					const nextItem = queue.shift()!;
					const speaker = memberMap.get(nextItem.botId);
					if (!speaker) continue;

					const msgTs = deps.now();
					const speakerEngineName = speaker.engine?.trim().toLowerCase() || "pi";
					const speakerEngine = deps.engineForBot?.(speakerEngineName) ?? deps.botEngine();
					const assistantMessage = createMessage(deps.nextId("msg"), "assistant", msgTs);
					assistantMessage.senderBotId = speaker.id;
					assistantMessage.senderEngine = speakerEngineName;
					if (speaker.model) assistantMessage.model = speaker.model;
					run.activeMessageId = assistantMessage.id;

					deps.state.messages[conversationId] = [...(deps.state.messages[conversationId] ?? []), assistantMessage];
					setQueueView(conversationId, {
						currentBotId: speaker.id,
						queuedBotIds: queue.map((q) => q.botId),
						hop: nextItem.hop,
						maxHops,
					});
					const runningState: RunningState = {
						status: "streaming",
						conversationId,
						turnStartedAt: msgTs,
						streamingText: "",
						activeTool: null,
						retrying: null,
					};
					if (deps.state.activeId === conversationId) deps.state.running = runningState;
					setRunning(deps.state, conversationId, {
						status: "streaming",
						turnStartedAt: msgTs,
						streamingText: "",
						activeTool: null,
					});
					deps.pushSnapshot();

					// 构造本次发言者视角 prompt（包含前面成员已经刚说完的话）
					const historyBeforeSelf = (deps.state.messages[conversationId] ?? []).filter(
						(m) => m.id !== assistantMessage.id,
					);
					const transcript = formatGroupTranscript(historyBeforeSelf, labelOf);
					const triggerLine = nextItem.triggeredByLabel
						? `（由 @${nextItem.triggeredByLabel} 接力点名）${nextItem.triggerText}`
						: nextItem.triggerText;
					const baseGroupPrompt = buildGroupTurnPrompt({
						group,
						speaker,
						members,
						transcript,
						userPrompt: triggerLine,
						allowBotMentions: maxHops > 0,
						hop: nextItem.hop,
						maxHops,
						lang,
					});
					// Pi 引擎已通过 `botId` 原生把 SOUL/systemPrompt 注入到 systemPrompt；
					// 非 Pi 外部引擎（Agy / Codex / Claude / OpenCode / DSH）则拼入当轮发言提示词前缀
					const speakerPrompt =
						speakerEngineName !== "pi"
							? `${buildBotGuidance(speaker, lang)}\n\n---\n\n${baseGroupPrompt}`
							: baseGroupPrompt;

					// 为本次发言在目标引擎开一个轻量临时执行句柄
					const execSessionId = `grpexec-${conversationId.slice(0, 12)}-${speaker.id}-${run.token}-${spokenIds.length}`;
					let runSessionId = execSessionId;
					run.activeExecSessionId = runSessionId;
					run.activeExecEngine = speakerEngine;
					const filter = createMarkerStreamFilter();
					let rawText = "";
					let sawError = false;
					// 群聊不进主 runtime 的 turns 表，必须给每位发言成员挂独立的 onTextDelta，
					// 才能在流式阶段扣住 [[action:suggest:...]] 并实时吐出可见正文
					const speakerTurnContext: TurnEventContext = {
						...deps.turnContext,
						onTextDelta: (chunk) => {
							rawText += chunk;
							return filter.push(chunk);
						},
					};

					try {
						if (!speakerEngine) {
							throw new Error(`配置的执行引擎「${speakerEngineName}」当前不可用，请检查是否已安装并启用`);
						}
						const created = await speakerEngine.createSession({
							sessionId: execSessionId,
							workspace,
							ephemeral: true,
							botId: speaker.id,
							approvalConversationId: conversationId,
						});
						if (created.sessionId) {
							runSessionId = created.sessionId;
							run.activeExecSessionId = runSessionId;
						}
						if (speaker.model) {
							await speakerEngine.switchModel?.(runSessionId, speaker.model).catch(() => undefined);
						}
						if (speaker.thinking) {
							await speakerEngine.setThinkingLevel?.(runSessionId, speaker.thinking).catch(() => undefined);
						}
						await speakerEngine.sendMessage(runSessionId, speakerPrompt, (event) => {
							if (run.aborted) return;
							if (event.type === "error" || (event.type === "turn_end" && event.reason === "error")) {
								sawError = true;
							}
							if (event.type === "text_end") {
								// 记录权威全文用于收尾提取建议按钮，但先剥离标记后再同步正文，避免 [[action:...]] 在回合中闪现
								if (event.text && event.text.length >= rawText.length) rawText = event.text;
								const cleanedText = reduceActionMarkers(event.text, [], () => "").text;
								applyEngineEvent(speakerTurnContext, {
									conversationId,
									messageId: assistantMessage.id,
									event: { ...event, text: cleanedText },
								});
								return;
							}
							if (event.type === "turn_end") {
								// 单个成员结束不触发全局 finishTurn，由 dispatcher 统一收尾
								return;
							}
							applyEngineEvent(speakerTurnContext, {
								conversationId,
								messageId: assistantMessage.id,
								event,
							});
						});
					} catch (error) {
						sawError = true;
						const msg = error instanceof Error ? error.message : String(error);
						applyEngineEvent(speakerTurnContext, {
							conversationId,
							messageId: assistantMessage.id,
							event: { type: "error", code: "group.speaker_failed", message: `${speaker.label} 执行失败：${msg}` },
						});
					} finally {
						run.activeExecSessionId = null;
						run.activeExecEngine = null;
						deps.cancelPendingApproval?.(conversationId);
						if (speakerEngine) {
							void Promise.resolve(speakerEngine.closeSession?.(runSessionId)).catch(() => undefined);
						}
					}

					if (sawError) failedAny = true;
					const doneTs = deps.now();
					// 释放流式过滤器里未成标记的尾巴文本
					const tail = filter.flush();
					if (tail !== "") {
						deps.state.messages[conversationId] = (deps.state.messages[conversationId] ?? []).map((m) =>
							m.id === assistantMessage.id ? appendText(m, tail) : m,
						);
					}
					// 从原始文本提取 [[action:suggest:...]] 变为底部可点按钮，并从气泡正文彻底剥离标记
					const settled = settleTurnMarkers({
						state: deps.state,
						actions: actionsOf(deps.state, conversationId),
						conversationId,
						messageId: assistantMessage.id,
						rawText,
						nextId: deps.nextId,
						reason: run.aborted ? "interrupted" : sawError ? "error" : "done",
						at: doneTs,
					});
					const wanted = deps.state.settings.thinkCount;
					const actionLimit =
						typeof wanted === "number" && Number.isInteger(wanted) && wanted >= 1 && wanted <= 5 ? wanted : 5;
					setActionsOf(deps.state, conversationId, settled.actions.slice(-actionLimit));

					// 收尾这条助手消息并立刻落盘到 group-store
					const finalMsg =
						(deps.state.messages[conversationId] ?? []).find((m) => m.id === assistantMessage.id) ?? null;
					if (finalMsg) {
						deps.groupStore.appendMessage(conversationId, finalMsg, doneTs);
					}
					spokenIds.push(speaker.id);
					run.activeMessageId = null;
					deps.touchConversation(conversationId);
					deps.pushSnapshot();

					if (run.aborted) break;

					// 护栏 1~3：检查本条 Bot 回复里是否 @ 了同群其他成员（仅当允许接力且未达跳数上限）
					if (maxHops > 0 && nextItem.hop < maxHops && finalMsg) {
						const replyText = textOfMessage(finalMsg);
						const botMentions = parseGroupMentions(replyText, members, { excludeBotId: speaker.id });
						for (const targetBotId of botMentions.botIds) {
							if (queue.some((q) => q.botId === targetBotId)) continue;
							if (detectPingPong(spokenIds, targetBotId)) {
								guardrailTripped = `检测到 ${speaker.label} 与 ${labelOf(targetBotId)} 连续往返，已自动触发防互怼熔断。`;
								break;
							}
							queue.push({
								botId: targetBotId,
								hop: nextItem.hop + 1,
								triggerText: replyText.slice(0, 600),
								triggeredByLabel: speaker.label,
							});
							// 单次 Bot 回复最多接力唤醒 1 位同伴，防指数爆炸
							break;
						}
						if (guardrailTripped) break;
					}
				}

				if (guardrailTripped && !run.aborted) {
					deps.notice(guardrailTripped, "info", "group-guardrail", conversationId);
				}
			} finally {
				deps.cancelPendingApproval?.(conversationId);
				if (activeRuns.get(conversationId)?.token === run.token) {
					activeRuns.delete(conversationId);
					clearRunning(conversationId);
				}
				deps.refreshGroupSessions();
				deps.pushSnapshot();
				const title =
					deps.state.conversations.find((c) => c.id === conversationId)?.title ?? group.name;
				deps.onGroupTurnFinished?.({
					conversationId,
					title,
					workspace,
					failed: failedAny,
					interrupted: run.aborted,
				});
			}

			return { ok: true };
		},
	};
}
