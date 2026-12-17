/**
 * 统一的「工作台设置」AI 工具与 API 逻辑（覆盖设置页全部 7 个页签）：
 *   1. Agent（可用 Agent 引擎白名单）
 *   2. 界面（左侧栏每项目会话数、顶栏入口与文字/图标、顶栏名称/logo、底部状态栏显隐与排序、分栏方向）
 *   3. 对话（想想条数/超时、快捷指令、回车发送、输入框工具条、思考/工具卡展开与过程折叠、划词标注）
 *   4. 外观（终端字号、聊天字号、图片最大宽度、侧栏项目/会话字号、聊天内容宽度）
 *   5. 主题（7 套浅/深色板）
 *   6. 语言（中文 / English）
 *   7. 快捷键（20 项动作的快捷键绑定/解绑/恢复默认）
 *
 * 与 `canvas-exec.ts` / `background-task-exec.ts` 同构：
 *   - 单一事实源：Pi 扩展、ACP/Codex 内置 MCP（`pop-canvas`）、HTTP REST API（`/api/settings`）共用此模块；
 *   - 修改后落盘 `settings.json` 并递增 `clientPrefs.rev`，立即推送快照，浏览器 1 秒内无刷新生效。
 */
import type { AppearanceView, ClientPrefsView, SettingsView } from "../protocol.js";
import { GENERIC_ACP_AGENTS } from "../engine/acp-catalog.js";
import {
	cloneClientPrefs,
	DEFAULT_APPEARANCE,
	DEFAULT_ENABLED_ENGINES,
	DEFAULT_QUICK_PHRASES,
	normalizeAppearance,
	normalizeClientPrefs,
} from "./settings.js";

export const SETTINGS_TOOL_NAME = "app_settings";

