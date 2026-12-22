/**
 * 入口：一个 HTTP 端口 + 实时通道（WS 或 SSE/RPC，ADR-0032）。
 */
import { defaultSkillsDir } from "./skills/skill-store.js";
import { canonicalCwd } from "./util/canonical-cwd.js";
import { suppressSqliteExperimentalWarning } from "./util/sqlite.js";

suppressSqliteExperimentalWarning();
import { homedir, hostname, networkInterfaces } from "node:os";
import { createServer } from "node:http";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createEngineWiring } from "./engine/wiring.js";
import { createSharedBotEngine } from "./engine/switchable.js";
import type { EngineProviderCatalogEntry } from "./engine/port.js";
import { createFileRuleStore } from "./approval/rules.js";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { PROTOCOL_VERSION, type ProtocolError } from "./protocol.js";
import { acquireLock, defaultIsAlive, describeHolder, releaseLock } from "./session/lock.js";
import { fetchHealth } from "./cli-info.js";
import { createRuntime, type Runtime } from "./session/runtime.js";
import { createRuntimePool, type RuntimePool } from "./session/runtime-pool.js";
import { clearLastSession, readLastView, resolveBootEngine, saveLastEngine, saveLastSession } from "./session/last-view.js";
import { createFileSettingsStore, readSettingsSync, resolveUiLanguage } from "./session/settings.js";
import { createBotSessionsProvider, createPiSessionsProvider, piAgentDir } from "./session/pi-sessions-provider.js";
import { findSubagentProfile } from "./subagents/profile-store.js";
import { migrateLegacyAgentsDir } from "./subagents/migrate.js";
import { createBotGroupStore } from "./bots/group-store.js";
import { createExternalBotSessionStore } from "./bots/ext-session-store.js";
import { enrichModelOptions } from "./util/model-specs.js";
import { createUploadStore } from "./uploads/upload-store.js";
import { createProviderWiring } from "./providers/provider-handlers.js";
import { providerPool } from "./providers/provider-pool.js";
import { probeProvider } from "./providers/probe.js";
import { createProviderStore } from "./providers/provider-store.js";
import { createEngineProviderRegistry } from "./providers/engine-providers/registry.js";
import { completeOnce } from "./providers/one-shot.js";
import { createCronRouter, createCronService } from "./cron/index.js";
import { createCronToolPort, type CronToolPort } from "./cron/tool.js";
import type { AppearancePort } from "./session/appearance.js";
import type { SettingsToolPort } from "./session/settings-tool.js";
import { createCanvasStore } from "./session/canvas-store.js";
import type { CanvasPort } from "./session/canvas.js";
import { createBackgroundTaskManager, registerBackgroundTaskRoutes } from "./session/background-tasks.js";
import { createBackgroundTaskNotifier } from "./session/background-task-exec.js";
import { createCanvasMcpBridge } from "./mcp/canvas-mcp-bridge.js";
import type { AppearanceView } from "./protocol.js";
import { DEFAULT_APPEARANCE } from "./session/settings.js";
import { createComputerRouter } from "./computer/routes.js";
import { createTtsRouter, ttsJsonErrorHandler } from "./tts/routes.js";
import { createTtsService } from "./tts/service.js";
import { approvalModeOf, forgetApprovalModeOf, setApprovalModeOf } from "./snapshot/state.js";
import { createCrossEngineVerifier } from "./session/cross-engine-verify.js";
import { createHandoffStore } from "./session/handoff-store.js";
import { createCrossEngineFork } from "./session/cross-engine-fork.js";
import { createShareStore, sanitizeMessagesForShare } from "./share/share-store.js";
import { createCloudShareClient } from "./share/cloud-share.js";
import { registerPublicShareRoutes, registerShareApiRoutes } from "./share/share-routes.js";
import { createAgentRunner, type AgentRunInput } from "./cron/agent-run.js";
import { createTextCompleter, type OneShotTarget } from "./session/one-shot.js";
import { createEnabledStore, isModelEnabled } from "./providers/enabled-models.js";
import { createPluginStore, type PluginStore } from "./engine/pi-plugins.js";
import { createMcpLogin } from "./mcp/mcp-auth.js";
import { createCodexMcpStore, codexConfigPath } from "./mcp/codex-mcp-store.js";
import { createAgyMcpStore, createClaudeMcpStore, createOpencodeMcpStore } from "./mcp/json-mcp-store.js";
import { createNoneMcpStore } from "./mcp/none-mcp-store.js";
import { createMcpStore, type McpStore } from "./mcp/mcp-store.js";
import {
	createAgyPluginStore,
	createClaudePluginStore,
	createCodexPluginStore,
	createNonePluginStore,
	createOpencodePluginStore,
} from "./plugins/engine-plugin-stores.js";
import { createMcpMarket } from "./mcp/mcp-market.js";
import { migrateStoreToCatalog } from "./providers/catalog-writes.js";
import { createPushStore, notifyApprovalRequired, notifyTurnFinished } from "./push/push.js";
import { createMobilePushStore } from "./push/mobile-push.js";
import { loadOrCreateRelayConfig } from "./relay/config.js";
import { registerRelayRoutes } from "./relay/routes.js";
import { createRelayTunnelClient, isViaRelayRequest } from "./relay/tunnel-client.js";
import { registerAuxRoutes } from "./http/aux-routes.js";
import {
	DEFAULT_GC_INTERVAL_MS,
	startWorktreeGcScheduler,
	type WorktreeGcScheduler,
} from "./files/worktree-gc.js";
// ADR-0047：右侧「网页」页的代理（绕开 X-Frame-Options / CSP frame-ancestors）
import { registerWebProxyRoutes } from "./web-proxy/proxy-routes.js";
import { handleMessage, type ClientSink } from "./ws/handle-message.js";
import { replyFrame } from "./ws/reply-frame.js";
import { registerHealthAndStatic } from "./http/health-and-static.js";
import { registerWebSocketRoutes } from "./http/ws-routes.js";
import { effectiveAddress, evaluateAuth, isCrossOriginRejected, isLoopback } from "./http/auth.js";
import { registerUploadRoutes } from "./uploads/upload-routes.js";
import { AsrService } from "./asr/service.js";
import { asrRawErrorHandler, registerAsrRoutes } from "./asr/routes.js";
import { readConfig, validateConfig } from "./util/env.js";
import { createLogger } from "./util/log.js";
import { createRotatingFileSink, logFileName, type RotatingFileSink } from "./util/log-file.js";
import { refreshPriceIndex } from "./util/pricing-index.js";
import { loadBuiltinModelSpecs } from "./engine/builtin-model-specs.js";
import { onPiBundleLoaded, warmupPiBundle } from "./engine/pi-loader.js";
import { createAgyUsageFetcher } from "./engine/agy-usage.js";
import { createCodexUsageFetcher } from "./engine/codex-usage.js";
import { loadModelSpecOverrides, setBuiltinModelSpecs } from "./util/model-specs.js";
import { pickExisting, webDistCandidates } from "./util/paths.js";
import { applyDesktopEnv, readyLine } from "./util/desktop.js";
import { describeEngines, registerEngineRoutes } from "./engine/engine-routes.js";
import { engineStatus, ensurePrefixOnPath } from "./engine/engine-install.js";
import { isLoopbackHostname } from "./util/origin.js";
import { authMiddleware } from "./http/auth.js";
import { createPasswordStore } from "./http/password-store.js";
import { registerAuthRoutes } from "./http/auth-routes.js";
import { createLoginGuard } from "./http/login-guard.js";
import { createLoginActivity } from "./http/login-activity.js";
import { createTotpStore } from "./http/totp-store.js";
import { createDeviceTokenStore } from "./http/device-tokens.js";
import { createWebSessionStore, extractClientTraits } from "./http/web-sessions.js";
import { BRAND_NAME } from "./brand.js";
import { registerLiveRoutes, type Sink } from "./http/live-routes.js";
import { clientContextMiddleware, currentClientId, runWithClientId } from "./http/client-context.js";
import { registerClientLogRoutes } from "./http/client-log-routes.js";
import { registerVoiceSettingsRoutes } from "./http/voice-settings-routes.js";
import { registerSettingsRoutes } from "./http/settings-routes.js";
import { compressText, immutableAssets } from "./http/compress.js";
import { checkDataDirWritable, describeListenError } from "./util/startup.js";
import { migrateLegacyDataDir } from "./util/data-dir.js";
import { DEFAULT_DATA_DIR_NAME } from "./util/env.js";
import { resolveStartupPassword } from "./http/password-store.js";
import { packageMeta } from "./util/version.js";
import { checkForUpdate, describeUpdate } from "./update-check.js";
import { styleText } from "node:util";

const HERE = fileURLToPath(new URL(".", import.meta.url));
/**
 * 桌面 App（ADR-0051）：把壳内置的 node / npm / npx 前置进 PATH。
 *
 * 必须赶在**任何子进程**之前 —— 引擎传输层、终端 pty、MCP 全靠 PATH 找命令，
 * 而它们散在十几个模块里，不可能逐处传 env；改当前进程环境是唯一不漏的做法。
 * 非桌面模式（`npm i -g` / 源码直跑）下是空操作。
 */
const desktopRuntime = applyDesktopEnv();
/** 开发态对外端口（Vite）；dev 脚本用它告诉后端可信来源 */
const DEV_WEB_PORT = Number(process.env.POP_AGENT_DEV_PORT ?? 9090);
/** 快照节流窗口（ADR-0004 §3） */
const SNAPSHOT_WINDOW_MS = 60;
const TICK_MS = 20;

/**
 * 访问密码：**唯一来源是 `<dataDir>/password`**（在 `readConfig` 之前就要定下来）。
 *
 * 以前这个入口（`npm run dev` / `npm run serve`，源码直跑）只认 `POP_AGENT_PASSWORD`，
 * 而 `cli.ts`（`pop` / `npm start`）会先把文件补进 env —— 于是同一个人用两种方式起，
 * 「设置 → 远程」里改的密码只在其中一种方式下生效，重启后就成了「密码怎么变了」
 * （用户 2026-10-30）。现在两边同一个口径：文件优先，env 只在文件还没生成时当一次性来源。
 */
const startupDataDir =
	process.env.POP_AGENT_DATA_DIR && process.env.POP_AGENT_DATA_DIR !== ""
		? resolve(process.env.POP_AGENT_DATA_DIR)
		: join(homedir(), DEFAULT_DATA_DIR_NAME);
const startupPassword = resolveStartupPassword(join(startupDataDir, "password"), process.env.POP_AGENT_PASSWORD);
if (startupPassword.password !== null) process.env.POP_AGENT_PASSWORD = startupPassword.password;
else delete process.env.POP_AGENT_PASSWORD;

const {
	config,
	problems: envProblems,
	notes: envNotes,
	workspaceFallback,
} = readConfig(process.env, {
	home: homedir(),
	cwd: process.cwd(),
});
let fileSink: RotatingFileSink | null = null;
/** `fileSink` 在 `main()` 校验数据目录可写后才挂上；把此前的早期启动日志暂存起来，挂上后立刻补写进 pop-agent.log */
const pendingFileLines: string[] = [];
const MAX_PENDING_FILE_LINES = 200;
function attachFileSink(): void {
	if (fileSink) return;
	fileSink = createRotatingFileSink({ file: logFileName(config.dataDir), onError: (message) => logger.warn(message) });
	if (pendingFileLines.length > 0) {
		for (const line of pendingFileLines.splice(0, pendingFileLines.length)) {
			fileSink.write(line);
		}
	}
}
/**
 * 前台运行（CLI 默认）：终端只留 error。
 *
 * 以前是 info，后来收到 warn/error；再收到只剩 error（用户 2026-11-26：「pop 启动时下面这堆文案
 * 也不要显示」）—— 启动时打几行 JSON（装载会话索引、云端语音、上传…）对“我只是想打开页面”的人
 * 就是噪声，把终端里他自己的历史冲没了。
 * 它们仍然**全部**进轮转日志文件（`~/.pop-agent/logs/pop-agent.log`）；想看回终端：
 *   `POP_AGENT_LOG=warn pop`（只看警告）、`POP_AGENT_LOG=info|debug`（全打）。
 */
