/**
 * 电脑控制的状态：helper 是否安装、是否在运行、权限是否授予、Skill 是否启用。
 *
 * 探测只做 hello 握手（不触发任何操作，也不会弹授权框）。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { HelperClient, type HelloResult } from "./helper-client.js";
import { resolveHelperCapabilities, type HelperCapabilities } from "./protocol.js";
import { cliCommand, skillDir, skillEnabled } from "./skill.js";
import {
	findHelperApp,
	helperBinaryPath,
	helperDownloadUrl,
	helperTransport,
	socketPath,
	type HelperTransport,
} from "./paths.js";

export type ComputerStatus = {
	/** 服务进程所在平台：前端据此切换 macOS / Windows 专属状态与指引文案 */
	platform: NodeJS.Platform;
	/** 预留标志：当前 macOS 与 Windows 均已接入架构，其它未支持平台为 false */
	comingSoon: boolean;
	/** 当前平台已实现且本机驱动（.app / socket / 内置 exe）就绪 */
	supported: boolean;
	/** 是否需要系统隐私权限开关（macOS TCC 需要辅助功能+录屏；Windows 免手动授权） */
	requiresPrivacyGrants: boolean;
	/** 实际走的传输：Windows 为 stdio，macOS 视是否内嵌走 stdio 或 socket */
	transport: HelperTransport;
	/** 内嵌/单文件二进制路径（找不到为 null） */
	binary: string | null;
	helper: { installed: boolean; path: string | null };
	running: boolean;
	helperVersion: string | null;
	/** helper 声明的能力集（UIA / Accessibility / 视觉兜底 / OCR / 浮窗） */
	capabilities: HelperCapabilities | null;
	permissions: {
		accessibility: boolean;
		screenRecording: boolean;
		uipiRestricted?: boolean;
	} | null;
	/** 探测失败的原因（运行中时为 null） */
	error: string | null;
	/** 没装驱动时给前端的安装指引（装了或不支持平台为 null） */
	install: {
		artifactName: string;
		downloadUrl: string;
		/** macOS 未签名 .app 需到「隐私与安全性」点仍要打开；Windows exe 无需此步 */
		requiresRightClickOpen: boolean;
		/** 面板上按顺序展示的步骤 */
		steps: string[];
	} | null;
	skill: { enabled: boolean; dir: string; cli: string };
};

export const STATUS_CLIENT_NAME = "pop-agent";

export type ProbeHelperResult = { running: true; hello: HelloResult } | { running: false; error: string };