export const SETTINGS_SECTIONS = [
	"all",
	"agents",
	"ui",
	"chat",
	"appearance",
	"theme",
	"language",
	"shortcuts",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const THEME_OPTIONS = [
	{ id: "light", name: "清亮白", nameEn: "Bright", mode: "light" },
	{ id: "light-warm", name: "暖纸", nameEn: "Warm paper", mode: "light" },
	{ id: "light-cool", name: "雾青", nameEn: "Misty teal", mode: "light" },
	{ id: "dark", name: "东京夜", nameEn: "Tokyo night", mode: "dark" },
	{ id: "dark-night", name: "摩卡", nameEn: "Mocha", mode: "dark" },
	{ id: "dark-warm", name: "北境", nameEn: "Nord", mode: "dark" },
	{ id: "dark-vscode", name: "VSCode 暗色", nameEn: "VSCode Dark", mode: "dark" },
] as const;

export const APPBAR_ITEM_KEYS = [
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
] as const;

export const COMPOSER_ITEM_KEYS = ["model", "thinking", "templates", "think", "quick"] as const;

export const STATUSBAR_ITEM_KEYS = [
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
] as const;

export const SHORTCUT_DEFAULTS: Record<string, string | null> = {
	newChat: "Alt+N",
	newProject: "Alt+M",
	tempChat: null,
	sendMessage: "Mod+Enter",
	queueMessage: null,
	steerMessage: "Alt+Enter",
	stopTurn: "Alt+S",
	settings: "Mod+,",
	toggleRight: "Mod+Alt+O",
	toggleLeft: "Mod+Alt+L",
	projects: "Mod+Alt+P",
	files: "Mod+Alt+F",
	canvas: "Mod+Alt+C",
	terminal: "Ctrl+`",
	contentSearch: "Mod+Shift+F",
	commandPalette: "Mod+K",
	toggleMic: "Alt",
	pauseSpeech: "Alt+Space",
	stopSpeech: "Alt+.",
	cheatSheet: "Mod+/",
};

export const CLIENT_PREFS_DEFAULTS: Required<Omit<ClientPrefsView, "rev" | "touchedKeys">> = {
	theme: "light",
	language: "zh",
	chatWidthPx: 900,
	terminalFontPx: 14,
	chatImageMaxWidth: 400,
	sessionsPerProject: 10,
	composerEnterSend: true,
	thinkingOpen: false,
	toolOpen: false,
	processAutoCollapse: true,
	processAutoFoldRunning: true,
	selectionToolbar: true,
	appbarTempChat: true,
	appbarItems: {
		models: true,
		cron: true,
		skills: true,
		prompts: false,
		push: false,
		voice: false,
		plugins: false,
		mcp: false,
		agents: false,
		uploads: false,
		shares: false,
		remote: false,
		bug: false,
		settings: false,
	},
	appbarParts: { label: true, icon: true },
	composerItems: { model: true, thinking: true, templates: true, think: true, quick: true },
	statusbarItems: {
		settings: true,
		engine: true,
		approval: true,
		history: false,
		prompt: false,
		queued: true,
		running: true,
		context: true,
		terminal: true,
		top: false,
	},
	statusbarOrder: [...STATUSBAR_ITEM_KEYS],
	brandShown: true,
	brandLogoShown: true,
	brandMode: "engine",
	brandName: "",
	splitChatSide: "left",
	shortcuts: { ...SHORTCUT_DEFAULTS },
};

const THEME_ALIASES: Record<string, string> = {
	light: "light",
	浅色: "light",
	亮色: "light",
	白天: "light",
	默认浅色: "light",
	清亮白: "light",
	bright: "light",
	"light-warm": "light-warm",
	暖纸: "light-warm",
	护眼: "light-warm",
	warm: "light-warm",
	"warm paper": "light-warm",
	"light-cool": "light-cool",
	雾青: "light-cool",
	"misty teal": "light-cool",
	dark: "dark",
	深色: "dark",
	暗色: "dark",
	夜间: "dark",
	黑夜: "dark",
	东京夜: "dark",
	"tokyo night": "dark",
	"dark-night": "dark-night",
	摩卡: "dark-night",
	mocha: "dark-night",
	catppuccin: "dark-night",
	"dark-warm": "dark-warm",
	北境: "dark-warm",
	nord: "dark-warm",
	"dark-vscode": "dark-vscode",
	vscode: "dark-vscode",
	"vscode dark": "dark-vscode",
	"vscode 暗色": "dark-vscode",
};

const LANGUAGE_ALIASES: Record<string, "zh" | "en"> = {
	zh: "zh",
	"zh-cn": "zh",
	"zh-hans": "zh",
	chinese: "zh",
	中文: "zh",
	简体中文: "zh",
	en: "en",
	"en-us": "en",
	english: "en",
	英文: "en",
	英语: "en",
};

const CHAT_WIDTH_ALIASES: Record<string, number> = {
	narrow: 720,
	窄: 720,
	normal: 900,
	default: 900,
	标准: 900,
	wide: 1100,
	宽: 1100,
	full: 0,
	满宽: 0,
	满屏: 0,
};

const CHAT_IMAGE_ALIASES: Record<string, number> = {
	s: 320,
	small: 320,
	小: 320,
	m: 400,
	medium: 400,
	中: 400,
	l: 520,
	large: 520,
	大: 520,
	xl: 720,
	特大: 720,
	natural: 0,
	original: 0,
	原尺寸: 0,
};

export type EngineCatalogItem = { name: string; label: string; available?: boolean };

export type SettingsToolPort = {
	readSettings: () => SettingsView;
	listEngines: () => EngineCatalogItem[];
	applyPatch: (patch: Partial<SettingsView>) => Promise<SettingsView>;
};

export type SettingsActionParams = {
	action?: unknown;
	section?: unknown;
	patch?: unknown;
	[key: string]: unknown;
};

export type SettingsActionResult = {
	ok: boolean;
	text: string;
	data?: Record<string, unknown>;
};

export const SETTINGS_SCHEMA_META = {
	sections: SETTINGS_SECTIONS.filter((s) => s !== "all"),
	agents: {
		enabledEngines: "允许显示的 Agent 引擎 id 列表（空数组 [] 表示全部显示）；也支持增量字段 enableEngines / disableEngines",
		engineOrder: "Agent 引擎显示顺序（引擎 id 数组，空数组 [] 表示恢复默认顺序）",
	},
	theme: {
		theme: THEME_OPTIONS,
	},
	language: {
		language: [
			{ id: "zh", label: "中文" },
			{ id: "en", label: "English" },
		],
	},
	appearance: {
		chatPx: { min: 2, max: 50, step: 2, default: 14, presets: [12, 14, 20, 30] },
		projectPx: { min: 2, max: 30, step: 2, default: 14, presets: [12, 14, 16, 18] },
		sessionPx: { min: 2, max: 30, step: 2, default: 14, presets: [12, 14, 16, 18] },
		terminalFontPx: { min: 8, max: 24, step: 1, default: 14 },
		chatWidthPx: { min: 360, max: 2400, step: 20, full: 0, default: 900, presets: CHAT_WIDTH_ALIASES },
		chatImageMaxWidth: { min: 160, max: 1200, natural: 0, default: 400, presets: CHAT_IMAGE_ALIASES },
	},
	chat: {
		thinkCount: { min: 1, max: 8, default: 5 },
		thinkTimeoutSec: { min: 5, max: 180, default: 10 },
		composerEnterSend: { type: "boolean", default: true },
		thinkingOpen: { type: "boolean", default: false },
		toolOpen: { type: "boolean", default: false },
		processAutoCollapse: { type: "boolean", default: true },
		processAutoFoldRunning: { type: "boolean", default: true },
		selectionToolbar: { type: "boolean", default: true },
		composerItems: COMPOSER_ITEM_KEYS,
		quickPhrases: "快捷指令数组（字符串数组或 {text, textEn?}[]）",
	},
	ui: {
		sessionsPerProject: { min: 1, max: 50, default: 10 },
		appbarTempChat: { type: "boolean", default: true },
		appbarItems: APPBAR_ITEM_KEYS,
		appbarParts: ["label", "icon"],
		statusbarItems: STATUSBAR_ITEM_KEYS,
		statusbarOrder: STATUSBAR_ITEM_KEYS,
		brandShown: { type: "boolean", default: true },
		brandLogoShown: { type: "boolean", default: true },
		brandMode: ["brand", "engine"],
		brandName: { maxChars: 24, default: "" },
		splitChatSide: ["left", "right"],
	},
	shortcuts: {
		ids: Object.keys(SHORTCUT_DEFAULTS),
		defaults: SHORTCUT_DEFAULTS,
	},
} as const;

export const SETTINGS_TOOL_DESCRIPTION = [
	"读取或修改 PopAgent 工作台的全部设置（覆盖设置页 7 个页签：Agent / 界面 / 对话 / 外观 / 主题 / 语言 / 快捷键），改完自动落盘并推送到浏览器实时生效（约 1 秒内，无需刷新）。",
	"操作（action）：",
	"- `read`：读取当前设置与可选项（可用 `section` 过滤：all / agents / ui / chat / appearance / theme / language / shortcuts）。修改前建议先读当前值。",
	"- `set`：按 `patch` 对象部分更新任意设置项（未传的项保持原样），返回精确的「改前 → 改后」明细。",
	"- `reset`：把指定 `section`（或 `all`）恢复为出厂默认值。",
	"常用字段示例（放在 `patch` 中）：",
	"- Agent：`enabledEngines`（[] = 全部）、`enableEngines`、`disableEngines`、`engineOrder`（显示顺序，[] = 默认）",
	"- 主题：`theme`（light / light-warm / light-cool / dark / dark-night / dark-warm / dark-vscode，支持中文如「深色」「暖纸」「摩卡」「北境」）",
	"- 语言：`language`（zh / en）",
	"- 外观：`chatPx`（2–50 双数，预设 12/14/20/30）、`projectPx` / `sessionPx`（2–30 双数）、`terminalFontPx`（8–24）、`chatWidthPx`（0=满宽 或 360–2400，支持 narrow/normal/wide/full）、`chatImageMaxWidth`（0=原尺寸 或 160–1200）",
	"- 对话：`thinkCount`（1–8）、`thinkTimeoutSec`（5–180）、`composerEnterSend`、`thinkingOpen`、`toolOpen`、`processAutoCollapse`、`processAutoFoldRunning`、`selectionToolbar`、`composerItems`、`quickPhrases`",
	"- 界面：`sessionsPerProject`（1–50）、`appbarTempChat`、`appbarItems`、`appbarParts`、`statusbarItems`、`statusbarOrder`、`brandShown`、`brandLogoShown`、`brandMode`（brand/engine）、`brandName`、`splitChatSide`（left/right）",
	"- 快捷键：`shortcuts`（对象，如 `{ \"newChat\": \"Alt+N\", \"tempChat\": null }`，null 表示解绑）",
].join("\n");

export const SETTINGS_TOOL_JSON_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["action"],
	properties: {
		action: {
			type: "string",
			enum: ["read", "set", "reset"],
			description: "操作类型：read（读取）/ set（部分修改）/ reset（恢复默认）",
		},
		section: {
			type: "string",
			enum: [...SETTINGS_SECTIONS],
			description: "read 时的过滤分组，或 reset 时要恢复默认的分组（默认 all）",
		},
		patch: {
			type: "object",
			description: "action=set 时要修改的设置字段集合（可跨多个页签一次提交，未传字段不变）",
			properties: {
				enabledEngines: { type: "array", items: { type: "string" } },
				enableEngines: { type: "array", items: { type: "string" } },
				disableEngines: { type: "array", items: { type: "string" } },
				engineOrder: { type: "array", items: { type: "string" } },
				theme: { type: "string" },
				language: { type: "string" },
				chatPx: { type: "number" },
				projectPx: { type: "number" },
				sessionPx: { type: "number" },
				terminalFontPx: { type: "number" },
				chatWidthPx: { oneOf: [{ type: "number" }, { type: "string" }] },
				chatImageMaxWidth: { oneOf: [{ type: "number" }, { type: "string" }] },
				thinkCount: { type: "number" },
				thinkTimeoutSec: { type: "number" },
				quickPhrases: { type: "array", items: { oneOf: [{ type: "string" }, { type: "object" }] } },
				composerEnterSend: { type: "boolean" },
				thinkingOpen: { type: "boolean" },
				toolOpen: { type: "boolean" },
				processAutoCollapse: { type: "boolean" },
				processAutoFoldRunning: { type: "boolean" },
				selectionToolbar: { type: "boolean" },
				composerItems: { type: "object", additionalProperties: { type: "boolean" } },
				sessionsPerProject: { type: "number" },
				appbarTempChat: { type: "boolean" },
				appbarItems: { type: "object", additionalProperties: { type: "boolean" } },
				appbarParts: {
					type: "object",
					properties: { label: { type: "boolean" }, icon: { type: "boolean" } },
				},
				statusbarItems: { type: "object", additionalProperties: { type: "boolean" } },
				statusbarOrder: { type: "array", items: { type: "string" } },
				brandShown: { type: "boolean" },
				brandLogoShown: { type: "boolean" },
				brandMode: { type: "string", enum: ["brand", "engine"] },
				brandName: { type: "string" },
				splitChatSide: { type: "string", enum: ["left", "right"] },
				shortcuts: { type: "object" },
			},
		},
	},
};

