/**
 * 通用 ACP 客户端 = JSON-RPC 2.0 over stdio + 标准 ACP `initialize` 握手 + 能力协商。
 *
 * 相比逐个复制 `opencode-transport.ts` / `claude-transport.ts`：
 *   - 支持多可执行名按序自动发现（如 `kimi-code` / `kimi`、`cursor-agent` / `agent`）；
 *   - 握手后记录对端声明的 `agentCapabilities`（是否支持 `loadSession`、`session/list`、
 *     `session/resume`、`session/fork`、`session/close`、`image`），让通用引擎自适应不同 CLI 的协议子集；
 *   - 支持通过环境变量 `POP_AGENT_<KEY>_BIN` / `POP_AGENT_<KEY>_ARGS` 覆写命令与附加参数。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "../util/spawn-cli.js";
import { createJsonRpcStdioClient } from "./jsonrpc-stdio.js";
import type { GenericAcpAgentSpec } from "./acp-catalog.js";

export type AcpNegotiatedCapabilities = {
	loadSession: boolean;
	sessionList: boolean;
	sessionResume: boolean;
	sessionFork: boolean;
	sessionClose: boolean;
	promptImage: boolean;
	agentName: string | null;
	agentVersion: string | null;
};

type GenericAcpClientOptions = {
	/** 显式覆盖可执行文件；不传则按 `env[spec.binEnv]` → `PATH` 扫 `spec.bins` → `spec.bins[0]` */
	bin?: string;
	/** 追加在 `spec.acpArgs` 之后的额外参数 */
	args?: string[];
	/** 额外环境变量（与 `spec.extraEnv` 合并） */
	env?: Record<string, string | undefined> | (() => Record<string, string | undefined>);
	/** 子进程默认 cwd */
	cwd?: string;
	log?: (text: string) => void;
	timeoutMs?: number;
};

type RawInitResult = {
	agentInfo?: { name?: string; title?: string; version?: string };
	agentCapabilities?: {
		loadSession?: boolean;
		sessionCapabilities?: {
			list?: unknown;
			resume?: unknown;
			fork?: unknown;
			close?: unknown;
		};
		promptCapabilities?: {
			image?: boolean;
		};
	};
};

const CLIENT_CAPABILITIES = {
	fs: { readTextFile: false, writeTextFile: false },
	terminal: false,
};

/** 按 `POP_AGENT_<KEY>_BIN` → `PATH` 依次命中 `spec.bins` → `spec.bins[0]` 兜底 */
export function resolveGenericAcpBin(
	spec: GenericAcpAgentSpec,
	env: NodeJS.ProcessEnv = process.env,
	find: (bin: string, env: NodeJS.ProcessEnv) => string | null = (bin, e) => findExecutable(bin, e),
): string {
	const explicit = env[spec.binEnv]?.trim();
	if (explicit) return explicit;
	for (const bin of spec.bins) {
		if (find(bin, env)) return bin;
	}
	if (process.platform !== "win32") {
		const home = env.HOME?.trim() || homedir();
		if (home) {
			const localBin = join(home, ".local", "bin");
			for (const bin of spec.bins) {
				const found = find(bin, { ...env, PATH: localBin });
				if (found) return found;
			}
		}
	}
	return spec.bins[0];
}

function parseExtraArgs(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw
		.trim()
		.split(/\s+/)
		.filter((part) => part !== "");
}

export function extraArgsFromEnv(spec: GenericAcpAgentSpec, env: NodeJS.ProcessEnv = process.env): string[] {
	const key = `POP_AGENT_${spec.key.toUpperCase()}_ARGS`;
	return parseExtraArgs(env[key]);
}

export function defaultModelFromEnv(spec: GenericAcpAgentSpec, env: NodeJS.ProcessEnv = process.env): string | null {
	const key = `POP_AGENT_${spec.key.toUpperCase()}_MODEL`;
	const val = env[key]?.trim();
	return val ? val : null;
}

export type GenericAcpClient = ReturnType<typeof createJsonRpcStdioClient> & {
	/** 最近一次 ACP `initialize` 协商到的对端能力（未启动前返回保守默认值） */
	capabilities: () => AcpNegotiatedCapabilities;
};

export function createGenericAcpClient(
	spec: GenericAcpAgentSpec,
	options: GenericAcpClientOptions = {},
): GenericAcpClient {
	let negotiated: AcpNegotiatedCapabilities = {
		loadSession: false,
		sessionList: false,
		sessionResume: false,
		sessionFork: false,
		sessionClose: false,
		promptImage: false,
		agentName: null,
		agentVersion: null,
	};

	const extraArgs = [...spec.acpArgs, ...(options.args ?? extraArgsFromEnv(spec))];
	const mergedEnv =
		spec.extraEnv || options.env
			? () => ({
					...spec.extraEnv,
					...(typeof options.env === "function" ? options.env() : options.env),
				})
			: undefined;

	const base = createJsonRpcStdioClient({
		bin: options.bin?.trim() || resolveGenericAcpBin(spec),
		args: extraArgs,
		env: mergedEnv,
		cwd: options.cwd,
		name: spec.key,
		log: options.log ?? (() => {}),
		timeoutMs: options.timeoutMs,
		jsonrpc: true,
		async handshake(call) {
			const result = (await call("initialize", {
				protocolVersion: 1,
				clientCapabilities: CLIENT_CAPABILITIES,
			})) as RawInitResult | undefined;
			const caps = result?.agentCapabilities;
			const sess = caps?.sessionCapabilities;
			negotiated = {
				loadSession: caps?.loadSession === true,
				sessionList: Boolean(sess?.list),
				sessionResume: Boolean(sess?.resume),
				sessionFork: Boolean(sess?.fork),
				sessionClose: Boolean(sess?.close),
				promptImage: caps?.promptCapabilities?.image === true,
				agentName: result?.agentInfo?.title ?? result?.agentInfo?.name ?? null,
				agentVersion: result?.agentInfo?.version ?? null,
			};
			return { version: negotiated.agentVersion };
		},
	});

	return Object.assign(base, {
		capabilities: () => negotiated,
	});
}
