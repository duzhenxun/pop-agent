/**
 * 前端群聊 `@Bot` 提及候选与快捷插入纯函数：
 *   - 输入 `@` 后按关键字匹配本群成员（`label` / `id`）以及 `@所有人`；
 *   - 选定后复用 `applyMention` 的替换契约，往草稿插入 `@名称 ` 并归位光标。
 */
import type { SubagentProfileView } from "../types.ts";

export type GroupMentionOption =
	| { kind: "all"; key: "all"; insertText: string; label: string; description: string }
	| { kind: "bot"; key: string; insertText: string; profile: SubagentProfileView };

export function filterGroupMentionOptions(
	members: readonly SubagentProfileView[],
	term: string,
	lang: "zh" | "en" = "zh",
): GroupMentionOption[] {
	const needle = term.trim().toLowerCase();
	const out: GroupMentionOption[] = [];

	// 「@所有人」在空关键词或命中 all / 所有人 / 全体 时置顶
	const allLabel = lang === "en" ? "all" : "所有人";
	const allDesc =
		lang === "en"
			? `Notify all ${members.length} bots in this group`
			: `同时唤醒群内全部 ${members.length} 位 Bot 依次表态`;
	if (
		members.length >= 2 &&
		(needle === "" ||
			"all".includes(needle) ||
			"everyone".includes(needle) ||
			"所有人".includes(needle) ||
			"全体".includes(needle))
	) {
		out.push({
			kind: "all",
			key: "all",
			insertText: allLabel,
			label: allLabel,
			description: allDesc,
		});
	}

	for (const profile of members) {
		const hay = `${profile.label} ${profile.id} ${profile.description}`.toLowerCase();
		if (needle !== "" && !hay.includes(needle)) continue;
		out.push({
			kind: "bot",
			key: profile.id,
			insertText: profile.label || profile.id,
			profile,
		});
	}

	return out;
}

/** 往草稿末尾或光标处追加一个 `@名称 `（点击群顶部成员头像时使用） */
export function appendBotMention(draft: string, name: string): string {
	const token = `@${name.trim()} `;
	if (draft.trim() === "") return token;
	const sep = /\s$/.test(draft) ? "" : " ";
	return `${draft}${sep}${token}`;
}
