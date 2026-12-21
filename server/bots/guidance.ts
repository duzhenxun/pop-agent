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
	relayMode?: "auto" | "step";
	lang?: "zh" | "en";
}): string {
	const lang = input.lang ?? "zh";
	const others = input.members
		.filter((m) => m.id !== input.speaker.id)
		.map((m) => {
			const desc = input.hop === 0 && m.description ? `：${m.description}` : "";
			return `- ${m.label} (id: ${m.id})${desc}`;
		});
	const relayMode = input.relayMode ?? input.group.relayMode ?? "auto";
	const canAutoHandoff = relayMode === "auto" && input.allowBotMentions && input.hop < input.maxHops;
	const memberIdList = input.members.map((m) => m.id).join(", ");
	const handoffHint =
		lang === "en"
			? canAutoHandoff
				? `Only hand off when you have concrete deliverables and the next member can start immediately (remaining auto-relay hops: ${input.maxHops - input.hop}). Never hand off to yourself (${input.speaker.id}).`
				: relayMode === "step" || input.maxHops === 0
					? `A handoff will pause for the user's one-click confirmation before waking the next member. Never hand off to yourself (${input.speaker.id}).`
					: "Auto-relay hop limit reached: do NOT emit handoff; use wait_user or done."
			: canAutoHandoff
				? `只有当你已产出可交付结论、且下一位成员具备立即开工的上下文时才使用 handoff（本轮剩余自动接力次数：${input.maxHops - input.hop}）；严禁交棒给自己（${input.speaker.id}）。`
				: relayMode === "step" || input.maxHops === 0
					? `输出 handoff 后系统会停在底部等待用户确认再唤醒下一位；严禁交棒给自己（${input.speaker.id}）。`
					: "本轮自动接力跳数已达上限，请不要输出 handoff，改用 wait_user 或 done。";

	const controlBlock =
		lang === "en"
			? [
					"## Group Turn Control Protocol (REQUIRED)",
					`Available member IDs: ${memberIdList}. Your ID: ${input.speaker.id}.`,
					"1. Missing critical input MUST stop (wait_user): if you lack essential info (e.g. requirements/Wiki URL, scope, destructive-action approval) such that the next member could only guess, emit wait_user and DO NOT hand off.",
					`2. Hand off only when ready (handoff): ${handoffHint}`,
					"3. End directly (done): if this is a simple Q&A, single-point request, or final step completed, emit done.",
					"On the very last line of your reply (outside code blocks, before any [[action:suggest:...]] lines, never explain it in prose), output EXACTLY ONE of:",
					`- \`[[group:wait_user resume=${input.speaker.id} reason="briefly state what the user needs to provide"]]\` (without backticks)`,
					`- \`[[group:handoff to=<member_id> reason="briefly state what the next member should do"]]\` (without backticks)`,
					`- \`[[group:done reason="briefly summarize completion status"]]\` (without backticks)`,
				].join("\n")
			: [
					"## 群聊协同与交棒协议（必须严格遵守）",
					`群内可用成员 ID：${memberIdList}。你的身份 ID：${input.speaker.id}。`,
					"1. **缺关键输入必须停（wait_user）**：缺少推进必需的关键信息（如需求文档/Wiki 链接、目标范围、高危操作确认），导致后续成员只能瞎猜时，**严禁交棒**，必须挂起等用户补充；次要模糊点可列出默认方案继续推进。",
					`2. **信息齐备才交棒（handoff）**：${handoffHint}`,
					"3. **单点问答或流程终点直接结束（done）**：简单提问或全流程已完成时直接输出 done。",
					"请在回复正文最末尾另起一行（不要放进代码块，不要在正文中解释该指令，若有 [[action:suggest:...]] 建议行请放在控制行之后），输出且仅输出以下三条指令之一：",
					`- [[group:wait_user resume=${input.speaker.id} reason="用一句话说明需要用户补充什么"]]`,
					`- [[group:handoff to=<目标成员ID> reason="用一句话说明请对方做什么"]]`,
					`- [[group:done reason="用一句话说明当前完成状态"]]`,
				].join("\n");

	const header =
		lang === "en"
			? [
					`[Multi-Bot Group Chat: "${input.group.name}"]`,
					`You are replying as "${input.speaker.label}" (${input.speaker.id}).`,
					others.length > 0 ? `Other teammates in this group:\n${others.join("\n")}` : "",
					"Rules:",
					"- Speak strictly from your own specialty and persona; build upon or constructively challenge earlier teammates without repeating what they already said.",
					"- Output your reply directly without prefixing your own name.",
					"- Do NOT rely on @mentions inside prose to wake another member; control handoffs strictly via the protocol line at the end.",
				]
			: [
					`[多 Bot 协作群聊：「${input.group.name}」]`,
					`你现在以「${input.speaker.label}」（${input.speaker.id}）的身份发言。`,
					others.length > 0 ? `同群其他成员：\n${others.join("\n")}` : "",
					"发言规范：",
					"- 严格从你的专业视角与人设出发，结合前面成员已给出的结论做增量补充、落地推进或指出风险，不要重复别人已说过的套话；",
					"- 直接输出正文，不要在开头自己加 `[你的名字]:` 前缀；",
					"- 正文里提到其他成员不会自动唤醒对方，请严格通过末尾控制指令决定暂停、交棒或结束。",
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
	sections.push(controlBlock);
	return sections.join("\n\n");
}
