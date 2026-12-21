/**
 * 客户端设置（ADR-0020 §P1）：`<dataDir>/settings.json`。
 *
 * 与 ADR-0005 的索引同一套纪律：**原子写、坏文件不致命、可重建**（重建 = 回默认值）。
 * 归一化放在纯函数里（`normalizeQuickPhrases`），因为「用户能贴进来什么」永远想不到 ——
 * 单条超长、重复、空白、几百条，都必须在上盘前收敛。
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type {
	AppearanceView,
	BotGroupDispatchMode,
	BotGroupSpec,
	BotPrefs,
	BotWorkspaceMode,
	ClientPrefsView,
	ProjectPrefs,
	PromptTemplate,
	QuickPhrase,
	SessionPrefs,
} from "../protocol.js";
import type { WorktreeAutoMode, WorktreePrefs } from "../protocol-settings.js";
import { canonicalCwd } from "../util/canonical-cwd.js";

const SETTINGS_FILE = "settings.json";
const SETTINGS_VERSION = 1;

/** 与 ADR-0020 对齐的上限 */
const MAX_QUICK_PHRASES = 30;
const MAX_QUICK_PHRASE_CHARS = 200;

/**
 * 默认快捷指令：**只有两条**（用户 2026-11-23：「只要 继续、总结一下 默认只有这 2 个就可以」）。
 *
 * 两条都是**双语**存着的（`text` 中文原文 + `textEn` 英文副本）：英文界面下显示 / 发送英文那条，
 * 中文界面用原文。用户自己加/改的短语没有英文副本，两种语言都原样显示 ——
 * 短语是「用户自己的话」，不该被系统偷着翻（文案规则的权威说明见 `QuickPhrase`）。
 */
export const DEFAULT_QUICK_PHRASES: readonly QuickPhrase[] = [
	{ text: "继续", textEn: "Continue" },
	{ text: "总结一下", textEn: "Summarize" },
];

/** 内置短语的「中文原文 → 英文副本」：用来给老 settings.json 里那串纯中文补上第二份 */
const BUILTIN_PHRASE_EN = new Map(DEFAULT_QUICK_PHRASES.map((phrase) => [phrase.text, phrase.textEn ?? ""]));

/**
 * 「想想」参数上下限。
 * 条数上限跟 `MAX_ACTIONS`（5）对齐：再多也只会被截掉，界面就别给出会落空的选择。
 * 超时给到 3 分钟：默认 10 秒，慢模型 + 长上下文时可按需调大。
 */
const MIN_THINK_COUNT = 1;
const MAX_THINK_COUNT = 5;
const DEFAULT_THINK_COUNT = 5;
const MIN_THINK_TIMEOUT_SEC = 5;
const MAX_THINK_TIMEOUT_SEC = 180;
const DEFAULT_THINK_TIMEOUT_SEC = 10;

/**
 * 外观字号的合法区间：与 `web/src/font-scale.ts` 保持一致（聊天正文 2–50px、侧栏 2–30px，且**只收双数**）。
 * 界面滑杆步长是 2，这里归一化也走双数 —— 否则手改过的 settings.json 会让滑杆停在两个格之间。
 */
const MIN_FONT_PX = 2;
const MAX_FONT_PX = 30;
const MAX_CHAT_FONT_PX = 50;
/** 三处字号的默认值 = 各自的「标准」档（见 `font-scale.ts`） */
export const DEFAULT_APPEARANCE: AppearanceView = { chatPx: 14, projectPx: 14, sessionPx: 14 };

const MAX_TEMPLATES = 40;
const MAX_TEMPLATE_NAME_CHARS = 24;
const MAX_TEMPLATE_DESC_CHARS = 60;
const MAX_TEMPLATE_TEXT_CHARS = 2000;

/**
 * 默认模板库（P5）：都是「开箱即用、点一下就填进输入框」的工作流提示词。
 * 图标用 emoji，避免为一个图标位引入图标库（依赖预算）。
 */
/**
 * 内置模板的英文副本（第二份）：`id` → 三个字段的英文。
 *
 * 单独一张表、而不是塞回 `DEFAULT_TEMPLATES`：中文原文是**身份**（判定「用户有没有改过」用的），
 * 英文只是显示用的另一份；放两处、用 `id` 对齐，规则一眼能看清（见 `normalizeTemplates`）。
 */
