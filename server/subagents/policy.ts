/**
 * 跨引擎子代理策略转换层（纯函数，不引任何引擎 SDK）。
 *
 * 所有引擎共用 `~/.pop-agent/agents` 下的同一套模板（`*.md`）与全局开关/并发设置（`settings.json`）：
 *   - `pi`：直接按模板起独立 SDK 子会话 + 逐工具白名单；
 *   - `claude`：映射为 `_meta.claudeCode.options.agents`（含 `tools` / `disallowedTools` / `model`）与 `Task` 启停；
 *   - `opencode`：映射为 `OPENCODE_CONFIG_CONTENT` 的 `agent.<id>`（`mode:"subagent"` + 读写/命令权限隔离）；
 *   - `agy`：映射为 `define_subagent`（含 `EnableWriteTools` / `EnableMCPTools` / `EnableSubagentTools` 按需授权 + `SystemPrompt`）与 `invoke_subagent` 规范；
 *   - `codex` / `dsh`：映射为对应引擎的子代理开关、并发提示与角色指令说明。
 */
import {
	CAPABILITY_TIERS,
	enabledSubagentSpecs,
	readSubagentSettings,
	type SubagentProfileSpec,
} from "./profile-store.js";

export type SubagentPolicy = {
	enabled: boolean;
	concurrency: number;
	/** 是否允许总指挥在按需组队时自动注入并复用已保存的常驻专家模板（默认 false） */
	reusePinnedProfiles?: boolean;
	profiles: SubagentProfileSpec[];
	/** 当前界面语言：按用户设置规范子代理动态角色起名（中文全用中文，仅英文设置用英文） */
	language?: "zh" | "en";
};

/** 实时读取当前模板库与开关；未配置目录时安全回退为关闭；默认不注入已保存模板（纯按需组队） */
export function readSubagentPolicy(agentDir: string | undefined): SubagentPolicy {
	if (!agentDir) return { enabled: false, concurrency: 4, reusePinnedProfiles: false, profiles: [] };
	const settings = readSubagentSettings(agentDir);
	const reusePinnedProfiles = settings.reusePinnedProfiles === true;
	return {
		enabled: settings.enabled,
		concurrency: settings.concurrency,
		reusePinnedProfiles,
		profiles: reusePinnedProfiles ? enabledSubagentSpecs(agentDir) : [],
	};
}

/** 模板工具集里是否包含修改仓库或执行命令的能力 */
export function hasWriteCapability(tools: readonly string[]): boolean {
	return tools.some((tool) => tool === "bash" || tool === "edit" || tool === "write");
}