export const SETTINGS_AGENT_GUIDANCE = [
	"## 工作台设置（`app_settings` 工具）",
	"- 用户要求查看或修改任何工作台设置（可用 Agent 勾选、浅/深色主题、中英文语言、聊天/终端/侧栏字号、聊天内容宽度、图片最大宽度、回车发送、过程折叠、思考/工具卡展开、顶栏与底部状态栏显隐、顶栏名称/logo、快捷键、「想想」条数与超时、快捷指令等）时，直接调用 `app_settings` 工具完成，不要只让用户自己去点设置面板。",
	"- 修改或相对调整前先调用 `app_settings(action=\"read\")` 核对当前值与可选项，再调用 `app_settings(action=\"set\", patch={...})` 写入；恢复默认用 `app_settings(action=\"reset\", section=\"...\")`。",
	"- 改完后把工具返回的精确「改前 → 改后」结果如实报给用户（浏览器 1 秒内自动生效，无需刷新）。",
].join("\n");

function parseThemeValue(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const key = raw.trim().toLowerCase();
	return THEME_ALIASES[key] ?? THEME_ALIASES[raw.trim()] ?? null;
}

function parseLanguageValue(raw: unknown): "zh" | "en" | null {
	if (typeof raw !== "string") return null;
	const key = raw.trim().toLowerCase();
	return LANGUAGE_ALIASES[key] ?? LANGUAGE_ALIASES[raw.trim()] ?? null;
}

function parseChatWidthValue(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		if (raw <= 0) return 0;
		const steps = Math.round((Math.min(2400, Math.max(360, raw)) - 360) / 20);
		return 360 + Math.max(0, steps) * 20;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim().toLowerCase();
		if (trimmed in CHAT_WIDTH_ALIASES) return CHAT_WIDTH_ALIASES[trimmed] ?? 900;
		const num = Number(trimmed.replace(/px$/i, ""));
		if (Number.isFinite(num)) return parseChatWidthValue(num);
	}
	return null;
}

function parseChatImageWidthValue(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw <= 0 ? 0 : Math.min(1200, Math.max(160, Math.round(raw)));
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim().toLowerCase();
		if (trimmed in CHAT_IMAGE_ALIASES) return CHAT_IMAGE_ALIASES[trimmed] ?? 400;
		const num = Number(trimmed.replace(/px$/i, ""));
		if (Number.isFinite(num)) return parseChatImageWidthValue(num);
	}
	return null;
}

function resolveEngineName(raw: string, catalog: EngineCatalogItem[]): string | null {
	const needle = raw.trim().toLowerCase();
	if (!needle) return null;
	const aliases: Record<string, string> = {
		pi: "pi",
		codex: "codex",
		agy: "agy",
		antigravity: "agy",
		dsh: "dsh",
		deepseek: "dsh",
		opencode: "opencode",
		claude: "claude",
		"claude code": "claude",
		claudecode: "claude",
	};
	for (const spec of GENERIC_ACP_AGENTS) {
		aliases[spec.key] = spec.key;
		aliases[spec.label.toLowerCase()] = spec.key;
		for (const alias of spec.aliases) aliases[alias.toLowerCase()] = spec.key;
	}
	const mapped = aliases[needle];
	if (mapped && (catalog.length === 0 || catalog.some((e) => e.name === mapped))) return mapped;
	const exact = catalog.find((e) => e.name.toLowerCase() === needle || e.label.toLowerCase() === needle);
	return exact ? exact.name : catalog.length === 0 ? needle : null;
}

