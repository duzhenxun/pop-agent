/**
 * 群聊智能路由（`dispatchMode === "router"` 且用户未显式 `@` 时）：
 *   - 通过一次轻量 one-shot 补全，根据群成员简介与最近上下文选出 1~2 位最对口的 Bot；
 *   - 带 4 秒硬超时与容错解析：超时或模型不可用时自动回落到首位成员，绝不阻塞群聊。
 */
import type { BotGroupSpec } from "../protocol.js";
import type { SubagentProfileSpec } from "../subagents/profile-store.js";
import type { CompleteTextInput, TextCompletion } from "../session/one-shot.js";

const ROUTER_TIMEOUT_MS = 4000;

const ROUTER_SYSTEM = [
	"You are a lightweight message router for a multi-bot group chat.",
	"Select 1 to 2 bot IDs from the provided member list that are best suited to answer the user's message.",
	"IMPORTANT: If the user's message is vague, incomplete, or missing critical inputs (e.g. missing requirements/Wiki URL, scope, or confirmation), select ONLY 1 entry bot (such as PM / product analyst) to clarify first instead of picking 2 bots.",
	"Pay attention to each member's tools: if the user asks to fetch a URL/Wiki, run a skill/command, or modify code, prefer members whose tools include bash / edit / write.",
	"Return ONLY a strict JSON array of bot ID strings, e.g. [\"backend\", \"security\"]. No markdown, no explanation.",
].join("\n");

function parseRoutedIds(raw: string, validIds: Set<string>): string[] {
	const cleaned = raw
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const start = cleaned.indexOf("[");
	const end = cleaned.lastIndexOf("]");
	if (start < 0 || end <= start) return [];
	try {
		const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
		if (!Array.isArray(parsed)) return [];
		const out: string[] = [];
		const seen = new Set<string>();
		for (const item of parsed) {
			if (typeof item !== "string") continue;
			const id = item.trim();
			if (!validIds.has(id) || seen.has(id)) continue;
			seen.add(id);
			out.push(id);
			if (out.length >= 2) break;
		}
		return out;
	} catch {
		return [];
	}
}

export async function routeGroupSpeakers(input: {
	group: BotGroupSpec;
	members: SubagentProfileSpec[];
	recentContext: string;
	userMessage: string;
	completeText?: (req: CompleteTextInput) => Promise<TextCompletion>;
}): Promise<string[]> {
	const { members } = input;
	if (members.length === 0) return [];
	if (members.length === 1) return [members[0]!.id];

	const fallback = [members[0]!.id];
	if (!input.completeText) return fallback;

	const validIds = new Set(members.map((m) => m.id));
	const roster = members
		.map(
			(m) =>
				`- id: "${m.id}", name: "${m.label}", tools: [${m.tools.join(", ")}], role: "${m.description || m.systemPrompt.slice(0, 120)}"`,
		)
		.join("\n");
	const prompt = [
		`Group: ${input.group.name}`,
		`Members:\n${roster}`,
		input.recentContext ? `Recent conversation:\n${input.recentContext}` : "",
		`User message:\n${input.userMessage}`,
		"Pick 1 or 2 most relevant member IDs as a JSON array:",
	]
		.filter(Boolean)
		.join("\n\n");

	try {
		const result = await Promise.race([
			input.completeText({ prompt, system: ROUTER_SYSTEM }),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), ROUTER_TIMEOUT_MS)),
		]);
		if (!result || !result.ok) return fallback;
		const picked = parseRoutedIds(result.text, validIds);
		return picked.length > 0 ? picked : fallback;
	} catch {
		return fallback;
	}
}
