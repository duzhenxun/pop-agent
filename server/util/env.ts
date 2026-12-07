/**
 * 配置与环境变量（ADR-0007 §环境变量、ADR-0011 命名）。
 *
 * 核心几个（默认值都在这份文件里）：
 *   POP_AGENT_PORT             默认 9090
 *   POP_AGENT_CWD              默认 process.cwd()
 *   POP_AGENT_DATA_DIR         默认 ~/.pop-agent
 *   POP_AGENT_HOST             默认 0.0.0.0（局域网可连；只想本机就设 127.0.0.1）
 *   POP_AGENT_PASSWORD         远程访问密码（不设 = 只允许本机）
 *   POP_AGENT_ALLOWED_HOSTS    额外允许的域名（逗号分隔，默认只认 loopback）
 *   POP_AGENT_APPROVAL_MODE    默认审批模式 ask|allow（默认 allow，见 ADR-0034）
 *   POP_AGENT_ENGINE           引擎注册名（默认 pi）
 *   POP_AGENT_TURN_TIMEOUT_MS  回合看门狗超时（默认 20 分钟）
 *   POP_AGENT_LOG              日志级别 debug|info|warn|error（默认 info）
 *   POP_AGENT_APP              桌面 App 模式（壳设 1，ADR-0051）：关掉 npm 自更新等只对 npm 安装有意义的动作
 *   POP_AGENT_RUNTIME_DIR      内置运行时目录（桌面模式）：其中的 node/npm/npx 会前置进 PATH
 *   POP_AGENT_WEB_DIST         前端目录（桌面模式）：显式指定，不靠猜层级
 *   POP_AGENT_TOKEN            占位：v1 不实现鉴权（ADR-0006），只留开关位
 * 另有各引擎自己的 `POP_AGENT_CODEX_*` / `POP_AGENT_DSH_*` / `POP_AGENT_OPENCODE_*` / `POP_AGENT_CLAUDE_*`
 * （可执行文件、HOME、额外参数），见下面 Config 的字段注释 —— **不只四个**，
 * 以前这里写的“仅此四个”早就过期了。
 *
 * 监听地址默认 0.0.0.0（同一个局域网里连得到），**但监听地址不是安全边界**：
 * 没有 POP_AGENT_PASSWORD 时，非本机请求只会看到「先在本机设置密码」的锁定页，
 * 而且远程**不能**自己把密码定下来（ADR-0031）。只想本机用 → `-H 127.0.0.1`。
 *
 * 本模块全是纯函数：不读 process.env、不碰文件系统 —— 便于守卫复用。
 */
import { join, resolve, sep } from "node:path";
import { canonicalCwd } from "./canonical-cwd.js";
import { isDesktopMode } from "./desktop.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * 引擎选择（ADR-0016 + ADR-0024）：只是个注册名，默认 `pi`。
 * 具体有哪些在注册表里；未注册的名字由接线层回落并告警（加引擎不用改这里）。
 */
export type EngineName = string;