const foreground = process.env.POP_AGENT_FOREGROUND === "1";
const quietConsole = foreground && !process.env.POP_AGENT_LOG;
const logger = createLogger({
	level: config.logLevel,
	scope: "app",
	sink: (line, level) => {
		if (!quietConsole || level === "error") process.stdout.write(`${line}\n`);
		if (fileSink) {
			fileSink.write(line);
		} else if (pendingFileLines.length < MAX_PENDING_FILE_LINES) {
			pendingFileLines.push(line);
		}
	},
});
// 密码来源只记来源、记来源里的**文件名**，绝不记密码本身：
// 「改了密码还是不生效」十有八九是读的那份和你改的不是同一份。
if (startupPassword.source === "migrated") {
	logger.info("访问密码来自环境变量，已一次性存进数据目录（以后只读那份）", {
		file: join(startupDataDir, "password"),
	});
} else if (startupPassword.source === "none") {
	logger.info("没有设访问密码：远程访问一律不开（本机回环免密）");
} else if (startupPassword.conflict) {
	logger.info(`环境变量里的密码与数据目录那份不一致：以 ${join(startupDataDir, "password")} 为准`);
}
// 内置运行时到底注进去没有：桌面模式下排查「终端里找不到 codex」的第一条线索
if (desktopRuntime.applied) {
	logger.info("桌面模式：内置运行时已前置进 PATH", { dirs: desktopRuntime.dirs });
	// 用户自己的命令目录（nvm / homebrew / bun …）：Finder 启动的 App 拿不到 shell 的 PATH，
	// 不补进来就是「终端里能跑 codex，App 里说没装」。只打段数，不刷一屏路径。
	if (desktopRuntime.fromShell.length > 0) {
		logger.info("桌面模式：合并了用户登录 shell 的 PATH", { dirs: desktopRuntime.fromShell.length });
	}
}
/**
 * 用户点「安装」装过的引擎落在 `<dataDir>/bin`（那是个标准 npm prefix，见 engine-install.ts）。
 * 进程一重启这条 PATH 就没了 —— 不挂回来的话界面会说「没装」，而人明明刚装过。
 */
const enginesBin = ensurePrefixOnPath(config.dataDir);
if (enginesBin) logger.info("已把装过的引擎目录挂回 PATH", { dir: enginesBin });

// 单用户工作台：一处 fire-and-forget 的 Promise 拒绝（推送写盘失败、模型热重载失败……）
// 不该把整个服务带走（Node ≥15 默认会直接退出）。记日志、继续跑。
process.on("unhandledRejection", (reason) => {
	logger.error("未处理的 Promise 拒绝（已记录，进程继续）", {
		message: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
	});
});
// 同一个口径的另外半边：**同步抛出**的异常（最典型的是扩展塞在 setTimeout 里的渲染，
// 比如 `token-speed.ts` 调 pi 的 theme 时抛 `Theme not initialized`）。
// 没人 catch 的 timer 异常在 Node 里等于「杀进程」—— 一条扩展的渲染错就能把整个工作台带走，
// 用户看到的就是服务突然没了、终端回到提示符。这里记下来、继续跑。
//
// 取舍：单用户本地工作台，宁可带着可能的脏状态继续（顶多某个界面块不刷新），
// 也不要一按就死 —— 死了连日志面板都打不开。真到了没法自救的地步，用户重启就是了。
process.on("uncaughtException", (error) => {
	logger.error("未捕获的异常（已记录，进程继续）", {
		message: error instanceof Error ? (error.stack ?? error.message) : String(error),
	});
});

/** 局域网地址自动放行；域名仍要显式配 */
const localAddresses = Object.values(networkInterfaces())
	.flat()
	.filter((item): item is NonNullable<typeof item> => Boolean(item) && item?.internal === false)
	.map((item) => item.address);

const policy = {
	port: config.port,
	devPorts: [DEV_WEB_PORT],
	extraHosts: [...new Set([...localAddresses, ...config.allowedHosts])],
};

let shuttingDown = false;

/** SSE / WS 连接：clientId → 写入函数（每客户端一份独立引擎与会话视图，ADR-0033） */
const sinks = new Map<string, Sink>();
const poolRef: { current: RuntimePool | null } = { current: null };
const activeRuntime = (clientId = currentClientId()): Runtime => {
	const pool = poolRef.current;
	if (!pool) throw new Error("RuntimePool 尚未初始化");
	return pool.forClient(clientId);
};

const piSessions = createPiSessionsProvider({ agentDir: piAgentDir(), dataDir: config.dataDir });
const botSessionsRoot = join(config.dataDir, "bot-sessions");
const botSessionDir = join(botSessionsRoot, "all");
const botSessions = createBotSessionsProvider({ sessionsRoot: botSessionsRoot, dataDir: config.dataDir });
const extBotSessions = createExternalBotSessionStore(config.dataDir);
const botGroupStore = createBotGroupStore(config.dataDir);

/**
 * 会话里的 `cron` 工具（ADR-0049）：引擎先建、定时任务服务后建，
 * 所以给引擎的是一个惰性 getter，真正取端口发生在建会话的时候（那时已经赋过值）。
 */
let cronToolPort: CronToolPort | null = null;

/**
 * 会话里的 `appearance` 工具（ADR-0050）：它要调 runtime.applySettings（落盘 + 推快照），
 * 而 runtime 在引擎之后才建 —— 所以这里也是惰性 getter。
 */
let appearancePort: AppearancePort | null = null;
/** 会话与 HTTP API 共用的全量工作台设置端口（覆盖 7 个设置页签） */
let settingsToolPort: SettingsToolPort | null = null;

/**
 * 会话里的 `canvas` 工具：画布存在 `<dataDir>/canvas/`，写完推一帧快照。
 * 和 appearance 一样惰性：端口要调 `runtime.pushSnapshot()`，而 runtime 在本文件后面才建。
 */
let canvasPort: CanvasPort | null = null;
const canvasStore = createCanvasStore(config.dataDir);
/**
 * 跨引擎分叉的待注入上下文：`<dataDir>/handoffs/`。各引擎 Runtime 共用一份 ——
 * 登记的是目标引擎的会话，发第一条消息时由目标引擎的 Runtime 取用；重启后从磁盘读回。
 */
const handoffStore = createHandoffStore(config.dataDir, (message, ctx) => logger.warn(message, ctx));
/** 会话静态只读分享快照存储（`<dataDir>/shares/`） */
const shareStore = createShareStore(config.dataDir, (message, ctx) => logger.warn(message, ctx));
const workspaceOfConversation = (conversationId: string): string => {
	const target = poolRef.current?.findByConversation(conversationId) ?? poolRef.current?.forClient();
	const state = target?.state();
	if (!state) return config.workspace;
	const active = state.conversations.find((item) => item.id === conversationId)?.workspace;
	if (active) return active;
	const root = state.filesRootByConversation[conversationId];
	if (root) return root;
	for (const project of state.piProjects) {
		const hit = project.sessions.find((session) => session.id === conversationId);
		if (hit) return hit.cwd || project.cwd;
	}
	return config.workspace;
};
const backgroundTaskNotifier = createBackgroundTaskNotifier({
	remainingRunningOf: (conversationId) =>
		backgroundTasks.list(conversationId).filter((item) => item.status === "running").length,
	canDeliver: (conversationId) => {
		if (shuttingDown) return false;
		return poolRef.current?.findByConversation(conversationId) !== null;
	},
	deliver: async (conversationId, text) => {
		const rt = poolRef.current?.findByConversation(conversationId);
		if (!rt || shuttingDown) return;
		const result = await rt.sendMessage(text, undefined, "queue", conversationId);
		if (!result.ok) {
			logger.warn("后台任务完成自动通知主会话失败", {
				conversationId,
				code: result.error.code,
				message: result.error.message,
			});
		}
	},
	onError: (conversationId, error) => {
		logger.warn("后台任务完成自动通知主会话异常", {
			conversationId,
			message: error instanceof Error ? error.message : String(error),
		});
	},
});
const backgroundTasks = createBackgroundTaskManager({
	onChanged: () => poolRef.current?.pushAllSnapshots(),
	onNotice: (text, level, conversationId) => {
		const target = conversationId ? poolRef.current?.findByConversation(conversationId) : null;
		(target ?? poolRef.current?.forClient())?.notify(text, level);
	},
	onSettled: (event) => backgroundTaskNotifier.notify(event),
	onTriggered: (event) => backgroundTaskNotifier.notifyTrigger(event),
});
const NATIVE_NO_SESSION_ENGINES = new Set(["pi", "codex", "claude", "fake"]);
const crossEngineVerifier = createCrossEngineVerifier({
	publishRun: (run, onInterrupt) => {
		const target = poolRef.current?.findByConversation(run.conversationId);
		target?.upsertSubagentRun(run, onInterrupt);
	},
	uploadStore: {
		read: (id) => uploadStore.read(id),
		pathOf: (id) => uploadStore.pathOf(id),
	},
	resolveEngine: (name) => {
		const entry = engineWiring.catalog.get(name);
		if (!entry) return null;
		const pool = poolRef.current;
		if (!pool) return null;
		const targetRuntime = pool.forEngine(entry.descriptor.name);
		return {
			name: entry.descriptor.name,
			label: entry.descriptor.label,
			engine: entry.engine,
			nativeNoSession: NATIVE_NO_SESSION_ENGINES.has(entry.descriptor.name),
			prepareVerifySession: (sessionId) => setApprovalModeOf(targetRuntime.state(), sessionId, "allow"),
			cleanupSessionMeta: (sessionId) => forgetApprovalModeOf(targetRuntime.state(), sessionId),
		};
	},
	canDeliver: (conversationId) => !shuttingDown && poolRef.current?.findByConversation(conversationId) !== null,
	deliverResult: async (conversationId, text) => {
		const rt = poolRef.current?.findByConversation(conversationId);
		if (!rt || shuttingDown) return;
		const result = await rt.sendMessage(text, undefined, "queue", conversationId);
		if (!result.ok) {
			throw new Error(`${result.error.code}: ${result.error.message}`);
		}
	},
	notify: (text, level, conversationId) => {
		const target = conversationId ? poolRef.current?.findByConversation(conversationId) : null;
		(target ?? poolRef.current?.forClient())?.notify(text, level);
	},
	log: (text, meta) => logger.warn(text, meta),
});
const canvasMcpBridge = createCanvasMcpBridge({
	port: () => config.port,
	canvasPort: () => canvasPort,
	backgroundTasksPort: () => backgroundTasks,
	settingsPort: () => settingsToolPort,
	workspaceOf: workspaceOfConversation,
});

