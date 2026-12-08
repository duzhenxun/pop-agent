/**
 * 新会话页的「AI 推荐开场」（用户 2026-12-07：「下面这些，可以 ai 自动出，每次可以不一样，按用户习惯」）。
 *
 * 原来输入框下面那排胶囊是**写死的**：git 有改动就给「审查 N 处改动 / 整理提交说明」，
 * 干净仓库就给「梳理最近提交」，看着像跟谁都能说的话。现在改成让模型按**上下文 + 用户习惯**
 * 现生成——用户最近在这个项目里都在聊什么、模板库里有哪些套路、工作区是什么状态、
 * 装了哪些技能，每次进新会话都不一样。
 *
 * 约定（与「想想」同一个思路，但不是一回事）：
 *   - 这里**没有会话**（新会话还没建），所以不读转录，只吃客户端传上来的几行线索；
 *   - 复用 `[[action:suggest:按钮文字,prompt=要填进输入框的话]]` 这套标记语法
 *     （`markers/actions.ts`）：模型只输出标记，我们直接按标记解析，不需要另立格式；
 *   - 失败/超时一律回 `ok:false`，界面退回那排写死的胶囊 —— 这条永远不能把页面卡住。
 */
import { reduceActionMarkers } from "../markers/actions.js";
import type { CompleteTextInput, TextCompletion } from "./one-shot.js";

export type NewChatSuggestion = { label: string; prompt: string };

export type NewChatSuggestInput = {
	/** 工作区绝对路径（只用来取目录名，不读盘） */
	workspace: string;
	/** 客户端攒的线索：最近在做什么、git 状态、技能……一行一条 */
	hints: string[];
	/** 界面语言：模型按它输出中文或英文 */
	language: "zh" | "en";
	/** 要几条（1~5，默认 4） */
	count: number;
	/**
	 * 「换一批」时客户端带上的上一排按钮文字。
	 * 不传这个，模型拿到的线索一模一样，多半只会把同样四句换个说法再给一遍 ——
	 * 用户点了「换一批」，看到的东西却没变，就是「这个刷新没有反应」。
	 */
	avoid: string[];
};

export type NewChatSuggestResult =
	{ ok: true; items: NewChatSuggestion[] } | { ok: false; error: { code: string; message: string } };

const MAX_HINTS = 12;
const MAX_HINT_CHARS = 200;
const MAX_AVOID = 8;
const MAX_AVOID_CHARS = 40;
const MIN_COUNT = 1;
const MAX_COUNT = 5;

/** 系统提示词：教模型只输出标记，并给出「像人建议」的标准 */
export const NEWCHAT_SUGGEST_SYSTEM = [
	"你在给一个 AI 编程工作台的新会话页写「开场建议」：用户还没开口，你要猜他最可能想做的几件事。",
	"只输出建议标记，每行一条：[[action:suggest:按钮文字,prompt=点击后填进输入框的完整指令]]，不要任何正文、解释或编号。",
	"按钮文字要短（中文 ≤ 12 个字，英文 ≤ 5 个词），像同类工具里那排胶囊；完整指令写进 prompt=，要具体、能直接执行。",
	"结合给到的线索：用户最近在这个项目里聊的内容、工作区状态（有没有未提交改动）、可用的模板与技能。",
	"贴近用户习惯：优先顺着「他最近在做的那件事」往下推，不要泛泛的「梳理项目结构」「继续」。",
	"每次给不同的角度；如果给了「已经给过」的清单，这些一条都不要重复（同义改写也算重复），换到别的方向去。",
].join("\n");

/** 输入归一化：类型、空白、长度都在这里收口（坏值一律不抛） */
export function normalizeNewChatSuggestInput(
	input: Partial<Record<keyof NewChatSuggestInput, unknown>>,
): NewChatSuggestInput {
	const workspace = typeof input.workspace === "string" ? input.workspace.trim().slice(0, 500) : "";
	const rawHints = Array.isArray(input.hints) ? input.hints : [];
	const hints: string[] = [];
	for (const item of rawHints) {
		if (typeof item !== "string") continue;
		const text = item.replace(/\s+/g, " ").trim();
		if (text === "") continue;
		hints.push([...text].slice(0, MAX_HINT_CHARS).join(""));
		if (hints.length >= MAX_HINTS) break;
	}
	const language = input.language === "en" ? "en" : "zh";
	const rawCount = typeof input.count === "number" ? input.count : Number(input.count);
	const count = Number.isFinite(rawCount) ? Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.round(rawCount))) : 4;
	const rawAvoid = Array.isArray(input.avoid) ? input.avoid : [];
	const avoid: string[] = [];
	for (const item of rawAvoid) {
		if (typeof item !== "string") continue;
		const text = item.replace(/\s+/g, " ").trim();
		if (text === "" || avoid.includes(text)) continue;
		avoid.push([...text].slice(0, MAX_AVOID_CHARS).join(""));
		if (avoid.length >= MAX_AVOID) break;
	}
	return { workspace, hints, language, count, avoid };
}

