/**
 * 「从这里创建分支」：从某条消息派生一条新会话，并自动切过去（原会话一个字不动）。
 *
 * 语义上等价于「把这轮对话复制一份到新会话里，接着往下聊」：
 *   - 新会话的历史 = 源会话**从根到这条消息**那条路径；
 *   - 截断由引擎按会话树算（pi 的 `createBranchedSession`，与 CLI 的 `/fork`、`/clone` 同一套）——
 *     助手气泡是多条 entry 合并出来的，按首条切会把这一轮的工具块一起砍掉；
 *   - 落在**同一个工作区**：分支是「同一个项目里的另一条思路」，不该换目录。
 *
 * 为什么必须「先确保源会话在引擎里打开」：派生是按源会话的树裁剪 entry 的，
 * 而引擎只在会话被打开时才持有它的树。用户通常就在这里，所以多数情况下是零成本。
 */
import type { ConversationMeta, UiMessage } from "../protocol.js";
import type { ConversationSeed } from "./conversation-create.js";
import { groupMessagesIntoTurns } from "./handoff-transcript.js";

type ForkResult =
	{ ok: true; conversationId: string; workspace: string } | { ok: false; error: { code: string; message: string } };

/**
 * 把界面里的 `UiMessage.id` 换算成引擎持久化转录里的真实 entry id。
 *
 * 刚聊完的新回合还没切走重载时，前端手里拿着的是宿主临时生成的 `msg-*` id，
 * 而不是引擎会话树里的 entry id；直接拿它去引擎查会查不到。
 *
 * 为什么不能只按「第 N 个 assistant 气泡」硬数：
 *   - 一旦发生过原生插队（`steer`），内存里是 `[U1, A1, U_steer]`（1 个 assistant），
 *     而持久化转录里会被拆成 `[U1, A1_part1, U_steer, A1_part2]`（2 个 assistant）；
 *     硬数 assistant 序号会让点 `A1` 只截到插队前，点 `A2` 截到 `A1_part2`（整整少一轮）！
 *   - 正确锚点是**用户消息边界**（包含紧跟在 `A` 后面且标了 `steer: true` 的插队用户消息）：
 *     统计截至本轮结束共有 `userCount` 条非空用户消息，在 `persisted` 中找到第 `userCount + 1` 条
 *     用户消息之前的**最后一条** assistant 消息，即本轮真正回答完毕的位置。
 */
export function resolvePersistedMessageId(
	messageId: string | undefined,
	uiMessages: readonly UiMessage[],
	persisted: readonly UiMessage[],
): string | undefined {
	if (!messageId) return undefined;
	if (persisted.some((message) => message.id === messageId)) return messageId;
	// 跨引擎分叉带入的前置历史消息不在本引擎的持久化会话树里：先剔除再按本引擎自己的轮次对齐
	const ownMessages = uiMessages.filter((message) => !message.carriedFrom);
	const index = ownMessages.findIndex((message) => message.id === messageId);
	if (index < 0) return messageId;
	const target = ownMessages[index]!;

	if (target.role === "user") {
		let userOrdinal = 0;
		for (let i = 0; i < index; i += 1) {
			const candidate = ownMessages[i];
			if (candidate && candidate.role === "user" && candidate.blocks.length > 0) userOrdinal += 1;
		}
		let seen = 0;
		for (const candidate of persisted) {
			if (candidate.role === "user") {
				if (seen === userOrdinal) return candidate.id;
				seen += 1;
			}
		}
		return messageId;
	}

	// assistant：先看是不是整段会话里最后一条非空回复（最常见：直接在最新回复下点分叉）
	let hasLaterAssistant = false;
	let hasLaterNonSteerUser = false;
	let scanAfterSteer = index + 1;
	while (scanAfterSteer < ownMessages.length && ownMessages[scanAfterSteer]?.role === "user" && ownMessages[scanAfterSteer]?.steer) {
		scanAfterSteer += 1;
	}
	for (let i = scanAfterSteer; i < ownMessages.length; i += 1) {
		const item = ownMessages[i];
		if (!item || item.blocks.length === 0) continue;
		if (item.role === "assistant") hasLaterAssistant = true;
		if (item.role === "user") hasLaterNonSteerUser = true;
	}
	if (!hasLaterAssistant && !hasLaterNonSteerUser) {
		for (let i = persisted.length - 1; i >= 0; i -= 1) {
			if (persisted[i]?.role === "assistant") return persisted[i]!.id;
		}
	}

	// 按用户消息边界（含紧跟在本条 assistant 后的 steer 用户消息）切出本轮在 persisted 中的终点
	let userCountThroughTurn = 0;
	for (let i = 0; i < scanAfterSteer; i += 1) {
		const candidate = ownMessages[i];
		if (candidate && candidate.role === "user" && candidate.blocks.length > 0) {
			userCountThroughTurn += 1;
		}
	}
	if (userCountThroughTurn > 0) {
		let seenUsers = 0;
		let endExclusive = persisted.length;
		for (let i = 0; i < persisted.length; i += 1) {
			if (persisted[i]?.role === "user") {
				seenUsers += 1;
				if (seenUsers > userCountThroughTurn) {
					endExclusive = i;
					break;
				}
			}
		}
		for (let i = endExclusive - 1; i >= 0; i -= 1) {
			const item = persisted[i];
			if (!item) continue;
			if (item.role === "assistant") return item.id;
		}
	}

	// 兜底：无前置用户消息时退回同角色序号对齐
	let roleOrdinal = 0;
	for (let i = 0; i < index; i += 1) {
		const candidate = ownMessages[i];
		if (candidate && candidate.role === target.role && candidate.blocks.length > 0) roleOrdinal += 1;
	}
	let seen = 0;
	for (const candidate of persisted) {
		if (candidate.role === target.role) {
			if (seen === roleOrdinal) return candidate.id;
			seen += 1;
		}
	}
	return messageId;
}