/** 引擎接线：注册表 + codex 客户端 + 每个引擎的会话来源（engine/wiring.ts） */
const explicitEngineEnv = (process.env.POP_AGENT_ENGINE ?? "").trim();
const bootLastView = readLastView(config.dataDir);
const bootSettings = readSettingsSync(config.dataDir);
let bootEngineName = resolveBootEngine({
	explicitEnv: explicitEngineEnv,
	configEngine: config.engine,
	lastEngine: bootLastView.engine,
	enabledEngines: bootSettings.enabledEngines,
});
// 首次启动且未显式指定引擎时：若本机未装 pi，优先选第一个本机已安装的启用引擎；
// 若所有引擎都未安装，则留在 pi 由工作台界面弹出安装引导。
if (
	explicitEngineEnv === "" &&
	!bootLastView.engine &&
	bootEngineName === "pi" &&
	!engineStatus("pi", { dataDir: config.dataDir }).installed
) {
	const enabled = (bootSettings.enabledEngines ?? []).map((item) => item.trim()).filter((item) => item !== "");
	const fallbackInstalled = describeEngines(config.dataDir).find(
		(item) => item.name !== "pi" && item.installed && (enabled.length === 0 || enabled.includes(item.name)),
	);
	if (fallbackInstalled) bootEngineName = fallbackInstalled.name;
}
const engineProviderRegistry = createEngineProviderRegistry({
	codexHome: config.codexHome,
	dshHome: config.dshHome,
});
const engineWiring = createEngineWiring({
	engineName: bootEngineName,
	codexBin: config.codexBin,
	codexHome: config.codexHome,
	extraEnvFor: (engine) => engineProviderRegistry.extraEnvFor(engine),
	dshBin: config.dshBin,
	dshHome: config.dshHome,
	dshModel: config.dshModel,
	dshPatches: config.dshPatches,
	dshPatchDir: join(config.dataDir, "dsh-patches"),
	opencodeBin: config.opencodeBin,
	opencodeArgs: config.opencodeArgs,
	opencodeModel: config.opencodeModel,
	claudeBin: config.claudeBin,
	claudeArgs: config.claudeArgs,
	claudeModel: config.claudeModel,
	agyBin: config.agyBin,
	agyAppDataDir: config.agyAppDataDir,
	agyArgs: config.agyArgs,
	agyModel: config.agyModel,
	// 技能目录：pi 只扫自己那份（~/.pi/agent/skills），我们的技能在 ~/.agents/skills。
	// 不给它，`/skill:xxx` 就不会被展开成技能正文（模型只会收到字面文本）。
	skillPaths: [defaultSkillsDir()],
	// Bot / 子代理模板目录：统一落工作台自己的 dataDir（~/.pop-agent/agents），与 Pi 配置目录隔离
	subagentAgentDir: config.dataDir,
	// 「下一步建议」要几条 = 设置里「想想」的那个数：pi / codex 建会话时现读（读的是盘上的
	// settings.json，改了设置下一条会话就生效）；dsh 只能在启动时取一次（进程级 patch）
	thinkCount: () => readSettingsSync(config.dataDir).thinkCount,
	uiLanguage: () => resolveUiLanguage(readSettingsSync(config.dataDir)),
	isCommanderSession: (sessionId) =>
		Boolean(readSettingsSync(config.dataDir).sessionPrefs.commander?.includes(sessionId)),
	disabledSubagentsFor: (ws) => {
		const map = readSettingsSync(config.dataDir).projectPrefs.disabledSubagents;
		if (!map || !ws) return [];
		return map[canonicalCwd(ws)] ?? [];
	},
	// 会话里的 cron 工具（建任务默认绑当前会话，见 cron/tool.ts）
	cron: () => cronToolPort,
	// 外观字号工具（在对话里改字，ADR-0050）
	appearance: () => appearancePort,
	// 工作台全量设置工具（Agent / 界面 / 对话 / 外观 / 主题 / 语言 / 快捷键）
	settings: () => settingsToolPort,
	// 画布工具（把「接下来要做什么」画到右侧画布上：pi 走内置扩展，ACP 引擎走本机 stdio MCP）
	canvas: () => canvasPort,
	// 后台任务与常驻脚本工具（pi 走内置扩展，ACP 引擎共用本机 stdio MCP）
	backgroundTasks: () => backgroundTasks,
	acpMcpServers: (conversationId) => canvasMcpBridge.mcpServersFor(conversationId),
	aliasSession: (fromId, toId) => canvasMcpBridge.aliasConversation(fromId, toId),
	workspace: config.workspace,
	piSessions,
	botSessionDir,
	botProfileFor: (sessionId, explicitBotId) => {
		const botId = explicitBotId || readSettingsSync(config.dataDir).botPrefs?.sessionBotMap[sessionId];
		if (!botId) return null;
		return findSubagentProfile(config.dataDir, botId);
	},
	onNotice: (text, level) => poolRef.current?.forClient().notify(text, level),
	// 引擎子进程的 stderr / 诊断输出：正常运行时它是噪声（codex、dsh 都会吐），
	// 真正要用户知道的事走 onNotice（界面提示）。所以记日志光进文件，别占终端。
	// `meta.level` 是引擎自己标的等级（provider 报错 / 自动重试等），没标就按 info。
	onLog: (text, meta) => {
		const { level: rawLevel, ...ctx } = meta ?? {};
		const level = rawLevel === "debug" || rawLevel === "warn" || rawLevel === "error" ? rawLevel : "info";
		logger[level](text, Object.keys(ctx).length > 0 ? ctx : undefined);
	},
});
const engineCatalog = engineWiring.catalog;
const resolved = engineWiring.resolved;

/** 引擎在 runtime 建好之前就会创建，用一个 ref 把「通知」转发给界面 */
/** provider 配置存储（ADR-0025）：复用 pi 自己的 models-store.json / auth.json */
const providerStore = createProviderStore({ agentDir: piAgentDir(), now: Date.now });
/** 启动时的配置补齐（main 里会 await 它：避免和价格索引抢着读同一个文件） */
const catalogMigration = migrateStoreToCatalog(piAgentDir()).then((migrated) => {
	if (migrated.length > 0) logger.info("已把老 provider 补进 models.json", { providers: migrated });
});
const enabledStore = createEnabledStore({ agentDir: piAgentDir() });
const pushStore = createPushStore({
	dataDir: config.dataDir,
	now: Date.now,
	// 推送失败只进日志（`失败 403` 这种状态码看不出病因，body 里的
	// `BadJwtToken` / `VapidPkHashMismatch` 才是）；它也不该弹成界面提示 ——
	// 回合结束时用户可能根本不在电脑前。
	log: (message, meta) => logger.warn(message, meta),
});
const relayConfigPath = join(config.dataDir, "relay.json");
const relayClient = createRelayTunnelClient({
	localPort: () => config.port,
	config: loadOrCreateRelayConfig(relayConfigPath, process.env.POP_AGENT_RELAY_URL),
	configFile: relayConfigPath,
	log: (message, meta) => logger.info(message, meta),
});
/** 云分享服务客户端（对接 `https://s.xs25.cn`，透传中继 hostId 让邀请码、设备与分享短链打通） */
const cloudShareClient = createCloudShareClient(config.dataDir, (message, ctx) => logger.warn(message, ctx), {
	hostIdOf: () => relayClient.status().hostId,
	defaultLabel: hostname(),
});
const mobilePushStore = createMobilePushStore({
	file: join(config.dataDir, "mobile-push-devices.json"),
	relayHeaders: () => relayClient.pushHeaders(),
	log: (message, meta) => logger.warn(message, meta),
});

const runProviderRequest = createProviderWiring({
	store: providerStore,
	logger,
	probe: probeProvider,
	enabled: enabledStore,
	catalog: () => engineCatalogProvidersFor(activeRuntime().state().engine),
	getRuntime: () => activeRuntime(),
});

/**
 * 引擎目录里的 provider（含**没配 key** 的）：拼「官方内置服务商」用。
 * 引擎不支持（codex / dsh / opencode / claude）就当没有 —— 那些引擎的模型不归 pi 的目录管。
 */
const engineCatalogProvidersFor = async (engineName: string): Promise<EngineProviderCatalogEntry[]> => {
	const entry = engineCatalog.get(engineName);
	return (await entry?.engine.listProviderCatalog?.()) ?? [];
};

/** 懒读：provider 列表里要带上内置 provider 分组，而那需要对应引擎的 runtime 模型表 */
const providerListFor = (engineName: string, getRuntime: () => Runtime | null) => async () => {
	const live = getRuntime()?.state();
	const pool = await providerPool({
		models: live?.models ?? [],
		catalog: () => engineCatalogProvidersFor(engineName),
	});
	const list = await providerStore.list(pool);
	// `enabledModels` 存在 `~/.pi/agent/settings.json`，仅属于 pi 引擎的白名单；
	// 不能写进 agy / codex / claude / opencode / dsh 的运行时状态，否则会把它们的模型全部滤空。
	if (live) live.enabledModels = engineName === "pi" ? await enabledStore.read() : [];
	return list;
};

/**
 * 一次性文本补全：给「标题 / 模板 / 想想」三块共用（不跑 agent 回合）。
 *
 * 两层：
 *   ① 当前引擎直连（pi 有 `completeText`）：用该会话的模型与鉴权，订阅登录 / token 刷新均由引擎自己管；
 *   ② 工作台直连：拿 `providerStore` 里的 key / access token 发请求，**任何引擎都适用**。
 * 模型选择顺序：该会话在用的模型 → 其余有凭证的模型（最多试 3 个）。
 */
const listOneShotTargets = async (): Promise<OneShotTarget[]> => {
	const providers = await providerStore.list();
	const targets: OneShotTarget[] = [];
	for (const view of providers) {
		const credential = await providerStore.readCredential(view.provider);
		// 没凭证 / 订阅 token 已过期：发了也是 401，不如跳过（错误会在“没有可用模型”里体现）
		if (credential.kind === "none") continue;
		if (credential.kind === "oauth" && credential.expiresAt !== null && credential.expiresAt <= Date.now()) continue;
		const secret = credential.kind === "apiKey" ? credential.key : credential.access;
		const headers = await providerStore.readHeaders(view.provider);
		const accountId = credential.kind === "oauth" ? credential.accountId : null;
		for (const model of view.models) {
			const api = model.api ?? view.api;
			// 工作台直连只实现了 Codex 的 OAuth 协议；其它 OAuth 订阅应走上面的 engine.completeText，
			// 不能拿 OAuth access token 当成普通 API key 去敲上游。
			if (credential.kind === "oauth" && view.provider !== "openai-codex" && api !== "openai-codex-responses") {
				continue;
			}
			targets.push({
				provider: view.provider,
				model: model.id,
				api,
				baseUrl: model.baseUrl ?? view.baseUrl,
				credential: secret,
				accountId,
				headers,
			});
		}
	}
	return targets;
};

const createCompleteTextFor = (getRuntime: () => Runtime | null) =>
	createTextCompleter({
		engineComplete: async (conversationId, prompt, system) => {
			return (await getRuntime()?.completeWithEngine(conversationId, prompt, system)) ?? null;
		},
		sessionModelOf: (conversationId) => {
			const live = getRuntime()?.state();
			if (!live) return null;
			return live.modelByConversation[conversationId] ?? live.model ?? null;
		},
		availableTargets: listOneShotTargets,
		send: async (target, input) => {
			const result = await completeOnce({
				api: target.api,
				baseUrl: target.baseUrl,
				modelId: target.model,
				credential: target.credential,
				...(target.accountId ? { accountId: target.accountId } : {}),
				...(target.headers ? { headers: target.headers } : {}),
				system: input.system,
				prompt: input.prompt,
			});
			if (!result.ok)
				logger.info("一次性补全失败", { provider: target.provider, model: target.model, message: result.message });
			return result;
		},
	});

/**
 * 「回合结束」的额外订阅者（cron 的 agent 任务靠它收尾）。
 *
 * 为什么不在 runtime 里加钩子：runtime 已经通过 `onTurnFinished` 把这件事广播出来了，
 * 这里只是多一个进程内的旁听者，改动面最小。
 */
const turnEndListeners = new Set<
	(info: { engine: string; conversationId: string; failed: boolean; interrupted: boolean }) => void
>();

/**
 * 快照体积/序列化耗时只在这些阈值之上才落一条日志（且 3 秒内最多一条）。
 *
 * 手机切会话卡不卡，一半取决于这一个数字：一帧 400KB 的 snapshot 要经过「深拷贝 100 条消息
 * → JSON.stringify → gzip → 网络 → 手机端 JSON.parse → 100 条 Markdown 重新解析」。
 * 流式期间每帧都会走这里，所以必须节流，否则日志比快照还重。
 */
const SLOW_SNAPSHOT_MS = 20;
const BIG_SNAPSHOT_BYTES = 200 * 1024;
const SNAPSHOT_LOG_GAP_MS = 3000;
let lastSnapshotLogAt = 0;

const sharedSettingsStore = createFileSettingsStore(config.dataDir);
const sharedRuleStore = createFileRuleStore(config.dataDir);

const agyUsageFetcher = createAgyUsageFetcher({
	bin: config.agyBin,
	cacheFile: join(config.dataDir, "agy-usage-cache.json"),
});