export type Config = {
	port: number;
	host: string;
	workspace: string;
	dataDir: string;
	logLevel: LogLevel;
	engine: EngineName;
	/** 回合看门狗超时（ADR-0023）：超时自动中断并提示 */
	turnTimeoutMs: number;
	/** 新会话的默认审批模式（ADR-0034）：ask = 危险操作先问一句；allow = 全放行 */
	approvalMode: "ask" | "allow";
	/** ADR-0006：v1 不实现，仅保留开关位 */
	token: string | null;
	/** codex 可执行文件（默认 PATH 里的 codex） */
	codexBin: string;
	/** 单独的 CODEX_HOME（不给就用 ~/.codex） */
	codexHome: string | null;
	/** dsh 可执行文件（默认 PATH 里的 dsh） */
	dshBin: string;
	/** 单独的 DSH_HOME（不给就用 ~/.dsh） */
	dshHome: string | null;
	/** 新会话优先用的 DSH 模型路由（provider/model）；不给就自动挑 */
	dshModel: string | null;
	/** 额外的 dsh patch 文件（`--patch` 叠加层；冒号分隔） */
	dshPatches: string[];
	/** opencode 可执行文件（默认 PATH 里的 opencode） */
	opencodeBin: string;
	/** 额外的 `opencode acp` 参数（空格分隔，例如 `--pure` 跳过外部插件） */
	opencodeArgs: string[];
	/** 新会话优先用的 opencode 模型（provider/model）；不给就尊重 opencode 自己的默认 */
	opencodeModel: string | null;
	/** claude 的 ACP 适配器可执行文件（空 = 自动：PATH 里的 claude-code-acp 或 claude-agent-acp） */
	claudeBin: string;
	/** 额外的 claude ACP 适配器参数（空格分隔） */
	claudeArgs: string[];
	/** 新会话优先用的 Claude 模型（`anthropic/opus` 或裸别名 `opus`）；不给就用 Claude 自己的默认 */
	claudeModel: string | null;
	/** Antigravity CLI 可执行文件（默认 PATH 里的 agy） */
	agyBin: string;
	/** Antigravity 数据目录名或路径（默认自动对齐 `~/.gemini/antigravity` 桌面端） */
	agyAppDataDir: string | null;
	/** 额外的 `agy acp` 参数（空格分隔） */
	agyArgs: string[];
	/** 新会话优先用的 Antigravity 模型（`google/gemini-4-carbon` 或裸名）；不给就用其默认 */
	agyModel: string | null;
	/**
	 * 桌面 App 模式（ADR-0051）：壳把运行时打进包里、自己设 `POP_AGENT_APP=1`。
	 * 只用来关掉「npm 自更新」这类**只对 npm 安装有意义**的动作，不改变服务行为。
	 */
	app: boolean;
	/** 内置运行时目录（桌面模式由壳传入）；其中的 node/npm/npx 会前置进 PATH */
	runtimeDir: string | null;
	/** 非本机访问时要求的密码（明文只存在进程内存里）；空 = 只允许本机访问 */
	password: string | null;
	/** 额外允许的主机名（域名 / 局域网 IP）：用自己的域名访问时要配它 */
	allowedHosts: string[];
};

const DEFAULT_PORT = 9090;
/**
 * 默认审批模式（ADR-0034：单机单用户 → 默认全部放行，提示仍然可见）。
 * 在意「危险命令要不要先问一句」的人可以用 `POP_AGENT_APPROVAL_MODE=ask` 改默认值。
 */
const DEFAULT_APPROVAL_MODE = "allow" as const;
const APPROVAL_MODE_ENV = "POP_AGENT_APPROVAL_MODE";
/**
 * 默认对外监听（局域网 / 别的电脑直接连得到）：钥匙是密码那道门，不是监听地址。
 * 没有密码时远程只能看到「请先在本机设置密码」，且远程设不了密码（ADR-0031）；
 * 只想本机访问就 `-H 127.0.0.1`。
 */
const DEFAULT_HOST = "0.0.0.0";
const HOST_ENV = "POP_AGENT_HOST";
const PASSWORD_ENV = "POP_AGENT_PASSWORD";
/** 额外允许的主机名（逗号分隔）：用自己的域名 / 局域网 IP 访问时配它 */
const ALLOWED_HOSTS_ENV = "POP_AGENT_ALLOWED_HOSTS";
/** 回合看门狗默认超时：20 分钟 */
export const DEFAULT_TURN_TIMEOUT_MS = 20 * 60 * 1000;
export const DEFAULT_DATA_DIR_NAME = ".pop-agent";
/**
 * 旧的数据目录名（改名前的）。
 *
 * 里面装的是**这台机器的私有配置**：远程访问密码、允许的域名、审批规则、推送订阅、
 * 客户端设置、日志和锁。改名不能让这些凭空消失，所以启动时会**自动搬家**
 * （见 `server/util/data-dir.ts`），搬完旧目录就不存在了。
 */
export const LEGACY_DATA_DIR_NAME = ".pop-agent-legacy";
const DATA_DIR_ENV = "POP_AGENT_DATA_DIR";

/** ADR-0011：绝不与别的工具（~/.pi-web、~/.pi）共用数据目录 —— 否则两边会互相覆盖会话与配置 */
const FOREIGN_DATA_DIR_NAMES = [".pi-web", ".pi"];

const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

type EnvLike = Record<string, string | undefined>;

type ReadConfigOptions = {
	home: string;
	cwd: string;
};

type ConfigResult = {
	config: Config;
	/** 环境变量本身就有问题（非法值等）；启动时应打印并退出（ADR-0007 启动自检） */
	problems: string[];
	/** 不致命、但值得说一句的（例如「刚才那个目录不能当工作区，换了一个」） */
	notes: string[];
	/**
	 * 工作区是被**回落**出来的（`<dataDir>/workspace`），不是用户指的。
	 * 那个目录可能还不存在，启动时要建出来 —— 用户指着真项目时不该替人家建目录。
	 */
	workspaceFallback?: boolean;
};