function normalizeSection(raw: unknown): SettingsSection {
	if (typeof raw !== "string") return "all";
	const v = raw.trim().toLowerCase();
	const alias: Record<string, SettingsSection> = {
		all: "all",
		全部: "all",
		agent: "agents",
		agents: "agents",
		引擎: "agents",
		ui: "ui",
		interface: "ui",
		界面: "ui",
		chat: "chat",
		general: "chat",
		对话: "chat",
		通用: "chat",
		appearance: "appearance",
		外观: "appearance",
		字号: "appearance",
		theme: "theme",
		主题: "theme",
		language: "language",
		lang: "language",
		语言: "language",
		shortcuts: "shortcuts",
		shortcut: "shortcuts",
		快捷键: "shortcuts",
	};
	return alias[v] ?? alias[raw.trim()] ?? "all";
}

/** 提取本次修改对象：优先读 params.patch，但也兼容模型把字段直接平铺在 params 顶层 */
function extractPatchObject(params: SettingsActionParams): Record<string, unknown> | null {
	if (params.patch !== undefined) {
		if (typeof params.patch === "object" && params.patch !== null && !Array.isArray(params.patch)) {
			return params.patch as Record<string, unknown>;
		}
		return null;
	}
	const rest: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(params)) {
		if (k === "action" || k === "section" || k === "patch") continue;
		rest[k] = v;
	}
	return Object.keys(rest).length > 0 ? rest : null;
}

function effectiveEngines(settings: SettingsView, catalog: EngineCatalogItem[]): string[] {
	const allNames = catalog.map((e) => e.name);
	const baseNames =
		settings.enabledEngines.length === 0
			? allNames
			: settings.enabledEngines.filter((name) => allNames.length === 0 || allNames.includes(name));
	const explicitOrder = settings.engineOrder ?? [];
	if (explicitOrder.length === 0) return baseNames;
	const rank = new Map<string, number>();
	explicitOrder.forEach((name, idx) => {
		if (!rank.has(name)) rank.set(name, idx);
	});
	return [...baseNames].sort((a, b) => {
		const ra = rank.get(a);
		const rb = rank.get(b);
		if (ra !== undefined && rb !== undefined) return ra - rb;
		if (ra !== undefined) return -1;
		if (rb !== undefined) return 1;
		return 0;
	});
}

function formatReadReport(settings: SettingsView, catalog: EngineCatalogItem[], section: SettingsSection): string {
	const app = settings.appearance ?? DEFAULT_APPEARANCE;
	const cp = settings.clientPrefs;
	const show = (s: SettingsSection) => section === "all" || section === s;
	const blocks: string[] = [];

	if (show("agents")) {
		const enabled = effectiveEngines(settings, catalog);
		const allList =
			catalog.length > 0
				? catalog.map((e) => `${e.name}（${e.label}）`).join("、")
				: "pi、codex、agy、dsh、opencode、claude";
		blocks.push(
			[
				"【Agent】",
				`- 当前启用：${settings.enabledEngines.length === 0 ? "全部" : enabled.join("、")}`,
				...(settings.engineOrder && settings.engineOrder.length > 0
					? [`- 显示顺序：${settings.engineOrder.join("、")}`]
					: []),
				`- 全部可选：${allList}`,
			].join("\n"),
		);
	}
	if (show("theme")) {
		const currentTheme = cp?.theme ?? `${CLIENT_PREFS_DEFAULTS.theme}（浏览器默认/本机偏好）`;
		blocks.push(
			[
				"【主题】",
				`- 当前主题：${currentTheme}`,
				`- 可选主题：${THEME_OPTIONS.map((t) => `${t.id}（${t.name}）`).join("、")}`,
			].join("\n"),
		);
	}
	if (show("language")) {
		blocks.push(
			[
				"【语言】",
				`- 当前语言：${cp?.language ?? settings.uiLanguage ?? "跟随浏览器/本机偏好（zh / en）"}`,
			].join("\n"),
		);
	}
	if (show("appearance")) {
		blocks.push(
			[
				"【外观】",
				`- 聊天正文字号（chatPx，2–50 双数，预设 12/14/20/30）：${app.chatPx}px${settings.appearance ? "" : "（默认）"}`,
				`- 侧栏项目名字号（projectPx，2–30 双数）：${app.projectPx}px`,
				`- 侧栏会话名字号（sessionPx，2–30 双数）：${app.sessionPx}px`,
				`- 终端字号（terminalFontPx，8–24）：${cp?.terminalFontPx ?? CLIENT_PREFS_DEFAULTS.terminalFontPx}px`,
				`- 聊天内容宽度（chatWidthPx，0=满宽）：${cp?.chatWidthPx !== undefined ? (cp.chatWidthPx === 0 ? "满宽(0)" : `${cp.chatWidthPx}px`) : `${CLIENT_PREFS_DEFAULTS.chatWidthPx}px（默认）`}`,
				`- 图片最大宽度（chatImageMaxWidth，0=原尺寸）：${cp?.chatImageMaxWidth !== undefined ? (cp.chatImageMaxWidth === 0 ? "原尺寸(0)" : `${cp.chatImageMaxWidth}px`) : `${CLIENT_PREFS_DEFAULTS.chatImageMaxWidth}px（默认）`}`,
			].join("\n"),
		);
	}
	if (show("chat")) {
		blocks.push(
			[
				"【对话】",
				`- 想想条数（thinkCount，1–8）：${settings.thinkCount}`,
				`- 想想超时（thinkTimeoutSec，5–180s）：${settings.thinkTimeoutSec}s`,
				`- 快捷指令（quickPhrases）：${settings.quickPhrases.map((p) => p.text).join(" / ") || "（空）"}`,
				`- 回车发送（composerEnterSend）：${cp?.composerEnterSend ?? CLIENT_PREFS_DEFAULTS.composerEnterSend}`,
				`- 思考块默认展开（thinkingOpen）：${cp?.thinkingOpen ?? CLIENT_PREFS_DEFAULTS.thinkingOpen}`,
				`- 工具卡默认展开（toolOpen）：${cp?.toolOpen ?? CLIENT_PREFS_DEFAULTS.toolOpen}`,
				`- 跑完自动折叠（processAutoCollapse）：${cp?.processAutoCollapse ?? CLIENT_PREFS_DEFAULTS.processAutoCollapse}`,
				`- 跑时自动折叠（processAutoFoldRunning）：${cp?.processAutoFoldRunning ?? CLIENT_PREFS_DEFAULTS.processAutoFoldRunning}`,
				`- 划词标注浮层（selectionToolbar）：${cp?.selectionToolbar ?? CLIENT_PREFS_DEFAULTS.selectionToolbar}`,
				`- 输入框工具条（composerItems）：${JSON.stringify({ ...CLIENT_PREFS_DEFAULTS.composerItems, ...cp?.composerItems })}`,
			].join("\n"),
		);
	}
	if (show("ui")) {
		blocks.push(
			[
				"【界面】",
				`- 每项目显示会话数（sessionsPerProject，1–50）：${cp?.sessionsPerProject ?? CLIENT_PREFS_DEFAULTS.sessionsPerProject}`,
				`- 顶栏临时会话按钮（appbarTempChat）：${cp?.appbarTempChat ?? CLIENT_PREFS_DEFAULTS.appbarTempChat}`,
				`- 顶栏入口显隐（appbarItems）：${JSON.stringify({ ...CLIENT_PREFS_DEFAULTS.appbarItems, ...cp?.appbarItems })}`,
				`- 顶栏文字/图标（appbarParts）：${JSON.stringify({ ...CLIENT_PREFS_DEFAULTS.appbarParts, ...cp?.appbarParts })}`,
				`- 底部状态栏显隐（statusbarItems）：${JSON.stringify({ ...CLIENT_PREFS_DEFAULTS.statusbarItems, ...cp?.statusbarItems })}`,
				`- 顶栏名称与 Logo：shown=${cp?.brandShown ?? CLIENT_PREFS_DEFAULTS.brandShown}, logoShown=${cp?.brandLogoShown ?? CLIENT_PREFS_DEFAULTS.brandLogoShown}, mode=${cp?.brandMode ?? CLIENT_PREFS_DEFAULTS.brandMode}, name=${JSON.stringify(cp?.brandName ?? "")}`,
				`- 分栏方向（splitChatSide）：${cp?.splitChatSide ?? CLIENT_PREFS_DEFAULTS.splitChatSide}`,
			].join("\n"),
		);
	}
	if (show("shortcuts")) {
		const merged = { ...SHORTCUT_DEFAULTS, ...cp?.shortcuts };
		blocks.push(
			[
				"【快捷键】",
				...Object.entries(merged).map(([id, combo]) => `- ${id}：${combo ?? "（未绑定）"}`),
			].join("\n"),
		);
	}
	return blocks.join("\n\n");
}