/**
 * 把选中的 0-based 轮次索引映射成引擎持久化转录里的所有 `user` entry id（含轮次内的 `steer` 插队消息）。
 * 兼容实时内存里的临时 `msg-*` id 与已重载的持久化 entry id。
 */
export function resolveSelectedTurnUserIds(
	selectedTurns: readonly number[],
	uiMessages: readonly UiMessage[],
	persisted: readonly UiMessage[],
): string[] {
	const groups = groupMessagesIntoTurns(uiMessages);
	const unique = [...new Set(selectedTurns)]
		.filter((n) => Number.isInteger(n) && n >= 0)
		.sort((a, b) => a - b);
	const persistedUsers = persisted.filter((message) => message.role === "user" && message.blocks.length > 0);
	const persistedUserIdSet = new Set(persistedUsers.map((message) => message.id));

	// 为所有属于本引擎（非 carriedFrom）的非空用户消息编排 0-based 序号，用于兼容临时 msg-* id
	const ownUserOrdinalById = new Map<string, number>();
	let ownUserOrdinal = 0;
	for (const message of uiMessages) {
		if (message.carriedFrom) continue;
		if (message.role === "user" && message.blocks.length > 0) {
			ownUserOrdinalById.set(message.id, ownUserOrdinal);
			ownUserOrdinal += 1;
		}
	}

	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const turnIndex of unique) {
		const group = groups[turnIndex];
		if (!group) continue;
		for (const message of group.messages) {
			if (message.carriedFrom || message.role !== "user" || message.blocks.length === 0) continue;
			let targetId: string | undefined;
			if (persistedUserIdSet.has(message.id)) {
				targetId = message.id;
			} else {
				const ordinal = ownUserOrdinalById.get(message.id);
				if (ordinal !== undefined) targetId = persistedUsers[ordinal]?.id;
			}
			if (targetId && !seen.has(targetId)) {
				seen.add(targetId);
				resolved.push(targetId);
			}
		}
	}
	return resolved;
}