const BUILTIN_TEMPLATE_EN: Record<string, { name: string; description: string; text: string }> = {
	"t-flow": {
		name: "Process canvas",
		description: "Lay the whole flow onto the canvas",
		text: "Lay the whole flow onto the canvas first: list each step in the order it actually runs, one concrete action per node, and mark the branches, the loops back for rework and the calls that need a human. Then start working. Mark a node done when you finish it and blocked when you are stuck.",
	},
	"t-review": {
		name: "Code review",
		description: "Review the diff against the spec and conventions",
		text: "Review the current changes: compare them against the spec and the repo's existing conventions, point out behaviour differences, missed edge cases, and code that can be deleted. Order the findings by severity.",
	},
	"t-map": {
		name: "Task map",
		description: "Turn a big project into a decision map",
		text: "Turn this big task into a decision map: first list the choice points that have to be decided now and what each one costs, then give the shortest path to something shippable.",
	},
	"t-proto": {
		name: "Quick prototype",
		description: "Validate a design assumption with throwaway code",
		text: "Validate this design assumption with a throwaway prototype: give the smallest runnable code, the metrics to watch, and a verdict (continue / change the approach).",
	},
	"t-research": {
		name: "Cited research",
		description: "Read primary sources, answer with citations",
		text: "Research this question: read primary sources only (official docs / source code / specs), give conclusions with links, and clearly flag anything you are unsure about.",
	},
	"t-arch": {
		name: "Architecture check-up",
		description: "Find the modules worth refactoring",
		text: "Do an architecture check-up of this project: find modules that are too tightly coupled or carry too many responsibilities, and rank the refactoring suggestions by payoff vs risk.",
	},
	"t-debug": {
		name: "Systematic debugging",
		description: "Start from a failure you can reproduce",
		text: "Debug this systematically: first give me one command that reproduces it reliably, then bisect. Do not guess at causes before you have a reproduction.",
	},
	"t-conflict": {
		name: "Resolve merge conflicts",
		description: "Work through merge/rebase hunk by hunk",
		text: "Resolve the merge conflicts: go hunk by hunk, read the intent on both sides, keep both meanings, run the tests afterwards, and explain every trade-off.",
	},
	"t-ask": {
		name: "Grill the requirement",
		description: "Interrogate the idea before coding",
		text: "Grill me before you start: turn the vague parts of this request into questions (at most 5), each with the default answer you would pick.",
	},
	"t-handoff": {
		name: "Handoff",
		description: "Turn a long session into a handoff doc",
		text: "Turn this session into a handoff document: done / not done / key constraints / the very next step — written for someone with no context at all.",
	},
	"t-plain": {
		name: "Plain words",
		description: "Re-explain that in everyday language",
		text: "Explain that again in plain words: replace the jargon with everyday analogies, at most 10 lines.",
	},
	"t-tdd": {
		name: "Test-driven",
		description: "The red-green-refactor rule",
		text: "Work test-driven: write one failing test and show me it failing, implement until it is green, then refactor. Every step needs command output.",
	},
};

export const DEFAULT_TEMPLATES: PromptTemplate[] = [
	{
		id: "t-flow",
		icon: "🧩",
		name: "流程画布",
		description: "把整个流程画到画布上",
		text: "先把这个流程画到画布上：按实际执行顺序列出每一步（一个节点一个能做完的动作），标出分支、要返工的回退点和需要人拍板的地方，然后再动手。每完成一步就把节点标成完成，卡住就标 blocked。",
		showInNewChat: false,
	},
	{
		id: "t-review",
		icon: "🧹",
		name: "代码审查",
		description: "对照规格与标准审查 diff",
		text: "审查当前改动：对照规格与仓库既有约定，指出行为差异、边界条件遗漏、以及可以删掉的代码。按严重程度排序。",
		showInNewChat: false,
	},
	{
		id: "t-map",
		icon: "🗺",
		name: "大任务地图",
		description: "把大工程画成决策地图",
		text: "把这个大任务拆成决策地图：先列出必须现在决定的选择点、各自代价，再给一条最短可交付路径。",
		showInNewChat: false,
	},
	{
		id: "t-proto",
		icon: "⚗️",
		name: "快速原型",
		description: "用一次性代码验证设计假设",
		text: "用一次性原型验证这个设计假设：给出最小可运行代码、要观察的指标，以及结论（继续 / 换方案）。",
	},
	{
		id: "t-research",
		icon: "📚",
		name: "有据调研",
		description: "读一手来源给出带引用的答案",
		text: "调研这个问题：只读一手来源（官方文档 / 源码 / 规范），给出带链接的结论，不确定的地方明确标注。",
	},
	{
		id: "t-arch",
		icon: "🏛",
		name: "架构体检",
		description: "找出值得重构的模块",
		text: "体检这个项目的架构：找出耦合过紧、职责过载的模块，按「收益 / 风险」排序给重构建议。",
	},
	{
		id: "t-debug",
		icon: "🐛",
		name: "系统化排错",
		description: "从可复现的失败开始诊断",
		text: "系统化排错：先给我一条能稳定复现的命令，再二分定位。不要在没有复现之前猜原因。",
		showInNewChat: false,
	},
	{
		id: "t-conflict",
		icon: "🔀",
		name: "解决合并冲突",
		description: "逐个 hunk 完成合并/变基",
		text: "解决合并冲突：逐个 hunk 看两侧意图，保留两边语义，冲突解决后跑一遍测试并说明每处取舍。",
		showInNewChat: false,
	},
	{
		id: "t-ask",
		icon: "🔍",
		name: "需求拷问",
		description: "动手前盘问对齐想法",
		text: "动手之前先拷问我：把需求里模糊的地方列成问题（最多 5 个），每个给出你倾向的默认答案。",
	},
	{
		id: "t-handoff",
		icon: "🤝",
		name: "交接",
		description: "把长会话写成交接文档",
		text: "把这次会话整理成交接文档：已完成 / 未完成 / 关键约束 / 下一步第一步，写给完全不了解背景的人。",
		showInNewChat: false,
	},
	{
		id: "t-plain",
		icon: "💬",
		name: "说人话",
		description: "用大白话重讲刚才的解释",
		text: "用大白话重讲一遍，把术语替换成日常类比，不超过 10 行。",
		showInNewChat: false,
	},
	{
		id: "t-tdd",
		icon: "🧪",
		name: "测试驱动",
		description: "红-绿-重构的规则",
		text: "用测试驱动：先写一个失败的测试并让它跑给我看，再实现到绿，最后重构。每一步都要有命令输出。",
		showInNewChat: false,
	},
];

/** 内置模板的 id 集合：只有这些 id 才可能带英文副本（用户自建的 `tpl-*` 不带） */
const BUILTIN_TEMPLATE_IDS: ReadonlySet<string> = new Set(DEFAULT_TEMPLATES.map((template) => template.id));

/** 按 id 取内置原文（归一化时要逐格比对「用户改过没有」） */
const BUILTIN_TEMPLATE_BY_ID = new Map(DEFAULT_TEMPLATES.map((template) => [template.id, template]));

