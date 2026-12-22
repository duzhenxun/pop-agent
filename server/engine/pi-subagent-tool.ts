/**
 * 给**父会话**注册的 `Agent` 工具（子代理的入口）。
 *
 * 为什么放在引擎层：工具是 SDK 的扩展点（`pi.registerTool`），只有引擎能碰。
 * 这个文件只做三件事：
 *   1. 把「有哪些模板」写进工具描述（模型据此选 `subagent_type`）；
 *   2. 调子代理运行时起一个子会话（`SubagentEnginePort.start`）；
 *   3. 前台调用等它跑完，把结果文本还给模型 —— 后台调用立刻返回，跑完进面板。
 *
 * 纪律：这个工具**不给子会话**（子代理不能再开子代理），否则一次委派能无限展开。
 */
import type { InlineExtension } from "./pi-sdk-types.js";
import { requireLoadedPiBundle } from "./pi-loader.js";
import type { SubagentEnginePort, SubagentRequest } from "./port.js";
import type { SubagentRunView } from "../protocol.js";
import {
	CAPABILITY_TIERS,
	composeProfileSystemPrompt,
	enabledSubagentSpecs,
	readSubagentSettings,
	resolveCapabilityTier,
	type CapabilityTierSpec,
} from "../subagents/profile-store.js";

const TERMINAL = new Set(["completed", "failed", "aborted"]);
/** 前台等待上限：子代理是长任务，但不能让工具永远不返回（40 分钟） */
const WAIT_TIMEOUT_MS = 40 * 60_000;

type SubagentToolOptions = {
	port: SubagentEnginePort;
	agentDir: string;
	/** 归属的宿主会话 id（面板按它分组） */
	conversationId: string;
	workspace: string;
	/** 父会话文件路径：子会话按它归档（懒读：建会话时才知道） */
	parentSessionPath: () => string | null;
	/** 当前工作区按项目禁用的子代理 id 列表（在指挥室被点休眠的岗位不进入派单名单） */
	disabledSubagents?: () => readonly string[];
	/** 当前界面语言：用于决定工具参数说明与未传 role 时的默认角色名 */
	language?: () => "zh" | "en";
};

function activeProfilesFor(options: SubagentToolOptions) {
	const settings = readSubagentSettings(options.agentDir);
	if (settings.reusePinnedProfiles !== true) return [];
	const disabled = new Set(options.disabledSubagents?.() ?? []);
	return enabledSubagentSpecs(options.agentDir).filter((profile) => !disabled.has(profile.id));
}

function describeProfiles(options: SubagentToolOptions): string {
	const profiles = activeProfilesFor(options);
	const tierLines = Object.values(CAPABILITY_TIERS).map(
		(tier) => `- \`${tier.id}\` (${tier.labelEn}): ${tier.descriptionEn} [tools: ${tier.tools.join(", ")}]`,
	);
	const sections = [
		"Dynamic on-demand roles (recommended — invent any task-specific `role` name and grant the `capability` tier the task needs; prefer `execute` whenever commands, scripts, tests, or edits are needed even for research/review roles):",
		...tierLines,
	];
	if (profiles.length > 0) {
		sections.push(
			"",
			"User-pinned specialist templates (pass their ID in `role` or `subagent_type` to reuse):",
			...profiles.map((profile) => {
				const tools = profile.tools.length > 0 ? profile.tools.join(", ") : "none";
				const details = [`tools: ${tools}`];
				if (profile.model) details.push(`model: ${profile.model}`);
				if (profile.thinking) details.push(`thinking: ${profile.thinking}`);
				return `- ${profile.id} (${profile.label}): ${profile.description || profile.label} (${details.join("; ")})`;
			}),
		);
	}
	return sections.join("\n");
}

