/**
 * 子代理模板（常驻专家库）与通用权限底座：**配置就是真相**，落盘在自己能看见的目录里。
 *
 * 设计原则（权限与业务角色解耦）：
 *   - 工作台默认采用「按需动态组队」：不再内置写死的研发三席（explore / coder / qa），
 *     总指挥可根据当下任务（调研、策划、写作、运营、分析、开发等）现场决定角色名与人设；
 *   - 底层安全护栏由领域中立的 2 档权限底座（`CAPABILITY_TIERS`：`readonly` / `execute`）统一提供；
 *   - 用户高频复用的角色可保存为「常驻专家模板」落盘到 `~/.pop-agent/agents/*.md`
 *     （frontmatter 描述工具白名单与模型，正文为系统指令，可直接编辑或进 git）；
 *   - 启停 / 并发数落 `agents/settings.json`，且只动我们自己那一个键。
 *
 * 这个模块**不 import 任何 SDK**：宿主（面板 / 运行时）与引擎（起子会话）都读同一份磁盘事实。
 */
import { tempPathFor } from "../util/atomic-write.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	BotAvatar,
	BotWorkspaceMode,
	SubagentProfileView,
	SubagentSettingsView,
} from "../protocol.js";
import { canonicalCwd } from "../util/canonical-cwd.js";

/** 运行时用的一份模板（引擎要的就是这几个字段） */
export type SubagentProfileSpec = {
	id: string;
	label: string;
	description: string;
	/**
	 * 可选英文描述（保留协议字段兼容）。
	 */
	descriptionEn?: string;
	systemPrompt: string;
	/** 常驻 Bot 的独立性格 / 沟通姿态 / 原则（落盘在 `~/.pop-agent/agents/<id>/SOUL.md`） */
	soul?: string;
	/** 几何核心轮廓 ID（如 circle / squircle / hexagon / diamond / shield / triangle / sigil） */
	shape?: string;
	tools: string[];
	/** 常驻 Bot 执行引擎（如 pi / agy / codex / claude；缺省走 pi） */
	engine?: string;
	model?: string;
	thinking?: string;
	maxTurns?: number;
	enabled: boolean;
	builtin: boolean;
	/** 是否在左侧 Bots 栏显示为可直聊的常驻 Bot */
	showInSidebar?: boolean;
	/** 是否允许被主会话作为子代理委派（缺省沿用 enabled） */
	allowAsSubagent?: boolean;
	/** 外观头像（BotFace 或自定义 Emoji） */
	avatar?: BotAvatar;
	/** 工作目录策略 */
	workspaceMode?: BotWorkspaceMode;
	/** 固定工作目录 */
	workspace?: string;
	/** 优先技能名称 */
	skills?: string[];
	/** 允许的 MCP 名称 */
	mcps?: string[];
	/** 空白迎宾页上的快捷开场白 */
	starterPrompts?: string[];
};

/** 领域无关的底层权限档位：决定临时动态角色能碰哪些工具，与具体行业/职业解耦 */
export type CapabilityTierId = "readonly" | "execute";

export type CapabilityTierSpec = {
	id: CapabilityTierId;
	label: string;
	labelEn: string;
	description: string;
	descriptionEn: string;
	tools: readonly string[];
	thinking?: string;
	maxTurns: number;
};

/** 子代理能选的工具（面板的勾选框就是这一份，顺序即显示顺序） */
export const SUBAGENT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export const CAPABILITY_TIERS: Record<CapabilityTierId, CapabilityTierSpec> = {
	readonly: {
		id: "readonly",
		label: "只读调研",
		labelEn: "Read-only",
		description: "只读检索、阅读分析、信息归纳与独立审校（不修改文件、不执行变更命令）",
		descriptionEn: "Read-only research, reading, analysis, synthesis, and independent review (no file edits or mutating commands)",
		tools: ["read", "grep", "find", "ls"],
		thinking: "low",
		maxTurns: 20,
	},
	execute: {
		id: "execute",
		label: "读写执行",
		labelEn: "Execute",
		description: "可读写文件、生成文档/数据/代码产出、执行脚本命令并自检结果",
		descriptionEn: "Can read/write files, produce deliverables/documents/code, run commands, and verify outputs",
		tools: [...SUBAGENT_TOOLS],
		maxTurns: 40,
	},
};