/** 拼给模型的那段用户消息：目录名 + 线索清单 + 要几条 */
export function buildNewChatSuggestPrompt(input: NewChatSuggestInput): string {
	const name = input.workspace.split(/[/\\]/).filter(Boolean).pop() ?? "";
	const lines: string[] = [];
	lines.push(input.language === "en" ? "Context for the suggestions:" : "下面是这个新会话的上下文：");
	if (name !== "") lines.push(input.language === "en" ? `- workspace: ${name}` : `- 工作区：${name}`);
	for (const hint of input.hints) lines.push(`- ${hint}`);
	if (input.avoid.length > 0) {
		// 留给模型一个「这些已经有了」的负向约束：换了措辞也算重复
		lines.push("");
		lines.push(input.language === "en" ? "Already offered (never repeat these, reworded or not):" : "已经给过用户的（一条都不要重复，换个说法也算重复）：");
		for (const avoid of input.avoid) lines.push(`- ${avoid}`);
	}
	lines.push("");
	lines.push(
		input.language === "en"
			? `Write exactly ${input.count} suggestion lines in English.`
			: `用中文写 ${input.count} 条建议，只输出标记。`,
	);
	return lines.join("\n");
}

/**
 * 把模型的回包解析成建议项。
 *
 * 直接复用 action 标记那套解析（含 `label=` / `prompt=` 的拆法）：
 * 模型偶尔会把标记写成 `[[suggest:…]]` 或不带 prompt，这里按同一套规则归一，
 * 去掉空项、重复项，并截到要的条数。没解析出任何一条 → 调用方按失败处理。
 */
export function parseNewChatSuggestions(text: string, count: number): NewChatSuggestion[] {
	let index = 0;
	const { actions } = reduceActionMarkers(text, [], () => `ncs-${index++}`);
	const out: NewChatSuggestion[] = [];
	const seen = new Set<string>();
	for (const action of actions) {
		const label = action.label.trim();
		const prompt = (action.prompt || action.label).trim();
		if (label === "" || prompt === "") continue;
		if (seen.has(label)) continue;
		seen.add(label);
		out.push({ label, prompt });
		if (out.length >= count) break;
	}
	return out;
}

export function createNewChatSuggestions(deps: {
	completeText: (input: CompleteTextInput) => Promise<TextCompletion>;
	/** 超时毫秒（默认 12s）：这条是「页面打开就发」的，慢过这个数不如退回写死那排 */
	timeoutMs?: number;
}): (input: Partial<Record<keyof NewChatSuggestInput, unknown>>) => Promise<NewChatSuggestResult> {
	const timeoutMs = deps.timeoutMs ?? 12_000;

	return async (raw) => {
		const input = normalizeNewChatSuggestInput(raw);
		// 一条线索都没有时别浪费一次模型调用：界面那边同样会退回写死的胶囊
		if (input.hints.length === 0 && input.workspace === "") {
			return { ok: false, error: { code: "newchat.no_context", message: "没有上下文，给不出建议" } };
		}

		const timeout = new Promise<TextCompletion>((resolve) => {
			const timer = setTimeout(
				() =>
					resolve({
						ok: false,
						code: "oneshot.timeout",
						message: `AI 推荐 ${Math.round(timeoutMs / 1000)} 秒没想出来`,
					}),
				timeoutMs,
			);
			if (typeof timer.unref === "function") timer.unref();
		});

		let result: TextCompletion;
		try {
			result = await Promise.race([
				deps.completeText({ prompt: buildNewChatSuggestPrompt(input), system: NEWCHAT_SUGGEST_SYSTEM }),
				timeout,
			]);
		} catch (cause) {
			return {
				ok: false,
				error: { code: "newchat.failed", message: cause instanceof Error ? cause.message : String(cause) },
			};
		}
		if (!result.ok) return { ok: false, error: { code: result.code, message: result.message } };

		const items = parseNewChatSuggestions(result.text, input.count);
		if (items.length === 0) {
			return { ok: false, error: { code: "newchat.empty", message: "模型没给出可用的建议" } };
		}
		return { ok: true, items };
	};
}
