/**
 * 左侧「Bots」区块的纯函数分组与归属分流（统一支撑单 Bot 与多 Bot 群聊）：
 *   - 单 Bot 排序键 = `botId`，群聊排序键 = `group:<groupId>`；
 *   - 合并独立 `botSessions`、`botGroupSessions` 与内存 `conversations`，排除已归档会话；
 *   - 定位各自的 `primarySession`（常驻主会话）、`running` / `unseen` 聚合状态；
 *   - 输出 `botSessionIds` 供下方「项目」列表彻底去重。
 */
import type {
	BotGroupSpec,
	BotPrefs,
	ConversationMeta,
	PiSessionSummary,
	SessionPrefs,
	SubagentProfileView,
} from "../types.ts";

export const EMPTY_BOT_PREFS: BotPrefs = {
	order: [],
	pinned: [],
	primarySessionByBot: {},
	sessionBotMap: {},
};

export function groupOrderKey(groupId: string): string {
	return `group:${groupId}`;
}

export type BotSidebarSingleEntry = {
	kind: "bot";
	orderKey: string;
	profile: SubagentProfileView;
	pinned: boolean;
	primarySession: PiSessionSummary | null;
	sessions: PiSessionSummary[];
	running: boolean;
	unseen: boolean;
	lastActiveAt: number;
};

export type BotSidebarGroupEntry = {
	kind: "group";
	orderKey: string;
	group: BotGroupSpec;
	members: SubagentProfileView[];
	pinned: boolean;
	primarySession: PiSessionSummary | null;
	sessions: PiSessionSummary[];
	running: boolean;
	unseen: boolean;
	lastActiveAt: number;
};

export type BotSidebarEntry = BotSidebarSingleEntry | BotSidebarGroupEntry;

export type BotSidebarData = {
	entries: BotSidebarEntry[];
	/** 所有归属到单 Bot 或群聊的会话 id（供侧栏「项目」分组去重） */
	botSessionIds: Set<string>;
	/** conversationId -> 单 Bot Profile */
	botBySessionId: Map<string, SubagentProfileView>;
	/** conversationId -> 群组配置 */
	groupBySessionId: Map<string, BotGroupSpec>;
};