/** 根据显式档位或角色名称语义推断最合适的权限档位（默认给 execute，明确的调研/审校类归 readonly） */
export function resolveCapabilityTier(
	capability: string | undefined,
	roleHint?: string,
): CapabilityTierSpec {
	const cap = (capability ?? "").trim().toLowerCase();
	if (cap === "readonly" || cap === "read-only" || cap === "read" || cap === "ro") {
		return CAPABILITY_TIERS.readonly;
	}
	if (cap === "execute" || cap === "write" || cap === "rw" || cap === "readwrite" || cap === "read-write") {
		return CAPABILITY_TIERS.execute;
	}
	const hint = (roleHint ?? "").trim().toLowerCase();
	if (
		hint === "explore" ||
		hint === "plan" ||
		hint === "research" ||
		hint === "researcher" ||
		hint === "scout" ||
		hint === "audit" ||
		hint === "auditor" ||
		hint === "review" ||
		hint === "reviewer" ||
		/调研|侦察|分析|检索|审校|审查|评审|复核|只读/.test(hint)
	) {
		return CAPABILITY_TIERS.readonly;
	}
	return CAPABILITY_TIERS.execute;
}

const SETTINGS_KEY = "pop-agent";
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHAPE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** 默认不预置任何固定职业角色（全部按当下任务动态生成；用户可按需保存常驻专家模板） */
const DEFAULTS: SubagentProfileSpec[] = [];

function agentsDir(agentDir: string): string {
	return join(agentDir, "agents");
}

function agentsSettingsPath(agentDir: string): string {
	return join(agentsDir(agentDir), "settings.json");
}

function profileSoulPath(agentDir: string, id: string): string {
	return join(agentsDir(agentDir), id, "SOUL.md");
}

function normalizeShape(value: string | undefined): string | undefined {
	const trimmed = value?.trim().toLowerCase() ?? "";
	return trimmed && SHAPE_ID_RE.test(trimmed) ? trimmed : undefined;
}

function readProfileSoul(agentDir: string, id: string): string | undefined {
	if (!PROFILE_ID_RE.test(id)) return undefined;
	const path = profileSoulPath(agentDir, id);
	if (!existsSync(path)) return undefined;
	try {
		const text = readFileSync(path, "utf8").trim();
		return text === "" ? undefined : text;
	} catch {
		return undefined;
	}
}

/** 拼装常驻 Bot 的系统提示词：存在独立 SOUL.md 人设时置于 Role Instructions 之前 */
export function composeProfileSystemPrompt(profile: { soul?: string; systemPrompt: string }): string {
	const soul = profile.soul?.trim() ?? "";
	const instructions = profile.systemPrompt.trim();
	if (soul === "") return instructions;
	return `## Persona (SOUL.md)\n${soul}\n\n## Role Instructions\n${instructions}`;
}

// ---------------------------------------------------------------------------
// frontmatter：只认我们写的那几个键（够用、不引 yaml 依赖）
// ---------------------------------------------------------------------------

type RawFrontmatter = Record<string, string>;

function parseFrontmatter(text: string): { meta: RawFrontmatter; body: string } {
	const normalized = text.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return { meta: {}, body: normalized.trim() };
	const end = normalized.indexOf("\n---", 4);
	if (end < 0) return { meta: {}, body: normalized.trim() };
	const block = normalized.slice(4, end);
	const body = normalized
		.slice(end + 4)
		.replace(/^\n+/, "")
		.trim();
	const meta: RawFrontmatter = {};
	let lastKey = "";
	for (const line of block.split("\n")) {
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		// 续行（YAML 的 `|` 折叠块）：并进上一行的值
		if (/^\s+/.test(line) && lastKey !== "") {
			meta[lastKey] = `${meta[lastKey]} ${line.trim()}`.trim();
			continue;
		}
		const at = line.indexOf(":");
		if (at < 0) continue;
		const key = line.slice(0, at).trim().toLowerCase();
		let value = line.slice(at + 1).trim();
		if (value === "|" || value === ">" || value === "|-") value = "";
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		meta[key] = value;
		lastKey = key;
	}
	return { meta, body };
}

function listOf(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.replace(/^\[/, "")
		.replace(/\]$/, "")
		.split(",")
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
}

function parseJsonStringList(value: string | undefined): string[] {
	if (!value) return [];
	const trimmed = value.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed)) {
				return parsed
					.filter((item): item is string => typeof item === "string")
					.map((item) => item.trim())
					.filter(Boolean);
			}
		} catch {
			// 回落到逗号分隔解析
		}
	}
	return listOf(trimmed);
}

