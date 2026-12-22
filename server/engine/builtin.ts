/**
 * 内置引擎注册（进程启动时装配一次）。
 *
 * 从 index.ts 搬出来（ADR-0010 的 400 行护栏）：这里是**唯一**知道「有哪些引擎、
 * 各自怎么造、界面怎么描述」的地方，index 只需要拿注册表 + 目录。
 *
 * 加一个引擎的完整动作仍然是：写 `server/engine/<name>.ts` + 在这个数组里加一项
 * （ADR-0024 §1）；前端不需要改 —— 切换面板读的是注册表。
 */
import { GENERIC_ACP_AGENTS, type GenericAcpAgentKey } from "./acp-catalog.js";
import { createGenericAcpEngine } from "./acp-generic.js";
import { resolveGenericAcpBin, type GenericAcpClient } from "./acp-generic-transport.js";
import type { AgyClient } from "./agy-transport.js";
import { createAgyEngine } from "./agy.js";
import type { ClaudeClient } from "./claude-transport.js";
import { createClaudeEngine } from "./claude.js";
import { probeCliVersion, probePackageVersion } from "./cli-version.js";
import type { CodexClient } from "./codex-transport.js";
import { createCodexEngine, type CodexSubagentPolicy } from "./codex.js";
import type { DshClient } from "./dsh-transport.js";
import { createDshEngine } from "./dsh.js";
import { createFakeEngine } from "./fake.js";
import type { OpencodeClient } from "./opencode-transport.js";
import { createOpencodeEngine } from "./opencode.js";
import { createPiSdkEngine } from "./pi-sdk.js";
import { piSdkVersion } from "./pi-version.js";
import { createEngineRegistry, FAKE_CAPABILITIES, PI_CAPABILITIES, type EngineRegistry } from "./registry.js";
import type { SubagentPolicy } from "../subagents/policy.js";

/**
 * ACP 适配器（claude-code-acp）的版本：它不认 `--version`（直接去握手），
 * 所以读 bin 旁边的 package.json —— 与握手给的 `agentInfo.version` 是同一个数。
 */
function claudeVersionOf(bin: string | undefined): Promise<string | null> {
	return Promise.resolve(probePackageVersion(bin ?? "claude-code-acp"));
}