type ClientSettings = {
	quickPhrases: QuickPhrase[];
	/**
	 * @deprecated 显隐已改为本机偏好（`pop-agent.composer.quick`，见 `web/src/ui-prefs.ts`）：
	 * 手机和桌面要能各设各的，一个服务端开关做不到。这里只为老客户端兼容留着，
	 * 并作为老用户的一次性回落值（`web/src/use-quick-seed.ts`）。别再拿它做显示判断。
	 */
	quickPhrasesEnabled: boolean;
	templates: PromptTemplate[];
	/** 项目偏好（ADR-0028）：显式顺序 / 置顶 / 别名 */
	projectPrefs: ProjectPrefs;
	/** 会话级偏好：置顶 / 重命名 / 归档 */
	sessionPrefs: SessionPrefs;
	/** 左侧 Bots 偏好与归属映射（跨主引擎持久化） */
	botPrefs?: BotPrefs;
	/** 每个项目的默认模型（workspace → `provider/model`）：新会话按它起步 */
	defaultModels: Record<string, string>;
	/** 允许在前台与手机端显示的 Agent 引擎白名单（空数组 = 全部显示；保留用户顺序） */
	enabledEngines: string[];
	/** 引擎显示顺序（可选，引擎名数组；空/缺省时回退 enabledEngines / 注册表顺序） */
	engineOrder?: string[];
	/** 「想想」一次生成几条建议 */
	thinkCount: number;
	/** 「想想」隐藏回合的最大等待（秒） */
	thinkTimeoutSec: number;
	/** 外观字号（ADR-0050）：`null` = 还没人显式设过（走 `set_settings` + 快照回推） */
	appearance: AppearanceView | null;
	/** 由 AI / API 下发的本机偏好覆盖包（主题 / 语言 / 布局 / 快捷键等） */
	clientPrefs?: ClientPrefsView | null;
	/** 浏览器当前界面语言（轻量同步给服务端提示词与子代理角色命名，不改动 clientPrefs.rev） */
	uiLanguage?: "zh" | "en";
	/** 全局 Git Worktree 偏好（跨引擎持久化） */
	worktreePrefs: WorktreePrefs;
};

const VALID_WORKTREE_AUTO_MODES = new Set<WorktreeAutoMode>(["smart", "always", "off"]);

export const DEFAULT_WORKTREE_PREFS: WorktreePrefs = {
	autoMode: "smart",
	subagentAutoIsolate: true,
	autoGc: true,
	deleteMergedBranch: true,
};

/** 纯函数：归一化全局 Git Worktree 偏好（非法 autoMode 回落 "smart"，布尔字段缺省回落 true） */
export function normalizeWorktreePrefs(raw: unknown): WorktreePrefs {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ...DEFAULT_WORKTREE_PREFS };
	}
	const record = raw as Record<string, unknown>;
	const autoMode: WorktreeAutoMode =
		typeof record.autoMode === "string" && VALID_WORKTREE_AUTO_MODES.has(record.autoMode as WorktreeAutoMode)
			? (record.autoMode as WorktreeAutoMode)
			: DEFAULT_WORKTREE_PREFS.autoMode;
	return {
		autoMode,
		subagentAutoIsolate:
			typeof record.subagentAutoIsolate === "boolean"
				? record.subagentAutoIsolate
				: DEFAULT_WORKTREE_PREFS.subagentAutoIsolate,
		autoGc: typeof record.autoGc === "boolean" ? record.autoGc : DEFAULT_WORKTREE_PREFS.autoGc,
		deleteMergedBranch:
			typeof record.deleteMergedBranch === "boolean"
				? record.deleteMergedBranch
				: DEFAULT_WORKTREE_PREFS.deleteMergedBranch,
	};
}

/** 统一解析当前界面语言口径：优先显式同步的 uiLanguage，再回落到 clientPrefs.language，默认中文 */
export function resolveUiLanguage(
	settings: Pick<ClientSettings, "uiLanguage" | "clientPrefs"> | null | undefined,
): "zh" | "en" {
	return settings?.uiLanguage ?? settings?.clientPrefs?.language ?? "zh";
}

const MAX_DEFAULT_MODELS = 200;
const MAX_ENABLED_ENGINES = 50;

/** 默认安装后的「可用 Agent」白名单：Pi / Codex / DeepSeek（其余按需在设置里勾选开启） */
export const DEFAULT_ENABLED_ENGINES: readonly string[] = ["pi", "codex", "dsh"];

/** 纯函数：归一化引擎名列表——去空白、去重、限制上限，并严格保留用户排好的顺序 */
function normalizeEngineNameList(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of input) {
		if (typeof item !== "string") continue;
		const name = item.trim();
		if (name === "" || seen.has(name)) continue;
		seen.add(name);
		out.push(name);
		if (out.length >= MAX_ENABLED_ENGINES) break;
	}
	return out;
}

/** 纯函数：归一化「可用 Agent 白名单」——只留非空去重引擎名、严格保留顺序；空数组代表全部显示 */
export function normalizeEnabledEngines(input: unknown): string[] {
	return normalizeEngineNameList(input);
}

/** 纯函数：归一化「引擎显示顺序」——只留非空去重引擎名、严格保留顺序 */
export function normalizeEngineOrder(input: unknown): string[] {
	return normalizeEngineNameList(input);
}

/** 纯函数：归一化「项目默认模型」——只收绝对路径键与非空模型 id，超出上限就截断 */
function normalizeDefaultModels(input: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (typeof input !== "object" || input === null) return out;
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		if (!isAbsolute(key)) continue;
		if (typeof value !== "string") continue;
		const modelId = value.trim();
		// 必须是 `provider/model`：只写一半的话服务端没法切
		if (modelId === "" || !modelId.includes("/")) continue;
		out[canonicalCwd(key)] = modelId;
		if (Object.keys(out).length >= MAX_DEFAULT_MODELS) break;
	}
	return out;
}