const sharedBotEngine = engineWiring.botEngine ? createSharedBotEngine(engineWiring.botEngine) : null;
/** 按引擎名懒建共享审批多路复用器：无论作为主引擎还是跨引擎 Bot/群聊发言引擎，各 Runtime 的审批互不覆盖 */
const sharedCatalogEngines = new Map<string, ReturnType<typeof createSharedBotEngine>>();
const sharedCatalogEngineFor = (engineName: string) => {
	const name = engineName.trim().toLowerCase();
	if (!name) return null;
	if (name === "pi" && sharedBotEngine) return sharedBotEngine;
	const existing = sharedCatalogEngines.get(name);
	if (existing) return existing;
	const entry = engineCatalog.get(name);
	if (!entry) return null;
	const mux = createSharedBotEngine(entry.engine);
	sharedCatalogEngines.set(name, mux);
	return mux;
};
const sharedMainEngineFor = (engineName: string, fallback: import("./engine/port.js").EnginePort) => {
	const name = engineName.trim().toLowerCase();
	const existing = sharedCatalogEngines.get(name);
	if (existing) return existing.forRuntime();
	const mux = createSharedBotEngine(fallback);
	sharedCatalogEngines.set(name, mux);
	return mux.forRuntime();
};

const runtimePool = createRuntimePool({
	defaultEngine: resolved.descriptor.name,
	catalog: engineCatalog,
	sinks,
	windowMs: SNAPSHOT_WINDOW_MS,
	onStartupInfo: (text) => logger.info(text),
	onDefaultEngineChange: (engineName) => {
		saveLastEngine(config.dataDir, engineName);
	},
	onSlowSnapshot: ({ engine: engineName, clients, bytes, ms, messages, conversationId }) => {
		if (ms < SLOW_SNAPSHOT_MS && bytes < BIG_SNAPSHOT_BYTES) return;
		const now = Date.now();
		if (now - lastSnapshotLogAt < SNAPSHOT_LOG_GAP_MS) return;
		lastSnapshotLogAt = now;
		logger.info("快照偏大/偏慢（切会话与流式卡顿的主要来源）", {
			engine: engineName,
			ms,
			kb: Math.round(bytes / 1024),
			clients,
			messages,
			conversationId,
		});
	},
	createForEngine: (entry, emit) => {
		const ownRef: { current: Runtime | null } = { current: null };
		const created = createRuntime({
			engine: sharedMainEngineFor(entry.descriptor.name, entry.engine),
			...(sharedBotEngine ? { botEngine: sharedBotEngine.forRuntime() } : {}),
			botEngineFor: (engineName) => sharedCatalogEngineFor(engineName)?.forRuntime() ?? null,
			botSessions,
			extBotSessions,
			botGroupStore,
			// 自定义 provider 来自 models-store.json；不主动读一次，界面上就只剩内置的那几个
			loadProviders: providerListFor(entry.descriptor.name, () => ownRef.current),
			// 标题 / 模板 / 想想三处共用：绑定到本引擎自己的 Runtime，多引擎并行不串台
			completeText: createCompleteTextFor(() => ownRef.current),
			onTurnFinished: (info) => {
				notifyTurnFinished(pushStore, info);
				mobilePushStore.notifyTurnFinished(info);
				for (const listener of turnEndListeners) listener({ ...info, engine: entry.descriptor.name });
			},
			onApprovalPending: (info) => {
				notifyApprovalRequired(pushStore, info);
				mobilePushStore.notifyApprovalRequired(info);
			},
			rules: sharedRuleStore,
			onStartupInfo: (text) => logger.info(text),
			// 画布：快照里带上当前会话的那份（读盘带缓存，见 session/canvas-store.ts）
			canvasOf: (conversationId) => canvasStore.ensure(conversationId),
			// 画布写回（用户手改状态 / 删节点 / 拖动）：落盘 + 推快照
			canvasWrite: async (conversationId, doc) => {
				await canvasPort?.write(conversationId, doc);
			},
			// 画布撤回 / 前进：栈就在存储层，每次 save 会把上一份压进去
			canvasUndo: (conversationId) => canvasStore.undo(conversationId),
			canvasRedo: (conversationId) => canvasStore.redo(conversationId),
			canvasHistoryOf: (conversationId) => canvasStore.history(conversationId),
			canvasForget: (conversationId) => canvasStore.forget(conversationId),
			backgroundTasksOf: (conversationId) => (conversationId ? backgroundTasks.list(conversationId) : []),
			backgroundTaskCounts: () => backgroundTasks.runningCounts(),
			// 切会话的分段耗时也进日志：手机上「切会话慢」只能靠这几行数字定位
			log: (message, ctx) => logger.info(message, ctx),
			onActiveSessionChange: (conversationId) => {
				saveLastSession(config.dataDir, entry.descriptor.name, conversationId);
			},
			onSessionDeleted: (conversationId) => {
				clearLastSession(config.dataDir, entry.descriptor.name, conversationId);
				if (ownRef.current?.isBotSession(conversationId)) {
					poolRef.current?.syncBotsFrom(entry.descriptor.name);
				}
			},
			workspace: config.workspace,
			engineName: entry.descriptor.name,
			engineCapabilities: entry.descriptor.capabilities,
			// 默认审批模式（ADR-0034 默认 allow；POP_AGENT_APPROVAL_MODE=ask 可改）
			approvalMode: config.approvalMode,
			turnTimeoutMs: config.turnTimeoutMs,
			settings: sharedSettingsStore,
			handoffStore,
			// Bot / 子代理模板落 ~/.pop-agent/agents（与 settings.json / bot-groups 归拢在一起）
			subagentAgentDir: config.dataDir,
			uploadStore: {
				read: (id) => uploadStore.read(id),
				/** 路径必须跟实际落盘名一致（带原名的那份），不能再拿 `join(dir, id)` 自己拼 */
				pathOf: (id) => uploadStore.pathOf(id),
			},
			piSessions: engineCatalog.sessionsFor(entry.descriptor.name) ?? undefined,
			engines: engineCatalog,
			skipVersionProbe: true,
			emit,
		});
		ownRef.current = created;
		return created;
	},
});

poolRef.current = runtimePool;

/** 画布端口：写回 = 落盘 + 推快照（和外观字号同一条路：浏览器收到快照自己重画） */
canvasPort = {
	read: (conversationId) => canvasStore.ensure(conversationId),
	async write(conversationId, doc) {
		canvasStore.save(conversationId, doc);
		const owner = runtimePool.findByConversation(conversationId);
		if (owner) owner.pushSnapshot();
		else runtimePool.pushAllSnapshots();
		return doc;
	},
};

/**
 * 外观字号的窄端口（ADR-0050）：
 *   - `read()` 把当前三处字号给 agent（用户说「字太小」时它先看现在是多少）；
 *   - `set()` 走 runtime.applySettings —— 和设置面板 `set_settings` 那一条 RPC **同一条路**：
 *     SettingsStore 落盘 settings.json + `pushSnapshot()`，并同步给池里其它引擎。
 */
const appearanceOf = (): AppearanceView => activeRuntime().state().settings.appearance ?? { ...DEFAULT_APPEARANCE };

appearancePort = {
	// 从来没设过时按默认 14 报（工具因此能说清「现在是默认值」）
	read: () => appearanceOf(),
	async set(patch) {
		const target = activeRuntime();
		// 没设过就从默认值起算：agent 说「大一点（+2）」时不该算出一个 NaN
		await target.applySettings({ appearance: { ...appearanceOf(), ...patch } });
		runtimePool.syncSettingsFrom(target.state().engine);
		// 归一化（夹到 2–50/30、取双数）发生在 applySettings 里，所以回读一次再返回，报的就是真实值
		return appearanceOf();
	},
};

settingsToolPort = {
	readSettings: () => activeRuntime().state().settings,
	listEngines: () =>
		engineCatalog.descriptors().map((item) => ({
			name: item.name,
			label: item.label,
		})),
	async applyPatch(patch) {
		const target = activeRuntime();
		await target.applySettings(patch);
		runtimePool.syncSettingsFrom(target.state().engine);
		return activeRuntime().state().settings;
	},
};

/**
 * 跨引擎分叉（`fork_session.targetEngine` 指向另一个引擎）：跨 Runtime 的活儿只能在池这一层做。
 * 源会话按 id 反查所属引擎（查不到就是发起者当前在看的那个）；切视图和顶栏切引擎是同一条路。
 */
const crossEngineFork = createCrossEngineFork({
	sourceOf: (conversationId, clientId) =>
		runtimePool.findByConversation(conversationId) ?? runtimePool.forClient(clientId),
	targetOf: (engineName) => runtimePool.readyEngine(engineName),
	engineInfo: (engineName) => {
		const entry = engineWiring.catalog.get(engineName);
		return entry ? { name: entry.descriptor.name, label: entry.descriptor.label } : null;
	},
	switchClient: (requester, engineName) => {
		if (engineName === "agy") agyUsageFetcher.warm();
		// 不推空白中间帧：紧接着就会在目标引擎新建分支会话并写入带入消息，由后续快照一次性推到位
		return runtimePool.setClientEngine(requester, engineName, { push: false });
	},
	dirExists: (path) => {
		try {
			return statSync(path).isDirectory();
		} catch {
			return false;
		}
	},
	now: () => Date.now(),
});

async function dispatchRequest(socket: ClientSink, raw: string, clientId?: string): Promise<void> {
	const targetRuntime = runtimePool.forClient(clientId);
	await handleMessage(socket, raw, {
		runtime: targetRuntime,
		...(clientId ? { clientId } : {}),
		setEngine: (engineName, requester) => {
			if (engineName === "agy") agyUsageFetcher.warm();
			return runtimePool.setClientEngine(requester, engineName);
		},
		forkToEngine: (payload, requester) => crossEngineFork(payload, requester),
		verifyWithEngines: async (payload, requester) => {
			const state = targetRuntime.state();
			let conversationId =
				payload.conversationId ?? targetRuntime.clientView.activeFor(requester, state.activeId) ?? null;
			const existingMessages = conversationId ? (state.messages[conversationId] ?? []) : [];
			// 新建会话的多引擎 PK 独立于会话内 @ 交叉验证：未指定会话或目标会话已有历史消息时，
			// 必须以当前主引擎为宿主新建一条全新主会话，绝不复用或污染旧会话
			if (payload.mode === "pk" && (!payload.conversationId || existingMessages.length > 0)) {
				const seed = payload.ephemeral ? { ephemeral: true } : undefined;
				const created = await targetRuntime.newConversation(payload.workspace, requester, seed);
				if (!created.ok) return created;
				conversationId = created.conversationId;
			}
			if (!conversationId) {
				return { ok: false, error: { code: "verify.no_conversation", message: "当前还没有活动会话可供对比验证" } };
			}
			const sourceEntry = engineWiring.catalog.get(state.engine);
			const messages = state.messages[conversationId] ?? [];
			const started = await crossEngineVerifier.start({
				conversationId,
				workspace: payload.workspace?.trim() || workspaceOfConversation(conversationId),
				sourceEngineName: state.engine,
				sourceEngineLabel: sourceEntry?.descriptor.label ?? state.engine,
				messages,
				enabledEngines: state.settings.enabledEngines ?? [],
				engines: payload.engines,
				...(payload.tasks?.length ? { tasks: payload.tasks } : {}),
				instruction: payload.instruction,
				rawText: payload.rawText,
				...(payload.mode ? { mode: payload.mode } : {}),
				...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
			});
			return started.ok ? { ok: true, result: started.result } : started;
		},
		afterSettingsChange: () => runtimePool.syncSettingsFrom(targetRuntime.state().engine),
		afterBotsChange: () => runtimePool.syncBotsFrom(targetRuntime.state().engine),
		reply,
		sender: {
			pushSnapshot: () => runtimePool.pushSnapshotForClient(clientId),
			flush: (now) => runtimePool.flushForClient(clientId, now),
		},
		logger,
		runProviderRequest: (request, respond) =>
			runWithClientId(clientId, () => runProviderRequest(request, (result) => respond(result))),
	});
}