function parseBoolOpt(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const v = value.trim().toLowerCase();
	if (v === "") return undefined;
	if (/^(true|1|on|yes)$/.test(v)) return true;
	if (/^(false|0|off|no)$/.test(v)) return false;
	return undefined;
}

function profileFromFile(file: string, text: string): SubagentProfileSpec | null {
	const { meta, body } = parseFrontmatter(text);
	const id = (meta.name ?? meta.id ?? "").trim() || file.replace(/\.md$/i, "");
	if (id === "") return null;
	const tools = listOf(meta.tools);
	const shape = normalizeShape(meta.shape);
	const showInSidebar = parseBoolOpt(meta.show_in_sidebar ?? meta.sidebar_bot);
	const allowAsSubagent = parseBoolOpt(meta.allow_as_subagent);
	const rawMode = (meta.workspace_mode ?? "").trim();
	const workspaceMode: BotWorkspaceMode | undefined =
		rawMode === "follow_active" || rawMode === "fixed" || rawMode === "worktree" || rawMode === "none"
			? rawMode
			: undefined;
	const workspace = meta.workspace?.trim() ? canonicalCwd(meta.workspace.trim()) : undefined;
	const skills = listOf(meta.skills);
	const mcps = listOf(meta.mcps);
	const starterPrompts = parseJsonStringList(meta.starter_prompts);
	let avatar: BotAvatar | undefined;
	if (meta.avatar_emoji?.trim()) {
		avatar = { kind: "emoji", value: [...meta.avatar_emoji.trim()].slice(0, 2).join("") };
	} else if (shape || meta.avatar_color?.trim()) {
		avatar = {
			kind: "botface",
			shape: shape ?? "circle",
			...(meta.avatar_color?.trim() ? { color: meta.avatar_color.trim() } : {}),
		};
	}
	return {
		id,
		label: meta.display_name?.trim() || meta.displayname?.trim() || meta.label?.trim() || id,
		description: meta.description?.trim() || "",
		systemPrompt: body,
		...(shape ? { shape } : {}),
		tools: tools.length > 0 ? tools : [...SUBAGENT_TOOLS],
		...(meta.engine?.trim() ? { engine: meta.engine.trim().toLowerCase() } : {}),
		...(meta.model?.trim() ? { model: meta.model.trim() } : {}),
		...(meta.thinking?.trim() ? { thinking: meta.thinking.trim() } : {}),
		...(Number(meta.max_turns) > 0 ? { maxTurns: Number(meta.max_turns) } : {}),
		// 文件里没写 enabled 就当启用；写 false/0/off 才是关
		enabled: !/^(false|0|off|no)$/i.test((meta.enabled ?? "").trim()),
		builtin: false,
		...(showInSidebar !== undefined ? { showInSidebar } : {}),
		...(allowAsSubagent !== undefined ? { allowAsSubagent } : {}),
		...(avatar ? { avatar } : {}),
		...(workspaceMode ? { workspaceMode } : {}),
		...(workspace ? { workspace } : {}),
		...(skills.length > 0 ? { skills } : {}),
		...(mcps.length > 0 ? { mcps } : {}),
		...(starterPrompts.length > 0 ? { starterPrompts } : {}),
	};
}