const MAX_PROJECT_PREFS = 500;
const MAX_ALIAS_CHARS = 40;

/** 纯函数：归一化项目偏好 —— 只保留绝对路径、去重、上限、别名裁剪 */
function normalizeProjectPrefs(input: unknown): ProjectPrefs {
	const empty: ProjectPrefs = { order: [], pinned: [], aliases: {}, hidden: [] };
	if (typeof input !== "object" || input === null) return empty;
	const record = input as Record<string, unknown>;
	const paths = (value: unknown): string[] => {
		if (!Array.isArray(value)) return [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string") continue;
			const rawPath = item.trim();
			if (!isAbsolute(rawPath)) continue;
			const path = canonicalCwd(rawPath);
			if (seen.has(path)) continue;
			seen.add(path);
			out.push(path);
			if (out.length >= MAX_PROJECT_PREFS) break;
		}
		return out;
	};
	const aliases: Record<string, string> = {};
	if (typeof record.aliases === "object" && record.aliases !== null) {
		for (const [key, value] of Object.entries(record.aliases as Record<string, unknown>)) {
			if (!isAbsolute(key) || typeof value !== "string") continue;
			const name = value.trim().slice(0, MAX_ALIAS_CHARS);
			if (name !== "") aliases[canonicalCwd(key)] = name;
		}
	}
	const disabledSubagents: Record<string, string[]> = {};
	if (typeof record.disabledSubagents === "object" && record.disabledSubagents !== null) {
		for (const [key, value] of Object.entries(record.disabledSubagents as Record<string, unknown>)) {
			if (!isAbsolute(key) || !Array.isArray(value)) continue;
			const ids = [...new Set(value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()))].slice(0, 50);
			if (ids.length > 0) disabledSubagents[canonicalCwd(key)] = ids;
		}
	}
	return {
		order: paths(record.order),
		pinned: paths(record.pinned),
		aliases,
		hidden: paths(record.hidden),
		...(Object.keys(disabledSubagents).length > 0 ? { disabledSubagents } : {}),
	};
}

/** 纯函数：会话偏好的归一化（只保留非空字符串，上限 2000 条；改名不在这里） */
function normalizeSessionPrefs(input: unknown): SessionPrefs {
	const empty: SessionPrefs = { pinned: [], archived: [], order: [] };
	if (typeof input !== "object" || input === null) return empty;
	const record = input as Record<string, unknown>;
	const ids = (value: unknown): string[] =>
		Array.isArray(value)
			? [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== ""))].slice(
					0,
					2000,
				)
			: [];
	const commander = ids(record.commander);
	// 旧 settings.json 里可能的 titles 直接忽略（改名的事实源是 pi 的会话文件）
	return {
		pinned: ids(record.pinned),
		archived: ids(record.archived),
		order: ids(record.order),
		...(commander.length > 0 ? { commander } : {}),
	};
}

export function emptyBotPrefs(): BotPrefs {
	return { order: [], pinned: [], primarySessionByBot: {}, sessionBotMap: {} };
}

/** 纯函数：左侧 Bots 偏好与归属映射归一化（含 V2 群聊字段透传与边界裁剪） */
export function normalizeBotPrefs(input: unknown): BotPrefs {
	const empty = emptyBotPrefs();
	if (typeof input !== "object" || input === null) return empty;
	const record = input as Record<string, unknown>;
	const idList = (value: unknown, max = 500): string[] =>
		Array.isArray(value)
			? [
					...new Set(
						value
							.filter((item): item is string => typeof item === "string" && item.trim() !== "")
							.map((item) => item.trim()),
					),
				].slice(0, max)
			: [];
	const strMap = (value: unknown, max = 4000): Record<string, string> => {
		const out: Record<string, string> = {};
		if (typeof value !== "object" || value === null) return out;
		let count = 0;
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const key = k.trim();
			const val = typeof v === "string" ? v.trim() : "";
			if (!key || !val) continue;
			out[key] = val;
			if (++count >= max) break;
		}
		return out;
	};
	const groups: BotGroupSpec[] = [];
	if (Array.isArray(record.groups)) {
		const seen = new Set<string>();
		for (const item of record.groups) {
			if (typeof item !== "object" || item === null) continue;
			const g = item as Record<string, unknown>;
			const id = typeof g.id === "string" ? g.id.trim() : "";
			const name = typeof g.name === "string" ? g.name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
			if (!id || !name || seen.has(id)) continue;
			seen.add(id);
			const dispatchMode: BotGroupDispatchMode =
				g.dispatchMode === "mention" ||
				g.dispatchMode === "router" ||
				g.dispatchMode === "all" ||
				g.dispatchMode === "relay"
					? g.dispatchMode
					: "router";
			const workspaceMode: BotWorkspaceMode | undefined =
				g.workspaceMode === "follow_active" ||
				g.workspaceMode === "fixed" ||
				g.workspaceMode === "worktree" ||
				g.workspaceMode === "none"
					? g.workspaceMode
					: undefined;
			const workspace =
				typeof g.workspace === "string" && isAbsolute(g.workspace) ? canonicalCwd(g.workspace) : undefined;
			const maxHops =
				typeof g.maxHops === "number" && Number.isFinite(g.maxHops)
					? Math.min(8, Math.max(0, Math.round(g.maxHops)))
					: undefined;
			const relayMode =
				g.relayMode === "auto" || g.relayMode === "step" ? g.relayMode : undefined;
			groups.push({
				id,
				name,
				...(typeof g.description === "string" && g.description.trim() !== ""
					? { description: g.description.trim().slice(0, 200) }
					: {}),
				memberBotIds: idList(g.memberBotIds, 32),
				dispatchMode,
				...(relayMode ? { relayMode } : {}),
				...(maxHops !== undefined ? { maxHops } : {}),
				...(workspaceMode ? { workspaceMode } : {}),
				...((workspaceMode === "fixed" || workspaceMode === "worktree") && workspace ? { workspace } : {}),
			});
			if (groups.length >= 100) break;
		}
	}
	const sessionEngineMap = strMap(record.sessionEngineMap, 4000);
	const primarySessionByGroup = strMap(record.primarySessionByGroup, 200);
	const sessionGroupMap = strMap(record.sessionGroupMap, 4000);
	return {
		order: idList(record.order),
		pinned: idList(record.pinned),
		primarySessionByBot: strMap(record.primarySessionByBot, 500),
		sessionBotMap: strMap(record.sessionBotMap, 4000),
		...(Object.keys(sessionEngineMap).length > 0 ? { sessionEngineMap } : {}),
		...(groups.length > 0 ? { groups } : {}),
		...(Object.keys(primarySessionByGroup).length > 0 ? { primarySessionByGroup } : {}),
		...(Object.keys(sessionGroupMap).length > 0 ? { sessionGroupMap } : {}),
	};
}

