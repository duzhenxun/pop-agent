/**
 * Bot 表单「✨ AI 生成」编排层（填一个名字或一句话，自动补全简介、SOUL、系统指令与快捷开场白）：
 *   - 复用现有 one-shot 补全通道（`ask` 注入，不污染任何对话历史）；
 *   - 若用户已填写部分草稿，优先在其基础上润色补全而不丢失原意；
 *   - 严格 JSON 解析 + 容错清洗（去围栏、裁剪字段长度、校验英文 slug）。
 */

export type BotProfileGenInput = {
	idea: string;
	label: string;
	description: string;
	soul: string;
	systemPrompt: string;
	lang: "zh" | "en";
};

export type GeneratedBotProfile = {
	label: string;
	id?: string;
	description: string;
	soul: string;
	systemPrompt: string;
	starterPrompts: string[];
};

export type GenerateBotProfileResult =
	| { ok: true; profile: GeneratedBotProfile }
	| { ok: false; error: { code: string; message: string } };

const ROLE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const BOT_PROFILE_GEN_SYSTEM = [
	"你是专业的 AI Bot 人设与提示词架构师。根据用户给出的 Bot 名称、想法或现有草稿，设计一份可以直接落地的常驻 Bot 完整配置。",
	"必须只输出一个严格合法的 JSON 对象（不要任何前言、解释或 Markdown 围栏），字段如下：",
	"{",
	'  "label": "简洁易读的 Bot 名称（2–10字；若用户已给名称尽量保留）",',
	'  "id": "简短英文 kebab-case 标识（仅用小写字母、数字和短横线，如 code-reviewer / daily-assistant）",',
	'  "description": "一句话说明它的专长与适用场景（不超过 45 字）",',
	'  "soul": "3–5 条独立人格、表达姿态与工作原则（用换行分隔；克制务实、不堆套话）",',
	'  "systemPrompt": "结构化、可执行的系统指令（含角色定位、工作流程、输出格式与约束边界；精炼实用，200–500字）",',
	'  "starterPrompts": ["用户高频快捷提问1", "用户高频快捷提问2", "用户高频快捷提问3"]',
	"}",
	"",
	"规则：",
	"- 语言与用户输入保持一致（中文输入全部写中文，仅 id 为英文 slug）；",
	"- 如果用户已填写部分草稿，保留其中有效意图并补全润色，不要无故推翻；",
	"- starterPrompts 给出 3 条具体、可直接发送给该 Bot 干活的短句（每条 10–36 字）。",
].join("\n");

function clamp(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	return [...trimmed].length <= max ? trimmed : [...trimmed].slice(0, max).join("");
}

export function normalizeBotProfileGenInput(
	raw: Partial<Record<keyof BotProfileGenInput, unknown>>,
): BotProfileGenInput {
	return {
		idea: clamp(raw.idea, 600),
		label: clamp(raw.label, 80),
		description: clamp(raw.description, 300),
		soul: clamp(raw.soul, 2000),
		systemPrompt: clamp(raw.systemPrompt, 4000),
		lang: raw.lang === "en" ? "en" : "zh",
	};
}

export function buildBotProfileGenRequest(input: BotProfileGenInput): string {
	const lines = [
		input.lang === "en"
			? "Generate a complete resident Bot profile as strict JSON based on the input below:"
			: "请根据以下信息，生成完整的常驻 Bot 配置（严格 JSON）：",
		"",
	];
	if (input.idea) lines.push(`用户一句话想法：${input.idea}`);
	if (input.label) lines.push(`当前名称：${input.label}`);
	if (input.description) lines.push(`当前简介：${input.description}`);
	if (input.soul) lines.push(`当前 SOUL 草稿：\n${input.soul}`);
	if (input.systemPrompt) lines.push(`当前系统指令草稿：\n${input.systemPrompt}`);
	return lines.join("\n");
}

export function parseGeneratedBotProfile(raw: string): GeneratedBotProfile | null {
	let text = raw.trim();
	const fenced = text.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
	if (fenced) text = (fenced[1] ?? "").trim();
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
		const label = clamp(parsed.label, 60);
		const description = clamp(parsed.description, 200);
		const soul = clamp(parsed.soul, 2500);
		const systemPrompt = clamp(parsed.systemPrompt, 6000);
		if (!systemPrompt) return null;

		const rawId = typeof parsed.id === "string" ? parsed.id.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 48) : "";
		const id = rawId && ROLE_ID_RE.test(rawId) ? rawId : undefined;

		const starterPrompts = Array.isArray(parsed.starterPrompts)
			? [
					...new Set(
						parsed.starterPrompts
							.filter((item): item is string => typeof item === "string")
							.map((item) => item.replace(/\s+/g, " ").trim().slice(0, 120))
							.filter(Boolean),
					),
				].slice(0, 4)
			: [];

		return {
			label,
			...(id ? { id } : {}),
			description,
			soul,
			systemPrompt,
			starterPrompts,
		};
	} catch {
		return null;
	}
}

export function createBotProfileGenerator(deps: {
	ask: (prompt: string, systemPrompt: string, conversationId: string | null) => Promise<string | null>;
}): (
	raw: Partial<Record<keyof BotProfileGenInput, unknown>>,
	conversationId?: string | null,
) => Promise<GenerateBotProfileResult> {
	return async (raw, conversationId = null) => {
		const input = normalizeBotProfileGenInput(raw);
		if (!input.idea && !input.label && !input.description && !input.systemPrompt) {
			return {
				ok: false,
				error: { code: "bot.empty", message: "请先填一个 Bot 名称或一句话描述，AI 才知道要生成什么" },
			};
		}

		let answer: string | null = null;
		try {
			answer = await deps.ask(buildBotProfileGenRequest(input), BOT_PROFILE_GEN_SYSTEM, conversationId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { ok: false, error: { code: "bot.gen_failed", message: `AI 生成失败：${message}` } };
		}

		if (answer === null) {
			return {
				ok: false,
				error: { code: "bot.no_model", message: "AI 生成需要一个可用模型，请先在「模型」里配好" },
			};
		}

		const profile = parseGeneratedBotProfile(answer);
		if (!profile) {
			return {
				ok: false,
				error: { code: "bot.parse_failed", message: "模型返回格式异常，未能解析出完整配置，请重试一次" },
			};
		}
		return { ok: true, profile };
	};
}