function profileToMarkdown(profile: SubagentProfileSpec): string {
	const lines = ["---", `name: ${profile.id}`, `display_name: ${profile.label}`];
	lines.push(`description: ${profile.description.replace(/\n+/g, " ")}`);
	lines.push(`tools: ${profile.tools.join(", ")}`);
	if (profile.shape) lines.push(`shape: ${profile.shape}`);
	if (profile.avatar?.kind === "emoji") {
		lines.push(`avatar_emoji: ${profile.avatar.value}`);
	} else if (profile.avatar?.kind === "botface" && profile.avatar.color) {
		lines.push(`avatar_color: ${profile.avatar.color}`);
	}
	if (profile.engine) lines.push(`engine: ${profile.engine}`);
	if (profile.model) lines.push(`model: ${profile.model}`);
	if (profile.thinking) lines.push(`thinking: ${profile.thinking}`);
	if (profile.maxTurns) lines.push(`max_turns: ${profile.maxTurns}`);
	if (profile.showInSidebar !== undefined) {
		lines.push(`show_in_sidebar: ${profile.showInSidebar ? "true" : "false"}`);
	}
	if (profile.allowAsSubagent !== undefined) {
		lines.push(`allow_as_subagent: ${profile.allowAsSubagent ? "true" : "false"}`);
	}
	if (profile.workspaceMode) lines.push(`workspace_mode: ${profile.workspaceMode}`);
	if (profile.workspace) lines.push(`workspace: ${profile.workspace}`);
	if (profile.skills && profile.skills.length > 0) lines.push(`skills: ${profile.skills.join(", ")}`);
	if (profile.mcps && profile.mcps.length > 0) lines.push(`mcps: ${profile.mcps.join(", ")}`);
	if (profile.starterPrompts && profile.starterPrompts.length > 0) {
		lines.push(`starter_prompts: ${JSON.stringify(profile.starterPrompts)}`);
	}
	lines.push(`enabled: ${profile.enabled ? "true" : "false"}`, "---", "", profile.systemPrompt, "");
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 读：内置 + 用户文件（同名覆盖内置）；settings.json 管启停与并发
// ---------------------------------------------------------------------------

function readSettingsFile(agentDir: string): Record<string, unknown> {
	const path = agentsSettingsPath(agentDir);
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

export function readSubagentSettings(agentDir: string): SubagentSettingsView {
	const own = readSettingsFile(agentDir)[SETTINGS_KEY];
	const record = typeof own === "object" && own !== null ? (own as Record<string, unknown>) : {};
	const concurrency = Number(record.concurrency);
	return {
		enabled: record.enabled !== false,
		concurrency: Number.isFinite(concurrency) ? Math.min(12, Math.max(1, Math.round(concurrency))) : 4,
		reusePinnedProfiles: record.reusePinnedProfiles === true,
	};
}

/** 用户模板（读目录里所有 *.md；坏文件跳过，不让一个写坏的 md 拖垮整个列表） */
function readUserProfiles(agentDir: string): SubagentProfileSpec[] {
	const dir = agentsDir(agentDir);
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".md"));
	} catch {
		return [];
	}
	const out: SubagentProfileSpec[] = [];
	for (const name of names.sort()) {
		try {
			const profile = profileFromFile(name, readFileSync(join(dir, name), "utf8"));
			if (!profile) continue;
			const soul = readProfileSoul(agentDir, profile.id);
			out.push(soul ? { ...profile, soul } : profile);
		} catch {
			// 读不动就当没有
		}
	}
	return out;
}

/**
 * 全部模板：内置那几个**保持原位**（哪怕用户改过、已经变成同名用户文件），
 * 其余用户模板按 id 排在后面 —— 「改了一个内置模板，它就跳到列表末尾」很容易让人以为丢了。
 */
function listSubagentProfiles(agentDir: string): SubagentProfileSpec[] {
	const byId = new Map(readUserProfiles(agentDir).map((profile) => [profile.id, profile]));
	const ordered: SubagentProfileSpec[] = [];
	for (const builtin of DEFAULTS) {
		const override = byId.get(builtin.id);
		ordered.push(override ?? builtin);
		byId.delete(builtin.id);
	}
	ordered.push(...[...byId.values()].sort((left, right) => left.id.localeCompare(right.id)));
	return ordered;
}

/** 面板视图（协议形状）：多一个「有文件的才能删」的隐含语义由 builtin 表达 */
export function listSubagentProfileViews(agentDir: string): SubagentProfileView[] {
	return listSubagentProfiles(agentDir).map((profile) => ({
		id: profile.id,
		label: profile.label,
		description: profile.description,
		// 英文描述只跟「没改过的内置原句」走：用户改成自己的说法后就不该再显示内置英文
		...builtinDescriptionEn(profile),
		systemPrompt: profile.systemPrompt,
		...(profile.soul ? { soul: profile.soul } : {}),
		...(profile.shape ? { shape: profile.shape } : {}),
		tools: [...profile.tools],
		...(profile.engine ? { engine: profile.engine } : {}),
		...(profile.model ? { model: profile.model } : {}),
		...(profile.thinking ? { thinking: profile.thinking } : {}),
		...(profile.maxTurns ? { maxTurns: profile.maxTurns } : {}),
		enabled: profile.enabled,
		builtin: profile.builtin,
		...(profile.showInSidebar !== undefined ? { showInSidebar: profile.showInSidebar } : {}),
		...(profile.allowAsSubagent !== undefined ? { allowAsSubagent: profile.allowAsSubagent } : {}),
		...(profile.avatar ? { avatar: profile.avatar } : {}),
		...(profile.workspaceMode ? { workspaceMode: profile.workspaceMode } : {}),
		...(profile.workspace ? { workspace: profile.workspace } : {}),
		...(profile.skills && profile.skills.length > 0 ? { skills: [...profile.skills] } : {}),
		...(profile.mcps && profile.mcps.length > 0 ? { mcps: [...profile.mcps] } : {}),
		...(profile.starterPrompts && profile.starterPrompts.length > 0
			? { starterPrompts: [...profile.starterPrompts] }
			: {}),
	}));
}