function reply(
	socket: ClientSink,
	id: string,
	result: { ok: true; result?: unknown } | { ok: false; error: ProtocolError },
): void {
	// 帧的形状（尤其是「载荷放在 `result` 这一格」）在 `ws/reply-frame.ts`，那里有单测钉着
	socket.send(JSON.stringify(replyFrame(id, result)));
}

// ------------------------------ HTTP ------------------------------

const app = express();
// 绑定当前 HTTP 请求的标签页 clientId 到异步上下文，所有辅助路由据此自动定位到对应引擎
app.use(clientContextMiddleware());
// 工作台内置画布 MCP 的本机回环内部回调（自带 127.0.0.1 + 256-bit 进程随机令牌双重校验）
canvasMcpBridge.registerRoutes(app);
// 登录端点必须挂在鉴权**之前**：此刻还没有 cookie，不能要求先过鉴权（ADR-0031 修订）
const passwordStore = createPasswordStore(config.password, join(config.dataDir, "password"));
/**
 * 登录失败锁（默认 3 次 / 30 分钟，可在 设置 → 远程 里改）。
 *
 * 落在数据目录：**策略和还没过期的锁**都要能活过重启 —— 否则被爆破时
 * 把进程搞挂一次就等于解锁（失败计数只在内存，重启归零可以接受）。
 */
const loginGuard = createLoginGuard({ file: join(config.dataDir, "login-guard.json") });
/** 登录活动（谁试过 / 成功了）：落盘保留最近 200 条，重启后还在 */
const loginActivity = createLoginActivity({ file: join(config.dataDir, "login-activity.json") });
/**
 * 身份验证器（二次验证）：`<dataDir>/totp.json`，权限 0600。
 * 和密码分开存：密码是"谁都能读的一行明文"（同机多账户共享），密钥不行。
 */
const totpStore = createTotpStore(join(config.dataDir, "totp.json"));
/** 手机 App 设备 Bearer Token（0600 落盘）与一次性扫码配对：踢下线时同步关闭对应 WS */
let disconnectDeviceWs: (deviceId: string) => void = () => {};
let disconnectSessionWs: (sessionId: string) => void = () => {};
const deviceTokenStore = createDeviceTokenStore({
	file: join(config.dataDir, "device-tokens.json"),
	onRevoke: (deviceId) => {
		disconnectDeviceWs(deviceId);
		mobilePushStore.removeByDeviceId(deviceId);
	},
});
/** 远程浏览器独立可吊销会话（0600 落盘）：绑定登录 IP 与设备特征，踢下线时秒断对应 WS */
const webSessionStore = createWebSessionStore({
	file: join(config.dataDir, "web-sessions.json"),
	onRevoke: (sessionId) => {
		disconnectSessionWs(sessionId);
	},
});
const defaultLanHost = localAddresses.find((addr) => !addr.includes(":"));
const defaultPairServerUrl = () =>
	relayClient.status().publicUrl ?? (defaultLanHost ? `http://${defaultLanHost}:${config.port}` : undefined);
registerAuthRoutes(app, {
	getPassword: () => passwordStore.get(),
	setPassword: (password) => passwordStore.set(password),
	guard: loginGuard,
	activity: loginActivity,
	totp: totpStore,
	deviceTokens: deviceTokenStore,
	webSessions: webSessionStore,
	defaultServerUrl: defaultPairServerUrl,
	hostLabel: hostname(),
	issuer: BRAND_NAME,
	account: `pop-agent@${hostname()}`,
	brandName: BRAND_NAME,
});
// 公开免密只读分享页（`/s/:token`）：物理隔离在鉴权之前，仅返回静态只读快照 HTML，绝不触碰工作台 API
registerPublicShareRoutes(app, { store: shareStore });
// 鉴权其次：本机放行，其它来源必须过密码或已配对设备 Token；页面请求给登录页，接口请求给 401
app.use(
	authMiddleware({
		getPassword: () => passwordStore.get(),
		brandName: BRAND_NAME,
		totpEnabled: () => totpStore.status().enabled,
		deviceTokens: deviceTokenStore,
		webSessions: webSessionStore,
		guard: loginGuard,
		activity: loginActivity,
		originPolicy: policy,
	}),
);
/**
 * cron 的 agent 任务：开一个新会话、发一条提示词、等回合结束，取最后一条 assistant 正文。
 * 权限策略在 `cron/agent-run.ts` + `approval/unattended.ts`：默认只读，写操作直接被拒。
 */
/**
 * 「某个引擎里有哪些会话」= 已打开的 + 历史清单里的。
 *
 * 只列已打开的会有个坑：定时任务想续跑一条上个月的会话，但它在内存里没开过 ——
 * 界面上选不到，或者选了之后 `conversationExists` 判成不存在。
 */
const knownSessionIdsOf = (rt: Runtime): string[] => {
	const state = rt.state();
	const ids = new Set(state.conversations.map((item) => item.id));
	for (const project of state.piProjects) for (const session of project.sessions) ids.add(session.id);
	return [...ids];
};

/** 在指定引擎的独立 Runtime 上跑一次 Agent 定时任务（不切换前台视图、不干扰当前 Agent） */
const runAgentTaskOn = (rt: Runtime, input: AgentRunInput): Promise<string> => {
	const targetEngine = rt.state().engine;
	return createAgentRunner({
		newConversation: (workspace) => rt.newConversation(workspace),
		setApprovalMode: (mode, conversationId) => {
			rt.setApprovalMode(mode, conversationId);
		},
		// 续跑一个已有会话时，跑完要把审批模式还原 —— 不能因为一次定时任务把用户的会话永久改成 ask
		getApprovalMode: (conversationId) => approvalModeOf(rt.state(), conversationId),
		conversationExists: (conversationId) => knownSessionIdsOf(rt).includes(conversationId),
		openConversation: async (conversationId) => {
			const result = await rt.openConversation(conversationId);
			return result.ok ? { ok: true as const } : { ok: false as const, error: { message: result.error.message } };
		},
		conversationBusy: (conversationId) => {
			const status = rt.state().runningByConversation[conversationId]?.status ?? "idle";
			return status !== "idle" && status !== "error";
		},
		setModel: async (model, conversationId) => {
			const result = await rt.setModel(model, conversationId);
			return result.ok ? { ok: true as const } : { ok: false as const, error: { message: result.error.message } };
		},
		sendMessage: async (text, conversationId) => {
			const result = await rt.sendMessage(text, undefined, undefined, conversationId);
			return result.ok ? { ok: true as const } : { ok: false as const, error: { message: result.error.message } };
		},
		interrupt: (conversationId) => rt.interrupt(conversationId),
		messages: (conversationId) => rt.state().messages[conversationId] ?? [],
		subscribeTurnEnd: (listener) => {
			const wrapped = (info: { engine: string; conversationId: string; failed: boolean; interrupted: boolean }) => {
				if (info.engine !== targetEngine) return;
				listener(info);
			};
			turnEndListeners.add(wrapped);
			return () => turnEndListeners.delete(wrapped);
		},
	})(input);
};

const cron = createCronService({
	dataDir: config.dataDir,
	// 任务统一存在 cron.json：新建默认归当前激活 agent；运行时按 job.agent 路由到对应引擎执行
	agent: () => activeRuntime().state().engine,
	agents: () =>
		engineCatalog
			.descriptors()
			.filter((descriptor) => !descriptor.hidden)
			.map((descriptor) => descriptor.name),
	// 汇总所有已实例化引擎的工作区：避免在一个 Agent 视图下管理另一个 Agent 任务时报目录未注册
	workspaces: () => [
		config.workspace,
		...runtimePool.all().flatMap((rt) => {
			const state = rt.state();
			return [...state.piProjects.map((project) => project.cwd), ...state.conversations.map((item) => item.workspace)];
		}),
	],
	async execute(job, signal) {
		// agent 任务：路由到任务所属 agent 的独立 Runtime 执行（能读文件、跑命令；写操作要任务上显式开启）
		if (job.mode === "agent") {
			const targetRuntime = await runtimePool.readyEngine(job.agent);
			signal.throwIfAborted();
			return runAgentTaskOn(targetRuntime, {
				prompt: job.prompt,
				workspace: job.workspace,
				allowWrites: job.allowWrites === true,
				// 这两个不传下去，界面上选了会话/模型也没用（总是新建、总是跟随默认）
				...(job.sessionId ? { sessionId: job.sessionId } : {}),
				...(job.model ? { model: job.model } : {}),
				signal,
				timeoutMs: config.turnTimeoutMs,
			});
		}
		const [patterns, targets] = await Promise.all([enabledStore.read(), listOneShotTargets()]);
		signal.throwIfAborted();
		const supported = new Set([
			"openai-completions",
			"openai-responses",
			"openai-codex-responses",
			"anthropic-messages",
			"google-generative-ai",
		]);
		const target = targets.find(
			(item) => supported.has(item.api) && isModelEnabled(patterns, item.provider, item.model),
		);
		if (!target) throw new Error("没有可用的直连模型，请在「模型」中启用并配置一个支持文本补全的模型");
		const result = await completeOnce({
			api: target.api,
			baseUrl: target.baseUrl,
			modelId: target.model,
			credential: target.credential,
			accountId: target.accountId,
			headers: target.headers,
			system:
				"你正在执行无人值守的定时文本任务。只根据提示词生成文本，不声称读取过文件、访问过网络或执行过外部操作。缺少信息时明确说明。",
			prompt: job.prompt,
			signal,
		});
		signal.throwIfAborted();
		if (!result.ok) throw new Error(`${target.provider}/${target.model}：${result.message}`);
		return result.text;
	},
});
// 会话里的 `cron` 工具（ADR-0049）：到这里引擎、运行时都就绪了，再交给它一份窄接口
cronToolPort = createCronToolPort(cron);

app.use(express.json()); // 终端/技能/导入要读 body
// 云端 TTS 的密钥从 `<dataDir>/tts.json` 读（和 `<dataDir>/stt.json` 各管各的，用户 2026-11-24）
const tts = createTtsService(undefined, { dataDir: config.dataDir });
app.use("/api/tts", ttsJsonErrorHandler);
app.use("/api/tts", createTtsRouter(tts));
app.use("/api/computer", createComputerRouter());
registerBackgroundTaskRoutes(app, { manager: backgroundTasks, workspaceOf: workspaceOfConversation });
app.use(
	"/api/cron",
	createCronRouter(cron, {
		// 编辑器里的「会话 / 模型」选择器：按目标 agent 从对应引擎的独立 Runtime 读取清单
		options: async (agent?: string) => {
			let rt: Runtime;
			if (!agent) {
				rt = activeRuntime();
			} else if (engineCatalog.get(agent)) {
				rt = await runtimePool.readyEngine(agent);
			} else {
				return { sessions: [], models: [] };
			}
			const state = rt.state();
			const sessions = new Map<string, { id: string; title: string; workspace: string; model: string | null }>();
			// 已打开的会话：标题 / 模型都以内存里的为准（刚改过名也能看到新名字）
			for (const item of state.conversations) {
				if (item.ephemeral === true) continue;
				sessions.set(item.id, {
					id: item.id,
					title: item.title,
					workspace: item.workspace,
					model: state.modelByConversation[item.id] ?? null,
				});
			}
			// 历史清单：让定时任务能续跑没打开过的旧会话（同 id 时上面那份优先）
			for (const project of state.piProjects) {
				for (const session of project.sessions) {
					if (sessions.has(session.id)) continue;
					sessions.set(session.id, {
						id: session.id,
						title: session.title,
						workspace: session.cwd || project.cwd,
						model: session.model ?? null,
					});
				}
			}
			return {
				sessions: [...sessions.values()],
				models: state.models.map((model) => ({ id: model.id, label: model.label })),
			};
		},
	}),
);
const webDist = resolveWebDist();

/**
 * 前端目录：桌面模式由壳显式给（`POP_AGENT_WEB_DIST`），其余情况照旧搜候选位置。
 *
 * 为什么要这个口子：打包后目录层级跟源码 / 全局安装都不一样，`webDistCandidates` 那两个
 * 位置是靠「猜层数」维持的。App 这边**不猜**，壳说在哪就在哪。
 */
