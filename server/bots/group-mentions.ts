/**
 * 群聊 `@Bot` 提及解析（纯函数）：
 *   - 忽略 fenced 代码块、行内代码与邮箱地址（如 `foo@bar.com`）；
 *   - 识别 `@all` / `@所有人` / `@全体成员`；
 *   - 按成员显示名（`label`）与 ID（`id`）长度降序匹配，避免前缀短名误截长名；
 *   - 按在正文中首次出现的先后顺序去重返回 `botIds`。
 */

export type MentionCandidate = {
	id: string;
	label: string;
};

export type ParsedGroupMentions = {
	botIds: string[];
	isAll: boolean;
};

const ALL_TOKENS = ["@所有人", "@全体成员", "@全体", "@all", "@everyone"];

/** 去掉代码块与行内代码，避免贴日志/代码时误触发 Bot */
function stripCode(text: string): string {
	return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBoundaryBefore(text: string, index: number): boolean {
	if (index <= 0) return true;
	const ch = text[index - 1] ?? "";
	// 排除邮箱与标识符中间的 @
	return !/[a-zA-Z0-9._-]/.test(ch);
}

function isBoundaryAfter(text: string, endIndex: number, asciiToken: boolean): boolean {
	if (endIndex >= text.length) return true;
	const ch = text[endIndex] ?? "";
	if (asciiToken) return !/[a-zA-Z0-9._-]/.test(ch);
	return /[\s,，。.:：;；!！?？、)）\]】」》"']/.test(ch) || ch === "@";
}

export function parseGroupMentions(
	rawText: string,
	members: readonly MentionCandidate[],
	options: { excludeBotId?: string } = {},
): ParsedGroupMentions {
	const text = stripCode(rawText);
	const lower = text.toLowerCase();

	let isAll = false;
	for (const token of ALL_TOKENS) {
		const target = token.toLowerCase();
		let pos = 0;
		while ((pos = lower.indexOf(target, pos)) >= 0) {
			const ascii = /^@[a-z]+$/i.test(token);
			if (isBoundaryBefore(text, pos) && isBoundaryAfter(text, pos + token.length, ascii)) {
				isAll = true;
				break;
			}
			pos += token.length;
		}
		if (isAll) break;
	}

	// 构建所有可匹配 token（长名优先，避免「前端」抢先截掉「前端架构师」）
	const patterns: Array<{ botId: string; token: string; ascii: boolean }> = [];
	for (const member of members) {
		if (options.excludeBotId && member.id === options.excludeBotId) continue;
		const seen = new Set<string>();
		for (const candidate of [member.label.trim(), member.id.trim()]) {
			if (!candidate) continue;
			const key = candidate.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			patterns.push({
				botId: member.id,
				token: `@${candidate}`,
				ascii: /^[a-zA-Z0-9._-]+$/.test(candidate),
			});
		}
	}
	patterns.sort((a, b) => b.token.length - a.token.length);

	const hits: Array<{ botId: string; index: number }> = [];
	const claimed = Array.from({ length: text.length }, () => false);

	for (const item of patterns) {
		const re = new RegExp(escapeRegExp(item.token), "gi");
		let match: RegExpExecArray | null;
		while ((match = re.exec(text)) !== null) {
			const start = match.index;
			const end = start + match[0].length;
			if (!isBoundaryBefore(text, start) || !isBoundaryAfter(text, end, item.ascii)) continue;
			let overlaps = false;
			for (let i = start; i < end; i++) {
				if (claimed[i]) {
					overlaps = true;
					break;
				}
			}
			if (overlaps) continue;
			for (let i = start; i < end; i++) claimed[i] = true;
			hits.push({ botId: item.botId, index: start });
		}
	}

	hits.sort((a, b) => a.index - b.index);
	const botIds: string[] = [];
	const seenIds = new Set<string>();
	for (const hit of hits) {
		if (seenIds.has(hit.botId)) continue;
		seenIds.add(hit.botId);
		botIds.push(hit.botId);
	}

	if (isAll) {
		const allIds = members
			.filter((m) => !options.excludeBotId || m.id !== options.excludeBotId)
			.map((m) => m.id);
		return { botIds: allIds, isAll: true };
	}

	return { botIds, isAll: false };
}