function compactPrompt(prompt: string, maxChars = 600): string {
	const cleaned = prompt.replace(/\s+/g, " ").trim();
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars)}…`;
}

function combinedProfilePrompt(profile: SubagentProfileSpec): string {
	const rawSoul = (profile as { soul?: unknown }).soul;
	const soul = typeof rawSoul === "string" ? rawSoul.trim() : "";
	const sys = profile.systemPrompt.trim();
	if (soul && sys) return `${soul}\n\n${sys}`;
	return soul || sys;
}

// ---------------------------------------------------------------------------
// Antigravity (`agy acp`)
// ---------------------------------------------------------------------------

function agyModelHint(model: string | undefined): string | null {
	if (!model) return null;
	const lower = model.toLowerCase();
	if (lower.includes("flash_lite") || lower.includes("flash-lite") || lower.includes("lite")) return "flash_lite";
	if (lower.includes("flash")) return "flash";
	if (lower.includes("pro") || lower.includes("opus")) return "pro";
	return null;
}

export function agySubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled) {
		return [
			"## Subagents (Disabled)",
			"Subagents are currently disabled in the user's workspace settings.",
			"Do NOT call `invoke_subagent` or `define_subagent`; complete tasks directly in this session.",
		].join("\n");
	}
	const lines = policy.profiles.map((profile) => {
		const writable = hasWriteCapability(profile.tools);
		const model = agyModelHint(profile.model);
		const attrs = [
			writable
				? "EnableWriteTools: true"
				: "read-only by instruction; set EnableWriteTools: true if shell/search commands are needed",
			...(model ? [`Model: "${model}"`] : []),
		].join(", ");
		return [
			`- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label} [${attrs}]`,
			`  SystemPrompt: ${compactPrompt(combinedProfilePrompt(profile))}`,
		].join("\n");
	});
	const lang = policy.language ?? "zh";
	const roleNamingRule =
		lang === "en"
			? "- Role naming (English UI): `define_subagent`'s `Name` must be a short ASCII identifier (e.g. `ui-refiner`), and `invoke_subagent`'s `Role` must use a concise English role name (e.g. `UI Refiner`, `Researcher`, `Planner`, `Data Analyst`, `Reviewer`, or `UI Refiner: Polish strip header`) — the workspace UI extracts and displays the role name from `Role`."
			: "- 角色起名规范（中文界面）：`define_subagent` 的 `Name` 因底层协议限制须为简短英文/数字标识（如 `ui-refiner`），但调用 `invoke_subagent` 时 `Role` **必须使用简洁中文角色名**，且岗位名严格为 **2–4 字纯职能短称呼**（如 `竞品调研`、`代码审查`、`安全复核`、`前端微调`、`方案策划`，或「`代码审查：排查拍卖并发逻辑`」把具体任务写在冒号后）；**严禁把具体业务名/模块名拼进角色名**，禁止在 `Role` 中填英文 slug 或英文职位名；工作台 UI 会优先提取并展示 `Role` 中的中文角色名。";
	return [
		"## On-Demand Subagents",
		`Subagents are enabled (run at most ${policy.concurrency} subagent(s) concurrently; live progress cards and topology nodes appear in the user's workspace).`,
		"Assemble specialist roles dynamically to match the user's actual domain (research, writing, planning, operations, data analysis, design, or coding):",
		"- Call `define_subagent` on demand with a task-specific `Name`, `Description`, `SystemPrompt`, and grant any permissions the task needs: `EnableWriteTools: true` (file read/write + `run_command` terminal commands), `EnableMCPTools: true` (when MCP tools are needed), and `EnableSubagentTools: true` (when the subagent needs to spawn nested subagents), then launch it via `invoke_subagent({ TypeName, Role, Prompt })`.",
		"- Important Antigravity permission rule: setting `EnableWriteTools: false` ALSO removes `run_command` (and subagents have no separate `ls`/`grep`/`find` tools), which blocks codebase search, directory traversal, CLI inspection, and troubleshooting. Therefore, set `EnableWriteTools: true` for ANY role that needs read-only or mutating commands, directory search, tests, CLI/scripts, or file edits — including research, code review, auditing, and verification roles. If a role must not modify files, enforce that explicitly in `SystemPrompt` (e.g. \"Do NOT edit or write files\") instead of stripping tools; only consider `EnableWriteTools: false` when you are certain the subagent only needs `read_file` on known paths.",
		roleNamingRule,
		`- Respect the concurrency cap (${policy.concurrency}): launch independent workstreams in parallel up to ${policy.concurrency} at a time.`,
		...(lines.length > 0
			? [
					"",
					"Optional user-pinned specialist templates (NOT pre-registered in Antigravity — you MUST call `define_subagent` with the template's `Name`, `Description`, `SystemPrompt`, and `EnableWriteTools` first before invoking it; NEVER pass a template id directly to `invoke_subagent` without defining it first):",
					...lines,
				]
			: []),
	].join("\n");
}

// ---------------------------------------------------------------------------
// Claude Code (`claude-code-acp`)
// ---------------------------------------------------------------------------

function claudeModelAlias(model: string | undefined): "opus" | "sonnet" | "haiku" | undefined {
	if (!model) return undefined;
	const lower = model.toLowerCase();
	if (lower.includes("opus")) return "opus";
	if (lower.includes("haiku")) return "haiku";
	if (lower.includes("sonnet")) return "sonnet";
	return undefined;
}

