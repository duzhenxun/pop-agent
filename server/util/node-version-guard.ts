import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";

/** PopAgent 最低 Node 版本要求（与 package.json engines / install.sh 保持一致） */
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 19;
export const MIN_NODE_PATCH = 0;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`;

/** 防止极端情况下（例如被复用的 node 仍不满足要求）反复自我拉起死循环 */
export const RELAUNCH_GUARD_ENV = "POP_AGENT_NODE_RELAUNCHED";

const RELEASES_URL = "https://github.com/duzhenxun/pop-agent/releases/latest";
const INSTALL_SH_CMD = "curl -fsSL https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.sh | sh";
const INSTALL_PS1_CMD =
	'powershell -c "irm https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.ps1 | iex"';

/** 解析 `v22.19.0` / `22.22.0-nightly.1` 为 `[major, minor, patch]` */
export function parseNodeVersion(raw: string | undefined | null): [number, number, number] | null {
	if (!raw) return null;
	const match = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(raw);
	if (!match) return null;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = match[3] ? Number(match[3]) : 0;
	if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
	return [major, minor, patch];
}

/** 当前或候选 Node 版本是否满足 >= 22.19.0 */
export function isNodeVersionSupported(raw: string | undefined | null): boolean {
	const parsed = parseNodeVersion(raw);
	if (!parsed) return false;
	const [major, minor, patch] = parsed;
	if (major !== MIN_NODE_MAJOR) return major > MIN_NODE_MAJOR;
	if (minor !== MIN_NODE_MINOR) return minor > MIN_NODE_MINOR;
	return patch >= MIN_NODE_PATCH;
}

function safeRealpath(filePath: string): string {
	try {
		return realpathSync(filePath);
	} catch {
		return filePath;
	}
}

function isFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isDir(dirPath: string): boolean {
	try {
		return statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function pushNodePathsFromDir(out: string[], seen: Set<string>, dir: string, platform: NodeJS.Platform): void {
	const rels = platform === "win32" ? ["node.exe", join("bin", "node.exe")] : [join("bin", "node"), "node"];
	for (const rel of rels) {
		const candidate = join(dir, rel);
		if (!seen.has(candidate)) {
			seen.add(candidate);
			out.push(candidate);
		}
	}
}

/**
 * 列出可复用的独立 Node 候选路径（按优先级排序）：
 *   1. `POP_AGENT_NODE`（显式指定的可执行文件路径或目录）
 *   2. `POP_AGENT_HOME` / `POP_AGENT_DATA_DIR` 下的 `node/`
 *   3. 默认 `~/.pop-agent/node`（由官方一键安装脚本安装）
 */
export function managedNodeCandidates(options?: {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	isDirectory?: (path: string) => boolean;
}): string[] {
	const env = options?.env ?? process.env;
	const home = options?.homeDir ?? homedir();
	const platform = options?.platform ?? process.platform;
	const checkDir = options?.isDirectory ?? isDir;

	const out: string[] = [];
	const seen = new Set<string>();
	const addFile = (candidate: string): void => {
		if (!seen.has(candidate)) {
			seen.add(candidate);
			out.push(candidate);
		}
	};

	const explicit = env.POP_AGENT_NODE?.trim();
	if (explicit) {
		if (checkDir(explicit)) {
			pushNodePathsFromDir(out, seen, explicit, platform);
		} else {
			addFile(explicit);
		}
	}

	const roots = [env.POP_AGENT_HOME?.trim(), env.POP_AGENT_DATA_DIR?.trim(), join(home, ".pop-agent")];
	const seenRoots = new Set<string>();
	for (const root of roots) {
		if (!root || seenRoots.has(root)) continue;
		seenRoots.add(root);
		pushNodePathsFromDir(out, seen, join(root, "node"), platform);
	}

	return out;
}

/** 探测指定 node 可执行文件的版本号 */
export function probeNodeVersion(nodeBin: string): string | null {
	try {
		const res = spawnSync(nodeBin, ["-v"], {
			encoding: "utf8",
			timeout: 5000,
			windowsHide: true,
		});
		if (res.status !== 0) return null;
		const text = (res.stdout || "").trim();
		return text !== "" ? text : null;
	} catch {
		return null;
	}
}

export type ReusableNode = {
	path: string;
	version: string;
};

/** 查找 `~/.pop-agent/node` 等位置中可复用且版本达标（>= 22.19.0）的 Node */
export function findReusableManagedNode(options?: {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	currentExecPath?: string;
	exists?: (path: string) => boolean;
	isDirectory?: (path: string) => boolean;
	probe?: (path: string) => string | null;
}): ReusableNode | null {
	const exists = options?.exists ?? ((p: string) => existsSync(p) && isFile(p));
	const probe = options?.probe ?? probeNodeVersion;
	const current = safeRealpath(options?.currentExecPath ?? process.execPath);

	for (const candidate of managedNodeCandidates(options)) {
		if (!exists(candidate)) continue;
		if (safeRealpath(candidate) === current) continue;
		const version = probe(candidate);
		if (version && isNodeVersionSupported(version)) {
			return { path: candidate, version };
		}
	}
	return null;
}

/** 生成面向低版本 Node 用户的清晰中文解决指引 */
export function formatUnsupportedNodeMessage(currentVersion: string, platform: NodeJS.Platform = process.platform): string {
	const current = currentVersion.startsWith("v") ? currentVersion : `v${currentVersion}`;
	const isWin = platform === "win32";
	const primaryInstall = isWin
		? `    Windows（PowerShell）：\n    ${INSTALL_PS1_CMD}`
		: `    macOS / Linux：\n    ${INSTALL_SH_CMD}`;
	const secondaryInstall = isWin
		? `    macOS / Linux：\n    ${INSTALL_SH_CMD}`
		: `    Windows（PowerShell）：\n    ${INSTALL_PS1_CMD}`;

	return [
		`[pop-agent] 当前 Node.js 版本为 ${current}，需要 >= v${MIN_NODE_VERSION} 才能运行。`,
		"  （原因：本工具依赖 Node 22 内置 node:sqlite 等新特性，且未在 ~/.pop-agent/node 找到可复用的高版本 Node）",
		"",
		"请选择以下任一方式解决：",
		"",
		"  1) 桌面端 App（最省心，免装 Node，已内置 Node 22 运行时）：",
		`     ${RELEASES_URL}`,
		"",
		"  2) 一键安装脚本（自动在 ~/.pop-agent/node 装独立 Node 22，不改动系统旧 Node）：",
		primaryInstall,
		secondaryInstall,
		"",
		"  3) 使用 nvm 切换到 Node 22 LTS 后再运行：",
		"     nvm install 22 && nvm use 22",
		"",
	].join("\n");
}

export type NodeGuardOutcome =
	| { action: "ok" }
	| { action: "relaunched"; nodePath: string; version: string; status: number }
	| { action: "unsupported"; message: string };

/**
 * CLI 启动前置 Node 版本门禁：
 *   - 当前 Node >= 22.19.0：直接放行；
 *   - 当前 Node < 22.19.0：若 `~/.pop-agent/node`（或 `POP_AGENT_NODE`）已有达标 Node，自动用它重新拉起当前命令；
 *   - 否则返回友好的中文升级指引并交由调用方退出。
 */
export function ensureSupportedNodeOrRelaunch(options?: {
	currentVersion?: string;
	currentExecPath?: string;
	argv?: string[];
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	exists?: (path: string) => boolean;
	isDirectory?: (path: string) => boolean;
	probe?: (path: string) => string | null;
	relaunch?: (nodePath: string, args: string[], env: NodeJS.ProcessEnv) => number;
}): NodeGuardOutcome {
	const currentVersion = options?.currentVersion ?? process.versions.node;
	if (isNodeVersionSupported(currentVersion)) {
		return { action: "ok" };
	}

	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	const alreadyRelaunched = env[RELAUNCH_GUARD_ENV] === "1";

	if (!alreadyRelaunched) {
		const reusable = findReusableManagedNode({
			env,
			homeDir: options?.homeDir,
			platform,
			currentExecPath: options?.currentExecPath,
			exists: options?.exists,
			isDirectory: options?.isDirectory,
			probe: options?.probe,
		});
		if (reusable) {
			const args = (options?.argv ?? process.argv).slice(1);
			const nodeDir = dirname(reusable.path);
			const sep = platform === "win32" ? ";" : delimiter;
			const nextPath = env.PATH ? `${nodeDir}${sep}${env.PATH}` : nodeDir;
			const nextEnv: NodeJS.ProcessEnv = {
				...env,
				[RELAUNCH_GUARD_ENV]: "1",
				PATH: nextPath,
			};
			const relaunch =
				options?.relaunch ??
				((nodePath: string, childArgs: string[], childEnv: NodeJS.ProcessEnv): number => {
					const res = spawnSync(nodePath, childArgs, {
						stdio: "inherit",
						env: childEnv,
					});
					if (typeof res.status === "number") return res.status;
					return res.error ? 1 : 0;
				});
			const status = relaunch(reusable.path, args, nextEnv);
			return { action: "relaunched", nodePath: reusable.path, version: reusable.version, status };
		}
	}

	return {
		action: "unsupported",
		message: formatUnsupportedNodeMessage(currentVersion, platform),
	};
}