function resolveWebDist(): string | null {
	const explicit = process.env.POP_AGENT_WEB_DIST?.trim();
	if (explicit && explicit !== "") {
		if (existsSync(explicit)) return explicit;
		logger.warn("POP_AGENT_WEB_DIST 指向的目录不存在，回落到默认位置", { path: explicit });
	}
	return pickExisting(webDistCandidates(HERE), existsSync);
}

/** 监听全地址时，给人 / 给壳看的地址仍是本机回环 */
function shownHostOf(host: string): string {
	return host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host;
}
// 压缩 + 缓存头必须在 **API 路由注册之前** 挂：Express 按注册顺序匹配中间件，
// 挂在后面就只影响之后注册的路由 —— `/api/rpc`（快照帧）这类大包会一直裸奔。
// SSE / 终端流 / Range 媒体在 compress.ts 里显式跳过（不能攒、不能压）。
app.use(compressText());
app.use(immutableAssets());
const uploadStore = createUploadStore({ dataDir: config.dataDir });
registerUploadRoutes(app, { uploadStore, logger, dataDir: config.dataDir }); // 附件（ADR-0020 §P3）
// 按「上传附件管理」设置的保留期（默认 7 天，0 = 永久）启动时清理一次，平时由 uploadStore.save() 顺手清理
void uploadStore.cleanup().then(
	(removed) => {
		if (removed > 0) {
			logger.info("已清理过期上传文件", { removed, retentionDays: uploadStore.getSettings().retentionDays });
		}
	},
	() => {},
);
// 本地语音识别（macOS 原生、离线）：桥由 `open` 拉起，首次会弹一次系统授权。
// .app 的路径不在这里定死 —— 桥每次启动时现找，用户刚点完「安装」就能直接用
const asrService = new AsrService({ log: logger, dataDir: config.dataDir });
registerAsrRoutes(app, asrService, logger);
registerRelayRoutes(app, relayClient);
// 会话分享管理（创建 / 列出 / 撤销）与单文件 HTML 下载：全引擎通用，必须受鉴权保护
registerShareApiRoutes(app, {
	store: shareStore,
	cloud: cloudShareClient,
	publicOrigin: (req) => {
		const reqHost = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").toLowerCase();
		const viaAgentRelay = isViaRelayRequest(req) || reqHost.includes("agent.xs25.cn");
		// 非 agent.xs25.cn（中继）访问时，本机分享优先使用内网 IP（同局域网手机/同事可直接打开）
		if (!viaAgentRelay && defaultLanHost) {
			return { baseUrl: `http://${defaultLanHost}:${config.port}`, isPublicRelay: false, isLan: true };
		}
		return { baseUrl: `http://127.0.0.1:${config.port}`, isPublicRelay: false, isLan: false };
	},
	resolveConversationMeta: (conversationId) => {
		const rt = runtimePool.findByConversation(conversationId);
		if (!rt) return null;
		const state = rt.state();
		const engineName = state.engine;
		const engineLabel = engineWiring.catalog.get(engineName)?.descriptor.label ?? engineName;
		const info = rt.conversationInfoOf(conversationId);
		return {
			...(info?.title ? { sessionTitle: info.title } : {}),
			...(info?.workspace ? { workspace: info.workspace, workspaceName: basename(info.workspace) } : {}),
			engine: engineName,
			engineLabel,
			exists: info !== null,
		};
	},
	captureSnapshot: async ({ conversationId, options, expiresAt, titleOverride }) => {
		const rt = runtimePool.findByConversation(conversationId) ?? activeRuntime();
		const state = rt.state();
		const engineName = state.engine;
		const engineLabel = engineWiring.catalog.get(engineName)?.descriptor.label ?? engineName;
		const info = rt.conversationInfoOf(conversationId);
		const rawMessages = await rt.readMessagesForHandoff(conversationId);
		if (rawMessages === null) {
			return { ok: false, status: 404, code: "share.not_found", message: "找不到这条会话，无法生成分享页" };
		}
		const messages = await sanitizeMessagesForShare(rawMessages, options, uploadStore);
		const canvas = options.includeCanvas ? canvasStore.ensure(conversationId) : null;
		const hasCanvas = Boolean(canvas && canvas.nodes.length > 0);
		if (messages.length === 0 && !hasCanvas) {
			return { ok: false, status: 400, code: "share.empty", message: "这条会话还没有可分享的内容" };
		}
		const workspace = info?.workspace || undefined;
		const workspaceName = workspace ? basename(workspace) : undefined;
		const sessionTitle = info?.title || undefined;
		return {
			ok: true,
			snapshot: {
				title: titleOverride ?? info?.title ?? "会话分享",
				...(sessionTitle ? { sessionTitle } : {}),
				engine: engineName,
				engineLabel,
				...(workspace ? { workspace } : {}),
				...(workspaceName ? { workspaceName } : {}),
				createdAt: Date.now(),
				expiresAt,
				options,
				messages,
				canvas: hasCanvas ? canvas : null,
			},
		};
	},
});
app.use("/api/asr", asrRawErrorHandler);
process.once("exit", () => {
	relayClient.stop();
	asrService.dispose();
});
// 网页代理（ADR-0047）：必须挂在鉴权之后 —— 它是「拿你的网络身份去取任意网页」的入口
registerWebProxyRoutes(app, { log: (text) => logger.warn(text) });
// 网页诊断日志（语音状态机那几个节点）：只写日志，见 client-log-routes.ts 的说明
registerClientLogRoutes(app, logger);
// 语音设置的宿主侧副本：手机 / 电脑 / 换浏览器共用一套（见 voice-settings-routes.ts）
registerVoiceSettingsRoutes(app, { dataDir: config.dataDir, logger });
// 工作台全量设置 REST API（/api/settings、/api/settings/schema、/api/settings/reset）
registerSettingsRoutes(app, { port: () => settingsToolPort });
// 引擎装没装 / 点一下装（ADR-0052）+ 按引擎查可用模型与思考档（Bot 编辑器两级联动）
registerEngineRoutes(app, {
	dataDir: config.dataDir,
	log: logger,
	listModelsForEngine: async (engineName, refresh) => {
		const entry = engineCatalog.get(engineName);
		if (!entry) return null;
		if (engineName === "pi" && engineWiring.botEngine?.listModels) {
			const raw = await engineWiring.botEngine.listModels();
			const models = enrichModelOptions(raw.map((item) => ({ id: item.id, label: item.label })));
			const thinkingLevels = (await engineWiring.botEngine.listThinkingLevels?.()) ?? [
				"off",
				"minimal",
				"low",
				"medium",
				"high",
				"xhigh",
			];
			return {
				engine: entry.descriptor.name,
				models,
				thinkingLevels,
				capabilities: entry.descriptor.capabilities,
			};
		}
		const rt = await runtimePool.readyEngine(engineName);
		if (refresh || rt.state().models.length === 0) {
			await rt.reloadModels().catch(() => undefined);
		}
		const rtState = rt.state();
		return {
			engine: entry.descriptor.name,
			models: rtState.models,
			thinkingLevels: rtState.thinkingLevels,
			capabilities: entry.descriptor.capabilities,
		};
	},
});

const workspaceOf = () => activeRuntime().state().files?.root ?? config.workspace;

/**
 * 插件 / MCP 面板：**按当前引擎**取后端（这次修的正是这里 ——
 * 以前只有一个固定的 pi store，切到 codex 之后面板还在读写 pi 的配置）。
 *
 * 各引擎的真实落点：
 *   - pi     → `~/.pi/agent/settings.json` / `mcp.json`（原有实现，一字未改）
 *   - codex  → app-server：`plugin/list`、`config/read`、`mcpServerStatus/list`，
 *              写回 `~/.codex/config.toml`（同一个 app-server 子进程，不另开）
 *   - claude → `~/.claude/settings.json`（插件开关）/ `~/.claude.json`（MCP）
 *   - opencode → `opencode.json`（插件数组 + `mcp` 表）
 *   - dsh    → 面板如实说「还没接」，不拿别人的配置冒充
 */
const pluginStores: Record<string, PluginStore> = {
	pi: createPluginStore({ agentDir: piAgentDir() }),
	codex: createCodexPluginStore({
		client: engineWiring.codexClient,
		configPath: codexConfigPath(config.codexHome),
		log: (text) => logger.warn(text),
	}),
	claude: createClaudePluginStore({ log: (text) => logger.warn(text) }),
	opencode: createOpencodePluginStore({ log: (text) => logger.warn(text) }),
	agy: createAgyPluginStore({ log: (text) => logger.warn(text) }),
	dsh: createNonePluginStore("dsh", "dsh 没有插件概念：扩展走它的 profile / patch 机制（~/.dsh）"),
};
const pluginStoreFor = (engineName: string): PluginStore =>
	pluginStores[engineName] ?? createNonePluginStore(engineName, `${engineName} 没有接入插件面板`);

const mcpStores: Record<string, McpStore> = {
	pi: createMcpStore({ agentDir: piAgentDir(), login: createMcpLogin({ agentDir: piAgentDir() }) }),
	codex: createCodexMcpStore({
		client: engineWiring.codexClient,
		home: config.codexHome,
		log: (text) => logger.warn(text),
	}),
	claude: createClaudeMcpStore({ log: (text) => logger.warn(text) }),
	opencode: createOpencodeMcpStore({ log: (text) => logger.warn(text) }),
	agy: createAgyMcpStore({ log: (text) => logger.warn(text) }),
	dsh: createNoneMcpStore("dsh", "dsh 的 MCP 配置还没接：它读自己 profile 里的配置（~/.dsh）"),
};
const mcpStoreFor = (engineName: string): McpStore =>
	mcpStores[engineName] ?? createNoneMcpStore(engineName, `${engineName} 没有接入 MCP 面板`);

const codexUsageFetcher = createCodexUsageFetcher({ client: engineWiring.codexClient });

app.get("/api/last-view", (_request, response) => {
	const rt = activeRuntime();
	const state = rt.state();
	const saved = readLastView(config.dataDir);
	const candidate = saved.sessionByEngine[state.engine] ?? null;
	let sessionId: string | null = null;
	if (candidate) {
		const archived = state.settings.sessionPrefs?.archived ?? [];
		const isArchived = archived.includes(candidate);
		const inMemory = state.conversations.some((item) => item.id === candidate && !item.ephemeral);
		const inProjects = state.piProjects.some((proj) => proj.sessions.some((s) => s.id === candidate));
		if (!isArchived && (inMemory || inProjects || state.piProjects.length === 0)) {
			sessionId = candidate;
		}
	}
	response.json({ engine: state.engine, sessionId });
});

const isWorktreeAutoGcEnabled = (): boolean => {
	const settings = readSettingsSync(config.dataDir) as { worktreePrefs?: { autoGc?: boolean } };
	return settings.worktreePrefs?.autoGc ?? true;
};

const activeWorkspaces = (): Set<string> => {
	const set = new Set<string>();
	for (const rt of runtimePool.all()) {
		const state = rt.state();
		const activeConvIds = new Set<string>();
		for (const [convId, run] of Object.entries(state.runningByConversation)) {
			if (run.status !== "idle" && run.status !== "error") activeConvIds.add(convId);
		}
		if (state.activeId) activeConvIds.add(state.activeId);
		for (const clientId of sinks.keys()) {
			if (runtimePool.engineOf(clientId) !== state.engine) continue;
			const viewed = rt.clientView.activeFor(clientId, null);
			if (viewed) activeConvIds.add(viewed);
		}
		for (const convId of activeConvIds) {
			const ws =
				state.conversations.find((item) => item.id === convId)?.workspace ??
				state.filesRootByConversation[convId];
			if (ws) {
				const canon = canonicalCwd(ws);
				if (canon !== "") set.add(canon);
			}
		}
	}
	return set;
};

let worktreeGc: WorktreeGcScheduler | null = null;

app.get("/api/worktrees/gc-status", (_request, response) => {
	const status = worktreeGc?.getStatus() ?? {
		enabled: isWorktreeAutoGcEnabled(),
		running: false,
		intervalMs: DEFAULT_GC_INTERVAL_MS,
		lastRunAt: null,
		lastRemovedCount: 0,
		lastKeptCount: 0,
		lastError: null,
	};
	response.status(200).json({ ok: true, ...status });
});