/** 按 id 读取单个模板/Bot 规格（不存在返回 null） */
export function findSubagentProfile(agentDir: string, id: string): SubagentProfileSpec | null {
	const target = id.trim();
	if (!target) return null;
	return listSubagentProfiles(agentDir).find((profile) => profile.id === target) ?? null;
}

/**
 * 内置模板的英文描述（能对上才给）：比对的是**这一档内置模板的原始中文句**，
 * 所以「复制内置模板后一个字没改」也能拿到英文，改过就自然没了。
 */
function builtinDescriptionEn(profile: SubagentProfileSpec): { descriptionEn: string } | null {
	const builtin = DEFAULTS.find((item) => item.id === profile.id);
	if (!builtin?.descriptionEn || builtin.description !== profile.description) return null;
	return { descriptionEn: builtin.descriptionEn };
}

/** 引擎要的规格：只留启用且允许被主会话委派为子代理的模板 */
export function enabledSubagentSpecs(agentDir: string): SubagentProfileSpec[] {
	return listSubagentProfiles(agentDir).filter(
		(profile) => profile.enabled && profile.allowAsSubagent !== false,
	);
}

// ---------------------------------------------------------------------------
// 写：一个模板一个文件；settings.json 只改自己那个键（原子替换）
// ---------------------------------------------------------------------------

function writeFileAtomic(path: string, text: string): void {
	const temp = tempPathFor(path);
	writeFileSync(temp, text, { mode: 0o600 });
	renameSync(temp, path);
}

export function saveSubagentProfile(agentDir: string, input: SubagentProfileView): SubagentProfileSpec {
	const id = input.id.trim();
	if (!PROFILE_ID_RE.test(id)) throw new Error("子代理 ID 只能用字母数字与 . _ -（≤64 字符）");
	const dir = agentsDir(agentDir);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const builtin = DEFAULTS.some((profile) => profile.id === id);
	// 内置模板没有自己的文件：直接保存等于「创建一个同名覆盖」—— 允许，但要有指令正文
	const systemPrompt = input.systemPrompt.trim();
	if (systemPrompt === "") throw new Error("系统指令不能为空");
	const tools = input.tools.filter((tool) => (SUBAGENT_TOOLS as readonly string[]).includes(tool));
	const shape = normalizeShape(input.shape ?? (input.avatar?.kind === "botface" ? input.avatar.shape : undefined));
	const workspaceMode: BotWorkspaceMode | undefined =
		input.workspaceMode === "follow_active" ||
		input.workspaceMode === "fixed" ||
		input.workspaceMode === "worktree" ||
		input.workspaceMode === "none"
			? input.workspaceMode
			: undefined;
	const workspace = input.workspace?.trim() ? canonicalCwd(input.workspace.trim()) : undefined;
	const skills = input.skills?.map((s) => s.trim()).filter(Boolean);
	const mcps = input.mcps?.map((m) => m.trim()).filter(Boolean);
	const starterPrompts = input.starterPrompts
		?.map((s) => s.replace(/\s+/g, " ").trim())
		.filter(Boolean)
		.slice(0, 4);
	let avatar: BotAvatar | undefined;
	if (input.avatar?.kind === "emoji" && input.avatar.value.trim() !== "") {
		avatar = { kind: "emoji", value: [...input.avatar.value.trim()].slice(0, 2).join("") };
	} else if (input.avatar?.kind === "botface") {
		const resolvedShape = normalizeShape(input.avatar.shape) ?? shape ?? "circle";
		avatar = {
			kind: "botface",
			shape: resolvedShape,
			...(input.avatar.color?.trim() ? { color: input.avatar.color.trim() } : {}),
		};
	}
	const soulPath = profileSoulPath(agentDir, id);
	let resolvedSoul: string | undefined;
	if (typeof input.soul === "string") {
		const trimmedSoul = input.soul.trim();
		if (trimmedSoul !== "") {
			const soulDir = join(dir, id);
			if (!existsSync(soulDir)) mkdirSync(soulDir, { recursive: true, mode: 0o700 });
			writeFileAtomic(soulPath, `${trimmedSoul}\n`);
			resolvedSoul = trimmedSoul;
		} else if (existsSync(soulPath)) {
			renameSync(soulPath, `${soulPath}.deleted-${Date.now()}`);
		}
	} else {
		resolvedSoul = readProfileSoul(agentDir, id);
	}
	const profile: SubagentProfileSpec = {
		id,
		label: input.label.trim() || id,
		description: input.description.trim(),
		systemPrompt,
		...(resolvedSoul ? { soul: resolvedSoul } : {}),
		...(shape ? { shape } : {}),
		tools: tools.length > 0 ? tools : ["read"],
		...(input.engine?.trim() ? { engine: input.engine.trim().toLowerCase() } : {}),
		...(input.model?.trim() ? { model: input.model.trim() } : {}),
		...(input.thinking?.trim() ? { thinking: input.thinking.trim() } : {}),
		...(input.maxTurns && input.maxTurns > 0 ? { maxTurns: Math.min(200, Math.round(input.maxTurns)) } : {}),
		enabled: input.enabled,
		builtin,
		...(typeof input.showInSidebar === "boolean" ? { showInSidebar: input.showInSidebar } : {}),
		...(typeof input.allowAsSubagent === "boolean" ? { allowAsSubagent: input.allowAsSubagent } : {}),
		...(avatar ? { avatar } : {}),
		...(workspaceMode ? { workspaceMode } : {}),
		...((workspaceMode === "fixed" || workspaceMode === "worktree") && workspace ? { workspace } : {}),
		...(skills && skills.length > 0 ? { skills } : {}),
		...(mcps && mcps.length > 0 ? { mcps } : {}),
		...(starterPrompts && starterPrompts.length > 0 ? { starterPrompts } : {}),
	};
	writeFileAtomic(join(dir, `${id}.md`), profileToMarkdown(profile));
	return profile;
}