/**
 * 纯函数：单处字号的归一化 —— 只收有限数字，夹到 [2, maxPx] 并取**双数**（与界面滑杆同刻度）。
 * 坏值（字符串、NaN、越界）回落到 fallback，不抛错：这是用户能手改的 settings.json。
 */
export function normalizeFontPx(value: unknown, fallback: number, maxPx = MAX_FONT_PX): number {
	const raw = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
	if (!Number.isFinite(raw)) return fallback;
	const even = Math.round(raw / 2) * 2;
	return Math.min(maxPx, Math.max(MIN_FONT_PX, even));
}

/** 纯函数：外观部分合并（没传的那一处原样保留） */
export function normalizeAppearance(input: unknown, current: AppearanceView = DEFAULT_APPEARANCE): AppearanceView {
	if (typeof input !== "object" || input === null) return { ...current };
	const record = input as Record<string, unknown>;
	const pick = (key: keyof AppearanceView, maxPx: number): number =>
		key in record ? normalizeFontPx(record[key], current[key], maxPx) : current[key];
	return {
		chatPx: pick("chatPx", MAX_CHAT_FONT_PX),
		projectPx: pick("projectPx", MAX_FONT_PX),
		sessionPx: pick("sessionPx", MAX_FONT_PX),
	};
}

const VALID_THEME_IDS = new Set([
	"light",
	"light-warm",
	"light-cool",
	"dark",
	"dark-night",
	"dark-warm",
	"dark-vscode",
]);
const VALID_APPBAR_KEYS = new Set([
	"models",
	"cron",
	"skills",
	"prompts",
	"push",
	"voice",
	"plugins",
	"mcp",
	"agents",
	"uploads",
	"shares",
	"remote",
	"bug",
	"settings",
]);
const VALID_COMPOSER_KEYS = new Set(["model", "thinking", "templates", "think", "quick"]);
const VALID_STATUSBAR_KEYS = new Set([
	"settings",
	"engine",
	"approval",
	"history",
	"prompt",
	"queued",
	"running",
	"context",
	"terminal",
	"top",
]);
const VALID_SHORTCUT_IDS = new Set([
	"newChat",
	"newProject",
	"tempChat",
	"settings",
	"toggleRight",
	"projects",
	"toggleLeft",
	"files",
	"canvas",
	"terminal",
	"contentSearch",
	"commandPalette",
	"toggleMic",
	"pauseSpeech",
	"stopSpeech",
	"cheatSheet",
	"sendMessage",
	"queueMessage",
	"steerMessage",
	"stopTurn",
]);