export function buildBotSidebarData(input: {
	profiles: SubagentProfileView[];
	botSessions: PiSessionSummary[];
	botGroupSessions?: PiSessionSummary[];
	conversations: ConversationMeta[];
	botPrefs: BotPrefs | null | undefined;
	sessionPrefs: SessionPrefs | null | undefined;
	runningIds: string[];
	unseenIds: ReadonlySet<string>;
}): BotSidebarData {
	const prefs = input.botPrefs ?? EMPTY_BOT_PREFS;
	const archived = new Set(input.sessionPrefs?.archived ?? []);
	const runningSet = new Set(input.runningIds);

	const sidebarBots = input.profiles.filter((profile) => profile.showInSidebar === true);
	const profileById = new Map(input.profiles.map((profile) => [profile.id, profile]));
	const groupsSpec = prefs.groups ?? [];
	const groupById = new Map(groupsSpec.map((group) => [group.id, group]));
	const sessionGroupMap = prefs.sessionGroupMap ?? {};
	const primarySessionByGroup = prefs.primarySessionByGroup ?? {};

	// 合并磁盘 botSessions / botGroupSessions 与内存 conversations
	const sessionById = new Map<string, PiSessionSummary>();
	for (const session of input.botSessions) sessionById.set(session.id, session);
	for (const session of input.botGroupSessions ?? []) sessionById.set(session.id, session);
	for (const conv of input.conversations) {
		if (!prefs.sessionBotMap[conv.id] && !sessionGroupMap[conv.id]) continue;
		const existing = sessionById.get(conv.id);
		if (existing) {
			sessionById.set(conv.id, {
				...existing,
				title: conv.title || existing.title,
				updatedAt: Math.max(existing.updatedAt, conv.updatedAt),
				cwd: conv.workspace || existing.cwd,
			});
		} else {
			sessionById.set(conv.id, {
				id: conv.id,
				title: conv.title,
				startedAt: conv.createdAt,
				updatedAt: conv.updatedAt,
				cwd: conv.workspace,
				model: null,
			});
		}
	}

	const botSessionIds = new Set<string>([
		...Object.keys(prefs.sessionBotMap),
		...Object.keys(sessionGroupMap),
	]);
	for (const session of input.botSessions) botSessionIds.add(session.id);
	for (const session of input.botGroupSessions ?? []) botSessionIds.add(session.id);

	const botBySessionId = new Map<string, SubagentProfileView>();
	const sessionsByBot = new Map<string, PiSessionSummary[]>();
	for (const [sessionId, botId] of Object.entries(prefs.sessionBotMap)) {
		const profile = profileById.get(botId);
		if (profile) botBySessionId.set(sessionId, profile);
		if (archived.has(sessionId)) continue;
		const summary = sessionById.get(sessionId);
		if (!summary) continue;
		const bucket = sessionsByBot.get(botId) ?? [];
		bucket.push(summary);
		sessionsByBot.set(botId, bucket);
	}

	const groupBySessionId = new Map<string, BotGroupSpec>();
	const sessionsByGroup = new Map<string, PiSessionSummary[]>();
	for (const [sessionId, groupId] of Object.entries(sessionGroupMap)) {
		const group = groupById.get(groupId);
		if (group) groupBySessionId.set(sessionId, group);
		if (archived.has(sessionId)) continue;
		const summary = sessionById.get(sessionId);
		if (!summary) continue;
		const bucket = sessionsByGroup.get(groupId) ?? [];
		bucket.push(summary);
		sessionsByGroup.set(groupId, bucket);
	}

	const pinnedSet = new Set(prefs.pinned);
	const orderIndex = new Map(prefs.order.map((id, index) => [id, index]));

	const singleEntries: BotSidebarSingleEntry[] = sidebarBots.map((profile) => {
		const primaryId = prefs.primarySessionByBot[profile.id] ?? null;
		const rawSessions = [...(sessionsByBot.get(profile.id) ?? [])].sort(
			(left, right) => right.updatedAt - left.updatedAt,
		);
		const primarySession = primaryId ? (rawSessions.find((item) => item.id === primaryId) ?? null) : null;
		const orderedSessions = primarySession
			? [primarySession, ...rawSessions.filter((item) => item.id !== primarySession.id)]
			: rawSessions;
		return {
			kind: "bot",
			orderKey: profile.id,
			profile,
			pinned: pinnedSet.has(profile.id),
			primarySession,
			sessions: orderedSessions,
			running: orderedSessions.some((item) => runningSet.has(item.id)),
			unseen: orderedSessions.some((item) => input.unseenIds.has(item.id)),
			lastActiveAt: orderedSessions[0]?.updatedAt ?? 0,
		};
	});

	const groupEntries: BotSidebarGroupEntry[] = groupsSpec.map((group) => {
		const key = groupOrderKey(group.id);
		const members = group.memberBotIds
			.map((id) => profileById.get(id))
			.filter((item): item is SubagentProfileView => item !== undefined);
		const primaryId = primarySessionByGroup[group.id] ?? null;
		const rawSessions = [...(sessionsByGroup.get(group.id) ?? [])].sort(
			(left, right) => right.updatedAt - left.updatedAt,
		);
		const primarySession = primaryId ? (rawSessions.find((item) => item.id === primaryId) ?? null) : null;
		const orderedSessions = primarySession
			? [primarySession, ...rawSessions.filter((item) => item.id !== primarySession.id)]
			: rawSessions;
		return {
			kind: "group",
			orderKey: key,
			group,
			members,
			pinned: pinnedSet.has(key),
			primarySession,
			sessions: orderedSessions,
			running: orderedSessions.some((item) => runningSet.has(item.id)),
			unseen: orderedSessions.some((item) => input.unseenIds.has(item.id)),
			lastActiveAt: orderedSessions[0]?.updatedAt ?? 0,
		};
	});

	const entries: BotSidebarEntry[] = [...singleEntries, ...groupEntries].sort((left, right) => {
		if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
		const li = orderIndex.get(left.orderKey);
		const ri = orderIndex.get(right.orderKey);
		if (li !== undefined && ri !== undefined) return li - ri;
		if (li !== undefined) return -1;
		if (ri !== undefined) return 1;
		const leftName = left.kind === "bot" ? left.profile.label : left.group.name;
		const rightName = right.kind === "bot" ? right.profile.label : right.group.name;
		return leftName.localeCompare(rightName);
	});

	return { entries, botSessionIds, botBySessionId, groupBySessionId };
}

