/**
 * 客户端请求分发（从 index.ts 抽出来：400 行护栏）。
 *
 * 只做「解析 → 分发 → 回包」；真正的活儿都在 runtime / provider 接线里。
 * 单源：请求形状校验在 protocol-parse.ts（ADR-0002 纪律①）。
 */
import { isKnownRequestType, parseClientRequest } from "../protocol-parse.js";
import type { AttachmentRef, ProtocolError, Snapshot } from "../protocol.js";
import { groupMessagesIntoTurns, selectTurnsForHandoff } from "../session/handoff-transcript.js";
import { emptyBotPrefs } from "../session/settings.js";
import type { Logger } from "../util/log.js";
import type { Runtime } from "../session/runtime-types.js";

/**
 * 能回包的最小客户端通道。
 *
 * 以前这里直接写 `WebSocket`，但 WS 传输层已经整个移除（客户端是纯 HTTP/SSE，
 * 见 `web/src/ws.ts` 文件头）—— 现在唯一的实现是 `http/live-routes.ts` 里那个
 * 「把回包塞进当前响应帧」的 shim。所以只声明真正用到的一个方法。
 */
export type ClientSink = { send: (payload: string) => void };

type HandleDeps = {
	runtime: Runtime;
	/** 哪个客户端发的（ADR-0033：会话与引擎视图按它区分） */
	clientId?: string;
	/** 多引擎池模式下的按客户端切引擎回调（不传则回落到 runtime.setEngine） */
	setEngine?: (engine: string, clientId?: string) => Promise<{ ok: true } | { ok: false; error: ProtocolError }>;
	/** 跨引擎并行子代理委派 / 交叉验证（子 Agent 卡片 + 无会话 + 附件透传 + 按引擎独立任务） */
	verifyWithEngines?: (
		payload: {
			engines: string[];
			tasks?: Array<{ engine: string; instruction?: string; titleHint?: string }>;
			instruction?: string;
			rawText?: string;
			conversationId?: string;
			workspace?: string;
			mode?: "verify" | "pk";
			ephemeral?: boolean;
			attachments?: AttachmentRef[];
		},
		clientId?: string,
	) => Promise<{ ok: true; result?: unknown } | { ok: false; error: ProtocolError }>;
	/**
	 * 跨引擎分叉（`fork_session.targetEngine` 指向另一个引擎时才调）。
	 * 不传 = 宿主还没接上跨引擎分叉：请求会被明确拒绝，而不是悄悄退回同引擎分叉。
	 */
	forkToEngine?: (
		payload: {
			conversationId: string;
			messageId?: string;
			startMessageId?: string;
			targetEngine: string;
			selectedTurns?: number[];
		},
		clientId?: string,
	) => Promise<
		{ ok: true; conversationId: string; workspace: string; engine: string } | { ok: false; error: ProtocolError }
	>;
	/** 共享设置改动后的跨引擎内存同步钩子 */
	afterSettingsChange?: () => void;
	/** Bot 模板或 Bot 会话改动后的跨引擎同步钩子 */
	afterBotsChange?: () => void;
	/**
	 * 回包：`{ ok: true }` 是「做成了、没有载荷」，`{ ok: true, result }` 是「做成了、带上载荷」。
	 * **载荷一定要塞进 `result`**（`reply()` 只转发这一格，见 server/index.ts）；
	 * 扁平地写成 `{ ok: true, conversationId }` 会被静默丢掉，客户端读不到。
	 */
	reply: (
		socket: ClientSink,
		id: string,
		result: { ok: true; result?: unknown } | { ok: false; error: ProtocolError },
	) => void;
	sender: { pushSnapshot: (snapshot: Snapshot) => void; flush: (now: number) => void };
	logger: Logger;
	runProviderRequest: (
		request: { type: string } & Record<string, unknown>,
		reply: (result: unknown) => void,
	) => Promise<void>;
};