function normalizeBoolMap(
	input: unknown,
	allowed: ReadonlySet<string>,
	base?: Record<string, boolean>,
): Record<string, boolean> | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return base ? { ...base } : undefined;
	const out: Record<string, boolean> = base ? { ...base } : {};
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (!allowed.has(k) || typeof v !== "boolean") continue;
		out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeShortcutsOverride(
	input: unknown,
	base?: Record<string, string | null>,
): Record<string, string | null> | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return base ? { ...base } : undefined;
	const out: Record<string, string | null> = base ? { ...base } : {};
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (!VALID_SHORTCUT_IDS.has(k)) continue;
		if (v === null || v === "") out[k] = null;
		else if (typeof v === "string") {
			const trimmed = v.trim().slice(0, 40);
			if (trimmed !== "") out[k] = trimmed;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** 纯函数：归一化并合并本机界面偏好覆盖包（保留既有字段，非法字段自动忽略） */
export function normalizeClientPrefs(input: unknown, current: ClientPrefsView | null = null): ClientPrefsView {
	const base: ClientPrefsView = current ? cloneClientPrefs(current) : { rev: 0 };
	if (typeof input !== "object" || input === null || Array.isArray(input)) return base;
	const r = input as Record<string, unknown>;
	const next: ClientPrefsView = { ...base };
	if (typeof r.rev === "number" && Number.isFinite(r.rev) && r.rev >= 0) {
		next.rev = Math.floor(r.rev);
	}
	if (Array.isArray(r.touchedKeys)) {
		const keys = r.touchedKeys.filter((k): k is string => typeof k === "string" && k.trim() !== "");
		next.touchedKeys = keys;
	}
	if (typeof r.theme === "string" && VALID_THEME_IDS.has(r.theme.trim())) {
		next.theme = r.theme.trim();
	}
	if (r.language === "zh" || r.language === "en") {
		next.language = r.language;
	}
	if ("chatWidthPx" in r && r.chatWidthPx !== undefined) {
		const raw = typeof r.chatWidthPx === "number" ? r.chatWidthPx : Number(r.chatWidthPx);
		if (Number.isFinite(raw)) {
			if (raw <= 0) next.chatWidthPx = 0;
			else {
				const steps = Math.round((Math.min(2400, Math.max(360, raw)) - 360) / 20);
				next.chatWidthPx = 360 + Math.max(0, steps) * 20;
			}
		}
	}
	if ("terminalFontPx" in r && r.terminalFontPx !== undefined) {
		const v = normalizeInt(r.terminalFontPx, 8, 24, Number.NaN);
		if (Number.isFinite(v)) next.terminalFontPx = v;
	}
	if ("chatImageMaxWidth" in r && r.chatImageMaxWidth !== undefined) {
		const raw = typeof r.chatImageMaxWidth === "number" ? r.chatImageMaxWidth : Number(r.chatImageMaxWidth);
		if (Number.isFinite(raw)) {
			next.chatImageMaxWidth = raw <= 0 ? 0 : Math.min(1200, Math.max(160, Math.round(raw)));
		}
	}
	if ("sessionsPerProject" in r && r.sessionsPerProject !== undefined) {
		const v = normalizeInt(r.sessionsPerProject, 1, 50, Number.NaN);
		if (Number.isFinite(v)) next.sessionsPerProject = v;
	}
	if (typeof r.composerEnterSend === "boolean") next.composerEnterSend = r.composerEnterSend;
	if (typeof r.thinkingOpen === "boolean") next.thinkingOpen = r.thinkingOpen;
	if (typeof r.toolOpen === "boolean") next.toolOpen = r.toolOpen;
	if (typeof r.processAutoCollapse === "boolean") next.processAutoCollapse = r.processAutoCollapse;
	if (typeof r.processAutoFoldRunning === "boolean") next.processAutoFoldRunning = r.processAutoFoldRunning;
	if (typeof r.selectionToolbar === "boolean") next.selectionToolbar = r.selectionToolbar;
	if (typeof r.appbarTempChat === "boolean") next.appbarTempChat = r.appbarTempChat;
	if ("appbarItems" in r) {
		const merged = normalizeBoolMap(r.appbarItems, VALID_APPBAR_KEYS, base.appbarItems);
		if (merged) next.appbarItems = merged;
	}
	if ("appbarParts" in r && typeof r.appbarParts === "object" && r.appbarParts !== null) {
		const src = r.appbarParts as Record<string, unknown>;
		const merged: Partial<Record<"label" | "icon", boolean>> = { ...base.appbarParts };
		if (typeof src.label === "boolean") merged.label = src.label;
		if (typeof src.icon === "boolean") merged.icon = src.icon;
		if (Object.keys(merged).length > 0) next.appbarParts = merged;
	}
	if ("composerItems" in r) {
		const merged = normalizeBoolMap(r.composerItems, VALID_COMPOSER_KEYS, base.composerItems);
		if (merged) next.composerItems = merged;
	}
	if ("statusbarItems" in r) {
		const merged = normalizeBoolMap(r.statusbarItems, VALID_STATUSBAR_KEYS, base.statusbarItems);
		if (merged) next.statusbarItems = merged;
	}
	if (Array.isArray(r.statusbarOrder)) {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of r.statusbarOrder) {
			if (typeof item === "string" && VALID_STATUSBAR_KEYS.has(item) && !seen.has(item)) {
				seen.add(item);
				out.push(item);
			}
		}
		if (out.length > 0) next.statusbarOrder = out;
	}
	if (typeof r.brandShown === "boolean") next.brandShown = r.brandShown;
	if (typeof r.brandLogoShown === "boolean") next.brandLogoShown = r.brandLogoShown;
	if (r.brandMode === "brand" || r.brandMode === "engine") next.brandMode = r.brandMode;
	if (typeof r.brandName === "string") {
		next.brandName = r.brandName.replace(/\s+/g, " ").trim().slice(0, 24).trim();
	}
	if (r.splitChatSide === "left" || r.splitChatSide === "right") next.splitChatSide = r.splitChatSide;
	if ("shortcuts" in r) {
		const merged = normalizeShortcutsOverride(r.shortcuts, base.shortcuts);
		if (merged) next.shortcuts = merged;
	}
	return next;
}

export function cloneClientPrefs(view: ClientPrefsView): ClientPrefsView {
	return {
		...view,
		...(view.touchedKeys ? { touchedKeys: [...view.touchedKeys] } : {}),
		...(view.appbarItems ? { appbarItems: { ...view.appbarItems } } : {}),
		...(view.appbarParts ? { appbarParts: { ...view.appbarParts } } : {}),
		...(view.composerItems ? { composerItems: { ...view.composerItems } } : {}),
		...(view.statusbarItems ? { statusbarItems: { ...view.statusbarItems } } : {}),
		...(view.statusbarOrder ? { statusbarOrder: [...view.statusbarOrder] } : {}),
		...(view.shortcuts ? { shortcuts: { ...view.shortcuts } } : {}),
	};
}

export function defaultSettings(): ClientSettings {
	return {
		quickPhrases: DEFAULT_QUICK_PHRASES.map((phrase) => ({ ...phrase })),
		quickPhrasesEnabled: true,
		templates: DEFAULT_TEMPLATES.map((template) => ({ ...template })),
		projectPrefs: { order: [], pinned: [], aliases: {}, hidden: [] },
		sessionPrefs: { pinned: [], archived: [], order: [] },
		botPrefs: emptyBotPrefs(),
		defaultModels: {},
		enabledEngines: [...DEFAULT_ENABLED_ENGINES],
		thinkCount: DEFAULT_THINK_COUNT,
		thinkTimeoutSec: DEFAULT_THINK_TIMEOUT_SEC,
		appearance: null,
		clientPrefs: null,
		worktreePrefs: { ...DEFAULT_WORKTREE_PREFS },
	};
}