/** 拖拽排序辅助：把 sourceKey 放到 targetKey 之前或之后 */
export function reorderBotIds(ids: string[], sourceKey: string, targetKey: string, after: boolean): string[] {
	if (sourceKey === targetKey) return ids;
	const filtered = ids.filter((id) => id !== sourceKey);
	const idx = filtered.indexOf(targetKey);
	if (idx < 0) return [...filtered, sourceKey];
	const insertAt = after ? idx + 1 : idx;
	filtered.splice(insertAt, 0, sourceKey);
	return filtered;
}

const BOT_IDENTITY_TITLE_ZH_RE =
	/^#{1,6}\s*当前常驻\s*Bot\s*身份\s*[：:]\s*([^\s（(]+)\s*[（(]([^）)]+)[）)]\s*(?:[—\-–·:：]+\s*)?(.*)$/i;
const BOT_IDENTITY_TITLE_ZH_SHORT_RE =
	/^#{1,6}\s*当前常驻\s*Bot\s*身份\s*[：:]\s*([^\s（(]+)(?:\s*[—\-–·:：]+\s*(.*))?$/i;
const BOT_IDENTITY_TITLE_EN_RE =
	/^#{1,6}\s*Active\s+Bot\s+Identity\s*[：:]\s*([^()\n]+?)\s*\(([^)]+)\)\s*(?:[—\-–·:：]+\s*)?(.*)$/i;
const BOT_IDENTITY_TITLE_EN_SHORT_RE =
	/^#{1,6}\s*Active\s+Bot\s+Identity\s*[：:]\s*([^()\n—\-–·:：]+?)(?:\s*[—\-–·:：]+\s*(.*))?$/i;

/**
 * 识别外部引擎（如 agy / codex）首轮注入后误当成标题的 Bot 身份头：
 * `## 当前常驻 Bot 身份：PM（pm）` / `## Active Bot Identity: PM (pm)`
 * 返回匹配的 Bot Profile 与清洗后的短标题（供侧栏项目列表显示头像与干净标题）。
 */
export function resolveBotIdentityForSessionTitle(
	rawTitle: string,
	profiles: readonly SubagentProfileView[],
): { profile: SubagentProfileView | null; displayTitle: string } | null {
	const trimmed = rawTitle.trim();
	const fullMatch = BOT_IDENTITY_TITLE_ZH_RE.exec(trimmed) ?? BOT_IDENTITY_TITLE_EN_RE.exec(trimmed);
	const shortMatch = fullMatch
		? null
		: (BOT_IDENTITY_TITLE_ZH_SHORT_RE.exec(trimmed) ?? BOT_IDENTITY_TITLE_EN_SHORT_RE.exec(trimmed));
	const match = fullMatch ?? shortMatch;
	if (!match) return null;
	const rawLabel = (match[1] ?? "").trim();
	const rawId = fullMatch ? (match[2] ?? "").trim() : "";
	const rest = (fullMatch ? (match[3] ?? "") : (match[2] ?? "")).trim();
	const idLower = rawId.toLowerCase();
	const labelLower = rawLabel.toLowerCase();
	const profile =
		profiles.find(
			(p) => (idLower && p.id.toLowerCase() === idLower) || (labelLower && p.label.toLowerCase() === labelLower),
		) ?? null;
	const displayTitle = rest || profile?.label || rawLabel || rawId || trimmed;
	return { profile, displayTitle };
}