export function createForkSession(deps: {
	create: (seedText: string, workspace?: string, seed?: ConversationSeed) => Promise<string>;
	conversations: () => ConversationMeta[];
	/** 源会话的展示信息（列表里没有时从这里取，例如历史会话） */
	infoOf: (conversationId: string) => { title: string; workspace: string } | null;
	/** 源会话没在引擎里打开时先打开它（派生要按它的会话树裁剪） */
	open: (conversationId: string) => Promise<boolean>;
	/** 当前内存中的界面消息（用于把刚聊完未重载的临时 msg-* id 对齐到引擎真实 entry id） */
	messagesOf?: (conversationId: string) => readonly UiMessage[];
	/** 从引擎读取持久化后的界面消息（带真实 entry id） */
	readUiMessages?: (conversationId: string) => Promise<UiMessage[]>;
	clientView: { setActive: (clientId: string, conversationId: string) => void };
	notice: (text: string, level: "info" | "warn" | "error") => void;
	pushSnapshot: () => void;
	refreshSessions: (force?: boolean) => Promise<void>;
}) {
	return async (
		conversationId: string,
		messageId?: string,
		clientId?: string,
		startMessageId?: string,
		selectedTurns?: number[],
	): Promise<ForkResult> => {
		const conversation = deps.conversations().find((item) => item.id === conversationId);
		const info = conversation
			? { title: conversation.title, workspace: conversation.workspace }
			: deps.infoOf(conversationId);
		if (!info) {
			return { ok: false, error: { code: "session.not_found", message: `会话不存在：${conversationId}` } };
		}
		// 临时会话没有会话文件，pi 原生就拒绝 fork（「先说句话再 /clone」）—— 这里提前拦，给得出人话
		if (conversation?.ephemeral) {
			return {
				ok: false,
				error: { code: "session.ephemeral", message: "临时对话不能派生分支，先「保存为正式对话」" },
			};
		}

		const opened = await deps.open(conversationId);
		if (!opened) {
			return { ok: false, error: { code: "session.open_failed", message: "打不开源会话，无法派生分支" } };
		}

		const isSelective = Array.isArray(selectedTurns) && selectedTurns.length > 0;
		let resolvedMessageId = messageId;
		let resolvedStartMessageId = startMessageId;
		let resolvedSelectedUserIds: string[] | undefined;

		if (isSelective) {
			const uiMessages = deps.messagesOf?.(conversationId) ?? [];
			const persisted = deps.readUiMessages ? await deps.readUiMessages(conversationId).catch(() => []) : [];
			const baseMessages = uiMessages.length > 0 ? uiMessages : persisted;
			resolvedSelectedUserIds = resolveSelectedTurnUserIds(selectedTurns, baseMessages, persisted);
			if (resolvedSelectedUserIds.length === 0) {
				return {
					ok: false,
					error: { code: "fork.invalid_turns", message: "找不到所选轮次对应的持久化消息，无法原生分叉" },
				};
			}
		} else if ((messageId || startMessageId) && deps.readUiMessages && deps.messagesOf) {
			const uiMessages = deps.messagesOf(conversationId) ?? [];
			const pickedCarried = uiMessages.find(
				(message) => (message.id === messageId || message.id === startMessageId) && Boolean(message.carriedFrom),
			);
			if (pickedCarried) {
				const reason = "这条消息是从其它引擎分叉带入的历史，无法在当前引擎做原生分叉；请从当前引擎的回复分叉，或使用「分叉到其它引擎」";
				deps.notice(reason, "warn");
				return { ok: false, error: { code: "session.fork_carried_unsupported", message: reason } };
			}
			const persisted = await deps.readUiMessages(conversationId).catch(() => []);
			resolvedMessageId = resolvePersistedMessageId(messageId, uiMessages, persisted);
			resolvedStartMessageId = resolvePersistedMessageId(startMessageId, uiMessages, persisted);
		}

		const title = `分支 · ${info.title}`;
		let id: string;
		try {
			id = await deps.create(title, info.workspace, {
				fork: {
					sourceConversationId: conversationId,
					...(resolvedSelectedUserIds
						? { selectedUserIds: resolvedSelectedUserIds }
						: {
								messageId: resolvedMessageId,
								...(resolvedStartMessageId ? { startMessageId: resolvedStartMessageId } : {}),
							}),
				},
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("仅支持整会话分叉")) {
				deps.notice(message, "warn");
			} else {
				deps.notice(`派生分支会话失败：${message}`, "error");
			}
			return { ok: false, error: { code: "session.fork_failed", message } };
		}

		if (clientId) deps.clientView.setActive(clientId, id);
		deps.notice(
			isSelective
				? `🌱 已按所选的 ${selectedTurns.length} 轮对话原生派生新会话并自动切换（原对话保持不变）`
				: resolvedStartMessageId
					? "🌱 已以这条消息为开头开了新会话（之前的对话没带过去）"
					: resolvedMessageId
						? "🌱 已从此处分叉出新会话并自动切换（保留到此处的对话，原会话不变）"
						: "🌱 已派生新分支会话并自动切换（原对话保持不变）",
			"info",
		);
		void deps.refreshSessions(true).catch(() => undefined);
		deps.pushSnapshot();
		return { ok: true, conversationId: id, workspace: info.workspace };
	};
}
