/**
 * Agent Computer helper 的路径约定（与其源码 TurboCore/Paths.swift、paths.mjs 保持一致）。
 *
 * 现在有两条路：
 *   - **内嵌二进制**（默认）：PopAgent.app 的 Resources/helper/agent-computer/agent-computer
 *     （Windows 上是 `agent-computer.exe`），由服务端 spawn，用 stdio 帧通信；用户不用再单独安装 .app。
 *   - **旧 .app + Unix socket**：已安装的 macOS 用户继续可用，找不到内嵌二进制时自动回落。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HELPER_APP_NAME = "Agent Computer.app";

/** helper 的数据目录：设置文件、允许名单、socket（macOS）或下载的 exe（Windows）都在这里 */
export function supportDir(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
		return join(localAppData, "AgentComputer");
	}
	if (platform === "darwin") {
		return join(home, "Library", "Application Support", "AgentComputer");
	}
	const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
	return join(xdg, "AgentComputer");
}

export function socketPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
	platform: NodeJS.Platform = process.platform,
): string {
	return env.CUT_SOCKET_PATH?.trim() || join(supportDir(home, env, platform), "agent-computer.sock");
}

/** 内嵌/原生 helper 的可执行文件名：Windows 为 `agent-computer.exe`，macOS 为 `agent-computer` */
export function helperBinaryName(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "agent-computer.exe" : "agent-computer";
}

/** 开发态产物目录名（构建产物，`release/` 与 `release-win/` 都在 .gitignore 里） */
export function helperReleaseDirName(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "release-win" : "release";
}

/** Windows CLI 一键下载安装后的默认落盘路径（`%LOCALAPPDATA%\AgentComputer\agent-computer.exe`） */
export function installedWinHelperPath(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	return join(supportDir(home, env, "win32"), "agent-computer.exe");
}

/**
 * 内嵌/已安装的原生 helper 裸二进制；找不到返回 null（macOS 会据此回落旧 `.app` + socket）。
 *
 * 查找顺序：
 *   1. `AGENT_COMPUTER_BINARY` 环境变量（调试 / 非标准安装位置）
 *   2. 桌面壳资源目录 `<POP_AGENT_RESOURCES_DIR>/helper/agent-computer/<name>`（Tauri Windows 内置 exe）
 *   3. Windows 本地安装目录 `%LOCALAPPDATA%\AgentComputer\agent-computer.exe`（npm CLI 一键下载落盘处）
 *   4. 仓库/打包相对路径 `helper/agent-computer/<release|release-win>/<name>`
 */
export function helperBinaryPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
	repoRoots?: readonly string[],
): string | null {
	const override = env.AGENT_COMPUTER_BINARY?.trim();
	if (override) return existsSync(override) ? override : null;

	const name = helperBinaryName(platform);
	const resources = env.POP_AGENT_RESOURCES_DIR?.trim();
	if (resources) {
		const packaged = join(resources, "helper", "agent-computer", name);
		if (existsSync(packaged)) return packaged;
	}

	if (platform === "win32") {
		const localExe = installedWinHelperPath(home, env);
		if (existsSync(localExe)) return localExe;
	}

	const releaseDir = helperReleaseDirName(platform);
	const here = dirname(fileURLToPath(import.meta.url));
	const roots = repoRoots ?? [resolve(here, "..", "..", ".."), resolve(here, "..", "..")];
	for (const root of roots) {
		const candidate = join(root, "helper", "agent-computer", releaseDir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export type HelperTransport = "stdio" | "socket";

/**
 * 选传输：
 *   - 显式 `AGENT_COMPUTER_TRANSPORT=socket|stdio` 优先（排障 / 强制模式）；
 *   - Windows 固定走 `stdio`（按需拉起单文件 `agent-computer.exe --stdio`，无 Unix socket）；
 *   - macOS 有内嵌二进制走 `stdio`，否则回落独立 `Agent Computer.app` 的 Unix socket。
 */
export function helperTransport(
	env: NodeJS.ProcessEnv = process.env,
	binary: string | null = helperBinaryPath(env),
	platform: NodeJS.Platform = process.platform,
): HelperTransport {
	const explicit = env.AGENT_COMPUTER_TRANSPORT?.trim().toLowerCase();
	if (explicit === "socket" || explicit === "stdio") return explicit;
	if (platform === "win32") return "stdio";
	return binary ? "stdio" : "socket";
}

export function settingsPath(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	return join(supportDir(home, env, platform), "settings.json");
}

export function allowProtectedPath(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	return join(supportDir(home, env, platform), "allow-protected.txt");
}

/**
 * helper 的下载地址（Cloudflare R2 公开桶 `pop-agent-releases` / `dl.xs25.cn`）：
 *   - macOS：`Agent-Computer.zip`（独立 `Agent Computer.app`，处理 TCC 授权与离线语音）
 *   - Windows：`agent-computer.exe`（Rust 单文件零依赖驱动，供独立 npm CLI 一键下载；Tauri 安装包会直接内置）
 * 可用 `AGENT_COMPUTER_DOWNLOAD_URL` 覆盖（内网镜像 / 自编译地址）。
 */
export function helperDownloadUrl(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const override = env.AGENT_COMPUTER_DOWNLOAD_URL?.trim();
	if (override) return override;
	if (platform === "win32") {
		return "https://dl.xs25.cn/helper/agent-computer.exe";
	}
	return "https://dl.xs25.cn/helper/Agent-Computer.zip";
}

/**
 * 找到已安装的 helper：`CUT_HELPER_APP` 优先（指向不存在时直接返回 null，不静默回退），
 * 否则查 `~/Applications` 与 `/Applications`。
 */
export function findHelperApp(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
	const override = (env.AGENT_COMPUTER_APP ?? env.CUT_HELPER_APP)?.trim();
	if (override) return existsSync(override) ? override : null;
	for (const candidate of [join(home, "Applications", HELPER_APP_NAME), join("/Applications", HELPER_APP_NAME)]) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}