/** 把面板勾选的 7 类工具映射为 Claude Code + ACP 的真实工具白名单与黑名单 */
function claudeToolRules(tools: readonly string[]): { tools: string[]; disallowedTools: string[] } {
	const set = new Set(tools);
	const allowed: string[] = [];
	const disallowed: string[] = ["Task", "Agent", "AskUserQuestion"];

	if (set.has("read")) allowed.push("Read", "NotebookRead", "mcp__acp__Read");
	else disallowed.push("Read", "NotebookRead", "mcp__acp__Read");

	if (set.has("grep")) allowed.push("Grep");
	else disallowed.push("Grep");

	if (set.has("find") || set.has("ls")) allowed.push("Glob", "LS");
	else disallowed.push("Glob", "LS");

	if (set.has("bash")) {
		allowed.push("Bash", "BashOutput", "KillShell", "mcp__acp__Bash", "mcp__acp__BashOutput", "mcp__acp__KillShell");
	} else {
		disallowed.push(
			"Bash",
			"BashOutput",
			"KillShell",
			"mcp__acp__Bash",
			"mcp__acp__BashOutput",
			"mcp__acp__KillShell",
		);
	}

	if (set.has("edit")) allowed.push("Edit", "NotebookEdit", "mcp__acp__Edit");
	else disallowed.push("Edit", "NotebookEdit", "mcp__acp__Edit");

	if (set.has("write")) allowed.push("Write", "mcp__acp__Write");
	else disallowed.push("Write", "mcp__acp__Write");

	return { tools: allowed, disallowedTools: disallowed };
}

/** 生成传给 `_meta.claudeCode.options` 的子代理配置（始终注册领域中立的 readonly/execute 权限底座，再叠加用户常驻模板） */
export function claudeSubagentOptions(policy: SubagentPolicy): Record<string, unknown> {
	if (!policy.enabled) {
		return { disallowedTools: ["Task", "Agent"] };
	}
	const agents: Record<string, Record<string, unknown>> = {};
	for (const tier of Object.values(CAPABILITY_TIERS)) {
		const rules = claudeToolRules(tier.tools);
		agents[tier.id] = {
			description: `${tier.labelEn}: ${tier.descriptionEn}`,
			prompt:
				tier.id === "readonly"
					? "Act as the on-demand read-only specialist defined in the task prompt (research, analysis, synthesis, or independent review). Never edit files or run mutating commands."
					: "Act as the on-demand execution specialist defined in the task prompt. Complete the assigned deliverable thoroughly and verify your output.",
			tools: rules.tools,
			disallowedTools: rules.disallowedTools,
		};
	}
	for (const profile of policy.profiles) {
		const rules = claudeToolRules(profile.tools);
		const model = claudeModelAlias(profile.model);
		agents[profile.id] = {
			description: `${profile.label}: ${profile.description || profile.label}`.trim(),
			prompt: combinedProfilePrompt(profile),
			tools: rules.tools,
			disallowedTools: rules.disallowedTools,
			...(model ? { model } : {}),
		};
	}
	return { agents };
}