function buildResetPatch(
	section: SettingsSection,
	current: SettingsView,
): { settingsPatch: Partial<SettingsView>; changes: string[] } {
	const changes: string[] = [];
	const settingsPatch: Partial<SettingsView> = {};
	const nextCp: ClientPrefsView = current.clientPrefs ? cloneClientPrefs(current.clientPrefs) : { rev: 0 };
	const touchedKeys: string[] = [];

	const inc = (s: SettingsSection) => section === "all" || section === s;

	if (inc("agents")) {
		settingsPatch.enabledEngines = [...DEFAULT_ENABLED_ENGINES];
		settingsPatch.engineOrder = [];
		changes.push(`可用 Agent：已恢复默认（${DEFAULT_ENABLED_ENGINES.join("、")}）`);
	}
	if (inc("theme")) {
		nextCp.theme = CLIENT_PREFS_DEFAULTS.theme;
		touchedKeys.push("theme");
		changes.push(`主题：已恢复默认（${CLIENT_PREFS_DEFAULTS.theme}）`);
	}
	if (inc("language")) {
		nextCp.language = CLIENT_PREFS_DEFAULTS.language;
		settingsPatch.uiLanguage = CLIENT_PREFS_DEFAULTS.language;
		touchedKeys.push("language");
		changes.push(`语言：已恢复默认（${CLIENT_PREFS_DEFAULTS.language}）`);
	}
	if (inc("appearance")) {
		settingsPatch.appearance = { ...DEFAULT_APPEARANCE };
		nextCp.terminalFontPx = CLIENT_PREFS_DEFAULTS.terminalFontPx;
		nextCp.chatWidthPx = CLIENT_PREFS_DEFAULTS.chatWidthPx;
		nextCp.chatImageMaxWidth = CLIENT_PREFS_DEFAULTS.chatImageMaxWidth;
		touchedKeys.push("terminalFontPx", "chatWidthPx", "chatImageMaxWidth");
		changes.push("外观：聊天/侧栏/终端字号已恢复 14px，宽度 900px，图片最大宽度 400px");
	}
	if (inc("chat")) {
		settingsPatch.thinkCount = 5;
		settingsPatch.thinkTimeoutSec = 10;
		settingsPatch.quickPhrases = DEFAULT_QUICK_PHRASES.map((p) => ({ ...p }));
		nextCp.composerEnterSend = CLIENT_PREFS_DEFAULTS.composerEnterSend;
		nextCp.thinkingOpen = CLIENT_PREFS_DEFAULTS.thinkingOpen;
		nextCp.toolOpen = CLIENT_PREFS_DEFAULTS.toolOpen;
		nextCp.processAutoCollapse = CLIENT_PREFS_DEFAULTS.processAutoCollapse;
		nextCp.processAutoFoldRunning = CLIENT_PREFS_DEFAULTS.processAutoFoldRunning;
		nextCp.selectionToolbar = CLIENT_PREFS_DEFAULTS.selectionToolbar;
		nextCp.composerItems = { ...CLIENT_PREFS_DEFAULTS.composerItems };
		touchedKeys.push(
			"composerEnterSend",
			"thinkingOpen",
			"toolOpen",
			"processAutoCollapse",
			"processAutoFoldRunning",
			"selectionToolbar",
			"composerItems",
		);
		changes.push("对话：想想参数、快捷指令、回车发送、过程折叠与输入框工具条已恢复默认");
	}
	if (inc("ui")) {
		nextCp.sessionsPerProject = CLIENT_PREFS_DEFAULTS.sessionsPerProject;
		nextCp.appbarTempChat = CLIENT_PREFS_DEFAULTS.appbarTempChat;
		nextCp.appbarItems = { ...CLIENT_PREFS_DEFAULTS.appbarItems };
		nextCp.appbarParts = { ...CLIENT_PREFS_DEFAULTS.appbarParts };
		nextCp.statusbarItems = { ...CLIENT_PREFS_DEFAULTS.statusbarItems };
		nextCp.statusbarOrder = [...CLIENT_PREFS_DEFAULTS.statusbarOrder];
		nextCp.brandShown = CLIENT_PREFS_DEFAULTS.brandShown;
		nextCp.brandLogoShown = CLIENT_PREFS_DEFAULTS.brandLogoShown;
		nextCp.brandMode = CLIENT_PREFS_DEFAULTS.brandMode;
		nextCp.brandName = CLIENT_PREFS_DEFAULTS.brandName;
		nextCp.splitChatSide = CLIENT_PREFS_DEFAULTS.splitChatSide;
		touchedKeys.push(
			"sessionsPerProject",
			"appbarTempChat",
			"appbarItems",
			"appbarParts",
			"statusbarItems",
			"statusbarOrder",
			"brandShown",
			"brandLogoShown",
			"brandMode",
			"brandName",
			"splitChatSide",
		);
		changes.push("界面：侧栏会话条数、顶栏、底部状态栏、顶栏名称与分栏方向已恢复默认");
	}
	if (inc("shortcuts")) {
		nextCp.shortcuts = { ...SHORTCUT_DEFAULTS };
		touchedKeys.push("shortcuts");
		changes.push("快捷键：全部快捷键已恢复默认绑定");
	}

	if (touchedKeys.length > 0) {
		nextCp.rev = (current.clientPrefs?.rev ?? 0) + 1;
		nextCp.touchedKeys = touchedKeys;
		settingsPatch.clientPrefs = nextCp;
	}
	return { settingsPatch, changes };
}

