/**
 * Antigravity（`agy acp`）客户端 = 通用 JSON-RPC stdio + ACP 握手。
 *
 * 为什么默认指向 `~/.gemini/antigravity`（而不是 `agy` CLI 自己的 `antigravity-cli`）：
 *   - `agy` 命令行不带参数时默认用 `--app-data-dir antigravity-cli`（`~/.gemini/antigravity-cli`）；
 *   - Antigravity 桌面端（App）用的是 `~/.gemini/antigravity`（即 `--app-data-dir antigravity`）；
 *   - 实测（agy 1.5.22 + Antigravity App 同时在线）：两边底层都是同一套 WAL SQLite + `brain/<id>/`
 *     目录，传 `--app-data-dir antigravity` 即可与桌面端**实时共用同一份会话列表与转录**，零锁冲突。
 *   - 机器上没装桌面端（只有 `~/.gemini/antigravity-cli`）时自动退回 `antigravity-cli`；
 *     也可用 `POP_AGENT_AGY_APP_DATA_DIR` 显式指定。
 *
 * 注意：`agy acp` 的 `--app-data-dir` **只收相对名称**（传绝对路径会直接报
 * `must not be absolute`），若环境变量给了绝对路径，这里自动拆成 `--gemini-dir` + 子目录名。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createJsonRpcStdioClient } from "./jsonrpc-stdio.js";

export type AgyDataLocation = {
	/** `--gemini-dir` 的绝对路径（默认 `~/.gemini`） */
	geminiDir: string;
	/** 传给 `agy acp --app-data-dir` 的子目录名（如 `antigravity` / `antigravity-cli`） */
	appDataDirName: string;
	/** 完整数据目录（`<geminiDir>/<appDataDirName>`）：读 `brain/<id>/.../transcript.jsonl` 用 */
	dataRoot: string;
	/** 是否使用默认 `~/.gemini`（是则命令行不必多传 `--gemini-dir`） */
	defaultGeminiDir: boolean;
};

/**
 * 解析 Antigravity 的数据目录位置。
 *
 * 优先级：显式传入 / `POP_AGENT_AGY_APP_DATA_DIR` → 已存在 `~/.gemini/antigravity`（与桌面端互通）
 * → `antigravity-cli`。
 */
export function resolveAgyDataLocation(
	options: { appDataDir?: string | null; home?: string; exists?: (path: string) => boolean } = {},
): AgyDataLocation {
	const home = options.home ?? homedir();
	const checkExists = options.exists ?? existsSync;
	const defaultGemini = join(home, ".gemini");
	const raw = (options.appDataDir ?? "").trim();

	if (raw !== "") {
		if (isAbsolute(raw)) {
			const normalized = resolve(raw);
			const geminiDir = dirname(normalized);
			const appDataDirName = basename(normalized) || "antigravity";
			return {
				geminiDir,
				appDataDirName,
				dataRoot: join(geminiDir, appDataDirName),
				defaultGeminiDir: geminiDir === resolve(defaultGemini),
			};
		}
		return {
			geminiDir: defaultGemini,
			appDataDirName: raw,
			dataRoot: join(defaultGemini, raw),
			defaultGeminiDir: true,
		};
	}

	const appRoot = join(defaultGemini, "antigravity");
	const cliRoot = join(defaultGemini, "antigravity-cli");
	const appDataDirName = checkExists(appRoot) || !checkExists(cliRoot) ? "antigravity" : "antigravity-cli";
	return {
		geminiDir: defaultGemini,
		appDataDirName,
		dataRoot: join(defaultGemini, appDataDirName),
		defaultGeminiDir: true,
	};
}

type AgyClientOptions = {
	/** `agy` 可执行文件；默认 PATH 里的 `agy` */
	bin?: string;
	/** 传给 `agy acp` 的数据目录名或绝对路径（默认自动与 Antigravity App 对齐） */
	appDataDir?: string | null;
	/** 额外的 `agy acp` 参数（逃生阀：`POP_AGENT_AGY_ARGS`） */
	args?: string[];
	env?: Record<string, string | undefined>;
	cwd?: string;
	log?: (text: string) => void;
	timeoutMs?: number;
};

export type AgyClient = ReturnType<typeof createJsonRpcStdioClient>;

/**
 * 握手时声明的客户端能力：工具由 Antigravity 自己的 language server 执行，
 * 工作台不当它的 fs / terminal 桥（与 dsh / opencode / claude 一致）。
 */
const CLIENT_CAPABILITIES = {
	fs: { readTextFile: false, writeTextFile: false },
	terminal: false,
};

export function createAgyClient(options: AgyClientOptions = {}): AgyClient {
	const location = resolveAgyDataLocation({ appDataDir: options.appDataDir });
	const acpArgs = [
		"acp",
		"--app-data-dir",
		location.appDataDirName,
		...(location.defaultGeminiDir ? [] : ["--gemini-dir", location.geminiDir]),
		...(options.args ?? []),
	];
	return createJsonRpcStdioClient({
		bin: options.bin ?? "agy",
		args: acpArgs,
		env: options.env,
		cwd: options.cwd,
		name: "agy",
		log: options.log ?? (() => {}),
		timeoutMs: options.timeoutMs,
		jsonrpc: true,
		async handshake(call) {
			const result = (await call("initialize", {
				protocolVersion: 1,
				clientCapabilities: CLIENT_CAPABILITIES,
			})) as { agentInfo?: { version?: string } } | undefined;
			return { version: result?.agentInfo?.version ?? null };
		},
	});
}