export function claudeSubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled) {
		return "## Subagents (Disabled)\nSubagents are disabled in workspace settings. Do not attempt to delegate to subagents.";
	}
	const tiers = Object.values(CAPABILITY_TIERS)
		.map((tier) => `- \`${tier.id}\` (${tier.labelEn}): ${tier.descriptionEn}`)
		.join("\n");
	const pinned = policy.profiles
		.map((profile) => `- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label}`)
		.join("\n");
	const lang = policy.language ?? "zh";
	const namingLine =
		lang === "en"
			? "- Role naming (English UI): Put a concise English specialist role and task title in `description` (e.g. `Researcher: Compare competitor flows`, `UI Refiner: Polish strip`) — it is shown in the UI — and include the role persona + self-contained instructions in `prompt`."
			: "- 角色起名规范（中文界面）：在 `description` 中必须使用简洁中文岗位名与任务标题，格式为「2–4 字纯职能短称呼：具体任务」（如「竞品调研：对比激励机制」「代码审查：核查拍卖并发」「安全复核：审计鉴权链路」「前端微调：优化子代理条」「方案策划：梳理活动节奏」），严禁把具体业务名/模块名拼进冒号前的角色名，禁止使用英文 slug 或英文职位名，并在 `prompt` 中写明职责与自包含指令。";
	return [
		"## Delegating to Subagents (On-Demand Subagents)",
		`You can delegate independent subtasks via the \`Task\` tool (run at most ${policy.concurrency} in parallel; each run is shown live in the workspace UI).`,
		"Domain-neutral capability tiers (`subagent_type`) for dynamic roles:",
		tiers,
		"- Subagents may be granted any permissions the task needs: pick `execute` whenever a role needs shell/CLI commands, scripts, tests, file edits, or external tools — even for research, review, auditing, or verification roles (if it must not modify files, state that explicitly in `prompt` instead of stripping permissions); only use `readonly` when pure file/grep inspection without commands is sufficient.",
		...(pinned ? ["User-pinned specialist templates (`subagent_type`):", pinned] : []),
		namingLine,
		`- Issue independent \`Task\` calls in the same turn (up to ${policy.concurrency}) so they run in parallel.`,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Opencode (`opencode acp` via `OPENCODE_CONFIG_CONTENT`)
// ---------------------------------------------------------------------------

export function opencodeSubagentConfigJson(policy: SubagentPolicy): string {
	if (!policy.enabled) {
		return JSON.stringify({
			permission: { task: "deny" },
		});
	}
	const agent: Record<string, Record<string, unknown>> = {};
	for (const tier of Object.values(CAPABILITY_TIERS)) {
		const set = new Set(tier.tools);
		const canEdit = set.has("edit") || set.has("write");
		const canBash = set.has("bash");
		agent[tier.id] = {
			mode: "subagent",
			description: `${tier.labelEn}: ${tier.descriptionEn}`,
			prompt:
				tier.id === "readonly"
					? "Act as the on-demand read-only specialist described in the task prompt. Do NOT modify files or run mutating commands."
					: "Act as the on-demand execution specialist described in the task prompt. Complete the deliverable accurately and verify it.",
			tools: {
				read: set.has("read"),
				grep: set.has("grep"),
				glob: set.has("find"),
				list: set.has("ls"),
				bash: canBash,
				edit: set.has("edit"),
				write: set.has("write"),
				task: false,
			},
			permission: {
				edit: canEdit ? "allow" : "deny",
				bash: canBash ? "allow" : "deny",
				task: "deny",
			},
		};
	}
	for (const profile of policy.profiles) {
		const set = new Set(profile.tools);
		const canEdit = set.has("edit") || set.has("write");
		const canBash = set.has("bash");
		agent[profile.id] = {
			mode: "subagent",
			description: `${profile.label}: ${profile.description || profile.label}`.trim(),
			prompt: combinedProfilePrompt(profile),
			...(profile.model ? { model: profile.model } : {}),
			tools: {
				read: set.has("read"),
				grep: set.has("grep"),
				glob: set.has("find"),
				list: set.has("ls"),
				bash: canBash,
				edit: set.has("edit"),
				write: set.has("write"),
				task: false,
			},
			permission: {
				edit: canEdit ? "allow" : "deny",
				bash: canBash ? "allow" : "deny",
				task: "deny",
			},
		};
	}
	return JSON.stringify({ agent });
}

export function opencodeSubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled) {
		return "## Subagents (Disabled)\nSubagents (`task` tool) are disabled in workspace settings.";
	}
	const tiers = Object.values(CAPABILITY_TIERS)
		.map((tier) => `- \`${tier.id}\` (${tier.labelEn}): ${tier.descriptionEn}`)
		.join("\n");
	const pinned = policy.profiles
		.map((profile) => `- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label}`)
		.join("\n");
	const lang = policy.language ?? "zh";
	const namingLine =
		lang === "en"
			? "- Role naming (English UI): Pass `subagent_type`, a concise English specialist role + task `description` (e.g. `Researcher: Audit API endpoints`, `UI Refiner: Adjust layout`, shown as the card title), and a self-contained `prompt`."
			: "- 角色起名规范（中文界面）：传 `subagent_type` 时，`description` 必须使用简洁中文岗位名与任务摘要，格式为「2–4 字纯职能短称呼：具体任务」（如「竞品调研：梳理接口规范」「代码审查：核查核心链路」「安全复核：排查越权风险」「前端微调：调整布局」「方案策划：起草方案」），严禁把具体业务名/模块名拼进冒号前的角色名，禁止使用英文 slug 或英文职位名，并提供自包含 `prompt`。";
	return [
		"## Delegating to Subagents (On-Demand Subagents)",
		`Use the \`task\` tool with domain-neutral capability tiers or user-pinned specialists (run at most ${policy.concurrency} concurrently):`,
		tiers,
		"- Subagents may be granted any permissions the task needs: pick `execute` whenever a role needs shell/CLI commands, scripts, tests, file edits, or external tools — even for research, review, auditing, or verification roles (if it must not modify files, state that explicitly in `prompt` instead of stripping permissions); only use `readonly` when pure file/grep inspection without commands is sufficient.",
		...(pinned ? ["User-pinned specialist templates:", pinned] : []),
		namingLine,
	].join("\n");
}