export function deleteSubagentProfile(agentDir: string, id: string): boolean {
	// 只删「有文件的」：内置模板没有文件，删了也无处可删 → 回一条能看懂的话。
	// 注意内置 id 若已被用户保存成同名文件，那就是有文件的，可以删（删掉等于恢复内置版本）。
	const path = join(agentsDir(agentDir), `${id}.md`);
	if (!existsSync(path)) {
		if (DEFAULTS.some((profile) => profile.id === id)) {
			throw new Error("内置模板没有可删的文件：可以停用，或改成一个自己的模板");
		}
		return false;
	}
	const deletedAt = Date.now();
	renameSync(path, `${path}.deleted-${deletedAt}`);
	if (PROFILE_ID_RE.test(id)) {
		const soulPath = profileSoulPath(agentDir, id);
		if (existsSync(soulPath)) {
			try {
				renameSync(soulPath, `${soulPath}.deleted-${deletedAt}`);
			} catch {
				// 不因 SOUL 备份失败阻断模板删除
			}
		}
	}
	return true;
}

export function writeSubagentSettings(agentDir: string, patch: Partial<SubagentSettingsView>): SubagentSettingsView {
	const dir = agentsDir(agentDir);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const current = readSettingsFile(agentDir);
	const own =
		typeof current[SETTINGS_KEY] === "object" && current[SETTINGS_KEY] !== null
			? (current[SETTINGS_KEY] as Record<string, unknown>)
			: {};
	const next = readSubagentSettings(agentDir);
	const merged = {
		...own,
		...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
		...(typeof patch.concurrency === "number" ? { concurrency: patch.concurrency } : {}),
		...(typeof patch.reusePinnedProfiles === "boolean"
			? { reusePinnedProfiles: patch.reusePinnedProfiles }
			: {}),
	};
	const settings: SubagentSettingsView = {
		enabled: merged.enabled !== false,
		concurrency: Number.isFinite(Number(merged.concurrency))
			? Math.min(12, Math.max(1, Math.round(Number(merged.concurrency))))
			: next.concurrency,
		reusePinnedProfiles: merged.reusePinnedProfiles === true,
	};
	writeFileAtomic(
		agentsSettingsPath(agentDir),
		`${JSON.stringify({ ...current, [SETTINGS_KEY]: { ...merged, ...settings } }, null, 2)}\n`,
	);
	return settings;
}