export function readConfig(env: EnvLike, options: ReadConfigOptions): ConfigResult {
	const problems: string[] = [];

	let port = DEFAULT_PORT;
	const rawPort = env.POP_AGENT_PORT;
	if (rawPort !== undefined && rawPort !== "") {
		const parsed = Number.parseInt(rawPort, 10);
		if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) port = parsed;
		else problems.push(`POP_AGENT_PORT 不是合法端口：${rawPort}（回落到 ${DEFAULT_PORT}）`);
	}

	let logLevel: LogLevel = "info";
	const rawLevel = env.POP_AGENT_LOG;
	if (rawLevel !== undefined && rawLevel !== "") {
		if (LOG_LEVELS.includes(rawLevel as LogLevel)) logLevel = rawLevel as LogLevel;
		else problems.push(`POP_AGENT_LOG 不是合法级别：${rawLevel}（回落到 info）`);
	}

	let turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS;
	const rawTimeout = env.POP_AGENT_TURN_TIMEOUT_MS;
	if (rawTimeout !== undefined && rawTimeout !== "") {
		const parsedTimeout = Number.parseInt(rawTimeout, 10);
		if (Number.isInteger(parsedTimeout) && parsedTimeout >= 0) turnTimeoutMs = parsedTimeout;
		else problems.push(`POP_AGENT_TURN_TIMEOUT_MS 不是合法毫秒数：${rawTimeout}（回落到默认）`);
	}

	let approvalMode: "ask" | "allow" = DEFAULT_APPROVAL_MODE;
	const rawApproval = env[APPROVAL_MODE_ENV];
	if (rawApproval !== undefined && rawApproval !== "") {
		const normalized = rawApproval.trim().toLowerCase();
		if (normalized === "ask" || normalized === "allow") approvalMode = normalized;
		else problems.push(`${APPROVAL_MODE_ENV} 只能是 ask / allow：${rawApproval}（回落到 ${DEFAULT_APPROVAL_MODE}）`);
	}

	let engine: EngineName = "pi";
	const rawEngine = env.POP_AGENT_ENGINE;
	if (rawEngine !== undefined && rawEngine !== "") {
		// 只做形状归一化；**是不是注册过的引擎**由注册表判断（ADR-0024）：
		// 未注册的名字在那里回落 pi 并告警 —— 这样加引擎不用改这里
		engine = rawEngine.trim().toLowerCase();
	}

	let host = DEFAULT_HOST;
	const rawHost = env[`${HOST_ENV}`];
	if (rawHost !== undefined && rawHost !== "") host = rawHost.trim();
	const password = env[`${PASSWORD_ENV}`] && env[`${PASSWORD_ENV}`] !== "" ? String(env[`${PASSWORD_ENV}`]) : null;
	const allowedHosts = (env[ALLOWED_HOSTS_ENV] ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item !== "");
	const explicitWorkspace = env.POP_AGENT_CWD && env.POP_AGENT_CWD !== "";
	const dataDir =
		env[DATA_DIR_ENV] && env[DATA_DIR_ENV] !== ""
			? resolve(env[DATA_DIR_ENV] as string)
			: join(options.home, DEFAULT_DATA_DIR_NAME);
	let workspace = canonicalCwd(explicitWorkspace ? (env.POP_AGENT_CWD as string) : options.cwd);

	/**
	 * 刚装完的人最常见的一条：在家目录里敲 `pop`。
	 * 家目录当工作区很危险（文件树 / 搜索 / agent 的 cwd 都会变成整个 home），所以 ADR-0006 不许；
	 * 但**直接退出**对第一次用的人等于「装完打不开」—— 他并没有指定工作区，只是没 cd 到项目里。
	 * 于是：没显式指定就回落到 `<dataDir>/workspace`（启动时建出来），并说清楚换到了哪。
	 * 显式指定 `POP_AGENT_CWD=~` 仍然算配错，交给 validateConfig 报错退出。
	 */
	const notes: string[] = [];
	let workspaceFallback = false;
	if (!explicitWorkspace && isForbiddenWorkspaceRoot(workspace, options.home)) {
		workspace = canonicalCwd(join(dataDir, "workspace"));
		workspaceFallback = true;
		notes.push(
			`当前目录是家目录 / 文件系统根，不能当工作区（ADR-0006）：已改用 ${workspace}。` +
				`想用某个项目：cd 到项目里再启动，或设 POP_AGENT_CWD=/path/to/project`,
		);
	}

	return {
		config: {
			port,
			host,
			workspace,
			dataDir,
			logLevel,
			engine,
			turnTimeoutMs,
			approvalMode,
			token: env.POP_AGENT_TOKEN && env.POP_AGENT_TOKEN !== "" ? env.POP_AGENT_TOKEN : null,
			codexBin: env.POP_AGENT_CODEX_BIN?.trim() || "codex",
			codexHome: env.POP_AGENT_CODEX_HOME?.trim() || null,
			dshBin: env.POP_AGENT_DSH_BIN?.trim() || "dsh",
			dshHome: env.POP_AGENT_DSH_HOME?.trim() || null,
			dshModel: env.POP_AGENT_DSH_MODEL?.trim() || null,
			dshPatches: (env.POP_AGENT_DSH_PATCH ?? "")
				.split(":")
				.map((item) => item.trim())
				.filter((item) => item !== ""),
			opencodeBin: env.POP_AGENT_OPENCODE_BIN?.trim() || "opencode",
			opencodeArgs: (env.POP_AGENT_OPENCODE_ARGS ?? "")
				.split(" ")
				.map((item) => item.trim())
				.filter((item) => item !== ""),
			opencodeModel: env.POP_AGENT_OPENCODE_MODEL?.trim() || null,
			claudeBin: env.POP_AGENT_CLAUDE_BIN?.trim() || "",
			claudeArgs: (env.POP_AGENT_CLAUDE_ARGS ?? "")
				.split(" ")
				.map((item) => item.trim())
				.filter((item) => item !== ""),
			claudeModel: env.POP_AGENT_CLAUDE_MODEL?.trim() || null,
			agyBin: env.POP_AGENT_AGY_BIN?.trim() || "agy",
			agyAppDataDir: env.POP_AGENT_AGY_APP_DATA_DIR?.trim() || null,
			agyArgs: (env.POP_AGENT_AGY_ARGS ?? "")
				.split(" ")
				.map((item) => item.trim())
				.filter((item) => item !== ""),
			agyModel: env.POP_AGENT_AGY_MODEL?.trim() || null,
			app: isDesktopMode(env),
			runtimeDir: env.POP_AGENT_RUNTIME_DIR?.trim() || null,
			password,
			allowedHosts,
		},
		problems,
		notes,
		...(workspaceFallback ? { workspaceFallback } : {}),
	};
}