// ---------------------------------------------------------------------------
// DeepSeek Harness (`dsh --profile acp`)
// ---------------------------------------------------------------------------

export function dshSubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled) {
		return "## Subagents (Disabled)\nSubagent delegation is disabled in workspace settings.";
	}
	const list = policy.profiles
		.map((profile) => {
			const writable = hasWriteCapability(profile.tools);
			const rule = writable
				? "read/write & command execution allowed"
				: "READ-ONLY by instruction: must NOT edit files or run mutating commands (read-only commands/tools allowed if needed)";
			return `- ${profile.id} (${profile.label}): ${profile.description || profile.label} [${rule}] — Instructions: ${compactPrompt(combinedProfilePrompt(profile), 360)}`;
		})
		.join("\n");
	const lang = policy.language ?? "zh";
	const namingLine =
		lang === "en"
			? "- Role naming (English UI): Dynamically define task-specific specialist roles using concise English role names in `description` (e.g. `Researcher: Analyze sources`, `Planner: Draft roadmap`, `Reviewer: Verify edge cases`), and state read-only vs execution rules plus persona instructions in `prompt`."
			: "- 角色起名规范（中文界面）：动态定义临时专家角色时，`description` 必须使用简洁中文岗位名与任务标题，格式为「2–4 字纯职能短称呼：具体任务」（如「竞品调研：分析资料」「代码审查：核查核心逻辑」「安全复核：排查风险」「方案策划：起草路线图」「前端微调：优化样式」），严禁把具体业务名/模块名拼进冒号前的角色名，禁止使用英文 slug 或英文职位名，并在 `prompt` 中说明只读/执行权限与职责要求。";
	return [
		"## Delegating to Subagents (On-Demand Subagents)",
		`You can delegate independent subtasks with \`subagent\` or \`subagent_fork\` (at most ${policy.concurrency} concurrent runs; shown live in the workspace UI).`,
		"- Subagents may be granted any permissions the task needs (command execution, scripts/tests, file read/write, or external tools): do not strip permissions merely because a role is named research, review, or audit — enforce no-edit discipline in `prompt` when files should remain untouched.",
		namingLine,
		...(list ? ["Optional user-pinned specialist templates (include their rules in `prompt` when reusing):", list] : []),
	].join("\n");
}
