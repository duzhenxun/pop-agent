/**
 * 多 Bot 群聊核心调度器（4 种调度模式 + 统一控制协议 + 5 道防互怼护栏 + 实时流式投影）：
 *
 * 调度优先级：
 *   1. 显式 `@Bot` / `@all` 最高优先（无视群默认模式与挂起状态，按 `@` 顺序唤醒）；
 *   2. `wait_user` 挂起回源：用户未显式 `@` 时优先路由回发起追问的 `pausedBotId`；
 *   3. `mention`：未 `@` 任何人时仅发轻提示，不误触发；
 *   4. `router`（默认）：调用轻量智能路由挑选 1~2 位最对口成员（模糊/缺信息仅挑 1 位）；
 *   5. `all`：全员按序表态（遇 `wait_user` 仍立即挂起停止）；
 *   6. `relay`：从首位成员开始，凭显式 `[[group:handoff to=...]]` 逐棒交接推进。
 *
 * 控制协议（末尾单行，流式剥离、前端正文零泄露）：
 *   - `[[group:wait_user resume=<id> reason="..."]]`：立刻清空剩余队列并挂起，等待用户补充；
 *   - `[[group:handoff to=<id> reason="..."]]`：校验目标合法性与护栏；`step` 模式或 `maxHops===0` 停在底部等确认；
 *   - `[[group:done reason="..."]]`：清空剩余队列结束本轮（`all` 或显式多 `@` 场景下继续下一位预排成员）。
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
import { parseGroupControlDirective } from "./group-protocol.js";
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
	control(
		conversationId: string,
		action: "continue_handoff" | "dismiss",
		sourceMessageId?: string,
	): Promise<{ ok: true } | { ok: false; error: ProtocolError }>;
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

export function formatGroupTranscript(
	messages: readonly UiMessage[],
	labelOf: (botId: string) => string,
	maxMessages = MAX_TRANSCRIPT_MESSAGES,
): string {
	const recent = messages.slice(-maxMessages);
	const RECENT_FULL_COUNT = 6;
	const olderCount = Math.max(0, recent.length - RECENT_FULL_COUNT);
	const lines: string[] = [];
	let total = 0;
	for (let i = 0; i < recent.length; i++) {
		const msg = recent[i];
		const body = textOfMessage(msg);
		if (!body) continue;
		const who = msg.role === "user" ? "用户" : msg.senderBotId ? labelOf(msg.senderBotId) : "助手";
		const isOlder = i < olderCount;
		const clipped = isOlder
			? (() => {
					const singleLine = body.replace(/\s+/g, " ").trim();
					return singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine;
				})()
			: body.length > 1500
				? `${body.slice(0, 1500)}…`
				: body;
		const line = isOlder ? `[${who} 摘要]: ${clipped}` : `[${who}]: ${clipped}`;
		if (total + line.length > MAX_TRANSCRIPT_CHARS && lines.length > 0) break;
		lines.push(line);
		total += line.length;
	}
	return lines.join("\n\n");
}

export function detectPingPong(spokenIds: readonly string[], nextBotId: string): boolean {
	if (spokenIds.length < 3) return false;
	const last = spokenIds[spokenIds.length - 1];
	const prev = spokenIds[spokenIds.length - 2];
	const prev2 = spokenIds[spokenIds.length - 3];
	// 已经形成 A → B → A，下一跳又是 B（连续往返 2 次）
	return prev2 === last && prev === nextBotId && last !== nextBotId;
}

function isPausedState(view: GroupTurnQueueView | null | undefined): boolean {
	return view?.state === "wait_user" || view?.state === "handoff";
}

export function createBotGroupDispatcher(deps: GroupDispatcherDeps): BotGroupDispatcher {
	const activeRuns = new Map<string, ActiveGroupRun>();
	const recentSends = new Map<string, { text: string; ts: number }>();
	const DUPLICATE_SEND_COOLDOWN_MS = 1500;
	let runSeq = 0;

	const setQueueView = (conversationId: string, view: GroupTurnQueueView | null): void => {
		const next = { ...deps.state.groupTurnQueue };
		if (view) next[conversationId] = view;
		else delete next[conversationId];
		deps.state.groupTurnQueue = next;
	};

	const setPendingControlView = (conversationId: string, view: GroupTurnQueueView | null): void => {
		setQueueView(conversationId, view);
		deps.groupStore.setPendingControl(conversationId, view, deps.now());
	};

	const clearRunningState = (conversationId: string, preservePaused = false): void => {
		const cur = deps.state.groupTurnQueue[conversationId];
		if (!preservePaused || !isPausedState(cur)) {
			setQueueView(conversationId, null);
		}
		setRunning(deps.state, conversationId, null);
		if (deps.state.running.conversationId === conversationId) {
			deps.state.running = emptyRunning();
		}
	};

	const resolveGroupContext = (conversationId: string): {
		group: BotGroupSpec;
		members: SubagentProfileSpec[];
		memberMap: Map<string, SubagentProfileSpec>;
		labelOf: (id: string) => string;
	} | { error: ProtocolError } => {
		const groupId = deps.state.settings.botPrefs?.sessionGroupMap?.[conversationId];
		const group: BotGroupSpec | null =
			(groupId ? deps.state.settings.botPrefs?.groups?.find((g) => g.id === groupId) : null) ?? null;
		if (!group) {
			return { error: { code: "group.not_found", message: "找不到该会话所属的 Bot 群组" } };
		}
		const members = group.memberBotIds
			.map((id) => deps.profileOf(id))
			.filter((profile): profile is SubagentProfileSpec => profile !== null);
		if (members.length === 0) {
			return { error: { code: "group.empty_members", message: "该群组里暂无可用的 Bot 成员" } };
		}
		const memberMap = new Map(members.map((m) => [m.id, m]));
		return { group, members, memberMap, labelOf: (id: string) => memberMap.get(id)?.label ?? id };
	};

	const liveGroupOf = (fallback: BotGroupSpec): BotGroupSpec =>
		deps.state.settings.botPrefs?.groups?.find((g) => g.id === fallback.id) ?? fallback;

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
		deps.groupStore.setPendingControl(conversationId, null, deps.now());
		clearRunningState(conversationId, false);
		deps.pushSnapshot();
		return true;
	};

	const runQueue = async (input: {
		conversationId: string;
		group: BotGroupSpec;
		members: SubagentProfileSpec[];
		memberMap: Map<string, SubagentProfileSpec>;
		labelOf: (id: string) => string;
		queue: QueuedSpeaker[];
		allowScheduledContinuation: boolean;
		priorSpokenIds?: string[];
	}): Promise<void> => {
		const { conversationId, members, memberMap, labelOf, queue, allowScheduledContinuation } = input;
		const run: ActiveGroupRun = {
			token: ++runSeq,
			aborted: false,
			activeExecSessionId: null,
			activeExecEngine: null,
			activeMessageId: null,
		};
		activeRuns.set(conversationId, run);
		const isCurrentRun = (): boolean => !run.aborted && activeRuns.get(conversationId)?.token === run.token;

		const workspace =
			deps.state.conversations.find((c) => c.id === conversationId)?.workspace ??
			deps.groupStore.getHeader(conversationId)?.workspace ??
			deps.state.workspace;
		const lang = resolveUiLanguage(deps.state.settings);
		const maxTotalReplies = Math.min(Math.max(members.length * 2, 2), 8);
		const spokenIds: string[] = [...(input.priorSpokenIds ?? [])];
		let failedAny = false;
		let guardrailTripped: string | null = null;
		let pausedView: GroupTurnQueueView | null = null;

		try {
			while (queue.length > 0 && isCurrentRun()) {
				const liveGroup = liveGroupOf(input.group);
				const maxHops = Math.min(6, Math.max(0, Math.round(liveGroup.maxHops ?? 0)));
				const relayMode = liveGroup.relayMode ?? "auto";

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
					state: "running",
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
					group: liveGroup,
					speaker,
					members,
					transcript,
					userPrompt: triggerLine,
					allowBotMentions: maxHops > 0,
					hop: nextItem.hop,
					maxHops,
					relayMode,
					lang,
				});
				const speakerPrompt =
					speakerEngineName !== "pi"
						? `${buildBotGuidance(speaker, lang)}\n\n---\n\n${baseGroupPrompt}`
						: baseGroupPrompt;

				const execSessionId = `grpexec-${conversationId.slice(0, 12)}-${speaker.id}-${run.token}-${spokenIds.length}`;
				let runSessionId = execSessionId;
				run.activeExecSessionId = runSessionId;
				run.activeExecEngine = speakerEngine;
				const filter = createMarkerStreamFilter();
				let rawText = "";
				let sawError = false;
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
					if (!isCurrentRun()) {
						void Promise.resolve(speakerEngine.closeSession?.(created.sessionId || runSessionId)).catch(
							() => undefined,
						);
						break;
					}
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
					if (!isCurrentRun()) break;

					await speakerEngine.sendMessage(runSessionId, speakerPrompt, (event) => {
						if (!isCurrentRun()) return;
						if (event.type === "error" || (event.type === "turn_end" && event.reason === "error")) {
							sawError = true;
						}
						if (event.type === "text_end") {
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
					if (isCurrentRun()) {
						applyEngineEvent(speakerTurnContext, {
							conversationId,
							messageId: assistantMessage.id,
							event: { type: "error", code: "group.speaker_failed", message: `${speaker.label} 执行失败：${msg}` },
						});
					}
				} finally {
					if (activeRuns.get(conversationId)?.token === run.token) {
						run.activeExecSessionId = null;
						run.activeExecEngine = null;
					}
					deps.cancelPendingApproval?.(conversationId);
					if (speakerEngine) {
						void Promise.resolve(speakerEngine.closeSession?.(runSessionId)).catch(() => undefined);
					}
				}

				const doneTs = deps.now();
				const tail = filter.flush();
				if (tail !== "") {
					deps.state.messages[conversationId] = (deps.state.messages[conversationId] ?? []).map((m) =>
						m.id === assistantMessage.id ? appendText(m, tail) : m,
					);
				}
				const settled = settleTurnMarkers({
					state: deps.state,
					actions: actionsOf(deps.state, conversationId),
					conversationId,
					messageId: assistantMessage.id,
					rawText,
					nextId: deps.nextId,
					reason: !isCurrentRun() ? "interrupted" : sawError ? "error" : "done",
					at: doneTs,
				});
				const wanted = deps.state.settings.thinkCount;
				const actionLimit =
					typeof wanted === "number" && Number.isInteger(wanted) && wanted >= 1 && wanted <= 5 ? wanted : 5;
				setActionsOf(deps.state, conversationId, settled.actions.slice(-actionLimit));

				const finalMsg =
					(deps.state.messages[conversationId] ?? []).find((m) => m.id === assistantMessage.id) ?? null;
				if (finalMsg) {
					deps.groupStore.appendMessage(conversationId, finalMsg, doneTs);
				}
				spokenIds.push(speaker.id);
				run.activeMessageId = null;
				deps.touchConversation(conversationId);
				deps.pushSnapshot();

				if (!isCurrentRun() || sawError) {
					if (sawError) failedAny = true;
					queue.length = 0;
					break;
				}

				// 读最新群配置，确保运行中途切换「自动接力 / 单步确认」在当前 Bot 结束时立刻生效
				const postGroup = liveGroupOf(input.group);
				const postMaxHops = Math.min(6, Math.max(0, Math.round(postGroup.maxHops ?? 0)));
				const postRelayMode = postGroup.relayMode ?? "auto";
				const directive = parseGroupControlDirective(rawText);

				if (directive?.kind === "wait_user") {
					const resumeId =
						directive.resume && memberMap.has(directive.resume) ? directive.resume : speaker.id;
					queue.length = 0;
					pausedView = {
						state: "wait_user",
						currentBotId: speaker.id,
						queuedBotIds: [],
						hop: nextItem.hop,
						maxHops: postMaxHops,
						pausedBotId: resumeId,
						...(directive.reason ? { reason: directive.reason } : {}),
						sourceMessageId: assistantMessage.id,
					};
					setPendingControlView(conversationId, pausedView);
					break;
				}

				if (directive?.kind === "handoff" || directive?.kind === "fanout") {
					const rawTargets =
						directive.kind === "fanout"
							? directive.targets
							: directive.targets && directive.targets.length > 1
								? directive.targets
								: [directive.to];
					const validTargets = rawTargets
						.map((id) => memberMap.get(id))
						.filter((bot): bot is SubagentProfileSpec => Boolean(bot && bot.id !== speaker.id));
					if (validTargets.length === 0) {
						queue.length = 0;
						guardrailTripped = `${speaker.label} 指定的交棒目标「${rawTargets.join(",")}」无效，已暂停自动接力。`;
						break;
					}
					const safeTargets = validTargets.filter((bot) => !detectPingPong(spokenIds, bot.id));
					if (safeTargets.length === 0) {
						queue.length = 0;
						guardrailTripped = `检测到 ${speaker.label} 与 ${validTargets.map((b) => b.label).join("、")} 连续往返，已自动触发防互怼熔断。`;
						break;
					}
					const nextHop = nextItem.hop + 1;
					const canAutoContinue = postRelayMode === "auto" && postMaxHops > 0 && nextItem.hop < postMaxHops;
					if (canAutoContinue) {
						queue.length = 0;
						const triggerText =
							directive.reason || (finalMsg ? textOfMessage(finalMsg).slice(0, 600) : "请接手继续推进");
						for (const targetBot of safeTargets) {
							queue.push({
								botId: targetBot.id,
								hop: nextHop,
								triggerText,
								triggeredByLabel: speaker.label,
							});
						}
						continue;
					}
					// `step` 模式或未开自动跳数上限时：不擅自抢跑，停在底部胶囊等用户一键确认交棒
					queue.length = 0;
					pausedView = {
						state: "handoff",
						currentBotId: speaker.id,
						queuedBotIds: safeTargets.map((b) => b.id),
						hop: nextHop,
						maxHops: postMaxHops,
						nextBotId: safeTargets[0].id,
						...(directive.reason ? { reason: directive.reason } : {}),
						sourceMessageId: assistantMessage.id,
					};
					setPendingControlView(conversationId, pausedView);
					break;
				}

				if (directive?.kind === "done") {
					if (!allowScheduledContinuation) {
						queue.length = 0;
						break;
					}
					continue;
				}

				// 未输出合法 [[group:...]] 指令：
				// - `all` 或显式多 `@` 时尊重用户点名，继续已排定队列；
				// - 其他模式按安全兜底立即停止，避免无提示抢跑烧 token。
				if (!allowScheduledContinuation) {
					queue.length = 0;
					break;
				}
			}

			if (guardrailTripped && isCurrentRun()) {
				deps.notice(guardrailTripped, "info", "group-guardrail", conversationId);
			}
		} finally {
			deps.cancelPendingApproval?.(conversationId);
			if (activeRuns.get(conversationId)?.token === run.token) {
				activeRuns.delete(conversationId);
				clearRunningState(conversationId, pausedView !== null);
			}
			deps.refreshGroupSessions();
			deps.pushSnapshot();
			const title = deps.state.conversations.find((c) => c.id === conversationId)?.title ?? input.group.name;
			deps.onGroupTurnFinished?.({
				conversationId,
				title,
				workspace,
				failed: failedAny,
				interrupted: run.aborted,
			});
		}
	};

	return {
		isRunning: (conversationId) => activeRuns.has(conversationId),
		interrupt,

		async control(conversationId, action, sourceMessageId) {
			if (activeRuns.has(conversationId)) {
				return { ok: false, error: { code: "group.busy", message: "群聊正在回复中，请先停止" } };
			}
			if (action === "dismiss") {
				setPendingControlView(conversationId, null);
				deps.pushSnapshot();
				return { ok: true };
			}
			const pending =
				deps.state.groupTurnQueue[conversationId] ?? deps.groupStore.getPendingControl(conversationId);
			if (!pending || pending.state !== "handoff" || !pending.nextBotId) {
				return { ok: false, error: { code: "group.no_handoff", message: "当前没有待确认的交棒" } };
			}
			if (sourceMessageId && pending.sourceMessageId && pending.sourceMessageId !== sourceMessageId) {
				return { ok: false, error: { code: "group.stale_handoff", message: "该交棒已过期" } };
			}
			const resolved = resolveGroupContext(conversationId);
			if ("error" in resolved) return { ok: false, error: resolved.error };
			if (!resolved.memberMap.has(pending.nextBotId)) {
				setPendingControlView(conversationId, null);
				deps.pushSnapshot();
				return { ok: false, error: { code: "group.member_missing", message: "目标成员已不在群组中" } };
			}

			// 原子清空待确认态，防止连点重复唤醒下一位成员
			setPendingControlView(conversationId, null);
			if (!deps.state.messages[conversationId]) {
				deps.state.messages[conversationId] = deps.groupStore.readMessages(conversationId);
			}
			await runQueue({
				conversationId,
				group: resolved.group,
				members: resolved.members,
				memberMap: resolved.memberMap,
				labelOf: resolved.labelOf,
				queue: [
					{
						botId: pending.nextBotId,
						hop: pending.hop,
						triggerText: pending.reason || "请继续接手推进",
						triggeredByLabel: resolved.labelOf(pending.currentBotId),
					},
				],
				allowScheduledContinuation: false,
				priorSpokenIds: [pending.currentBotId],
			});
			return { ok: true };
		},

		async send(conversationId, rawText) {
			const text = rawText.trim();
			if (!text) return { ok: false, error: { code: "group.empty", message: "消息内容不能为空" } };
			const nowTs = deps.now();
			const lastSend = recentSends.get(conversationId);
			if (lastSend && lastSend.text === text && nowTs - lastSend.ts < DUPLICATE_SEND_COOLDOWN_MS) {
				return {
					ok: false,
					error: { code: "group.duplicate_send", message: "请勿短时间内重复发送相同消息" },
				};
			}
			recentSends.set(conversationId, { text, ts: nowTs });
			if (!deps.botEngine() && !deps.engineForBot) {
				return { ok: false, error: { code: "bot.unavailable", message: "常驻 Bot 运行时未就绪" } };
			}
			const resolved = resolveGroupContext(conversationId);
			if ("error" in resolved) return { ok: false, error: resolved.error };
			const { group, members, memberMap, labelOf } = resolved;

			// 先读出当前可能存在的挂起回源信息，再打断旧回合 / 清空挂起态
			const previousControl =
				deps.state.groupTurnQueue[conversationId] ?? deps.groupStore.getPendingControl(conversationId);
			if (activeRuns.has(conversationId)) {
				await interrupt(conversationId);
			}
			if (isPausedState(previousControl)) {
				setPendingControlView(conversationId, null);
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

			// 首批发言队列：显式 @ > wait_user 挂起回源 > 群调度模式
			const explicit = parseGroupMentions(text, members);
			let initialBotIds: string[] = [];
			let allowScheduledContinuation = false;

			if (explicit.botIds.length > 0) {
				initialBotIds = explicit.botIds;
				allowScheduledContinuation = explicit.botIds.length > 1;
			} else if (
				previousControl?.state === "wait_user" &&
				previousControl.pausedBotId &&
				memberMap.has(previousControl.pausedBotId)
			) {
				initialBotIds = [previousControl.pausedBotId];
			} else if (group.dispatchMode === "mention") {
				deps.notice(
					"当前群为「仅 @ 点名」模式：请在消息中 @群成员 指定回复者，或在顶部切换为智能路由 / 全员模式。",
					"info",
					"group-mention-hint",
					conversationId,
				);
				deps.pushSnapshot();
				return { ok: true };
			} else if (group.dispatchMode === "all") {
				initialBotIds = members.map((m) => m.id);
				allowScheduledContinuation = true;
			} else if (group.dispatchMode === "relay") {
				// 流水线模式从首位成员开跑，由显式 [[group:handoff]] 决定是否交下一棒
				initialBotIds = [members[0]!.id];
			} else {
				const recentContext = formatGroupTranscript(deps.state.messages[conversationId] ?? [], labelOf, 6);
				initialBotIds = await routeGroupSpeakers({
					group,
					members,
					recentContext,
					userMessage: text,
					completeText: deps.completeText,
				});
			}

			await runQueue({
				conversationId,
				group,
				members,
				memberMap,
				labelOf,
				queue: initialBotIds.map((botId) => ({ botId, hop: 0, triggerText: text })),
				allowScheduledContinuation,
			});

			return { ok: true };
		},
	};
}