function normalizeDynamicRoleId(label: string): string {
	const key = label
		.trim()
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[/\\:#?]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 48);
	return `dynamic:${key || "specialist"}`;
}

/** 若动态角色名带有分隔符（： / : / — / · / |），自动切取首段作简洁岗位名并保留完整内容给 description */
function splitDynamicRoleLabel(rawLabel: string): { shortLabel: string; fullDetail?: string; suffix?: string } {
	const trimmed = rawLabel.trim();
	const parts = trimmed.split(/[：:—·|]+/);
	if (parts.length <= 1) return { shortLabel: trimmed };
	const head = parts[0]?.trim() ?? "";
	if (!head) return { shortLabel: trimmed };
	const rest = parts
		.slice(1)
		.map((part) => part.trim())
		.filter(Boolean)
		.join(" · ");
	return rest ? { shortLabel: head, fullDetail: trimmed, suffix: rest } : { shortLabel: head };
}

function buildDynamicSystemPrompt(roleLabel: string, tier: CapabilityTierSpec, customInstructions?: string): string {
	const guard =
		tier.id === "readonly"
			? "You have READ-ONLY access. Do NOT modify files or run mutating commands; focus on accurate investigation, analysis, synthesis, or independent review with concrete evidence."
			: "You have full execution access within the workspace. Deliver concrete, accurate, well-verified outputs and report clearly what you created or changed.";
	const lines = [
		`You are acting as the specialist role "${roleLabel}" as an on-demand subagent.`,
		guard,
		"Complete your assigned task thoroughly and return a concise, high-signal report to the lead orchestrator.",
	];
	const extra = customInstructions?.trim();
	if (extra) lines.push("", "Role-specific instructions:", extra);
	return lines.join("\n");
}

function resultText(run: SubagentRunView): string {
	const head = `${run.label} · ${run.status}`;
	const body = run.result?.trim();
	if (run.status === "completed") return body ? `${head}\n\n${body}` : `${head}（没有文本输出）`;
	if (run.status === "aborted") return `${head}（已停止）${body ? `\n\n${body}` : ""}`;
	return `${head}：${run.error ?? "未知错误"}${body ? `\n\n${body}` : ""}`;
}

/**
 * 等这个运行进入终态；返回最后一次看到的记录。
 *
 * 导出是为了能单独调：这里有一个「先查再订阅」的竞态，
 * 只有把函数单独拿出来才能构造出那个窗口。
 */
export function waitForRun(port: SubagentEnginePort, id: string, timeoutMs: number): Promise<SubagentRunView | null> {
	// 极快的任务可能在 start() 返回前就结束了：先看一眼，再订阅
	const current = port.get(id);
	if (current && TERMINAL.has(current.status)) return Promise.resolve(current);
	return new Promise((resolve) => {
		let last: SubagentRunView | null = current;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let off = (): void => {};
		const finish = (run: SubagentRunView | null): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			off();
			resolve(run);
		};
		timer = setTimeout(() => finish(last), timeoutMs);
		off = port.subscribe((run) => {
			if (run.id !== id) return;
			last = run;
			if (!TERMINAL.has(run.status)) return;
			finish(run);
		});
		/**
		 * 订阅之后再补查一次。
		 *
		 * `port.subscribe` **只推后续事件、不回放当前状态**，所以上面那次 `get()` 与订阅之间
		 * 如果刚好跃迁到终态，那一推就永远收不到 —— 工具会一直等到 timeoutMs（默认 40 分钟）
		 * 才返回「一直没有结束」，父回合也就一直挂在「进行中」。补这一次查询把窗口关掉。
		 */
		const after = port.get(id);
		if (after) last = after;
		if (after && TERMINAL.has(after.status)) finish(after);
	});
}

type SubagentToolParams = {
	/** 临时岗位名（如「竞品调研」「活动策划」「数据分析」「前端开发」「内容审校」）或常驻模板 ID */
	role?: string;
	/** 兼容旧参数：可传常驻模板 ID 或任意岗位名 */
	subagent_type?: string;
	/** 权限底座（未命中常驻模板时生效）："readonly" | "execute" */
	capability?: "readonly" | "execute";
	/** 为临时角色定制的职责/人设补充指令 */
	instructions?: string;
	prompt: string;
	description: string;
	run_in_background?: boolean;
};