const auxRoutes = registerAuxRoutes(app, {
	providerStore,
	// 「官方内置」provider 的模型 / 端点在引擎目录里，测连与拉模型都要它
	builtinProviders: () => {
		const rt = activeRuntime();
		return providerPool({
			models: rt.state().models ?? [],
			catalog: () => engineCatalogProvidersFor(rt.state().engine),
		});
	},
	workspaceOf,
	activeWorkspaces,
	projects: () => activeRuntime().state().piProjects,
	deleteSession: (id, options) => activeRuntime().deleteSession(id, options),
	// 「完整历史」（仅 pi）与「系统提示词」（全引擎支持）
	sessionHistory: (id) => activeRuntime().sessionHistoryHtml(id),
	sessionSystemPrompt: (id) => activeRuntime().sessionSystemPrompt(id),
	searchSessions: (query, searchOptions) => activeRuntime().searchSessions(query, searchOptions),
	pushStore,
	mobilePushStore,
	// 订阅服务（OAuth）：优先按请求显式传入的 engine 定位，避免多标签跨引擎（如另一标签开着 agy）串线 501
	providerAuth: (engine?: string) => engineCatalog.get(engine || activeRuntime().state().engine)?.engine.providerAuth,
	// 模型测速（模型面板的「测速」按钮）：交给当前请求对应引擎开一次性会话跑 ping
	probeModel: (modelId) => activeRuntime().probeModel(modelId),
	// 提示词模板的「AI 生成」：当前引擎跑一次一次性问答（标准提示词的系统提示词在服务端）
	generateTemplatePrompt: (input, conversationId) => {
		const rt = activeRuntime();
		return rt.generateTemplatePrompt(input, conversationId ?? rt.state().activeId);
	},
	generateBotProfile: (input, conversationId) => {
		const rt = activeRuntime();
		return rt.generateBotProfile(input, conversationId ?? rt.state().activeId);
	},
	// 定时任务表单的「AI 生成」：按任务标题写任务描述；同样回退到当前会话挑模型
	generateCronPrompt: (name, conversationId) => {
		const rt = activeRuntime();
		return rt.generateCronPrompt(name, conversationId ?? rt.state().activeId);
	},
	// 新会话页的「AI 推荐开场」：没有会话，模型按当前引擎/workbench 的默认挑
	generateNewChatSuggestions: (input) => activeRuntime().generateNewChatSuggestions(input),
	// 引擎当前报上来的模型：逐模型测试碰到「工作台没凭证」时靠它判断能不能交给引擎自己跑
	engineModels: () => activeRuntime().state().models,
	// 插件 / MCP：按当前请求对应引擎分发
	engineOf: () => activeRuntime().state().engine,
	pluginStoreFor,
	mcpStoreFor,
	// MCP 市场：公开注册中心，1 小时磁盘缓存（数据目录下的 mcp-market/）
	mcpMarket: createMcpMarket({ dataDir: config.dataDir }),
	notify: (text, level) => activeRuntime().notify(text, level),
	log: (message, meta) => logger.info(message, meta),
	onChange: async (engine?: string) => {
		const rt = engine
			? (runtimePool.all().find((item) => item.state().engine === engine) ??
				(await runtimePool.readyEngine(engine).catch(() => null)) ??
				activeRuntime())
			: activeRuntime();
		const targetEngine = rt.state().engine;
		await rt.reloadModels();
		const live = rt.state();
		live.providers = await providerStore.list(
			await providerPool({
				models: live.models,
				catalog: () => engineCatalogProvidersFor(targetEngine),
			}),
		);
		live.enabledModels = targetEngine === "pi" ? await enabledStore.read() : [];
		rt.pushSnapshot();
	},
	onModelSpecsChange: () => runtimePool.refreshAllModelSpecs(),
	engineProviderRegistry,
	onReloadEngine: async (targetEngine) => {
		engineWiring.reloadClient(targetEngine);
		const rt = activeRuntime();
		if (rt.state().engine === targetEngine) {
			await rt.reloadModels();
			rt.pushSnapshot();
		}
	},
	engineQuota: async ({ force }) => {
		const currentEngine = activeRuntime().state().engine;
		if (currentEngine === "agy") return agyUsageFetcher({ force });
		if (currentEngine === "codex") return codexUsageFetcher({ force });
		return null;
	},
});

/**
 * 优雅停机端点（`pop stop` 先敲这里，超时才强杀）。
 *
 * 为什么必须有：**Windows 上没有可捕获的 SIGTERM**（`process.kill` 映射成
 * TerminateProcess，`shutdown()` 根本不会跑）—— 只靠信号停服务，在 Windows 上
 * 就一定会切断正在落盘的转录。这个口子挂在鉴权之后（本机回环直接放行），
 * 与它旁边那些「能跑任意命令」的接口同属一个信任边界。
 */
app.post("/api/shutdown", (_request, response) => {
	response.json({ ok: true });
	// 先把响应发出去，下一轮事件循环再关：否则客户端只会看到连接被掐断
	setTimeout(() => void shutdown("api"), 20);
});

registerLiveRoutes(app, {
	sinks,
	snapshotFor: (clientId) => runtimePool.snapshotFor(clientId),
	clientTracker: runtimePool.clientTracker,
	logger,
	handleMessage: async (clientId, shim, raw) => {
		await dispatchRequest(shim, raw, clientId);
	},
});

registerHealthAndStatic(app, {
	workspace: config.workspace,
	engine: config.engine,
	webDist,
	devWebPort: DEV_WEB_PORT,
	counts: () => {
		const all = runtimePool.all();
		return {
			sessions: all.reduce(
				(total, rt) => total + rt.state().piProjects.reduce((sub, project) => sub + project.sessions.length, 0),
				0,
			),
			conversations: all.reduce((total, rt) => total + rt.state().conversations.length, 0),
		};
	},
});

const httpServer = createServer(app);

/**
 * 推送通道的 WebSocket 版：**不占浏览器那 6 条 HTTP 连接**。
 * 鉴权与 HTTP 面同一套判断（本机放行 / 远程要密码 / 同源门禁），
 * 否则 WS 就成了绕过密码的后门。SSE 端点保留作兜底（见 ws-routes.ts 文件头）。
 */
const wsRoutes = registerWebSocketRoutes(httpServer, {
	sinks,
	snapshotFor: (clientId) => runtimePool.snapshotFor(clientId),
	clientTracker: runtimePool.clientTracker,
	watchTerminal: auxRoutes.watchTerminal,
	asr: asrService,
	logger,
	authorize: (request) => {
		const forwarded = request.headers["x-forwarded-for"];
		const remote = effectiveAddress(
			request.socket.remoteAddress,
			typeof forwarded === "string" ? forwarded : undefined,
		);
		const host = request.headers.host;
		const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
		// 同源门禁：本机直连时，别的网页不能凭空开一条 WS 来偷看快照
		if (isCrossOriginRejected({ origin, host, policy, local: isLoopback(remote) })) return false;
		const evaluated = evaluateAuth({
			password: passwordStore.get(),
			remoteAddress: remote,
			host,
			authorization: request.headers.authorization,
			cookie: request.headers.cookie,
			totpEnabled: totpStore.status().enabled,
			deviceTokens: deviceTokenStore,
			webSessions: webSessionStore,
			viaRelay: isViaRelayRequest(request),
			traits: extractClientTraits(request.headers),
			guard: loginGuard,
			activity: loginActivity,
		});
		if (evaluated.outcome !== "allow") return false;
		if (evaluated.deviceId || evaluated.sessionId) {
			return {
				ok: true,
				...(evaluated.deviceId ? { deviceId: evaluated.deviceId } : {}),
				...(evaluated.sessionId ? { sessionId: evaluated.sessionId } : {}),
			};
		}
		return true;
	},
});
disconnectDeviceWs = (deviceId) => {
	wsRoutes.disconnectDevice(deviceId);
};
disconnectSessionWs = (sessionId) => {
	wsRoutes.disconnectSession(sessionId);
};

// 客户端请求分发在 ws/handle-message.ts（index 只负责装配）

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

// ============================================================================
// 启动提示（前台）
// ============================================================================

/** 只在真终端上上色：管道 / 重定向 / 日志里不能带 ANSI */
function paint(format: Parameters<typeof styleText>[0], text: string): string {
	return process.stdout.isTTY && !process.env.NO_COLOR ? styleText(format, text) : text;
}

/**
 * 终端显示宽度：双宽字符（中日韩 / 全角）算 2 列。
 *
 * `padEnd` 数的是**字符**，而 `-P <密码>` 里的中文占 4 列 —— 直接用 padEnd，那一行的说明列
 * 会比其它行往右偏 3 格，看着就是错的。
 */
function displayWidth(text: string): number {
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const wide =
			(code >= 0x1100 && code <= 0x115f) || // 韩文字母
			(code >= 0x2e80 && code <= 0xa4cf) || // CJK 部首 … 巫文（含全角空格）
			(code >= 0xac00 && code <= 0xd7a3) || // 韩文音节
			(code >= 0xf900 && code <= 0xfaff) || // CJK 兼容表意
			(code >= 0xfe30 && code <= 0xfe6f) || // CJK 兼容形式
			(code >= 0xff00 && code <= 0xff60) || // 全角标点 / 字母
			(code >= 0xffe0 && code <= 0xffe6); // 全角符号
		width += wide ? 2 : 1;
	}
	return width;
}

