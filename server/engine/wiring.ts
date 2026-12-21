/**
 * 引擎接线（index.ts 的 400 行护栏 + 一处装配）。
 *
 * 把三件事绑在一起，因为它们必须指向**同一批实例**：
 *   1. 注册表（有哪些引擎、怎么造）；
 *   2. codex 的 app-server 客户端（引擎与会话清单共用一个子进程）；
 *   3. 目录（每个引擎的历史会话从哪来）。
 *
 * codex 客户端构造时不 spawn：机器上没装 codex 也能正常启动，只有在切到它时才报错。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiProject } from "../protocol.js";
import { GENERIC_ACP_AGENTS, type GenericAcpAgentKey } from "./acp-catalog.js";
import { createGenericAcpSessionsProvider } from "./acp-generic.js";
import { createGenericAcpClient, type GenericAcpClient } from "./acp-generic-transport.js";
import { createAgySessionsProvider } from "./agy-sessions.js";
import { createAgyClient, resolveAgyDataLocation } from "./agy-transport.js";
import { createBuiltinEngineRegistry } from "./builtin.js";
import type { CodexSubagentPolicy } from "./codex.js";
import {
	dshSubagentGuidance,
	opencodeSubagentConfigJson,
	readSubagentPolicy,
	type SubagentPolicy,
} from "../subagents/policy.js";
import { createEngineCatalog, type EngineCatalog } from "./catalog.js";
import type { EnginePort } from "./port.js";
import { createPiSdkEngine } from "./pi-sdk.js";
import type { SubagentProfileSpec } from "../subagents/profile-store.js";
import { createClaudeSessionsProvider } from "./claude-sessions.js";
import { createClaudeClient } from "./claude-transport.js";
import { createCodexSessionsProvider } from "./codex-sessions.js";
import type { CodexClient } from "./codex-transport.js";
import { createCodexClient } from "./codex-transport.js";
import { createDshClient } from "./dsh-transport.js";
import { createFreehandSessionsProvider } from "./freehand-sessions.js";
import { readDshNativeDefaultModel } from "../providers/engine-providers/adapters-toml-yaml.js";
import { writeDshSuggestionPatch } from "./dsh-prompt-patch.js";
import { suggestionGuidance } from "./suggestion-guidance.js";
import { NARRATE_GUIDANCE } from "./narrate-guidance.js";
import { CANVAS_AGENT_GUIDANCE } from "../session/canvas-exec.js";
import { BACKGROUND_TASK_GUIDANCE } from "../session/background-task-exec.js";
import { SETTINGS_AGENT_GUIDANCE } from "../session/settings-tool.js";
import { createDshSessionsProvider } from "./dsh-sessions.js";
import { createOpencodeSessionsProvider } from "./opencode-sessions.js";
import { readOpencodeSessionDirs } from "./opencode-projects.js";
import { createOpencodeClient } from "./opencode-transport.js";
import type { EngineRegistry } from "./registry.js";

/** opencode 目录清单的缓存时长：它是「要逐个点名多少个目录」的依据，不必每次刷新都开一次库 */
const OPENCODE_DIRS_TTL_MS = 30_000;

type EngineWiring = {
	registry: EngineRegistry;
	catalog: EngineCatalog;
	/** 启动时选定的引擎（未注册的名字回落到 pi，并已在日志里报告） */
	resolved: ReturnType<EngineRegistry["resolve"]>;
	/** 退出时收掉外部引擎的子进程（codex app-server） */
	close: () => void;
	/** 按引擎名关闭并重置单个外部引擎子进程（配置变更后立即生效） */
	reloadClient: (engine: string) => void;
	/**
	 * codex 的 app-server 客户端（与会话 / 引擎共用一个子进程）。
	 * MCP / 插件面板要读 codex 自己的 `config/read`、`plugin/list` —— 复用这一个，
	 * 不另开第二个子进程（两份配置视图还会互相看不见对方刚写的东西）。
	 */
	codexClient: CodexClient;
	/** 独立常驻 Bot 运行时引擎（会话物理隔离，切顶栏主引擎绝不释放、不清状态） */
	botEngine?: EnginePort;
};