export function makeSubagentToolExtension(options: SubagentToolOptions): InlineExtension {
	return {
		name: "pop-agent-subagents",
		hidden: true,
		factory: (pi) => {
			const settings = readSubagentSettings(options.agentDir);
			if (!settings.enabled) return;
			const allowPinned = settings.reusePinnedProfiles === true;
			const lang = options.language?.() ?? "zh";
			const roleGuideline =
				lang === "en"
					? "Assemble roles dynamically based on the user's actual domain — always pick a concise 1–2 word English `role` name (e.g. 'Researcher', 'Planner', 'Analyst', 'Reviewer'; never stuff long topic titles into `role`, put details in `description`) and grant the permissions the task needs (prefer `execute` whenever shell commands, scripts, tests, or file edits are needed — even for research/review roles, enforcing no-edit rules in `instructions`/`prompt`; only pick `readonly` when no command execution is needed)."
					: "按任务领域动态组建临时角色：`role` 必须使用 2–4 字简洁中文岗位名（如「竞品调研」「方案策划」「数据分析」「前端微调」「质量审校」），禁止使用英文 slug、英文职位名或把长业务专题名塞进 `role`（具体专题写入 `description`）；并按任务需要直接授予足够权限（只要需要跑命令、脚本、测试、CLI 或写文件就优先选 `execute`，即使角色是调研/审查也可在 `instructions`/`prompt` 里约束不改文件；仅确定完全不需要命令执行时再选 `readonly`）。";
			const roleParamDesc =
				lang === "en"
					? allowPinned
						? "Concise 1–2 word English specialist role name shown on the subagent node (e.g. 'Researcher', 'Planner', 'Analyst', 'Reviewer'; never stuff long topic titles into `role`, put them in `description`), or a user-pinned template ID."
						: "Concise 1–2 word English specialist role name shown on the subagent node (e.g. 'Researcher', 'Planner', 'Analyst', 'Reviewer'; never stuff long topic titles into `role`, put them in `description`)."
					: allowPinned
						? "展示在指挥室节点与卡片上的 2–4 字简洁中文岗位名（如「竞品调研」「方案策划」「数据分析」「前端微调」「质量审校」；禁止用英文 slug、英文职位名或把长业务专题名塞进 `role`，专题放 `description`），或常驻模板 ID。"
						: "展示在指挥室节点与卡片上的 2–4 字简洁中文岗位名（如「竞品调研」「方案策划」「数据分析」「前端微调」「质量审校」；禁止用英文 slug、英文职位名或把长业务专题名塞进 `role`，专题放 `description`）。";
			pi.registerTool(
				requireLoadedPiBundle().codingAgent.defineTool<SubagentToolParams>({
					name: "Agent",
					label: "Agent",
					description: `${
						allowPinned
							? "Delegate a focused task to an on-demand subagent specialist (or a user-pinned specialist template)."
							: "Delegate a focused task to an on-demand subagent specialist."
					} Each subagent runs as a full isolated Pi session with its own context and capability-scoped tool allowlist; it appears live in the workspace's Command Room & Agents strip.\n\n${describeProfiles(options)}`,
					promptSnippet: "Spawn an on-demand specialist subagent for a focused task (multiple calls in one reply run in parallel)",
					promptGuidelines: [
						roleGuideline,
						"For independent parts of one task, send several Agent calls in the SAME reply so they run in parallel.",
						"Do not duplicate work already delegated to a running subagent.",
						"If an Agent call fails, report the error text; do not claim you lack the ability to spawn subagents.",
					],
					executionMode: "parallel",
					parameters: {
						type: "object",
						required: ["prompt", "description"],
						properties: {
							role: {
								type: "string",
								description: roleParamDesc,
							},
							capability: {
								type: "string",
								enum: ["readonly", "execute"],
								description:
									"Permission tier for dynamic roles: 'execute' (full workspace read/write + shell commands; prefer this whenever a role needs commands, scripts, tests, or edits — even for research/review roles, enforcing no-edit rules in `instructions`/`prompt`) or 'readonly' (pure file/grep inspection only, cannot run commands or edit files). Ignored when matching a pinned template.",
							},
							instructions: {
								type: "string",
								description:
									"Optional role-specific persona, quality bar, or output format instructions for this dynamic specialist.",
							},
							subagent_type: {
								type: "string",
								description:
									"Optional alias for `role` (pinned template ID or custom role name; kept for compatibility).",
							},
							prompt: { type: "string", description: "The complete, self-contained task for the subagent." },
							description: { type: "string", description: "Short activity label shown on the run card." },
							run_in_background: {
								type: "boolean",
								description: "Return as soon as the subagent starts; its result only appears in the Agents panel.",
							},
						},
					},
					async execute(_toolCallId, params) {
						const requested = (params.role?.trim() || params.subagent_type?.trim() || "").trim();
						const allowPinnedNow = readSubagentSettings(options.agentDir).reusePinnedProfiles === true;
						const allEnabled = allowPinnedNow ? enabledSubagentSpecs(options.agentDir) : [];
						const disabled = new Set(options.disabledSubagents?.() ?? []);
						const activeProfiles = allEnabled.filter((profile) => !disabled.has(profile.id));

						// 1. 若命中了在当前项目被用户主动休眠的常驻模板，明确拒绝，避免违背用户休眠意愿
						if (requested) {
							const pausedMatch = allEnabled.find(
								(item) =>
									disabled.has(item.id) &&
									(item.id.toLowerCase() === requested.toLowerCase() ||
										item.label.toLowerCase() === requested.toLowerCase()),
							);
							if (pausedMatch) {
								return {
									content: [
										{
											type: "text",
											text: `常驻专家「${pausedMatch.label}」（${pausedMatch.id}）已在当前项目休眠，请勿向其派单或改用其他角色。`,
										},
									],
									details: undefined,
									isError: true,
								};
							}
						}

						// 2. 优先命中启用的常驻专家模板（支持按 id 或 label 精确匹配）
						const pinned = requested
							? activeProfiles.find(
									(item) =>
										item.id.toLowerCase() === requested.toLowerCase() ||
										item.label.toLowerCase() === requested.toLowerCase(),
								)
							: undefined;

						let resolvedProfile: SubagentRequest["profile"];
						let resolvedDescription = params.description?.trim() || "";

						if (pinned) {
							const extra = params.instructions?.trim();
							const basePrompt = composeProfileSystemPrompt(pinned);
							resolvedProfile = {
								id: pinned.id,
								label: pinned.label,
								systemPrompt: extra
									? `${basePrompt}\n\nAdditional task role instructions:\n${extra}`
									: basePrompt,
								tools: [...pinned.tools],
								...(pinned.shape ? { shape: pinned.shape } : {}),
								...(pinned.model ? { model: pinned.model } : {}),
								...(pinned.thinking ? { thinking: pinned.thinking } : {}),
								...(pinned.maxTurns ? { maxTurns: pinned.maxTurns } : {}),
							};
						} else {
							// 3. 按需动态生成临时角色：角色名完全自由，底层工具白名单严格走领域中立的权限底座
							const tier = resolveCapabilityTier(params.capability, requested);
							const currentLang = options.language?.() ?? "zh";
							const fallbackLabel =
								currentLang === "en"
									? tier.id === "readonly"
										? "Researcher"
										: "Specialist"
									: tier.id === "readonly"
										? "调研员"
										: "执行专家";
							const rawLabel =
								requested && requested.toLowerCase() !== "readonly" && requested.toLowerCase() !== "execute"
									? requested
									: fallbackLabel;
							const { shortLabel, fullDetail, suffix } = splitDynamicRoleLabel(rawLabel);
							if (fullDetail) {
								if (!resolvedDescription || resolvedDescription === shortLabel) {
									resolvedDescription = fullDetail;
								} else if (suffix && !resolvedDescription.includes(suffix)) {
									resolvedDescription = `${fullDetail} · ${resolvedDescription}`;
								}
							}
							resolvedProfile = {
								id: normalizeDynamicRoleId(shortLabel),
								label: shortLabel,
								systemPrompt: buildDynamicSystemPrompt(shortLabel, tier, params.instructions),
								tools: [...tier.tools],
								...(tier.thinking ? { thinking: tier.thinking } : {}),
								maxTurns: tier.maxTurns,
							};
						}

						try {
							const { id } = await options.port.start({
								conversationId: options.conversationId,
								workspace: options.workspace,
								parentSessionPath: options.parentSessionPath(),
								profile: resolvedProfile,
								description: resolvedDescription || resolvedProfile.label,
								task: params.prompt,
							});
							if (params.run_in_background) {
								return {
									content: [
										{
											type: "text",
											text: `子代理已启动：${id}（${resolvedProfile.label}）。它跑完后会出现在 Agents 面板与指挥室里，不会自动把结果送到这里。`,
										},
									],
									details: undefined,
								};
							}
							const run = await waitForRun(options.port, id, WAIT_TIMEOUT_MS);
							if (!run) {
								return {
									content: [{ type: "text", text: `子代理 ${id} 一直没有结束（看 Agents 面板）。` }],
									details: undefined,
									isError: true,
								};
							}
							return {
								content: [{ type: "text", text: resultText(run) }],
								details: undefined,
								...(run.status === "failed" ? { isError: true } : {}),
							};
						} catch (error) {
							return {
								content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
								details: undefined,
								isError: true,
							};
						}
					},
				}),
			);
		},
	};
}