/** 按显示宽度右补空格（对齐用） */
function padToWidth(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

/**
 * 前台启动后的那一屏：版本 + 地址 + 四条常用命令。
 *
 * 为什么是「命令在左、说明在右」：命令这一列能对齐就好看；说明列里中文多，所以只左对齐。
 * 文案统一用英文：终端里混排中英在等宽字体下宽度不好算（`padToWidth` 只做兜底）。
 */
function printStartBanner(options: { cli: string; version: string; url: string }): void {
	const { cli, version, url } = options;
	const COMMAND_WIDTH = 32;
	const row = (command: string, note: string) =>
		`  ${paint("cyan", padToWidth(command, COMMAND_WIDTH))} ${paint("dim", note)}`;
	console.log("");
	console.log(`  ${paint("bold", `pop-agent ${version}`)}  ${paint("dim", "·")}  ${paint("green", "started")}`);
	console.log(`  ${paint("underline", url)}  ${paint("dim", "(Ctrl-C to exit)")}`);
	console.log("");
	console.log(row(`${cli} -d`, "run in background (logs to daemon.log)"));
	console.log(row(`${cli} restart  /  ${cli} stop`, "restart / stop"));
	console.log(row(`${cli} -H 0.0.0.0 -P <password>`, "remote access (password required)"));
	console.log(row(`${cli} --help`, "all options"));
	console.log("");
}

async function withShutdownTimeout(label: string, task: Promise<unknown>, timeoutMs = 2500): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		await Promise.race([
			task,
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					logger.warn(`关闭阶段等待超时，跳过继续退出：${label}`, { timeoutMs });
					resolve();
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function main(): Promise<void> {
	const bootStart = Date.now();
	// 旧数据目录（~/.pop-agent）自动搬到新目录：dev 直接跑本文件时也要搬
	migrateLegacyDataDir({ dataDir: config.dataDir, log: (line) => logger.info(line) });
	// 一次性单向拷贝迁移旧 ~/.pi/agent/agents → ~/.pop-agent/agents（保留原目录，绝不覆盖新配置）
	migrateLegacyAgentsDir({ fromDir: piAgentDir(), toDir: config.dataDir, log: (line) => logger.info(line) });
	const problems = [...envProblems, ...validateConfig(config, { home: homedir() })];
	if (problems.length > 0) {
		const writableOnFail = await checkDataDirWritable(config.dataDir).catch(() => ({ ok: false as const }));
		if (writableOnFail.ok) attachFileSink();
		for (const problem of problems) logger.error(`启动自检失败：${problem}`);
		process.exit(1);
	}

	// 「家目录不能当工作区」的回落：把那个目录建出来，否则文件树一打开就是红的
	if (workspaceFallback) {
		try {
			mkdirSync(config.workspace, { recursive: true });
		} catch (error) {
			const writableOnFail = await checkDataDirWritable(config.dataDir).catch(() => ({ ok: false as const }));
			if (writableOnFail.ok) attachFileSink();
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`启动自检失败：建不出回落工作区 ${config.workspace}：${message}`);
			process.exit(1);
		}
	}
	for (const note of envNotes) logger.warn(note);

	const writable = await checkDataDirWritable(config.dataDir);
	if (!writable.ok) {
		logger.error(`启动自检失败：${writable.reason}`);
		process.exit(1);
	}

	// 日志自己也住在数据目录里 → 确认可写之后立刻挂文件 sink 并补写挂盘前的早期启动日志
	attachFileSink();
	logger.info("服务端启动开始", {
		pid: process.pid,
		port: config.port,
		host: config.host,
		app: config.app,
		engine: resolved.descriptor.name,
	});

	// 单实例锁（ADR-0007）：必须在读/写任何会话数据之前拿到
	let acquired = await acquireLock(config.dataDir, { pid: process.pid, port: config.port, startedAt: Date.now() });
	if (!acquired.ok && config.app) {
		/**
		 * 桌面模式（ADR-0051）：锁在别人手里有两种可能——
		 *   1. 已有健康实例在跑：直接返回 `reused: true` 让壳复用；
		 *   2. 旧实例正在优雅退出、或另一实例刚写锁还没 listen：不能盲目返回死端口，
		 *      短轮询等待对方要么就绪（复用）、要么退出（重新拿锁接管）。
		 */
		const host = shownHostOf(config.host);
		const waitStart = Date.now();
		let holder = acquired.holder;
		while (Date.now() - waitStart < 6000) {
			if (await fetchHealth(host, holder.port, 800)) {
				logger.info("桌面模式检测到已就绪实例，直接复用", {
					holderPid: holder.pid,
					port: holder.port,
					waitedMs: Date.now() - waitStart,
				});
				console.log(
					readyLine({
						port: holder.port,
						pid: holder.pid,
						url: `http://${host}:${holder.port}`,
						reused: true,
					}),
				);
				process.exit(0);
			}
			if (!defaultIsAlive(holder.pid)) {
				acquired = await acquireLock(config.dataDir, { pid: process.pid, port: config.port, startedAt: Date.now() });
				if (acquired.ok) break;
				holder = acquired.holder;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 250));
		}
		if (!acquired.ok) {
			logger.error("桌面模式拿锁失败且已有实例持续无响应", {
				holder: describeHolder(acquired.holder),
				waitedMs: Date.now() - waitStart,
			});
			console.error(`已有 PopAgent 实例占着锁但端口无响应：${describeHolder(acquired.holder)}`);
			process.exit(1);
		}
	}
	if (!acquired.ok) {
		logger.error("已经有一个 pop-agent 在跑，本进程退出", { holder: describeHolder(acquired.holder) });
		console.error(`\n已经有一个 pop-agent 在这个数据目录上跑着：\n  ${describeHolder(acquired.holder)}\n`);
		console.error(`  → 打开它：http://127.0.0.1:${acquired.holder.port}`);
		console.error("  → 或者先停掉它（前台运行时 Ctrl-C 即可）\n");
		process.exit(1);
	}
	if (acquired.stale && acquired.previous) {
		logger.warn("接管陈旧锁（上一个进程已不在）", { previous: describeHolder(acquired.previous) });
	}

	// 轻量本地索引（纯本地 JSON 读取，<20ms）：在监听前备齐，确保首帧就能带上模型窗口上限与单价
	onPiBundleLoaded(() => {
		setBuiltinModelSpecs(loadBuiltinModelSpecs());
	});
	setBuiltinModelSpecs(loadBuiltinModelSpecs());
	await loadModelSpecOverrides(config.dataDir);
	await catalogMigration.catch(() => undefined);
	await refreshPriceIndex(piAgentDir());

	/**
	 * 监听：提前到 `warmupPiBundle` / `runtimePool.initDefault` 之前（避免外部引擎冷启动 /
	 * 会话扫盘阻塞端口监听，导致桌面端长时间卡在「正在启动本地服务…」甚至 60s 超时）。
	 *
	 * 开发态（`POP_AGENT_DEV=1`）和桌面态（`config.app`）都对短暂 `EADDRINUSE` 做小幅重试：
	 * 旧进程刚释放锁但内核 socket 尚未完全释放的几百毫秒窗口直接吃掉。
	 */
	const devRetry = process.env.POP_AGENT_DEV === "1";
	const maxListenAttempts = devRetry ? 20 : config.app ? 15 : 0;
	const retryDelayMs = devRetry ? 300 : 200;
	for (let attempt = 0; ; attempt += 1) {
		try {
			await new Promise<void>((resolve, reject) => {
				const onError = (error: NodeJS.ErrnoException) => {
					httpServer.off("listening", onListening);
					reject(error);
				};
				const onListening = () => {
					httpServer.off("error", onError);
					resolve();
				};
				httpServer.once("error", onError);
				httpServer.once("listening", onListening);
				httpServer.listen(config.port, config.host);
			});
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EADDRINUSE" && attempt < maxListenAttempts) {
				if (attempt === 0) {
					logger.warn("端口还占着（多半是上一个进程刚退出还没放开），短暂等待重试…", {
						port: config.port,
						app: config.app,
					});
				}
				await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs).unref?.());
				continue;
			}
			logger.error(
				describeListenError(
					error as NodeJS.ErrnoException,
					config.port,
					"可能是另一个 pop-agent 或别的程序占着这个端口",
				),
			);
			await releaseLock(config.dataDir, process.pid);
			process.exit(1);
		}
	}

	if (foreground) {
		// 正常日志已经不在终端刷了，这屏就是「真的跑起来了」 + 最常用的几条命令。
		// 命令名照用户实际敲的那个（pop / pop-agent / pop-agent），由 cli.ts 传进来。
		printStartBanner({
			cli: process.env.POP_AGENT_CLI_NAME || "pop",
			version: packageMeta().version,
			url: `http://${shownHostOf(config.host)}:${config.port}`,
		});
	}
	/**
	 * 桌面模式：告诉壳「可以 loadURL 了」（ADR-0051）。
	 *
	 * 位置很讲究 —— 必须在 listen 成功之后，但在慢引擎 `initDefault()` 之前：
	 * 端口一通就让桌面壳秒进工作台，引擎模型表与会话列表随后异步装载并自动推送快照。
	 * 只在桌面模式打，`pop` 的输出保持原样（脚本 / 测试不会莫名多出一行）。
	 */
	if (config.app) {
		console.log(
			readyLine({
				port: config.port,
				pid: process.pid,
				url: `http://${shownHostOf(config.host)}:${config.port}`,
				reused: false,
			}),
		);
	}

	/**
	 * 「有没有新版」：前台启动时印在启动那屏（banner）**下面**。
	 *
	 * 以前在 cli.ts 里等 `await import("./index.js")` 之后才印 —— 结果它跑到了 banner
	 * **上面**（而且与启动日志交错），很容易让人以为没有这个功能。
	 *
	 * `POP_AGENT_UPDATE_NOTICE=1` 由 cli.ts 只在前台分支里设：后台（`-d`）那一路的提示是
	 * CLI 在终端上自己印的，这里不能再印一份到 daemon.log。
	 * 不 await：查到再印；查不到（离线 / 关掉了 / 本来就是最新）就什么都不说，
	 * 绝不拖慢启动（update-check 自己有 1.5s 超时）。
	 */
	if (process.env.POP_AGENT_UPDATE_NOTICE === "1") {
		void checkForUpdate({ dataDir: config.dataDir })
			.then((result) => {
				const line = describeUpdate(result);
				if (line) console.log(`  ${paint("yellow", line)}`);
			})
			.catch(() => undefined);
	}

	logger.info("pop-agent 已启动", {
		url: `http://${shownHostOf(config.host)}:${config.port}`,
		workspace: config.workspace,
		dataDir: config.dataDir,
		engine: resolved.descriptor.name,
		protocolVersion: PROTOCOL_VERSION,
		bootMs: Date.now() - bootStart,
	});
	// 对外开放但还没设密码：远程会全部被拒（且只能在本机设密码）—— 先把话说清楚
	if (!passwordStore.get() && !isLoopbackHostname(config.host)) {
		logger.warn("还没设访问密码：远程访问一律不开，先在本机打开一次设上它（或 `-P` 启动）", {
			host: config.host,
		});
	}
	if (!webDist) {
		logger.info("前端未构建，开发态请访问", { vite: `http://127.0.0.1:${DEV_WEB_PORT}` });
	}

	relayClient.start();
	worktreeGc = startWorktreeGcScheduler({
		isEnabled: isWorktreeAutoGcEnabled,
		getActiveWorkspaces: activeWorkspaces,
		log: (message, meta) => logger.info(message, meta),
	});
	setInterval(() => runtimePool.tick(Date.now()), TICK_MS);

	// 监听就绪后异步执行慢预热（本机 Pi SDK、默认引擎会话与模型表、定时任务），就绪后自动向在线客户端推快照
	void (async () => {
		const warmStart = Date.now();
		try {
			const piStart = Date.now();
			const loadedPi = await warmupPiBundle({ dataDir: config.dataDir });
			if (loadedPi) {
				setBuiltinModelSpecs(loadBuiltinModelSpecs());
				logger.info("已加载本机 Pi SDK", {
					source: loadedPi.info.source,
					version: loadedPi.info.version,
					root: loadedPi.info.root,
					ms: Date.now() - piStart,
				});
			}
			const initStart = Date.now();
			const defaultRuntime = await runtimePool.initDefault();
			const conversations = defaultRuntime.state().conversations;
			logger.info("会话索引已装载", {
				conversations: conversations.length,
				engine: defaultRuntime.state().engine,
				ms: Date.now() - initStart,
			});
			const cronStart = Date.now();
			await cron.start();
			void runProviderRequest({ type: "list_providers" }, () => {}); // 启动先填一次 provider 列表
			// 启动时若已注册 agy 引擎，后台静默预热额度缓存（不阻塞启动，失败静默忽略）
			if (engineWiring.catalog.get("agy")) agyUsageFetcher.warm({ minIntervalMs: 0 });
			logger.info("后台启动预热完成", { cronMs: Date.now() - cronStart, totalMs: Date.now() - warmStart });
		} catch (error) {
			logger.error("后台启动预热失败", {
				message: error instanceof Error ? error.message : String(error),
				totalMs: Date.now() - warmStart,
			});
		}
	})();
}

async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	const stopStart = Date.now();
	logger.info("收到退出信号，正在关闭", { signal });
	worktreeGc?.stop();
	relayClient.stop();
	tts.close();
	backgroundTaskNotifier.dispose();
	// 先停接新连接并断开空闲 keep-alive，避免重启时端口与锁被挂住
	httpServer.close();
	httpServer.closeAllConnections?.();
	try {
		await withShutdownTimeout("backgroundTasks.dispose", backgroundTasks.dispose(), 2000);
	} catch (error) {
		logger.error("清理后台任务进程失败", { message: error instanceof Error ? error.message : String(error) });
	}
	try {
		await withShutdownTimeout("cron.stop", cron.stop(), 1500);
	} catch (error) {
		logger.error("关闭定时任务失败", { message: error instanceof Error ? error.message : String(error) });
	}
	runtimePool.flush(Date.now());
	await withShutdownTimeout("runtimePool.disposeAll", runtimePool.disposeAll(), 2000);
	engineWiring.close(); // 收掉 codex app-server 子进程（不给它留孤儿）
	// 锁要还回去：只有还属于自己时才删（避免删掉接管者的锁）
	await releaseLock(config.dataDir, process.pid);
	logger.info("服务端已关闭", { signal, ms: Date.now() - stopStart });
	process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((error: unknown) => {
	logger.error("启动失败", { message: error instanceof Error ? error.message : String(error) });
	process.exit(1);
});