/** 统一执行入口：Pi 扩展、MCP 桥、HTTP `/api/settings` 均复用此函数 */
export async function executeSettingsAction(
	port: SettingsToolPort | null,
	params: SettingsActionParams,
): Promise<SettingsActionResult> {
	if (!port) {
		return { ok: false, text: "设置服务尚未就绪，请稍后再试" };
	}
	const action = (typeof params.action === "string" ? params.action.trim().toLowerCase() : "") || "read";
	const section = normalizeSection(params.section);
	const catalog = port.listEngines();
	const before = port.readSettings();

	if (action === "read") {
		return {
			ok: true,
			text: formatReadReport(before, catalog, section),
			data: {
				section,
				settings: before,
				engines: catalog,
				defaults: {
					appearance: DEFAULT_APPEARANCE,
					clientPrefs: CLIENT_PREFS_DEFAULTS,
				},
			},
		};
	}

	if (action === "reset") {
		const { settingsPatch, changes } = buildResetPatch(section, before);
		const after = await port.applyPatch(settingsPatch);
		return {
			ok: true,
			text: [`已恢复默认设置（${section}）：`, ...changes.map((c) => `- ${c}`), "", "（浏览器约 1 秒内自动生效，无需刷新。）"].join(
				"\n",
			),
			data: { section, changes, settings: after },
		};
	}

	if (action !== "set") {
		return { ok: false, text: `未知 action：${action}（可用：read / set / reset）` };
	}

	const rawPatch = extractPatchObject(params);
	if (!rawPatch || Object.keys(rawPatch).length === 0) {
		return { ok: false, text: "缺少要修改的设置项：请传入 patch 对象（例如 { theme: \"dark\", chatPx: 16 }）" };
	}

	const settingsPatch: Partial<SettingsView> = {};
	const appearancePatch: Partial<AppearanceView> = {};
	const cpPatch: Record<string, unknown> = {};
	const errors: string[] = [];
	const diffs: string[] = [];

	// --- 1. Agent 白名单与显示顺序 ---
	const allEngineNames = catalog.map((e) => e.name);
	if ("engineOrder" in rawPatch) {
		const rawOrder = rawPatch.engineOrder;
		if (rawOrder === "default" || (Array.isArray(rawOrder) && rawOrder.length === 0)) {
			settingsPatch.engineOrder = [];
		} else if (Array.isArray(rawOrder)) {
			const resolvedOrder: string[] = [];
			for (const item of rawOrder) {
				if (typeof item !== "string") continue;
				const matched = resolveEngineName(item, catalog);
				if (!matched) errors.push(`未知引擎：${item}`);
				else if (!resolvedOrder.includes(matched)) resolvedOrder.push(matched);
			}
			if (resolvedOrder.length === 0) {
				errors.push("engineOrder 至少需要包含一个有效引擎名称（或传空数组 [] 恢复默认）");
			} else {
				settingsPatch.engineOrder = resolvedOrder;
			}
		} else {
			errors.push("engineOrder 必须是引擎名称数组（空数组表示恢复默认顺序）");
		}
	}
	if ("enabledEngines" in rawPatch) {
		const rawVal = rawPatch.enabledEngines;
		if (rawVal === "all" || (Array.isArray(rawVal) && rawVal.length === 0)) {
			settingsPatch.enabledEngines = [];
		} else if (Array.isArray(rawVal)) {
			const resolved: string[] = [];
			for (const item of rawVal) {
				if (typeof item !== "string") continue;
				const matched = resolveEngineName(item, catalog);
				if (!matched) errors.push(`未知引擎：${item}`);
				else if (!resolved.includes(matched)) resolved.push(matched);
			}
			if (resolved.length === 0) {
				errors.push("至少需要保留一个可用的 Agent 引擎");
			} else {
				const allSelected = allEngineNames.length > 0 && allEngineNames.every((n) => resolved.includes(n));
				settingsPatch.enabledEngines = allSelected ? [] : resolved;
				// 未单独传 engineOrder 时，若全选顺序不同于注册表顺序或原本已有 engineOrder，同步保留本次指定顺序
				if (!("engineOrder" in rawPatch)) {
					const hasCustomAllOrder =
						allSelected && resolved.some((name, idx) => name !== allEngineNames[idx]);
					if (hasCustomAllOrder) {
						settingsPatch.engineOrder = resolved;
					} else if (before.engineOrder && before.engineOrder.length > 0) {
						settingsPatch.engineOrder = [
							...resolved,
							...before.engineOrder.filter((n) => !resolved.includes(n)),
						];
					}
				}
			}
		} else {
			errors.push("enabledEngines 必须是引擎名称数组（空数组表示全部启用）");
		}
	} else if ("enableEngines" in rawPatch || "disableEngines" in rawPatch) {
		const currentSet = new Set(effectiveEngines(before, catalog));
		if (Array.isArray(rawPatch.enableEngines)) {
			for (const item of rawPatch.enableEngines) {
				if (typeof item !== "string") continue;
				const matched = resolveEngineName(item, catalog);
				if (!matched) errors.push(`未知引擎：${item}`);
				else currentSet.add(matched);
			}
		}
		if (Array.isArray(rawPatch.disableEngines)) {
			for (const item of rawPatch.disableEngines) {
				if (typeof item !== "string") continue;
				const matched = resolveEngineName(item, catalog);
				if (!matched) errors.push(`未知引擎：${item}`);
				else currentSet.delete(matched);
			}
		}
		if (currentSet.size === 0) {
			errors.push("至少需要保留一个可用的 Agent 引擎");
		} else {
			const orderBase = settingsPatch.engineOrder ?? before.engineOrder ?? [];
			const orderedList =
				orderBase.length > 0
					? [
							...orderBase.filter((n) => currentSet.has(n)),
							...[...currentSet].filter((n) => !orderBase.includes(n)),
						]
					: [...currentSet];
			const allSelected = allEngineNames.length > 0 && allEngineNames.every((n) => currentSet.has(n));
			settingsPatch.enabledEngines = allSelected ? [] : orderedList;
		}
	}

	// --- 2. 对话服务端设置 ---
	if ("thinkCount" in rawPatch) {
		const n = Number(rawPatch.thinkCount);
		if (!Number.isFinite(n)) errors.push("thinkCount 必须是数字（1–8）");
		else settingsPatch.thinkCount = n;
	}
	if ("thinkTimeoutSec" in rawPatch) {
		const n = Number(rawPatch.thinkTimeoutSec);
		if (!Number.isFinite(n)) errors.push("thinkTimeoutSec 必须是数字（5–180）");
		else settingsPatch.thinkTimeoutSec = n;
	}
	if ("quickPhrases" in rawPatch) {
		if (!Array.isArray(rawPatch.quickPhrases)) errors.push("quickPhrases 必须是数组");
		else settingsPatch.quickPhrases = rawPatch.quickPhrases as SettingsView["quickPhrases"];
	}

	// --- 3. 外观字号（appearance） ---
	if ("chatPx" in rawPatch) {
		const n = Number(rawPatch.chatPx);
		if (!Number.isFinite(n)) errors.push("chatPx 必须是数字（2–50，双数）");
		else appearancePatch.chatPx = n;
	}
	if ("projectPx" in rawPatch) {
		const n = Number(rawPatch.projectPx);
		if (!Number.isFinite(n)) errors.push("projectPx 必须是数字（2–30，双数）");
		else appearancePatch.projectPx = n;
	}
	if ("sessionPx" in rawPatch) {
		const n = Number(rawPatch.sessionPx);
		if (!Number.isFinite(n)) errors.push("sessionPx 必须是数字（2–30，双数）");
		else appearancePatch.sessionPx = n;
	}
	if (Object.keys(appearancePatch).length > 0) {
		settingsPatch.appearance = normalizeAppearance(appearancePatch, before.appearance ?? DEFAULT_APPEARANCE);
	}

	// --- 4. 本机偏好覆盖包（clientPrefs） ---
	if ("theme" in rawPatch) {
		const parsed = parseThemeValue(rawPatch.theme);
		if (!parsed) {
			errors.push(`未知主题：${String(rawPatch.theme)}（可选：${THEME_OPTIONS.map((t) => t.id).join(" / ")}）`);
		} else {
			cpPatch.theme = parsed;
		}
	}
	if ("language" in rawPatch) {
		const parsed = parseLanguageValue(rawPatch.language);
		if (!parsed) errors.push(`未知语言：${String(rawPatch.language)}（可选：zh / en）`);
		else {
			cpPatch.language = parsed;
			settingsPatch.uiLanguage = parsed;
		}
	}
	if ("chatWidthPx" in rawPatch) {
		const parsed = parseChatWidthValue(rawPatch.chatWidthPx);
		if (parsed === null) errors.push("chatWidthPx 必须是数字（0=满宽，或 360–2400）或 narrow/normal/wide/full");
		else cpPatch.chatWidthPx = parsed;
	}
	if ("terminalFontPx" in rawPatch) {
		const n = Number(rawPatch.terminalFontPx);
		if (!Number.isFinite(n)) errors.push("terminalFontPx 必须是数字（8–24）");
		else cpPatch.terminalFontPx = Math.min(24, Math.max(8, Math.round(n)));
	}
	if ("chatImageMaxWidth" in rawPatch) {
		const parsed = parseChatImageWidthValue(rawPatch.chatImageMaxWidth);
		if (parsed === null) errors.push("chatImageMaxWidth 必须是数字（0=原尺寸，或 160–1200）或 s/m/l/xl/natural");
		else cpPatch.chatImageMaxWidth = parsed;
	}
	if ("sessionsPerProject" in rawPatch) {
		const n = Number(rawPatch.sessionsPerProject);
		if (!Number.isFinite(n)) errors.push("sessionsPerProject 必须是数字（1–50）");
		else cpPatch.sessionsPerProject = Math.min(50, Math.max(1, Math.round(n)));
	}

	const boolFields = [
		"composerEnterSend",
		"thinkingOpen",
		"toolOpen",
		"processAutoCollapse",
		"processAutoFoldRunning",
		"selectionToolbar",
		"appbarTempChat",
		"brandShown",
		"brandLogoShown",
	] as const;
	for (const key of boolFields) {
		if (key in rawPatch) {
			if (typeof rawPatch[key] !== "boolean") errors.push(`${key} 必须是布尔值 true / false`);
			else cpPatch[key] = rawPatch[key];
		}
	}

	if ("brandMode" in rawPatch) {
		if (rawPatch.brandMode !== "brand" && rawPatch.brandMode !== "engine") {
			errors.push("brandMode 必须是 brand 或 engine");
		} else {
			cpPatch.brandMode = rawPatch.brandMode;
		}
	}
	if ("brandName" in rawPatch) {
		if (typeof rawPatch.brandName !== "string") errors.push("brandName 必须是字符串");
		else cpPatch.brandName = rawPatch.brandName;
	}
	if ("splitChatSide" in rawPatch) {
		if (rawPatch.splitChatSide !== "left" && rawPatch.splitChatSide !== "right") {
			errors.push("splitChatSide 必须是 left 或 right");
		} else {
			cpPatch.splitChatSide = rawPatch.splitChatSide;
		}
	}
	for (const mapKey of ["appbarItems", "appbarParts", "composerItems", "statusbarItems", "shortcuts"] as const) {
		if (mapKey in rawPatch) {
			if (typeof rawPatch[mapKey] !== "object" || rawPatch[mapKey] === null || Array.isArray(rawPatch[mapKey])) {
				errors.push(`${mapKey} 必须是键值对象`);
			} else {
				cpPatch[mapKey] = rawPatch[mapKey];
			}
		}
	}
	if ("statusbarOrder" in rawPatch) {
		if (!Array.isArray(rawPatch.statusbarOrder)) errors.push("statusbarOrder 必须是数组");
		else cpPatch.statusbarOrder = rawPatch.statusbarOrder;
	}

	if (errors.length > 0) {
		return { ok: false, text: `参数校验失败：\n${errors.map((e) => `- ${e}`).join("\n")}` };
	}

	if (Object.keys(cpPatch).length > 0) {
		const nextRev = (before.clientPrefs?.rev ?? 0) + 1;
		settingsPatch.clientPrefs = normalizeClientPrefs(
			{ ...cpPatch, rev: nextRev, touchedKeys: Object.keys(cpPatch) },
			before.clientPrefs ?? null,
		);
	}

	if (Object.keys(settingsPatch).length === 0) {
		return { ok: false, text: "未识别到任何可修改的设置字段，请先调用 app_settings(action=\"read\") 查看支持的字段名。" };
	}

	const after = await port.applyPatch(settingsPatch);

	// 生成清晰可核对的「改前 → 改后」差异
	if ("enabledEngines" in settingsPatch) {
		const prev = before.enabledEngines.length === 0 ? "全部" : before.enabledEngines.join("、");
		const next = after.enabledEngines.length === 0 ? "全部" : after.enabledEngines.join("、");
		diffs.push(`可用 Agent：${prev} → ${next}`);
	}
	if ("engineOrder" in settingsPatch) {
		const prev = before.engineOrder && before.engineOrder.length > 0 ? before.engineOrder.join("、") : "默认";
		const next = after.engineOrder && after.engineOrder.length > 0 ? after.engineOrder.join("、") : "默认";
		diffs.push(`引擎显示顺序：${prev} → ${next}`);
	}
	if ("thinkCount" in settingsPatch) {
		diffs.push(`想想条数：${before.thinkCount} → ${after.thinkCount}`);
	}
	if ("thinkTimeoutSec" in settingsPatch) {
		diffs.push(`想想超时：${before.thinkTimeoutSec}s → ${after.thinkTimeoutSec}s`);
	}
	if ("quickPhrases" in settingsPatch) {
		diffs.push(`快捷指令：已更新为 ${after.quickPhrases.length} 条`);
	}
	if ("appearance" in settingsPatch) {
		const bApp = before.appearance ?? DEFAULT_APPEARANCE;
		const aApp = after.appearance ?? DEFAULT_APPEARANCE;
		if ("chatPx" in appearancePatch) diffs.push(`聊天正文字号：${bApp.chatPx}px → ${aApp.chatPx}px`);
		if ("projectPx" in appearancePatch) diffs.push(`侧栏项目名字号：${bApp.projectPx}px → ${aApp.projectPx}px`);
		if ("sessionPx" in appearancePatch) diffs.push(`侧栏会话名字号：${bApp.sessionPx}px → ${aApp.sessionPx}px`);
	}
	if (Object.keys(cpPatch).length > 0 && after.clientPrefs) {
		const bCp = before.clientPrefs;
		const aCp = after.clientPrefs;
		const showSimple = (
			label: string,
			key: keyof Omit<ClientPrefsView, "rev" | "touchedKeys">,
			fmt?: (v: unknown) => string,
		) => {
			if (!(key in cpPatch)) return;
			const format = fmt ?? ((v: unknown) => String(v));
			const prev = bCp?.[key] !== undefined ? format(bCp[key]) : `${format(CLIENT_PREFS_DEFAULTS[key])}（默认）`;
			const next = aCp[key] !== undefined ? format(aCp[key]) : "（默认）";
			diffs.push(`${label}：${prev} → ${next}`);
		};
		showSimple("主题", "theme", (v) => {
			const found = THEME_OPTIONS.find((t) => t.id === v);
			return found ? `${found.id}（${found.name}）` : String(v);
		});
		showSimple("语言", "language");
		showSimple("聊天内容宽度", "chatWidthPx", (v) => (v === 0 ? "满宽(0)" : `${v}px`));
		showSimple("终端字号", "terminalFontPx", (v) => `${v}px`);
		showSimple("图片最大宽度", "chatImageMaxWidth", (v) => (v === 0 ? "原尺寸(0)" : `${v}px`));
		showSimple("每项目显示会话数", "sessionsPerProject");
		showSimple("回车发送", "composerEnterSend");
		showSimple("思考块默认展开", "thinkingOpen");
		showSimple("工具卡默认展开", "toolOpen");
		showSimple("跑完自动折叠过程", "processAutoCollapse");
		showSimple("跑时自动折叠过程", "processAutoFoldRunning");
		showSimple("划词标注浮层", "selectionToolbar");
		showSimple("顶栏临时会话按钮", "appbarTempChat");
		showSimple("顶栏显示名称", "brandShown");
		showSimple("顶栏显示 Logo", "brandLogoShown");
		showSimple("顶栏名称模式", "brandMode");
		showSimple("顶栏自定义名称", "brandName", (v) => JSON.stringify(v));
		showSimple("分栏方向", "splitChatSide");
		if ("appbarItems" in cpPatch) diffs.push(`顶栏入口显隐：${JSON.stringify(cpPatch.appbarItems)}`);
		if ("appbarParts" in cpPatch) diffs.push(`顶栏文字/图标：${JSON.stringify(cpPatch.appbarParts)}`);
		if ("composerItems" in cpPatch) diffs.push(`输入框工具条：${JSON.stringify(cpPatch.composerItems)}`);
		if ("statusbarItems" in cpPatch) diffs.push(`底部状态栏显隐：${JSON.stringify(cpPatch.statusbarItems)}`);
		if ("statusbarOrder" in cpPatch) diffs.push(`底部状态栏顺序：${JSON.stringify(aCp.statusbarOrder)}`);
		if ("shortcuts" in cpPatch) diffs.push(`快捷键：${JSON.stringify(cpPatch.shortcuts)}`);
	}

	return {
		ok: true,
		text: [
			"已更新工作台设置：",
			...diffs.map((line) => `- ${line}`),
			"",
			"（已落盘并推送到浏览器，约 1 秒内实时生效，无需刷新。）",
		].join("\n"),
		data: {
			changes: diffs,
			settings: after,
		},
	};
}