/**
 * 读 `<patchDir>/default-model.json`（`{"provider":"…","model":"…"}` 或 `{"id":"provider/model"}`）。
 *
 * 为什么要有它：把自定义 provider 通过 `--patch` 带给 acp 之后，ACP 的 `session/new`
 * 仍然按它自己的默认路由给 `currentValue`（实测 `agent-default-model` 不生效），
 * 于是「新会话默认用哪个模型」必须由我们自己指定。
 */
function readDshDefaultModel(dir: string): string | null {
	const file = join(dir, "default-model.json");
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown; provider?: unknown; model?: unknown };
		if (typeof parsed.id === "string" && parsed.id.trim() !== "") return parsed.id.trim();
		if (typeof parsed.provider === "string" && typeof parsed.model === "string") {
			return `${parsed.provider}/${parsed.model}`;
		}
		return null;
	} catch {
		return null;
	}
}

export function createEngineWiring(options: {
	/** POP_AGENT_ENGINE 的值 */
	engineName: string;
	codexBin: string;
	codexHome: string | null;
	dshBin: string;
	dshHome: string | null;
	dshModel: string | null;
	/** 环境里显式给的 patch（POP_AGENT_DSH_PATCH） */
	dshPatches?: string[];
	/** 用户 patch 目录（默认 `<dataDir>/dsh-patches`）：里面的 *.yml 按文件名顺序叠加 */
	dshPatchDir?: string;
	/** opencode 可执行文件 + 额外 acp 参数 + 新会话默认模型 */
	opencodeBin: string;
	opencodeArgs?: string[];
	opencodeModel?: string | null;
	/** claude 的 ACP 适配器（`claude-code-acp` / 改名后的 `claude-agent-acp`，空 = 自动探测）+ 额外参数 + 新会话默认模型 */
	claudeBin: string;
	claudeArgs?: string[];
	claudeModel?: string | null;
	/** Antigravity 的 CLI（`agy`）+ 数据目录 + 额外参数 + 新会话默认模型 */
	agyBin: string;
	agyAppDataDir?: string | null;
	agyArgs?: string[];
	agyModel?: string | null;
	/** 当前工作区（新会话默认目录；也当 opencode 子进程的 cwd） */
	workspace: string;
	/** pi 的历史会话扫描器（index 用 piAgentDir + dataDir 装配） */
	piSessions: () => Promise<PiProject[]>;
	onNotice: (text: string, level?: "info" | "warn" | "error") => void;
	onLog: (text: string, meta?: Record<string, unknown>) => void;
	/** 技能目录（pi 展开 `/skill:xxx` 用）：由 index 传入本工作台的 skills 目录 */
	skillPaths?: string[];
	/**
	 * Bot / 子代理模板目录的父目录（宿主传 `config.dataDir`，默认落 `~/.pop-agent/agents`）。
	 * 所有引擎共用同一份模板，与 Pi 自身的 `~/.pi/agent` 配置目录彻底解耦（ADR-0011）。
	 */
	subagentAgentDir?: string;
	/**
	 * 「下一步建议」要几条（设置里「想想」的那个数，1~5）。
	 *
	 * pi / codex 拿到的是**惰性 getter**（建会话时现读）；dsh 只能在装配这里读一次
	 * —— 它的系统提示是进程级 patch，启动时 compose（见 dsh-prompt-patch.ts）。
	 */
	thinkCount?: () => number;
	uiLanguage?: () => "zh" | "en";
	isCommanderSession?: (sessionId: string) => boolean;
	disabledSubagentsFor?: (workspace: string) => readonly string[];
	/**
	 * 定时任务工具的宿主端口（ADR-0049）：只接给 pi（工具是 SDK 的扩展点）。
	 * 宿主先建引擎、后建 cron 服务，所以传的是惰性 getter。
	 */
	cron?: () => import("../cron/tool.js").CronToolPort | null;
	/** 外观字号工具的宿主端口（ADR-0050）：只接给 pi */
	appearance?: () => import("../session/appearance.js").AppearancePort | null;
	/** 全量设置工具的宿主端口：pi 走 SDK 扩展，ACP 引擎走 `acpMcpServers` */
	settings?: () => import("../session/settings-tool.js").SettingsToolPort | null;
	/** 画布工具的宿主端口：pi 走 SDK 扩展，ACP 引擎走 `acpMcpServers` */
	canvas?: () => import("../session/canvas.js").CanvasPort | null;
	/** 后台任务工具的宿主端口：pi 走 SDK 扩展，ACP 引擎走 `acpMcpServers` */
	backgroundTasks?: () => import("../session/background-tasks.js").BackgroundTaskPort | null;
	acpMcpServers?: (conversationId: string) => unknown[];
	aliasSession?: (fromId: string, toId: string) => void;
	/** 启动指定引擎子进程前动态读取额外环境变量（如工作台保存的 API Key 映射） */
	extraEnvFor?: (engine: string) => Record<string, string>;
	/** 常驻 Bot 独立会话存储目录（如 `<dataDir>/bot-sessions/all`） */
	botSessionDir?: string;
	/** 查询指定会话绑定的常驻 Bot 规格（注入 SOUL / systemPrompt / 工具白名单） */
	botProfileFor?: (sessionId: string, explicitBotId?: string) => SubagentProfileSpec | null;
}): EngineWiring {
	const codexClient = createCodexClient({
		bin: options.codexBin,
		home: options.codexHome ?? undefined,
		...(options.extraEnvFor ? { env: () => options.extraEnvFor!("codex") } : {}),
		log: (text) => options.onLog(text, { engine: "codex" }),
	});

	const subagentPolicy = (): SubagentPolicy => ({
		...readSubagentPolicy(options.subagentAgentDir),
		language: options.uiLanguage?.() ?? "zh",
	});

	/**
	 * dsh 的 patch 叠加层：每次拉起 dsh 子进程时现写最新提示词与子代理开关，
	 * 顺序 = 工作台生成的系统提示 patch → 环境变量里显式给的 → 用户目录里的 `*.yml`（按文件名）。
	 */
	const patchDir = options.dshPatchDir;
	const buildDshGuidance = (): string => {
		const plan = subagentPolicy();
		return [
			suggestionGuidance(options.thinkCount?.() ?? null),
			NARRATE_GUIDANCE,
			...(options.acpMcpServers ? [CANVAS_AGENT_GUIDANCE, BACKGROUND_TASK_GUIDANCE, SETTINGS_AGENT_GUIDANCE] : []),
			...(options.subagentAgentDir ? [dshSubagentGuidance(plan)] : []),
		].join("\n\n");
	};
	const buildDshPatchFiles = (): string[] => {
		const plan = subagentPolicy();
		const suggestionPatchFile = writeDshSuggestionPatch(join(tmpdir(), "pop-agent"), buildDshGuidance(), {
			subagentsEnabled: plan.enabled,
		});
		return [
			suggestionPatchFile,
			...(options.dshPatches ?? []),
			...(patchDir && existsSync(patchDir)
				? readdirSync(patchDir)
						.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
						.sort()
						.map((name) => join(patchDir, name))
				: []),
		].filter((file) => existsSync(file));
	};
	const initialPatches = buildDshPatchFiles();
	if (initialPatches.length > 0) {
		options.onLog(`dsh：加载 ${initialPatches.length} 个 patch 叠加层`, { files: initialPatches });
	}
	// 优先读 dsh 原生 `~/.dsh/profiles/acp/cordis.patch.yml` 的 `agent-default-model`，
	// 再兜底旧的 `<patchDir>/default-model.json`（不强制依赖 `~/.pop-agent`）。
	const defaultModel =
		options.dshModel ?? readDshNativeDefaultModel(options.dshHome) ?? (patchDir ? readDshDefaultModel(patchDir) : null);

	const dshClient = createDshClient({
		bin: options.dshBin,
		home: options.dshHome ?? undefined,
		...(options.extraEnvFor ? { env: () => options.extraEnvFor!("dsh") } : {}),
		patches: buildDshPatchFiles,
		log: (text) => options.onLog(text, { engine: "dsh" }),
	});

	/**
	 * opencode 的 ACP 客户端（懒启动：机器上没装 opencode 也能正常起工作台，切到它才拉起）。
	 * 会话清单与引擎共用同一个子进程；每次启动时通过 OPENCODE_CONFIG_CONTENT 动态注入子代理模板与权限。
	 */
	const opencodeClient = createOpencodeClient({
		bin: options.opencodeBin,
		args: options.opencodeArgs,
		env: () =>
			options.subagentAgentDir
				? {
						OPENCODE_CONFIG_CONTENT: opencodeSubagentConfigJson(subagentPolicy()),
					}
				: {},
		// 别让它继承宿主进程的目录：opencode 的项目上下文跟着 cwd 走
		cwd: options.workspace,
		log: (text) => options.onLog(text, { engine: "opencode" }),
	});

	/**
	 * opencode 的候选目录：`session/list` 是**目录作用域**的，且带 `{cwd}` 只匹配 `directory` 完全相等的会话
	 * （不是整棵项目树，见 opencode-sessions.ts 文件头）。所以「全部历史」= 把「有过会话的目录」逐个点名。
	 * 三个来源取并集：
	 *   1. 当前工作区；
	 *   2. opencode 自己的 `session.directory`（全量答案，只读；见 opencode-projects.ts）；
	 *   3. pi 的历史会话项目（缓存过，热态 ~7ms）。
	 *
	 * 目录清单缓存 30s：它是「有多少个目录要点名」的依据，没必要每次刷新都开一次库；
	 * 会话本身不缓存（删了要立刻消失）。
	 */
	let opencodeDirsCache: { at: number; dirs: string[] } | null = null;
	const opencodeWorkspaces = async (): Promise<string[]> => {
		const dirs = [options.workspace];
		if (!opencodeDirsCache || Date.now() - opencodeDirsCache.at > OPENCODE_DIRS_TTL_MS) {
			const found = await readOpencodeSessionDirs({ log: (text) => options.onLog(text, { engine: "opencode" }) });
			opencodeDirsCache = { at: Date.now(), dirs: found };
		}
		dirs.push(...opencodeDirsCache.dirs);
		try {
			for (const project of await options.piSessions()) dirs.push(project.cwd);
		} catch (error) {
			options.onLog(
				`opencode：枚举候选项目目录失败（只用工作区）：${error instanceof Error ? error.message : String(error)}`,
				{
					engine: "opencode",
				},
			);
		}
		return dirs;
	};

	/**
	 * Claude Code 的 ACP 客户端（同样懒启动：没装适配器也能正常起工作台）。
	 * 历史会话清单不走它（直接读 `~/.claude/projects`），所以这里只给引擎用。
	 *
	 * `claudeBin` 空串 = 自动探测（老包 `claude-code-acp` / 新包 `claude-agent-acp`）。
	 */
	const claudeClient = createClaudeClient({
		bin: options.claudeBin || undefined,
		args: options.claudeArgs,
		cwd: options.workspace,
		log: (text) => options.onLog(text, { engine: "claude" }),
	});

	/**
	 * Antigravity 的 ACP 客户端（懒启动；默认对齐 `~/.gemini/antigravity` 与桌面端共用会话）。
	 * 会话清单（`session/list`）与引擎实例复用同一个子进程。
	 */
	const agyLocation = resolveAgyDataLocation({ appDataDir: options.agyAppDataDir });
	const agyClient = createAgyClient({
		bin: options.agyBin,
		appDataDir: options.agyAppDataDir,
		args: options.agyArgs,
		cwd: options.workspace,
		log: (text) => options.onLog(text, { engine: "agy" }),
	});

	/** 通用声明式 ACP 客户端（全部懒启动：本机没装不会拉起任何子进程，切到它才启动） */
	const genericAcpClients = new Map<GenericAcpAgentKey, GenericAcpClient>();
	const genericAcpOptions: Partial<Record<GenericAcpAgentKey, { client: GenericAcpClient }>> = {};
	const genericAcpSessions: Record<string, () => Promise<PiProject[]>> = {};
	for (const spec of GENERIC_ACP_AGENTS) {
		const client = createGenericAcpClient(spec, {
			cwd: options.workspace,
			...(options.extraEnvFor ? { env: () => options.extraEnvFor!(spec.key) } : {}),
			log: (text) => options.onLog(text, { engine: spec.key }),
		});
		genericAcpClients.set(spec.key, client);
		genericAcpOptions[spec.key] = { client };
		genericAcpSessions[spec.key] = createGenericAcpSessionsProvider(spec, {
			client,
			workspace: options.workspace,
			log: (text) => options.onLog(text, { engine: spec.key }),
		});
	}

	/**
	 * codex 的子代理策略：**每次建会话现读**模板库（面板改完，下一条新会话就生效）。
	 *
	 * 读不到模板目录（精简部署）= 关掉：宁可不给 spawn 工具，也不要让模型
	 * 拿着一堆它看不见的「类型」乱派活。
	 */
	const codexSubagentPolicy = (): CodexSubagentPolicy => {
		const plan = subagentPolicy();
		return {
			enabled: plan.enabled,
			concurrency: plan.concurrency,
			language: plan.language,
			profiles: plan.profiles.map((profile) => ({
				id: profile.id,
				label: profile.label,
				description: profile.description,
				systemPrompt: profile.systemPrompt,
				tools: profile.tools,
			})),
		};
	};

	const registry = createBuiltinEngineRegistry({
		onNotice: options.onNotice,
		...(options.skillPaths ? { skillPaths: options.skillPaths } : {}),
		onLog: (text) => options.onLog(text),
		...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
		...(options.uiLanguage ? { uiLanguage: options.uiLanguage } : {}),
		...(options.isCommanderSession ? { isCommanderSession: options.isCommanderSession } : {}),
		...(options.disabledSubagentsFor ? { disabledSubagentsFor: options.disabledSubagentsFor } : {}),
		...(options.subagentAgentDir ? { subagentPolicy, subagentAgentDir: options.subagentAgentDir } : {}),
		...(options.cron ? { cron: options.cron } : {}),
		...(options.appearance ? { appearance: options.appearance } : {}),
		...(options.settings ? { settings: options.settings } : {}),
		...(options.canvas ? { canvas: options.canvas } : {}),
		...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
		...(options.acpMcpServers ? { acpMcpServers: options.acpMcpServers } : {}),
		...(options.aliasSession ? { aliasSession: options.aliasSession } : {}),
		codex: {
			client: codexClient,
			bin: options.codexBin,
			home: options.codexHome,
			subagentPolicy: codexSubagentPolicy,
		},
		dsh: {
			client: dshClient,
			bin: options.dshBin,
			home: options.dshHome,
			model: defaultModel,
			systemPromptFallback: buildDshGuidance,
		},
		opencode: {
			client: opencodeClient,
			bin: options.opencodeBin,
			args: options.opencodeArgs,
			model: options.opencodeModel ?? null,
		},
		claude: {
			client: claudeClient,
			bin: options.claudeBin || undefined,
			args: options.claudeArgs,
			model: options.claudeModel ?? null,
		},
		agy: {
			client: agyClient,
			bin: options.agyBin,
			appDataDir: options.agyAppDataDir ?? null,
			args: options.agyArgs,
			model: options.agyModel ?? null,
		},
		genericAcp: genericAcpOptions,
	});

	const catalog = createEngineCatalog({
		registry,
		sessions: {
			...genericAcpSessions,
			pi: options.piSessions,
			// fake 是「剧本回放」引擎：历史沿用 pi 的存储（本地演练 / 冒烟时侧栏不至于全空）
			fake: options.piSessions,
			codex: createCodexSessionsProvider({ client: codexClient, log: (text) => options.onLog(text) }),
			// dsh 的历史会话清单：读 ~/.dsh 的 workspace.json + 会话投影缓存（只读）
			dsh: createDshSessionsProvider({ home: options.dshHome ?? undefined, log: (text) => options.onLog(text) }),
			// opencode 的历史会话清单：按项目 cwd 逐个 `session/list`（接口是项目作用域的）
			opencode: createOpencodeSessionsProvider({
				client: opencodeClient,
				workspaces: opencodeWorkspaces,
				log: (text) => options.onLog(text),
			}),
			// claude 的历史会话清单：直接读 `~/.claude/projects/*/*.jsonl`（标题/时间/模型都在文件里）
			claude: createClaudeSessionsProvider({ log: (text) => options.onLog(text) }),
			// freehand 的历史会话清单：直接读 `~/.freehand/sessions/*/session.json` + `messages.json`
			freehand: createFreehandSessionsProvider({ log: (text) => options.onLog(text) }),
			// agy 的历史会话清单：ACP `session/list`（全局）+ `brain/<id>/.../transcript.jsonl` 模型与时间补全
			agy: createAgySessionsProvider({
				client: agyClient,
				location: agyLocation,
				log: (text) => options.onLog(text),
			}),
		},
	});

	const resolved = registry.resolve(options.engineName);
	if (resolved.fallbackFrom) {
		options.onLog(`POP_AGENT_ENGINE 未注册，回落到 pi（可选：${registry.names().join(" / ")}）`, {
			requested: resolved.fallbackFrom,
		});
	}

	const botEngine = options.botSessionDir
		? createPiSdkEngine({
				sessionDir: options.botSessionDir,
				onNotice: (text, level) => {
					options.onLog(text);
					options.onNotice(text, level);
				},
				log: (level, text, ctx) => options.onLog(text, { ...ctx, level, engine: "bot-pi" }),
				...(options.skillPaths ? { skillPaths: options.skillPaths } : {}),
				...(options.thinkCount ? { thinkCount: options.thinkCount } : {}),
				...(options.uiLanguage ? { uiLanguage: options.uiLanguage } : {}),
				...(options.botProfileFor ? { botProfileFor: options.botProfileFor } : {}),
				...(options.disabledSubagentsFor ? { disabledSubagentsFor: options.disabledSubagentsFor } : {}),
				...(options.cron ? { cron: options.cron } : {}),
				...(options.appearance ? { appearance: options.appearance } : {}),
				...(options.settings ? { settings: options.settings } : {}),
				...(options.canvas ? { canvas: options.canvas } : {}),
				...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
			})
		: undefined;

	return {
		registry,
		catalog,
		resolved,
		codexClient,
		...(botEngine ? { botEngine } : {}),
		// 收掉外部引擎的子进程；pi 是进程内 SDK，不需要额外收
		close: () => {
			codexClient.close();
			dshClient.close();
			opencodeClient.close();
			claudeClient.close();
			agyClient.close();
			for (const client of genericAcpClients.values()) client.close();
		},
		reloadClient: (engine: string) => {
			if (engine === "codex") codexClient.close();
			else if (engine === "dsh") dshClient.close();
			else if (engine === "opencode") opencodeClient.close();
			else if (engine === "claude") claudeClient.close();
			else if (engine === "agy") agyClient.close();
			else genericAcpClients.get(engine as GenericAcpAgentKey)?.close();
		},
	};
}