export async function probeHelper(
	timeoutMs = 1500,
	options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string },
): Promise<ProbeHelperResult> {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	const home = options?.home ?? homedir();
	const binary = helperBinaryPath(env, platform, home);
	const client = new HelperClient({
		socketPath: socketPath(env, home, platform),
		binaryPath: binary,
		transport: helperTransport(env, binary, platform),
		clientName: STATUS_CLIENT_NAME,
		session: { sessionId: "status-probe", turnId: null },
	});
	try {
		const hello = await client.connect(timeoutMs);
		return { running: true, hello };
	} catch (error) {
		return { running: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		client.close();
	}
}

/**
 * 主动申请权限（2026-11-24 用户：「添授权时，自动添加到上面」）。
 *
 * macOS 的「辅助功能 / 屏幕录制」列表**不会**自动出现一个 App —— 只有当那个进程自己调过
 * `AXIsProcessTrustedWithOptions(prompt: true)` / `CGRequestScreenCaptureAccess()` 时，
 * 系统才会把它登记进列表并弹一次授权框。helper 里本来就有这个能力（`requestAccess`），
 * 但内嵌 stdio 方案把它漏掉了：面板只能让用户去列表里手动 `+` 找可执行文件，很别扭。
 *
 * 这里通过 helper 的 `requestAccess` 触发登记 + 系统弹框，返回触发前后的权限快照。
 * 注意：helper 是**新起的子进程**，登记的是它自己（TCC 归属问题见 TDD 里的说明）。
 */
export async function requestComputerAccess(
	timeoutMs = 1500,
): Promise<{ accessibility: boolean; screenRecording: boolean }> {
	const binary = helperBinaryPath();
	const client = new HelperClient({
		socketPath: socketPath(),
		binaryPath: binary,
		transport: helperTransport(process.env, binary),
		clientName: STATUS_CLIENT_NAME,
		session: { sessionId: "permission-request", turnId: null },
	});
	try {
		await client.connect(timeoutMs);
		const result = (await client.request("requestAccess", {})) as {
			accessibility?: boolean;
			screenRecording?: boolean;
		};
		return {
			accessibility: result?.accessibility === true,
			screenRecording: result?.screenRecording === true,
		};
	} finally {
		client.close();
	}
}

/**
 * 某个平台上「电脑控制」的可用形态 —— **纯函数**，单测据此锁住各平台分支。
 *
 * - macOS：原生 Swift `Agent Computer.app`，需要系统 TCC 辅助功能 + 屏幕录制授权；
 * - Windows：内置 / 单文件 Rust `agent-computer.exe`（`--stdio`，UIA + 视觉兜底），免 TCC 授权；
 * - 其它（Linux 等）：暂不支持。
 */
export function computerControlMode(platform: NodeJS.Platform): {
	supported: boolean;
	comingSoon: boolean;
	requiresPrivacyGrants: boolean;
} {
	if (platform === "darwin") return { supported: true, comingSoon: false, requiresPrivacyGrants: true };
	if (platform === "win32") return { supported: true, comingSoon: false, requiresPrivacyGrants: false };
	return { supported: false, comingSoon: false, requiresPrivacyGrants: false };
}

export async function getComputerStatus(options?: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
	probe?: () => Promise<ProbeHelperResult>;
}): Promise<ComputerStatus> {
	const platform = options?.platform ?? process.platform;
	const env = options?.env ?? process.env;
	const home = options?.home ?? homedir();
	const mode = computerControlMode(platform);
	const darwin = platform === "darwin";
	const win32 = platform === "win32";

	const binary = mode.supported ? helperBinaryPath(env, platform, home) : null;
	const appPath = darwin ? findHelperApp(env, home) : null;
	const transport = helperTransport(env, binary, platform);
	const installed = binary !== null || appPath !== null;
	const hasDarwinSocket = darwin && existsSync(socketPath(env, home, platform));
	const supported = mode.supported && (installed || hasDarwinSocket);

	const runProbe = options?.probe ?? (() => probeHelper(1500, { env, platform, home }));
	const probe: ProbeHelperResult = supported
		? await runProbe()
		: {
				running: false,
				error: darwin
					? "没找到 Agent Computer.app（也没连上它的 socket）"
					: win32
						? "未找到 Windows 驱动 agent-computer.exe（可一键安装或由桌面安装包内置）"
						: "电脑控制目前支持 macOS 与 Windows",
			};
	const hello = probe.running ? probe.hello : null;

	const install: ComputerStatus["install"] =
		!installed && !probe.running
			? darwin
				? {
						artifactName: "Agent Computer.app",
						downloadUrl: helperDownloadUrl(env, "darwin"),
						requiresRightClickOpen: true,
						steps: [
							"下载 Agent-Computer.zip，解压后把 Agent Computer.app 拖进「应用程序」",
							"第一次双击会被系统拦下（没有开发者签名）：到「系统设置 → 隐私与安全性」，在下方点「仍要打开」再确认一次。新版 macOS 已经不再允许用「右键 → 打开」跳过这一步",
							"打开后按窗口提示勾上「辅助功能」和「屏幕录制」；要用语音输入，再给「麦克风」与「语音识别」",
						],
					}
				: win32
					? {
							artifactName: "agent-computer.exe",
							downloadUrl: helperDownloadUrl(env, "win32"),
							requiresRightClickOpen: false,
							steps: [
								"点下方「一键安装」下载单文件驱动 agent-computer.exe 到本机 %LOCALAPPDATA%\\AgentComputer（桌面安装包正式内置后无需手动安装）",
								"Windows 无需像 macOS 那样在系统设置里勾选辅助功能或录屏权限，就绪后直接可用",
								"如需操控以管理员身份运行的窗口，请以管理员身份启动 PopAgent（受 Windows UIPI 安全边界保护）",
							],
						}
					: null
			: null;

	const permissions = hello
		? {
				accessibility: win32 ? (hello.permissions?.accessibility ?? true) : hello.permissions?.accessibility === true,
				screenRecording: win32
					? (hello.permissions?.screenRecording ?? true)
					: hello.permissions?.screenRecording === true,
				...(win32 ? { uipiRestricted: hello.permissions?.uipiRestricted ?? true } : {}),
			}
		: null;

	return {
		platform,
		comingSoon: mode.comingSoon,
		supported,
		requiresPrivacyGrants: mode.requiresPrivacyGrants,
		transport,
		binary,
		install,
		helper: { installed, path: binary ?? appPath },
		running: probe.running,
		helperVersion: hello?.helperVersion ?? null,
		capabilities: resolveHelperCapabilities(hello, platform),
		permissions,
		error: probe.running ? null : probe.error,
		skill: { enabled: skillEnabled(), dir: skillDir(), cli: cliCommand() },
	};
}