export function createBuiltinEngineRegistry(options: {
	/** 引擎自己发的运行期提示（pi 的 SDK 会发）：转给界面 */
	onNotice: (text: string, level?: "info" | "warn" | "error") => void;
	/** 技能目录（交给 pi 展开 `/skill:xxx` 用；不给就只认 pi 自己的） */
	skillPaths?: string[];
	/**
	 * 「下一步建议」要几条（设置里「想想」的那个数，1~5）。
	 *
	 * pi / codex 都在**建会话/开 thread 时现读**（改了设置，下一条会话就生效）；
	 * dsh 吃不到它 —— 它只能靠进程级 patch，启动时定型（见 dsh-prompt-patch.ts）。
	 */
	thinkCount?: () => number;
	uiLanguage?: () => "zh" | "en";
	isCommanderSession?: (sessionId: string) => boolean;
	disabledSubagentsFor?: (workspace: string) => readonly string[];
	/**
	 * 定时任务工具的宿主端口（ADR-0049）：只给 pi（工具是 SDK 的扩展点）。
	 * 不给就不注册这个工具。
	 */
	cron?: () => import("../cron/tool.js").CronToolPort | null;
	/** 外观字号工具（ADR-0050）：只给 pi（工具是 SDK 的扩展点） */
	appearance?: () => import("../session/appearance.js").AppearancePort | null;
	/** 全量设置工具：pi 走内置扩展；ACP 引擎走 `acpMcpServers` 挂载的 `pop-canvas` MCP */
	settings?: () => import("../session/settings-tool.js").SettingsToolPort | null;
	/** 画布工具：pi 走内置扩展；ACP 引擎走 `acpMcpServers` 挂载的 `pop-canvas` MCP */
	canvas?: () => import("../session/canvas.js").CanvasPort | null;
	/** 后台任务与常驻脚本工具：pi 走内置扩展；ACP 引擎走 `acpMcpServers` */
	backgroundTasks?: () => import("../session/background-tasks.js").BackgroundTaskPort | null;
	/** 按会话提供注入给 ACP 引擎的内置 MCP 列表（例如 `pop-canvas`） */
	acpMcpServers?: (conversationId: string) => unknown[];
	/** 引擎在 `session/new` 自建会话 id 时，将预分配 id 映射到真实会话 id */
	aliasSession?: (fromId: string, toId: string) => void;
	/** pi 的告警同时要进日志（引擎层的 notify 不带 logger） */
	onLog?: (text: string, meta?: Record<string, unknown>) => void;
	/** 跨引擎统一子代理策略（从 `~/.pop-agent/agents` 实时读取模板与并发上限） */
	subagentPolicy?: () => SubagentPolicy;
	/** Bot / 子代理模板目录的父目录（默认 `~/.pop-agent`，供 Pi SDK 与扩展读取模板和监听变更） */
	subagentAgentDir?: string;
	/**
	 * codex 的 app-server 客户端（与会话清单提供者共享同一个进程）；不给就不注册 codex。
	 */
	codex?: {
		client: CodexClient;
		bin?: string;
		home?: string | null;
		description?: string;
		subagentPolicy?: () => CodexSubagentPolicy;
	};
	/** dsh 的 ACP 客户端；不给就不注册 dsh */
	dsh?: {
		client: DshClient;
		bin?: string;
		home?: string | null;
		model?: string | null | (() => string | null);
		systemPromptFallback?: () => string;
		description?: string;
	};
	/** opencode 的 ACP 客户端；不给就不注册 opencode */
	opencode?: { client: OpencodeClient; bin?: string; args?: string[]; model?: string | null; description?: string };
	/** Claude Code 的 ACP 客户端（claude-code-acp）；不给就不注册 claude */
	claude?: { client: ClaudeClient; bin?: string; args?: string[]; model?: string | null; description?: string };
	/** Antigravity 的 ACP 客户端（agy acp）；不给就不注册 agy */
	agy?: {
		client: AgyClient;
		bin?: string;
		appDataDir?: string | null;
		args?: string[];
		model?: string | null;
		description?: string;
	};
	/** 通用声明式 ACP 引擎（Gemini CLI / Qwen Code / Kimi CLI / Copilot / Cursor / Goose / Cline 等） */
	genericAcp?: Partial<
		Record<
			GenericAcpAgentKey,
			{
				client: GenericAcpClient;
				bin?: string;
				args?: string[];
				model?: string | null;
			}
		>
	>;
}): EngineRegistry {
	return createEngineRegistry([
		{
			name: "pi",
			label: "Pi",
			badge: "Pi",
			description: "高自由度全能引擎：自带多服务商与订阅登录管理、插件/技能生态、精细审批门禁与原生多子代理，适合深度定制工作流",
			providerConfig: true, // 模型 / provider 配置由本工作台管理（models-store.json + auth.json）
			// 版本同步就有（SDK 导出的 VERSION），不用探测
			version: () => piSdkVersion(),
			capabilities: PI_CAPABILITIES,
			create: () =>
				createPiSdkEngine({
					onNotice: (text, level) => {
						options.onLog?.(text);
						options.onNotice(text, level);
					},
					// 引擎自己的结构化日志（provider 报错 / 自动重试 / 中断）：带等级与上下文，
					// 光进文件不占终端（meta.level 由 index.ts 的 onLog 分发到对应等级）
					...(options.onLog
						? { log: (level, text, ctx) => options.onLog?.(text, { ...ctx, level, engine: "pi" }) }
						: {}),
					...(options.skillPaths ? { skillPaths: options.skillPaths } : {}),
					...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
					...(options.uiLanguage ? { uiLanguage: options.uiLanguage } : {}),
					...(options.isCommanderSession ? { isCommanderSession: options.isCommanderSession } : {}),
					...(options.disabledSubagentsFor ? { disabledSubagentsFor: options.disabledSubagentsFor } : {}),
					...(options.subagentAgentDir ? { subagentAgentDir: options.subagentAgentDir } : {}),
					...(options.cron ? { cron: options.cron } : {}),
					...(options.appearance ? { appearance: options.appearance } : {}),
					...(options.settings ? { settings: options.settings } : {}),
					...(options.canvas ? { canvas: options.canvas } : {}),
					...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
				}),
		},
		...(options.codex
			? [
					{
						name: "codex",
						label: "Codex",
						badge: "Codex",
						// 能力如实写：审批是命令/文件级的（比 pi 粗一档），没有 provider 面板
						description:
							options.codex.description ??
							"OpenAI 官方代码代理：强在复杂重构、自动跑测试与系统级沙箱隔离，支持多代理协作，会话与 Codex 桌面端/CLI 互通",
						providerConfig: false,
						// 版本号跟本机的 codex CLI 走（`codex --version` → `codex-cli 0.162.1`）
						version: () => probeCliVersion(options.codex?.bin ?? "codex"),
						// steer: interrupt —— 插队 = 打断当前 turn（`turn/interrupt`）后立刻 `turn/start` 发出下一轮（ADR-0054）。
						// 不是 pi 那种「同一轮里插一句」：协议没这个语义，但观感是「它停下来听我的」。
						capabilities: {
							approvals: true,
							tools: true,
							canvas: Boolean(options.acpMcpServers),
							modelSwitch: true,
							thinkingLevel: true,
							resume: true,
							steer: true,
							steerMode: "interrupt" as const,
							// 真回合探针：临时 thread 发一句 ping，量 TTFT / 出字速度（不偷 codex 的凭证，见 port.ts）
							modelProbe: true,
							// codex 自带多代理（spawn_agent 那一套）：显示成面板卡片 + 按会话注入模板
							subagents: true,
							// 它的隔离是「沙箱 + 审批」，不是逐工具白名单 → 模板里的工具勾选对 codex 不生效
							subagentToolWhitelist: false,
							systemPrompt: true,
							forkChat: true,
						},
						create: () =>
							createCodexEngine({
								client: options.codex?.client,
								home: options.codex?.home ?? undefined,
								log: options.onLog,
								...(options.codex?.subagentPolicy ? { subagentPolicy: options.codex.subagentPolicy } : {}),
								...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
								...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
								...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
							}),
					},
				]
			: []),
		...(options.agy
			? [
					{
						name: "agy",
						label: "Antigravity",
						badge: "Agy",
						description:
							options.agy.description ??
							"Google 官方智能体：强在超长上下文理解、多模态交互与多模型推理档切换，支持浏览器/工作流联动，会话与桌面端互通",
						providerConfig: false,
						version: () => probeCliVersion(options.agy?.bin ?? "agy"),
						capabilities: {
							approvals: true,
							tools: true,
							canvas: Boolean(options.acpMcpServers),
							subagents: true,
							subagentToolWhitelist: false,
							modelSwitch: true,
							thinkingLevel: true,
							resume: true,
							steer: true,
							steerMode: "interrupt" as const,
							modelProbe: true,
							systemPrompt: true,
							forkChat: true,
						},
						create: () =>
							createAgyEngine({
								client: options.agy?.client,
								bin: options.agy?.bin,
								appDataDir: options.agy?.appDataDir,
								args: options.agy?.args,
								model: options.agy?.model,
								...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
								...(options.subagentPolicy ? { subagentPolicy: options.subagentPolicy } : {}),
								...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
								...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
								log: options.onLog,
							}),
					},
				]
			: []),
		...(options.dsh
			? [
					{
						name: "dsh",
						label: "DeepSeek",
						badge: "Dsh",
						description:
							options.dsh.description ??
							"DeepSeek 官方代理：极致性价比与强中文推理能力，支持深度思考档位与灵活配置叠加，适合高频日常研发",
						providerConfig: false,
						// 版本号跟本机的 dsh CLI 走（`dsh --version` → `0.2.0-rc.2`）
						version: () => probeCliVersion(options.dsh?.bin ?? "dsh"),
						// steer: interrupt —— 插队 = 打断当前轮（`session/cancel`）后把这条当下一轮发（ADR-0054）。
						// 实测：cancel 后约 21ms settle，并补一个 failed 的 tool_end。
						capabilities: {
							approvals: true,
							tools: true,
							canvas: Boolean(options.acpMcpServers),
							subagents: true,
							subagentToolWhitelist: false,
							modelSwitch: true,
							thinkingLevel: true,
							resume: true,
							steer: true,
							steerMode: "interrupt" as const,
							systemPrompt: true,
							forkChat: true,
						},
						create: () =>
							createDshEngine({
								client: options.dsh?.client,
								home: options.dsh?.home ?? undefined,
								model: options.dsh?.model,
								...(options.dsh?.systemPromptFallback
									? { systemPromptFallback: options.dsh.systemPromptFallback }
									: {}),
								...(options.subagentPolicy ? { subagentPolicy: options.subagentPolicy } : {}),
								...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
								...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
								log: options.onLog,
							}),
					},
				]
			: []),
		...(options.opencode
			? [
					{
						name: "opencode",
						label: "Opencode",
						badge: "Oc",
						// 如实写：审批能不能真的拦住，取决于 opencode 自己的权限配置（见 engine/opencode.ts 头注释）
						description:
							options.opencode.description ??
							"开源多模型枢纽：一套工具无缝接通数十家模型服务商，插件/MCP 生态丰富，会话与 opencode TUI/CLI 共用",
						providerConfig: false,
						// 版本号跟本机的 opencode CLI 走（`opencode --version` → `1.19.0`）
						version: () => probeCliVersion(options.opencode?.bin ?? "opencode"),
						// 没有子代理面板（ACP 不暴露 task 子代理的运行视图）→ subagents 不写，界面就不出现那块
						// steer: interrupt —— 插队 = 打断当前轮（`session/cancel`）后把这条当下一轮发（ADR-0054）。
						// 实测：cancel 后本轮约 65ms settle，且会补一个被取消的 tool_end。
						capabilities: {
							approvals: true,
							tools: true,
							canvas: Boolean(options.acpMcpServers),
							subagents: true,
							subagentToolWhitelist: true,
							modelSwitch: true,
							thinkingLevel: true,
							resume: true,
							steer: true,
							steerMode: "interrupt" as const,
							systemPrompt: true,
							forkChat: true,
						},
						create: () =>
							createOpencodeEngine({
								client: options.opencode?.client,
								bin: options.opencode?.bin,
								args: options.opencode?.args,
								model: options.opencode?.model,
								...(options.subagentPolicy ? { subagentPolicy: options.subagentPolicy } : {}),
								...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
								...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
								log: options.onLog,
							}),
					},
				]
			: []),
		...(options.claude
			? [
					{
						name: "claude",
						label: "Claude Code",
						// 短标签沿用 DSH / OC 的风格：长名字会把顶栏那枚胶囊撑开
						badge: "Claude",
						// 能力如实写：模型可切（session/set_model），**没有思考档**（协议不暴露），没有子代理面板
						description:
							options.claude.description ??
							"Anthropic 官方旗舰：顶尖代码品味与大型仓库架构理解，工具执行稳健、逐次权限确认，会话与 claude CLI 互通",
						providerConfig: false,
						// 版本 = ACP 适配器（claude-code-acp）的版本，与握手给的 "agentInfo.version" 一致
						version: () => claudeVersionOf(options.claude?.bin),
						// steer: interrupt —— 插队 = 打断当前轮（`session/cancel`）后把这条当下一轮发（ADR-0054）。
						// 实测：cancel 后约 147ms settle，**不会**补 tool_end（工具卡由宿主收尾）。
						capabilities: {
							approvals: true,
							tools: true,
							canvas: Boolean(options.acpMcpServers),
							subagents: true,
							subagentToolWhitelist: true,
							modelSwitch: true,
							thinkingLevel: false, // ACP 面里 Claude 不暴露 thinking/effort
							resume: true,
							steer: true,
							steerMode: "interrupt" as const,
							systemPrompt: true,
							forkChat: true,
						},
						create: () =>
							createClaudeEngine({
								client: options.claude?.client,
								bin: options.claude?.bin,
								args: options.claude?.args,
								model: options.claude?.model,
								...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
								...(options.subagentPolicy ? { subagentPolicy: options.subagentPolicy } : {}),
								...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
								...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
								log: options.onLog,
							}),
					},
				]
			: []),
		...GENERIC_ACP_AGENTS.flatMap((spec) => {
			const entry = options.genericAcp?.[spec.key];
			if (!entry) return [];
			const resolvedBin = entry.bin ?? resolveGenericAcpBin(spec);
			return [
				{
					name: spec.key,
					label: spec.label,
					badge: spec.badge,
					description: spec.description,
					providerConfig: false,
					version: () =>
						spec.versionProbe === "package"
							? Promise.resolve(probePackageVersion(resolvedBin))
							: probeCliVersion(resolvedBin),
					capabilities: {
						approvals: true,
						tools: true,
						canvas: Boolean(options.acpMcpServers),
						subagents: true,
						subagentToolWhitelist: false,
						modelSwitch: true,
						thinkingLevel: true,
						resume: true,
						steer: true,
						steerMode: "interrupt" as const,
						modelProbe: true,
						systemPrompt: true,
					},
					create: () =>
						createGenericAcpEngine(spec, {
							client: entry.client,
							bin: entry.bin,
							args: entry.args,
							model: entry.model,
							...(options.subagentPolicy ? { subagentPolicy: options.subagentPolicy } : {}),
							...(options.acpMcpServers ? { mcpServers: options.acpMcpServers } : {}),
							...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
							log: options.onLog,
						}),
				},
			];
		}),
		{
			name: "fake",
			label: "假引擎",
			badge: "Fake",
			description: "零 token 的脚本化引擎：没有真实模型，只用来验证协议、工具与审批流程",
			providerConfig: false,
			version: () => "fake",
			hidden: true, // 测试引擎：POP_AGENT_ENGINE=fake 仍可选，但不进普通用户的切换面板
			capabilities: FAKE_CAPABILITIES,
			create: () => createFakeEngine(),
		},
	]);
}
