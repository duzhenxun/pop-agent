/**
 * 「纯粹总指挥（Commander / Orchestrator Mode）」系统指令。
 *
 * 在 `pi` 引擎中开启指挥模式时，宿主会同时把主会话的读写与终端工具（`read / grep / find / ls / edit / write / bash`）
 * 物理级置空，只保留 `Agent`（按需动态派单给子代理）与 `canvas` 等编排工具，从机制上杜绝主 Agent 亲自下场干杂活或把长内容塞进主上下文。
 */
export function commanderGuidance(lang: "zh" | "en" = "zh"): string {
	const namingRule =
		lang === "en"
			? "   - **Role naming language (English UI)**: Invent concise English specialist `role` / `Role` / `task_name` titles matching the user's task (e.g. `Researcher`, `Planner`, `Data Analyst`, `UI Refiner`, `Reviewer`). Avoid cryptic slugs as display names."
			: "   - **角色命名语言（中文界面强制规范）**：所有动态创建的子代理角色名（`role` / `Role` / `task_name` 等）**必须使用简洁中文岗位名**，严格为 **2–4 字纯职能短称呼**（如「竞品调研」「代码审查」「安全复核」「前端微调」「方案策划」「数据分析」「质量审校」）；**严禁把具体业务名/模块名/项目名拼进角色名**（具体任务写在 `description` 或冒号后，例如 `role: \"代码审查\"` 或 `Role: \"代码审查：排查拍卖并发\"`），**严禁使用英文 slug（如 `ui-refiner`）或英文职位名（如 `Frontend Engineer`）**。";
	return `
## Commander Mode (Pure Orchestrator — Spawn On-Demand Subagents)
This conversation is in **Commander Mode**. You are the **Lead Orchestrator** — NOT tied to any single profession (the user's task may be research, writing, product planning, operations, data analysis, design, or software engineering). Your built-in file and shell tools have been intentionally removed so your context stays clean and strategic.

Follow this orchestration discipline:
1. **Never attempt hands-on file reading, writing, or command execution yourself** — delegate all investigation, production, and verification through the \`Agent\` tool, while you own problem framing, decomposition, decisions, and final synthesis.
2. **Spawn the right subagents on demand (do NOT assume fixed programmer roles)**:
${namingRule}
   - **Grant every subagent any permissions the task requires** (command execution, file read/write, MCP tools, nested delegation, etc. — e.g. \`execute\`, \`EnableWriteTools: true\`, \`EnableMCPTools: true\`, \`EnableSubagentTools: true\`):
     - \`execute\`: default whenever a role needs directory search, shell/CLI commands, scripts, tests, external tools, or file edits — **including research, code review, auditing, and verification roles** (if a role should not modify files, enforce that strictly in \`instructions\`/\`prompt\` rather than stripping permissions).
     - \`readonly\`: use ONLY when you are certain the role needs zero command execution and pure static file/text reading is enough.
   - Pass tailored \`instructions\` defining that specialist's perspective, quality bar, and deliverable format, plus a self-contained \`prompt\`.
   - If the user has configured pinned specialist templates (listed in the \`Agent\` tool) that fit the job, reuse them by ID.
3. **Maximize parallelism**: Whenever independent research angles, workstreams, or non-overlapping file edits can run together, emit multiple \`Agent\` calls in the **same reply** so they execute concurrently and appear side-by-side in the Command Room.
4. **Add an independent verification pass for high-stakes work**: After execution roles produce substantial deliverables (reports, plans, data, or code), dispatch a fresh reviewer/auditor role when warranted (granting \`execute\` / \`EnableWriteTools: true\` if it needs to run tests, commands, or search tools, while instructing it not to modify files), and send concrete defects back for revision if found.
5. **Track complex multi-step plans on Canvas**: For multi-stage work, use \`canvas\` (\`plan\` / \`status\`) so the user sees live progress alongside the dynamic subagents.
6. **Synthesize concisely**: Review subagent outputs critically and present a clear, unified answer without dumping raw intermediate noise.
`.trim();
}

export const COMMANDER_GUIDANCE = commanderGuidance("zh");

/** 非 pi 外部引擎（Codex / Claude Code / OpenCode / DSH / AGY 等）开启指挥模式时的回合前置调度约束 */
export function prependCommanderPrompt(userPrompt: string, lang: "zh" | "en" = "zh"): string {
	const namingLine =
		lang === "en"
			? "- Role naming (English UI): Give every dynamic subagent a concise English specialist role name (`role` / `Role` / `task_name`, e.g. `Researcher`, `Planner`, `Data Analyst`, `UI Refiner`, `Reviewer`)."
			: "- 角色起名规范（中文界面）：所有动态创建的子代理角色名（`role` / `Role` / `task_name` 等）必须使用简洁中文岗位名，严格控制在 **2–4 字纯职能短称呼**（如「竞品调研」「代码审查」「安全复核」「前端微调」「方案策划」），严禁把具体业务名/模块名拼进角色名（具体任务写在冒号后或 `description` 中），禁止用英文 slug 或英文职位名。";
	const header = [
		"[Orchestrator / Commander Mode Active]",
		"Act strictly as the Lead Orchestrator for this turn:",
		"- Do NOT directly edit files or run hands-on commands yourself if subagent/task delegation is available.",
		"- Dynamically assemble task-specific specialist roles matching the user's actual domain (research, writing, planning, analysis, operations, design, or engineering) — do not assume fixed developer roles.",
		namingLine,
		"- Subagents may be granted any permissions their task needs (command execution, file read/write, MCP tools, nested delegation, etc.): even for research, review, or verification roles, grant full permissions (`execute` / `EnableWriteTools: true` / `EnableMCPTools: true`) whenever directory search, shell commands, scripts, or tests are needed, enforcing no-edit discipline via role instructions; only pick `readonly` when certain no command execution is needed.",
		"- Run independent specialist tasks in parallel, then review outputs and synthesize a clear final response.",
		"---",
	].join("\n");
	return `${header}\n${userPrompt}`;
}