export async function handleMessage(socket: ClientSink, raw: string, deps: HandleDeps): Promise<void> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		deps.logger.warn("收到非法 JSON，已忽略");
		return;
	}

	const request = parseClientRequest(parsed);
	if (!request) {
		const id = typeof (parsed as { id?: unknown })?.id === "string" ? (parsed as { id: string }).id : "unknown";
		const type = (parsed as { type?: unknown })?.type;
		/**
		 * 两种失败要分开报（踩过两次同样的坑）：
		 *   - 类型根本不认识 → 多半是**代码更新了但服务端没重启**，报 bad_payload 会让人去查数据；
		 *   - 类型认识、载荷不对 → 才是客户端的问题。
		 */
		const error: ProtocolError = isKnownRequestType(type)
			? { code: "protocol.bad_payload", message: `请求 ${type} 的载荷不合法` }
			: {
					code: "protocol.unknown_type",
					message:
						typeof type === "string"
							? `这个服务端版本不认识「${type}」这条请求 —— 多半是代码更新了但服务端没重启，重启一下就好`
							: "无法识别的请求",
				};
		deps.logger.warn("拒绝非法请求", { id, type, code: error.code });
		deps.reply(socket, id, { ok: false, error });
		return;
	}

	try {
		switch (request.type) {
			case "send_message": {
				deps.reply(
					socket,
					request.id,
					await deps.runtime.sendMessage(
						request.payload.text,
						request.payload.attachments,
						request.payload.mode,
						undefined,
						deps.clientId,
					),
				);
				return;
			}
			case "interrupt":
				deps.reply(socket, request.id, await deps.runtime.interrupt(request.payload.conversationId));
				return;
			case "refresh_actions":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.refreshActions(request.payload?.conversationId, request.payload?.count),
				);
				return;
			case "set_engine":
				// 零重启切引擎：多引擎池模式下只切当前标签页视图，原引擎继续在后台跑
				deps.reply(
					socket,
					request.id,
					deps.setEngine
						? await deps.setEngine(request.payload.engine, deps.clientId)
						: await deps.runtime.setEngine(request.payload.engine),
				);
				return;
			case "verify_with_engines":
				deps.reply(
					socket,
					request.id,
					deps.verifyWithEngines
						? await deps.verifyWithEngines(request.payload, deps.clientId)
						: { ok: false, error: { code: "verify.unsupported", message: "当前服务端未启用跨引擎交叉验证" } },
				);
				return;
			case "approve":
				deps.reply(socket, request.id, deps.runtime.approve(request.payload.requestId, request.payload.decision));
				return;
			case "new_chat": {
				const botId = request.payload?.botId?.trim() || undefined;
				const groupId = !botId ? request.payload?.groupId?.trim() || undefined : undefined;
				const model = request.payload?.model?.trim() || undefined;
				// 临时对话（pi 的 `--no-session`）只在显式要的时候开；Bot / 群会话统一落盘在独立常驻通道
				const seed = botId
					? { botId, ...(model ? { model } : {}) }
					: groupId
						? { groupId }
						: request.payload?.ephemeral || model
							? {
									...(request.payload?.ephemeral ? { ephemeral: true } : {}),
									...(model ? { model } : {}),
								}
							: undefined;
				const created = await deps.runtime.newConversation(request.payload?.workspace, deps.clientId, seed);
				if (created.ok && created.conversationId) {
					if (botId) {
						const curBotPrefs = deps.runtime.state().settings.botPrefs ?? emptyBotPrefs();
						const botProfile = deps.runtime.state().subagentProfiles.find((p) => p.id === botId);
						const botEngineName = botProfile?.engine?.trim().toLowerCase() || "pi";
						const nextMap = { ...curBotPrefs.sessionBotMap, [created.conversationId]: botId };
						const nextEngineMap = { ...curBotPrefs.sessionEngineMap, [created.conversationId]: botEngineName };
						const hasPrimary = Boolean(curBotPrefs.primarySessionByBot[botId]);
						const shouldSetPrimary = !hasPrimary || request.payload?.setAsPrimary === true;
						const nextPrimary = shouldSetPrimary
							? { ...curBotPrefs.primarySessionByBot, [botId]: created.conversationId }
							: curBotPrefs.primarySessionByBot;
						await deps.runtime.applySettings({
							botPrefs: {
								...curBotPrefs,
								sessionBotMap: nextMap,
								sessionEngineMap: nextEngineMap,
								primarySessionByBot: nextPrimary,
							},
						});
						deps.afterBotsChange?.();
					} else if (groupId) {
						const curBotPrefs = deps.runtime.state().settings.botPrefs ?? emptyBotPrefs();
						const nextGroupMap = { ...curBotPrefs.sessionGroupMap, [created.conversationId]: groupId };
						const hasPrimary = Boolean(curBotPrefs.primarySessionByGroup?.[groupId]);
						const shouldSetPrimary = !hasPrimary || request.payload?.setAsPrimary === true;
						const nextPrimaryGroup = shouldSetPrimary
							? { ...curBotPrefs.primarySessionByGroup, [groupId]: created.conversationId }
							: (curBotPrefs.primarySessionByGroup ?? {});
						await deps.runtime.applySettings({
							botPrefs: {
								...curBotPrefs,
								sessionGroupMap: nextGroupMap,
								primarySessionByGroup: nextPrimaryGroup,
							},
						});
						deps.afterBotsChange?.();
					} else if (request.payload?.commander === true) {
						const curPrefs = deps.runtime.state().settings.sessionPrefs;
						const nextCommander = [...new Set([...(curPrefs.commander ?? []), created.conversationId])];
						await deps.runtime.applySettings({
							sessionPrefs: { ...curPrefs, commander: nextCommander },
						});
						deps.afterSettingsChange?.();
					}
				}
				/**
				 * **载荷要塞进 `result` 里**：`reply()`（server/index.ts）只转发 `result.result`，
				 * 扁平地传 `{ ok: true, conversationId }` 会被它当成「没有载荷」丢掉 ——
				 * 客户端读 `message.result.conversationId` 就永远是 undefined，
				 * 「新建会话顶到侧栏第一位」那条逻辑于是从来没生效过（分叉同理，见下面）。
				 */
				deps.reply(socket, request.id, created.ok ? { ok: true, result: created } : created);
				return;
			}
			case "persist_conversation":
				deps.reply(socket, request.id, await deps.runtime.persistConversation(request.payload.conversationId));
				return;
			case "clear_handoff":
				// 跨引擎分叉出来的新会话：用户点「不带了」，第一条消息就不再拼交接上下文
				deps.runtime.clearPendingHandoff(request.payload.conversationId);
				deps.reply(socket, request.id, { ok: true });
				return;
			case "group_control":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.groupControl(
						request.payload.conversationId,
						request.payload.action,
						request.payload.sourceMessageId,
					),
				);
				return;
			case "close_ephemeral":
				deps.reply(socket, request.id, deps.runtime.closeEphemeral(request.payload.conversationId));
				return;
			case "fork_session": {
				const { conversationId, targetEngine, selectedTurns } = request.payload;
				const currentState = deps.runtime.state();
				const currentEngine = currentState.engine;
				// 指向另一个引擎 → 跨引擎分叉（支持整段 / 到某条消息 / 挑选轮次）
				if (targetEngine && targetEngine !== currentEngine) {
					if (!deps.forkToEngine) {
						deps.reply(socket, request.id, {
							ok: false,
							error: { code: "fork.cross_engine_unavailable", message: "暂不支持分叉到其它引擎" },
						});
						return;
					}
					const handed = await deps.forkToEngine({ ...request.payload, targetEngine }, deps.clientId);
					deps.reply(socket, request.id, handed.ok ? { ok: true, result: handed } : handed);
					return;
				}
				// 同引擎「挑选轮次分叉」：按能力自动路由到最优实现
				if (selectedTurns && selectedTurns.length > 0) {
					const messages = await deps.runtime.readMessagesForHandoff(conversationId);
					if (messages === null) {
						deps.reply(socket, request.id, {
							ok: false,
							error: { code: "session.open_failed", message: "打不开源会话，无法派生分支" },
						});
						return;
					}
					const running = (currentState.runningByConversation[conversationId]?.status ?? "idle") !== "idle";
					const selected = selectTurnsForHandoff(messages, selectedTurns, running);
					if (!selected.ok) {
						deps.reply(socket, request.id, { ok: false, error: { code: selected.code, message: selected.message } });
						return;
					}
					const allTurns = groupMessagesIntoTurns(messages, running);
					const info = deps.runtime.conversationInfoOf(conversationId);
					const canNativeBase =
						info !== null &&
						!info.ephemeral &&
						currentState.engineCapabilities.forkChat === true &&
						!selected.turns.some((turn) => turn.hasCarried);
					const isPrefix =
						selectedTurns[0] === 0 && selectedTurns.every((turnIndex, pos) => turnIndex === pos);
					const lastPickedTurn = selected.turns.at(-1);
					const lastPickedAssistant = lastPickedTurn
						? [...lastPickedTurn.messages].reverse().find((msg) => msg.role === "assistant")
						: undefined;

					// 1) 连续前缀且末尾轮次完整：AGY 仅全选走原生，其余引擎任意前缀都走零损耗原生分叉
					if (
						canNativeBase &&
						isPrefix &&
						lastPickedAssistant &&
						(currentEngine !== "agy" || selectedTurns.length === allTurns.length)
					) {
						const forked = await deps.runtime.forkSession(
							conversationId,
							selectedTurns.length === allTurns.length && currentEngine === "agy" ? undefined : lastPickedAssistant.id,
							deps.clientId,
						);
						deps.reply(socket, request.id, forked.ok ? { ok: true, result: forked } : forked);
						return;
					}

					// 2) Pi 引擎支持原生任意轮次 JSONL 拼装（保留原工具调用与模型状态）
					if (canNativeBase && currentEngine === "pi") {
						const forked = await deps.runtime.forkSession(
							conversationId,
							undefined,
							deps.clientId,
							undefined,
							selectedTurns,
						);
						deps.reply(socket, request.id, forked.ok ? { ok: true, result: forked } : forked);
						return;
					}

					// 3) 其余引擎（Codex / Claude / AGY / OpenCode / DSH 掐头或挖空，或临时会话 / 含带入历史）：
					//    走同引擎上下文交接新建干净会话，确保模型上下文完全不含未选中轮次
					if (!deps.forkToEngine) {
						deps.reply(socket, request.id, {
							ok: false,
							error: { code: "fork.selective_unavailable", message: "当前环境暂不支持挑选轮次分叉" },
						});
						return;
					}
					const handed = await deps.forkToEngine(
						{ conversationId, selectedTurns, targetEngine: currentEngine },
						deps.clientId,
					);
					deps.reply(socket, request.id, handed.ok ? { ok: true, result: handed } : handed);
					return;
				}
				const forked = await deps.runtime.forkSession(
					conversationId,
					request.payload.messageId,
					deps.clientId,
					request.payload.startMessageId,
				);
				// 同上：`conversationId` 必须包在 `result` 里，客户端才能把这条新分支顶到侧栏第一位
				deps.reply(socket, request.id, forked.ok ? { ok: true, result: forked } : forked);
				return;
			}
			case "rename_session":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.renameSession(request.payload.conversationId, request.payload.title),
				);
				return;
			case "suggest_title": {
				// AI 起名：一次问答 + 改名都在服务端跑完，回包带最终标题（界面拿去做提示）
				// 客户端按 `message.result.ok` / `message.result.error` 读，所以整份塞进 `result`
				const suggested = await deps.runtime.suggestSessionTitle(request.payload.conversationId);
				deps.reply(socket, request.id, suggested.ok ? { ok: true, result: suggested } : suggested);
				return;
			}
			case "refresh_resources":
				// 刷新网页时前端喷一次：让引擎把技能 / MCP / AGENTS.md 重读一遒
				deps.reply(
					socket,
					request.id,
					await deps.runtime.refreshConversationResources(request.payload.conversationId, {
						force: request.payload.force === true,
					}),
				);
				return;
			case "move_session":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.moveSession(request.payload.conversationId, request.payload.workspace),
				);
				return;
			case "switch_conversation":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.switchConversation(request.payload.conversationId, deps.clientId),
				);
				return;
			case "list_providers":
			case "upsert_provider":
			case "delete_provider":
			case "test_provider":
			case "update_model":
			case "remove_model":
			case "set_enabled_models":
				await deps.runProviderRequest(request, (result) => deps.reply(socket, request.id, result as never));
				return;
			case "set_approval_mode": {
				deps.reply(
					socket,
					request.id,
					deps.runtime.setApprovalMode(request.payload.mode, request.payload.conversationId ?? null),
				);
				return;
			}
			case "canvas_set_status":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasSetStatus(
						request.payload.conversationId,
						request.payload.nodeId,
						request.payload.status,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_delete":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasDelete(
						request.payload.conversationId,
						request.payload.ids,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_move":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasMove(
						request.payload.conversationId,
						request.payload.moves,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_link":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasLink(
						request.payload.conversationId,
						request.payload.from,
						request.payload.to,
						{
							...(request.payload.fromSide === undefined ? {} : { fromSide: request.payload.fromSide }),
							...(request.payload.toSide === undefined ? {} : { toSide: request.payload.toSide }),
							...(request.payload.fromOffset === undefined ? {} : { fromOffset: request.payload.fromOffset }),
							...(request.payload.toOffset === undefined ? {} : { toOffset: request.payload.toOffset }),
							...(request.payload.resetCurve === undefined ? {} : { resetCurve: request.payload.resetCurve }),
							...(request.payload.replaceFrom === undefined
								? {}
								: { replaceFrom: request.payload.replaceFrom, replaceTo: request.payload.replaceTo }),
						},
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_curve":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasCurve(
						request.payload.conversationId,
						request.payload.from,
						request.payload.to,
						request.payload.curve,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_unlink":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasUnlink(
						request.payload.conversationId,
						request.payload.from,
						request.payload.to,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_suggest":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.canvasSuggest(
						request.payload.conversationId,
						request.payload.nodeIds,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_update_node":
				deps.reply(
					socket,
					request.id,
					deps.runtime.canvasUpdateNode(
						request.payload.conversationId,
						request.payload.nodeId,
						{
							...(request.payload.title === undefined ? {} : { title: request.payload.title }),
							...(request.payload.detail === undefined ? {} : { detail: request.payload.detail }),
							...(request.payload.kind === undefined ? {} : { kind: request.payload.kind }),
						},
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_start_node":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.canvasStartNode(
						request.payload.conversationId,
						request.payload.nodeId,
						request.payload.parent ?? null,
					),
				);
				return;
			case "canvas_undo":
				deps.reply(socket, request.id, deps.runtime.canvasUndo(request.payload.conversationId));
				return;
			case "canvas_redo":
				deps.reply(socket, request.id, deps.runtime.canvasRedo(request.payload.conversationId));
				return;
			case "cancel_queued":
				deps.reply(socket, request.id, deps.runtime.cancelQueued(request.payload.queueId));
				return;
			case "set_thinking_level":
				deps.reply(socket, request.id, await deps.runtime.setThinkingLevel(request.payload.level));
				return;
			case "interrupt_subagent":
				deps.reply(socket, request.id, await deps.runtime.interruptSubagent(request.payload.runId));
				return;
			case "steer_subagent":
				deps.reply(
					socket,
					request.id,
					await deps.runtime.steerSubagent(request.payload.runId, request.payload.text),
				);
				return;
			case "save_subagent_profile": {
				const result = await deps.runtime.saveSubagentProfile(request.payload.profile);
				if (result.ok) deps.afterBotsChange?.();
				deps.reply(socket, request.id, result);
				return;
			}
			case "delete_subagent_profile": {
				const result = await deps.runtime.deleteSubagentProfile(request.payload.profileId);
				if (result.ok) deps.afterBotsChange?.();
				deps.reply(socket, request.id, result);
				return;
			}
			case "set_subagent_settings":
				deps.reply(socket, request.id, await deps.runtime.setSubagentSettings(request.payload));
				return;
			case "set_model": {
				deps.reply(
					socket,
					request.id,
					await deps.runtime.setModel(request.payload.modelId, request.payload.conversationId),
				);
				return;
			}
			case "set_settings": {
				const result = await deps.runtime.applySettings(request.payload);
				if (result.ok) deps.afterSettingsChange?.();
				deps.reply(socket, request.id, result);
				return;
			}
			case "get_state": {
				// 重连/刷新后的第一件事：拉一份权威快照（ADR-0004 §3）；顺便刷一次 pi 会话列表（带 10s 下限）
				await deps.runtime.refreshPiSessions();
				await deps.runtime.refreshProviders();
				// 必须按**这个客户端**生成：用全局快照会让重连的手机拿到电脑的会话
				// （真实症状：电脑上切会话，手机跟着切 —— get_state 是每次重连都会调的）
				deps.sender.pushSnapshot(deps.runtime.snapshotFor(deps.clientId));
				deps.sender.flush(Date.now());
				deps.reply(socket, request.id, { ok: true });
				return;
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deps.logger.error("处理请求失败", { type: request.type, message });
		deps.reply(socket, request.id, { ok: false, error: { code: "protocol.handler_failed", message } });
	}
}
