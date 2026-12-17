/**
 * 常驻 Bot 与多 Bot 群聊的系统提示词拼装。
 *
 * 与子代理复用同一套 `SOUL.md` + `systemPrompt` 磁盘定义，
 * 额外把 Bot 身份名、简介、优先技能与群聊视角规则组织成清晰的区块。
 */
import type { BotGroupSpec } from "../protocol.js";
import { composeProfileSystemPrompt, type SubagentProfileSpec } from "../subagents/profile-store.js";

export function buildBotGuidance(profile: SubagentProfileSpec, lang: "zh" | "en" = "zh"): string {
	const core = composeProfileSystemPrompt(profile);
	const lines: string[] = [];
	if (lang === "en") {
		lines.push(`## Active Bot Identity: ${profile.label} (${profile.id})`);
		if (profile.description.trim()) lines.push(`Role summary: ${profile.description.trim()}`);
		if (profile.skills && profile.skills.length > 0) {
			lines.push(`Preferred skills: ${profile.skills.join(", ")} (prioritize these skills when relevant).`);
		}
		if (profile.mcps && profile.mcps.length > 0) {
			lines.push(`Preferred MCP servers: ${profile.mcps.join(", ")}.`);
		}
		lines.push("Stay strictly in this persona and follow its principles across the entire conversation.");
	} else {
		lines.push(`## 当前常驻 Bot 身份：${profile.label}（${profile.id}）`);
		if (profile.description.trim()) lines.push(`职责简介：${profile.description.trim()}`);
		if (profile.skills && profile.skills.length > 0) {
			lines.push(`优先使用技能：${profile.skills.join("、")}（命中场景时优先读取并按技能流程执行）。`);
		}
		if (profile.mcps && profile.mcps.length > 0) {
			lines.push(`优先使用 MCP 服务：${profile.mcps.join("、")}。`);
		}
		lines.push("请在整个对话中始终保持该 Bot 的人格、沟通风格与专业边界。");
	}
	return `${lines.join("\n")}\n\n${core}`.trim();
}

/** 为群聊中轮到发言的成员构造清晰视角提示词（附同群成员清单与防重复/防刷屏规范） */
export function buildGroupTurnPrompt(input: {
	group: BotGroupSpec;
	speaker: SubagentProfileSpec;
	members: SubagentProfileSpec[];
	transcript: string;
	userPrompt: string;
	allowBotMentions: boolean;
	hop: number;
	maxHops: number;
	lang?: "zh" | "en";
}): string {
	const lang = input.lang ?? "zh";
	const others = input.members
		.filter((m) => m.id !== input.speaker.id)
		.map((m) => `- ${m.label} (@${m.label} / @${m.id})${m.description ? `：${m.description}` : ""}`);
	const mentionRule =
		lang === "en"
			? input.allowBotMentions && input.hop < input.maxHops
				? `If another teammate is clearly needed next, mention them once using @Name (remaining auto-relay hops: ${input.maxHops - input.hop}). Do NOT mention yourself or start endless back-and-forth.`
				: "Do NOT @mention other bots to trigger further replies in this turn; deliver your self-contained contribution directly."
			: input.allowBotMentions && input.hop < input.maxHops
				? `若确需群内另一位成员接力补充，可在末尾用 @昵称 点名一次（本轮剩余自动接力次数：${input.maxHops - input.hop}）；切勿 @ 自己或无意义互相寒暄。`
				: "本轮请直接给出你职责范围内的独立结论，不要 @ 其他成员触发额外接力。";

	const header =
		lang === "en"
			? [
					`[Multi-Bot Group Chat: "${input.group.name}"]`,
					`You are replying as "${input.speaker.label}" (${input.speaker.id}).`,
					others.length > 0 ? `Other teammates in this group:\n${others.join("\n")}` : "",
					"Rules:",
					"- Speak strictly from your own specialty and persona; build upon or constructively challenge earlier teammates without repeating what they already said.",
					"- Output your reply directly without prefixing your own name.",
					`- ${mentionRule}`,
				]
			: [
					`[多 Bot 协作群聊：「${input.group.name}」]`,
					`你现在以「${input.speaker.label}」（${input.speaker.id}）的身份发言。`,
					others.length > 0 ? `同群其他成员：\n${others.join("\n")}` : "",
					"发言规范：",
					"- 严格从你的专业视角与人设出发，结合前面成员已给出的结论做增量补充、落地推进或指出风险，不要重复别人已说过的套话；",
					"- 直接输出正文，不要在开头自己加 `[你的名字]:` 前缀；",
					`- ${mentionRule}`,
				];

	const sections = [header.filter(Boolean).join("\n")];
	if (input.transcript.trim()) {
		sections.push(
			lang === "en"
				? `[Recent Group Transcript]\n${input.transcript.trim()}`
				: `[群聊上下文记录]\n${input.transcript.trim()}`,
		);
	}
	sections.push(
		lang === "en"
			? `[Current Trigger]\n${input.userPrompt.trim()}`
			: `[当前需要你回应的消息]\n${input.userPrompt.trim()}`,
	);
	return sections.join("\n\n");
}