/** 单条短语的清洗：折空白、去首尾、裁长度（两个语言版本同一套规则） */
function cleanPhraseText(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.replace(/\s+/g, " ").trim();
	return text.length > MAX_QUICK_PHRASE_CHARS ? text.slice(0, MAX_QUICK_PHRASE_CHARS) : text;
}

/**
 * 纯函数：规范化快捷短语列表 —— 去空白、限制单条长度、去重、限制条数。
 * 顺序保持用户给的原样（拖拽排序是后话，见 ADR-0020）。
 *
 * 两种输入都收：
 *   - **纯字符串**（老 settings.json，以及老客户端发上来的 `quickPhrases: string[]`）→ `{ text }`；
 *   - **`{ text, textEn }`**（新形状，见 `QuickPhrase`）。
 *
 * 英文副本的来源按「中文原文是不是还等于内置原文」判：
 *   - 还等于（用户没改过这条）→ 用**内置表里的英文**（跟着代码升级，不是抄旧值）；
 *   - 已经改过 / 用户自己写的 → 只认他自己带回来的 `textEn`，没有就不带
 *     —— 绝不把用户写的句子偷着翻成英文。
 */
export function normalizeQuickPhrases(input: unknown): QuickPhrase[] {
	if (!Array.isArray(input)) return [];
	const seen = new Set<string>();
	const out: QuickPhrase[] = [];
	for (const item of input) {
		const raw = typeof item === "string" ? { text: item } : typeof item === "object" && item !== null ? item : null;
		if (raw === null) continue;
		const record = raw as Record<string, unknown>;
		const text = cleanPhraseText(record.text);
		if (text === "") continue;
		const builtinEn = BUILTIN_PHRASE_EN.get(text);
		const textEn = builtinEn || cleanPhraseText(record.textEn);
		const key = `${text}\u0000${textEn}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(textEn === "" ? { text } : { text, textEn });
		if (out.length >= MAX_QUICK_PHRASES) break;
	}
	return out;
}

/**
 * 纯函数：规范化模板列表 —— 每项必须像模板，字段裁剪长度、id 去重、条数上限。
 * 顺序保持用户给的原样（用户自己拖过的顺序不该被服务器重排）。
 *
 * **英文副本（第二份）在这里补**，规则一句话：
 *   - 内置 id + 中文原文还等于内置原文 → 用内置表的英文（用户没动过这一格）；
 *   - 别的情况（改过、或自建模板）→ 只认客户端自己带上来的 `*En`，没有就不带。
 *
 * 这样老 settings.json 里那批纯中文默认模板一升级就能在英文界面显示英文，
 * 而用户改过的模板不会被塞一份对不上的过时译文。
 */
export function normalizeTemplates(input: unknown): PromptTemplate[] {
	if (!Array.isArray(input)) return [];
	const seen = new Set<string>();
	const out: PromptTemplate[] = [];
	for (const item of input) {
		if (typeof item !== "object" || item === null) continue;
		const record = item as Record<string, unknown>;
		const name =
			typeof record.name === "string" ? record.name.replace(/\s+/g, " ").trim().slice(0, MAX_TEMPLATE_NAME_CHARS) : "";
		const text = typeof record.text === "string" ? record.text.trim().slice(0, MAX_TEMPLATE_TEXT_CHARS) : "";
		if (name === "" || text === "") continue; // 名字和正文是硬要求
		const id =
			typeof record.id === "string" && record.id.trim() !== "" ? record.id.trim() : `t-${out.length + 1}-${name}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const description =
			typeof record.description === "string"
				? record.description.replace(/\s+/g, " ").trim().slice(0, MAX_TEMPLATE_DESC_CHARS)
				: "";
		const builtin = BUILTIN_TEMPLATE_BY_ID.get(id);
		const builtinEn = BUILTIN_TEMPLATE_IDS.has(id) ? BUILTIN_TEMPLATE_EN[id] : undefined;
		/** 某一格的英文：中文原文没动过就用内置那份，否则用客户端带回来的 */
		const englishOf = (field: "name" | "description" | "text", value: string, limit: number): string | undefined => {
			if (builtin && builtinEn && value === builtin[field]) return builtinEn[field];
			const provided = typeof record[`${field}En`] === "string" ? (record[`${field}En`] as string) : "";
			const clipped = provided.replace(/\s+/g, " ").trim().slice(0, limit);
			return clipped === "" ? undefined : clipped;
		};
		const nameEn = englishOf("name", name, MAX_TEMPLATE_NAME_CHARS);
		const descriptionEn = englishOf("description", description, MAX_TEMPLATE_DESC_CHARS);
		const textEn = englishOf("text", text, MAX_TEMPLATE_TEXT_CHARS);
		out.push({
			id,
			name,
			description,
			icon: typeof record.icon === "string" ? ([...record.icon][0] ?? "✳️") : "✳️",
			text,
			// 软删除标记：只有明确 true 才带上，缺省即显示
			...(record.hidden === true ? { hidden: true } : {}),
			// 新会话页显隐：只有明确 false 才带上（缺省 = 显示，老 settings.json 不用迁移）
			...(record.showInNewChat === false ? { showInNewChat: false } : {}),
			...(nameEn ? { nameEn } : {}),
			...(descriptionEn ? { descriptionEn } : {}),
			...(textEn ? { textEn } : {}),
		});
		if (out.length >= MAX_TEMPLATES) break;
	}
	return out;
}

