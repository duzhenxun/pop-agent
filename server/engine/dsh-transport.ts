/**
 * DSH（DeepSeek Harness）ACP 客户端 = 通用 JSON-RPC stdio + ACP 握手。
 *
 * 为什么走 ACP（`dsh --profile acp`）而不是 SDK（`--profile sdk`）或 headless：
 *   - SDK 面只有 `initialize / session/prompt / shutdown`，没有会话列表/续接/取消/配置/权限，
 *     这些要么自己读文件、要么自己写插件补（等于把 26 个本地依赖 + 重启换模型揽进来）；
 *   - ACP 原生给了 `session/new|list|resume|close`、`session/set_config_option`（模型/思考档）、
 *     `session/cancel`、`session/request_permission`，我们只需当客户端；
 *   - headless 是一次性进程，没有权限问询。
 *
 * 协议细节见 ADR-0037；映射规则在 dsh-map.ts（纯函数）。
 */
import { createJsonRpcStdioClient } from "./jsonrpc-stdio.js";
import { probeCliVersion } from "./cli-version.js";

type DshClientOptions = {
	/** dsh 可执行文件；默认 PATH 里的 `dsh` */
	bin?: string;
	/** 单独的 DSH_HOME（测试用；不传就用 ~/.dsh） */
	home?: string;
	/** 额外环境变量（每次 spawn 动态求值，用于注入通过工作台保存的 API Key） */
	env?: () => Record<string, string>;
	/**
	 * 额外的 patch 叠加层（`dsh --patch <file>`，可多个）。
	 * 用途：把自定义 provider / 默认模型带给 **acp** profile —— 用户通常只在 web profile
	 * 里配了这些，而 acp 是另一套 profile，不会自动继承。
	 */
	patches?: string[] | (() => string[]);
	log?: (text: string) => void;
	timeoutMs?: number;
};

export type DshClient = ReturnType<typeof createJsonRpcStdioClient>;

/** ACP 要求初始化的能力协商；我们不用它的 fs/terminal 桥（工具都在 DSH 进程里跑） */
const CLIENT_CAPABILITIES = {
	fs: { readTextFile: false, writeTextFile: false },
	terminal: false,
};

export function createDshClient(options: DshClientOptions = {}): DshClient {
	const bin = options.bin ?? "dsh";
	return createJsonRpcStdioClient({
		bin,
		args: () => {
			const patches = typeof options.patches === "function" ? options.patches() : (options.patches ?? []);
			return ["--profile", "acp", ...patches.flatMap((file) => ["--patch", file])];
		},
		env:
			options.home || options.env
				? () => ({
						...(options.env ? options.env() : {}),
						...(options.home ? { DSH_HOME: options.home } : {}),
					})
				: undefined,
		name: "dsh",
		log: options.log ?? (() => {}),
		timeoutMs: options.timeoutMs,
		// ACP 是标准 JSON-RPC 2.0：帧里必须带 jsonrpc 字段
		jsonrpc: true,
		async handshake(call) {
			const result = (await call("initialize", {
				protocolVersion: 1,
				clientCapabilities: CLIENT_CAPABILITIES,
			})) as { agentInfo?: { version?: string } } | undefined;
			// `@deepseek-ai/dsh-acp` 握手把 `agentInfo.version` 硬编码为占位符 "0.0.1"，
			// 优先回落到 `dsh --version` 真实版本号（如 `0.2.0-rc.2`），避免切进 DeepSeek 后状态栏跳成 v0.0.1。
			const raw = result?.agentInfo?.version?.trim() ?? "";
			const cliVer = await probeCliVersion(bin).catch(() => null);
			const version = cliVer ?? (raw !== "" && raw !== "0.0.1" ? raw : null);
			return { version };
		},
	});
}
