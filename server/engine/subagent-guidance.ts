/**
 * 教模型「什么时候该派活给子代理」。
 *
 * 为什么需要单独一段：`Agent` 工具确实在里面，但**弱一些的模型不会主动用**——
 * 现象是用户说「并行看这几个目录」，它自己串行跑三遍 bash，然后说「我没有 spawn 能力」。
 * 工具描述模型经常只看一遍就忘，这段是每次请求都在的固定提示（所以写得很短）。
 *
 * 只要子代理**全局开启**就拼进系统提示（支持 0 常驻模板下按需动态组建临时角色）。
 */
export function subagentGuidance(lang: "zh" | "en" = "zh"): string {
	const namingLine =
		lang === "en"
			? "- Role naming (English UI): Invent concise English specialist `role` names matching the user's domain (e.g. `Researcher`, `Planner`, `Data Analyst`, `UI Refiner`, `Reviewer`) and optional `instructions`, or reuse any user-pinned template."
			: "- 角色起名规范（中文界面）：所有动态创建的子代理角色名（`role`）必须使用简洁中文岗位名，严格控制在 **2–4 字纯职能短称呼**（如「竞品调研」「代码审查」「安全复核」「前端微调」「方案策划」「数据分析」「质量审校」），严禁把具体业务名/模块名拼进 `role`（具体任务写在 `description` 中），禁止使用英文 slug 或英文职位名；可附带 `instructions`，或按 ID 复用常驻模板。";
	return [
		"## Delegating to subagents (On-Demand Subagents)",
		"You have an `Agent` tool that spawns isolated subagent sessions with task-appropriate permissions",
		"(`execute` grants full workspace + command/script/file tools; `readonly` is limited to file/grep inspection without commands).",
		"Subagents may be granted any permissions their task needs: prefer `execute` whenever a role needs shell commands, scripts, tests, or file edits — even for research, review, or audit roles (enforce no-edit discipline in `instructions`/`prompt` when files should not change) — and only pick `readonly` when certain no command execution is required.",
		"The user can watch or stop every specialist live in the Command Room and Agents strip.",
		namingLine,
		"- When a task splits into independent parts (several sources to analyze, several sections to draft,",
		"  several modules to inspect), issue one `Agent` call per part **in the same reply** so they run in parallel.",
		"- Delegate work that would flood your context (broad searches, long reads) and keep the",
		"  conclusion; do small, sequential or interdependent steps yourself.",
		"- Give every call a short `description` (card title) and a self-contained `prompt`;",
		"  the subagent cannot see this conversation.",
		"- Never claim you cannot spawn subagents: if an `Agent` call fails, report the error it returned.",
	].join("\n");
}

export const SUBAGENT_GUIDANCE = subagentGuidance("zh");