/** 纯函数：把一个数字收敛到 [min, max]；不是有限数就用默认值（坏值不抛） */
function normalizeInt(input: unknown, min: number, max: number, fallback: number): number {
	const value = typeof input === "number" ? input : typeof input === "string" ? Number(input.trim()) : Number.NaN;
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

/** 纯函数：把外来的部分设置合并进现有设置（坏值一律忽略，不抛） */
function mergeSettings(current: ClientSettings, patch: unknown): ClientSettings {
	if (typeof patch !== "object" || patch === null) return current;
	const record = patch as Record<string, unknown>;
	const next: ClientSettings = { ...current };
	if ("quickPhrases" in record) next.quickPhrases = normalizeQuickPhrases(record.quickPhrases);
	if (typeof record.quickPhrasesEnabled === "boolean") next.quickPhrasesEnabled = record.quickPhrasesEnabled;
	// templates 传 null = 「恢复默认模板」（显式手势，不当成坏值忽略）
	if (record.templates === null) next.templates = DEFAULT_TEMPLATES.map((template) => ({ ...template }));
	else if ("templates" in record) next.templates = normalizeTemplates(record.templates);
	if ("projectPrefs" in record) next.projectPrefs = normalizeProjectPrefs(record.projectPrefs);
	if ("sessionPrefs" in record) next.sessionPrefs = normalizeSessionPrefs(record.sessionPrefs);
	if ("botPrefs" in record) next.botPrefs = normalizeBotPrefs(record.botPrefs);
	if ("defaultModels" in record) next.defaultModels = normalizeDefaultModels(record.defaultModels);
	if ("enabledEngines" in record) next.enabledEngines = normalizeEnabledEngines(record.enabledEngines);
	if ("engineOrder" in record) {
		const order = normalizeEngineOrder(record.engineOrder);
		if (order.length > 0) next.engineOrder = order;
		else delete next.engineOrder;
	}
	if ("thinkCount" in record)
		next.thinkCount = normalizeInt(record.thinkCount, MIN_THINK_COUNT, MAX_THINK_COUNT, DEFAULT_THINK_COUNT);
	if ("thinkTimeoutSec" in record)
		next.thinkTimeoutSec = normalizeInt(
			record.thinkTimeoutSec,
			MIN_THINK_TIMEOUT_SEC,
			MAX_THINK_TIMEOUT_SEC,
			DEFAULT_THINK_TIMEOUT_SEC,
		);
	// 外观：只传一处也算合法（agent 说「对话文字大一点」时不会把侧栏一起带上）
	// null = 回到「没设过」（浏览器继续用本机那份）；对象 = 部分合并
	if ("appearance" in record)
		next.appearance =
			record.appearance === null
				? null
				: normalizeAppearance(record.appearance, current.appearance ?? DEFAULT_APPEARANCE);
	if ("clientPrefs" in record)
		next.clientPrefs =
			record.clientPrefs === null
				? null
				: normalizeClientPrefs(record.clientPrefs, current.clientPrefs ?? null);
	if (record.uiLanguage === "zh" || record.uiLanguage === "en") {
		next.uiLanguage = record.uiLanguage;
	}
	if ("worktreePrefs" in record) {
		const base = current.worktreePrefs ?? DEFAULT_WORKTREE_PREFS;
		const incoming =
			typeof record.worktreePrefs === "object" &&
			record.worktreePrefs !== null &&
			!Array.isArray(record.worktreePrefs)
				? { ...base, ...(record.worktreePrefs as Record<string, unknown>) }
				: record.worktreePrefs;
		next.worktreePrefs = normalizeWorktreePrefs(incoming);
	}
	return next;
}

/** 纯函数：解析设置文件；坏内容/缺字段回默认值 */
function parseSettings(text: string): ClientSettings {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return defaultSettings();
	}
	return mergeSettings(defaultSettings(), parsed);
}

export type SettingsStore = {
	load: () => Promise<ClientSettings>;
	save: (settings: ClientSettings) => Promise<void>;
};

export function settingsPath(dataDir: string): string {
	return join(dataDir, SETTINGS_FILE);
}

/**
 * 同步读设置（缺文件/坏文件 → 默认值，与 `createFileSettingsStore().load()` 同口径）。
 *
 * 只给「进程启动时就要定型」的场景用（目前只有一处：dsh 的 system prompt patch）。
 * 平时请走异步的 SettingsStore —— 这里每调一次就读一次盘。
 */
export function readSettingsSync(dataDir: string): ClientSettings {
	try {
		return parseSettings(readFileSync(settingsPath(dataDir), "utf8"));
	} catch {
		return defaultSettings();
	}
}

export function createFileSettingsStore(dataDir: string): SettingsStore {
	return {
		async load() {
			try {
				return parseSettings(await readFile(settingsPath(dataDir), "utf8"));
			} catch {
				return defaultSettings(); // 文件不存在/读不了 = 用默认值
			}
		},
		async save(settings) {
			const target = settingsPath(dataDir);
			await mkdir(dirname(target), { recursive: true });
			const temporary = `${target}.tmp`;
			const payload = { v: SETTINGS_VERSION, ...settings };
			await writeFile(temporary, `${JSON.stringify(payload, null, "\t")}\n`, "utf8");
			await rename(temporary, target); // 原子替换
		},
	};
}

/**
 * 把一次设置改动落到 state + 盘上（runtime 侧的粘合，从 runtime 拆出以守住 400 行护栏）。
 * 写盘失败只回调警告：内存里的设置仍然生效（下次启动才会回到旧值）。
 */
export async function applySettingsPatch(input: {
	state: { settings: Omit<ClientSettings, "worktreePrefs"> & { worktreePrefs?: WorktreePrefs } };
	store?: SettingsStore;
	patch: unknown;
	onError: (message: string) => void;
}): Promise<ClientSettings> {
	const current: ClientSettings = {
		...input.state.settings,
		worktreePrefs: normalizeWorktreePrefs(input.state.settings.worktreePrefs),
	};
	const next = mergeSettings(current, input.patch);
	input.state.settings = next;
	try {
		await input.store?.save(next);
	} catch (error) {
		input.onError(`保存设置失败：${error instanceof Error ? error.message : String(error)}`);
	}
	return next;
}