/** 去掉尾部分隔符（保留根目录 `/`），并解析软链接便于比较 */
function normalizeDir(path: string): string {
	const resolved = canonicalCwd(path);
	if (resolved === sep) return sep;
	return resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

/** ADR-0006：工作区根不得是家目录，也不得是文件系统根 */
function isForbiddenWorkspaceRoot(workspace: string, home: string): boolean {
	const normalized = normalizeDir(workspace);
	return normalized === normalizeDir(home) || normalized === normalizeDir(sep);
}

/** ADR-0011：数据目录不得是别的工具（pi / pi-web）的目录 */
function isForeignDataDir(dataDir: string): boolean {
	const base = normalizeDir(dataDir).split(sep).pop() ?? "";
	return FOREIGN_DATA_DIR_NAMES.includes(base);
}

/** 结构性校验：与 env 值是否合法无关，属「这个配置能不能安全地跑起来」 */
export function validateConfig(config: Config, options: { home: string }): string[] {
	const problems: string[] = [];
	if (isForbiddenWorkspaceRoot(config.workspace, options.home)) {
		// 走到这里 = 用户**显式**把工作区指成了家目录 / 根（没显式指的话 readConfig 已经回落了）
		problems.push(
			`工作区根不能是家目录或文件系统根：${config.workspace}（ADR-0006）` +
				` → 改指一个项目目录：POP_AGENT_CWD=/path/to/project；或者去掉这个变量、改在项目目录里启动`,
		);
	}
	if (isForeignDataDir(config.dataDir)) {
		problems.push(`数据目录不能与 pi / pi-web 共用：${config.dataDir}（ADR-0011，会互相覆盖会话）`);
	}
	return problems;
}
