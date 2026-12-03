/**
 * 跨引擎子代理策略转换层（纯函数，不引任何引擎 SDK）。
 *
 * 所有引擎共用 `~/.pi/agent/agents` 下的同一套模板（`*.md`）与全局开关/并发设置（`settings.json`）：
 *   - `pi`：直接按模板起独立 SDK 子会话 + 逐工具白名单；
 *   - `claude`：映射为 `_meta.claudeCode.options.agents`（含 `tools` / `disallowedTools` / `model`）与 `Task` 启停；
 *   - `opencode`：映射为 `OPENCODE_CONFIG_CONTENT` 的 `agent.<id>`（`mode:"subagent"` + 读写/命令权限隔离）；
 *   - `agy`：映射为 `define_subagent`（含 `EnableWriteTools` 读写隔离 + `SystemPrompt`）与 `invoke_subagent` 规范；
 *   - `codex` / `dsh`：映射为对应引擎的子代理开关、并发提示与角色指令说明。
 */
import {
	enabledSubagentSpecs,
	readSubagentSettings,
	type SubagentProfileSpec,
} from "./profile-store.js";

export type SubagentPolicy = {
	enabled: boolean;
	concurrency: number;
	profiles: SubagentProfileSpec[];
};

/** 实时读取当前模板库与开关；未配置目录时安全回退为关闭 */
export function readSubagentPolicy(agentDir: string | undefined): SubagentPolicy {
	if (!agentDir) return { enabled: false, concurrency: 4, profiles: [] };
	const settings = readSubagentSettings(agentDir);
	return {
		enabled: settings.enabled,
		concurrency: settings.concurrency,
		profiles: enabledSubagentSpecs(agentDir),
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
	if (!policy.enabled || policy.profiles.length === 0) {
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
			`EnableWriteTools: ${writable ? "true" : "false"}`,
			...(model ? [`Model: "${model}"`] : []),
		].join(", ");
		return [
			`- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label} [${attrs}]`,
			`  SystemPrompt: ${compactPrompt(profile.systemPrompt)}`,
		].join("\n");
	});
	return [
		"## Configured Subagent Templates",
		`Subagents are enabled (run at most ${policy.concurrency} subagent(s) concurrently; their live progress cards appear in the user's conversation).`,
		"Configured templates from the workspace's Subagents panel:",
		...lines,
		"Guidelines when delegating:",
		"- To use a configured template `<id>` above, call `define_subagent` once in this conversation with `Name: \"<id>\"`, its `Description`, `SystemPrompt`, and `EnableWriteTools`, then launch it via `invoke_subagent({ TypeName: \"<id>\", Role: \"<concise 2-6 word task title>\", Prompt: \"<self-contained instructions>\" })`.",
		"- Always give `Role` a clear, specific task title — it is displayed directly as the subagent card title in the UI.",
		`- Respect the concurrency cap (${policy.concurrency}): launch independent parts in parallel up to ${policy.concurrency} at a time.`,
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

/** 生成传给 `_meta.claudeCode.options` 的子代理配置 */
export function claudeSubagentOptions(policy: SubagentPolicy): Record<string, unknown> {
	if (!policy.enabled || policy.profiles.length === 0) {
		return { disallowedTools: ["Task", "Agent"] };
	}
	const agents: Record<string, Record<string, unknown>> = {};
	for (const profile of policy.profiles) {
		const rules = claudeToolRules(profile.tools);
		const model = claudeModelAlias(profile.model);
		agents[profile.id] = {
			description: `${profile.label}: ${profile.description || profile.label}`.trim(),
			prompt: profile.systemPrompt,
			tools: rules.tools,
			disallowedTools: rules.disallowedTools,
			...(model ? { model } : {}),
		};
	}
	return { agents };
}

export function claudeSubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled || policy.profiles.length === 0) {
		return "## Subagents (Disabled)\nSubagents are disabled in workspace settings. Do not attempt to delegate to subagents.";
	}
	const list = policy.profiles
		.map((profile) => `- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label}`)
		.join("\n");
	return [
		"## Delegating to Subagents",
		`You can delegate independent subtasks via the \`Task\` tool (run at most ${policy.concurrency} in parallel; each run is shown live in the workspace UI).`,
		"Configured subagent types (`subagent_type`):",
		list,
		"- Give every `Task` call a concise, specific `description` (it is the card title in the UI) and a self-contained `prompt`.",
		`- Issue independent \`Task\` calls in the same turn (up to ${policy.concurrency}) so they run in parallel.`,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Opencode (`opencode acp` via `OPENCODE_CONFIG_CONTENT`)
// ---------------------------------------------------------------------------

export function opencodeSubagentConfigJson(policy: SubagentPolicy): string {
	if (!policy.enabled || policy.profiles.length === 0) {
		return JSON.stringify({
			permission: { task: "deny" },
		});
	}
	const agent: Record<string, Record<string, unknown>> = {};
	for (const profile of policy.profiles) {
		const set = new Set(profile.tools);
		const canEdit = set.has("edit") || set.has("write");
		const canBash = set.has("bash");
		agent[profile.id] = {
			mode: "subagent",
			description: `${profile.label}: ${profile.description || profile.label}`.trim(),
			prompt: profile.systemPrompt,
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
	if (!policy.enabled || policy.profiles.length === 0) {
		return "## Subagents (Disabled)\nSubagents (`task` tool) are disabled in workspace settings.";
	}
	const list = policy.profiles
		.map((profile) => `- \`${profile.id}\` (${profile.label}): ${profile.description || profile.label}`)
		.join("\n");
	return [
		"## Delegating to Subagents",
		`Configured \`task\` subagent types (run at most ${policy.concurrency} concurrently):`,
		list,
		"- Pass `subagent_type`, a concise `description` (shown as the card title), and a self-contained `prompt`.",
	].join("\n");
}

// ---------------------------------------------------------------------------
// DeepSeek Harness (`dsh --profile acp`)
// ---------------------------------------------------------------------------

export function dshSubagentGuidance(policy: SubagentPolicy): string {
	if (!policy.enabled || policy.profiles.length === 0) {
		return "## Subagents (Disabled)\nSubagent delegation is disabled in workspace settings.";
	}
	const list = policy.profiles
		.map((profile) => {
			const writable = hasWriteCapability(profile.tools);
			const rule = writable ? "read/write allowed" : "READ-ONLY: must NOT edit files or run mutating commands";
			return `- ${profile.id} (${profile.label}): ${profile.description || profile.label} [${rule}] — Instructions: ${compactPrompt(profile.systemPrompt, 360)}`;
		})
		.join("\n");
	return [
		"## Delegating to Subagents",
		`You can delegate independent subtasks with \`subagent\` or \`subagent_fork\` (at most ${policy.concurrency} concurrent runs; shown live in the workspace UI).`,
		"Configured subagent templates (include the chosen template's rules in the delegated `prompt`, and put a clear 3-6 word title in `description`):",
		list,
	].join("\n");
}
