/**
 * Agent Computer 跨平台协议契约（`turbo-1`）：
 *   - macOS（Swift `Agent Computer.app`）与 Windows（Rust `agent-computer.exe --stdio`）共用同一套
 *     长度前缀 JSON-RPC 2.0 帧协议与核心方法；
 *   - 扩展字段全部为可选，保持与现有 macOS Swift helper 100% 向前/向后兼容。
 */

export const CLIENT_API_VERSION = "turbo-1";

/** helper 在 `hello` 握手中声明的能力集（缺省按平台推断） */
export type HelperCapabilities = {
	/** macOS Accessibility 语义元素树 */
	accessibility?: boolean;
	/** Windows UI Automation（IUIAutomation）语义元素树 */
	uia?: boolean;
	/** 截图 + 像素坐标视觉兜底（UIA / AX 稀疏时自动建议） */
	visionFallback?: boolean;
	/** 本地离线 OCR 虚拟文字元素补盲（如 Windows.Media.Ocr） */
	ocr?: boolean;
	/** 屏幕水印 / 跟随光标 / 实时预览浮窗 */
	overlay?: boolean;
	/** 本地离线语音识别（当前仅 macOS SFSpeechRecognizer） */
	asr?: boolean;
};

/** 权限与安全边界状态 */
export type HelperPermissions = {
	accessibility?: boolean;
	screenRecording?: boolean;
	/** true 表示需要用户在系统设置里手动授予隐私权限（macOS TCC）；Windows 为 false */
	requiresPrivacyGrants?: boolean;
	/** Windows UIPI 提示：当前进程为普通权限，无法直接操控管理员提权窗口 */
	uipiRestricted?: boolean;
};

export type HelloResult = {
	serverApiVersion?: string;
	helperVersion?: string;
	pid?: number;
	platform?: NodeJS.Platform | string;
	permissions?: HelperPermissions;
	capabilities?: HelperCapabilities;
};

/** `observeApp` 跨平台补充字段（用于指导 Agent 何时从 UIA/AX 切到截图视觉兜底） */
export type ObserveMetadata = {
	/** 当 UIA/AX 节点过少或目标窗口为自绘界面时为 true，提示 Agent 看图并使用坐标/快捷键 */
	visionFallbackRecommended?: boolean;
	/** 目标窗口所在显示器的 DPI 缩放系数（如 1.25 / 1.5 / 2） */
	dpiScale?: number;
	/** `click --x --y` / `drag` 使用的坐标空间（统一为截图像素坐标） */
	coordinateSpace?: "screenshot-pixels" | "logical-points";
};

/** 跨平台统一错误码集合 */
export type HelperErrorName =
	| "accessMissing"
	| "elevatedTarget"
	| "passwordProtected"
	| "userActive"
	| "userTookOver"
	| "helperMissing"
	| "helperFault"
	| "protocolMismatch"
	| "badArguments"
	| "timedOut"
	| (string & {});

/**
 * 将跨平台抽象修饰键 `mod` 按当前平台展开为原生修饰键：
 *   - macOS：`mod+s` → `cmd+s`
 *   - Windows / Linux：`mod+s` → `ctrl+s`
 *
 * 显式写出的 `cmd+` / `ctrl+` 原样保留，方便精准控制。
 */
export function normalizeShortcutForPlatform(
	shortcut: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const modKey = platform === "darwin" ? "cmd" : "ctrl";
	return shortcut
		.split("+")
		.map((part) => {
			const trimmed = part.trim();
			return trimmed.toLowerCase() === "mod" ? modKey : trimmed;
		})
		.join("+");
}

/** 结合平台与 `hello` 握手里声明的能力，补齐默认能力视图（老版 macOS helper 未返回 capabilities 时自动补齐） */
export function resolveHelperCapabilities(
	hello: HelloResult | null,
	platform: NodeJS.Platform = process.platform,
): HelperCapabilities | null {
	if (!hello) return null;
	const raw = hello.capabilities;
	if (platform === "win32") {
		return {
			uia: raw?.uia ?? true,
			visionFallback: raw?.visionFallback ?? true,
			ocr: raw?.ocr ?? false,
			overlay: raw?.overlay ?? false,
			asr: raw?.asr ?? false,
		};
	}
	if (platform === "darwin") {
		return {
			accessibility: raw?.accessibility ?? true,
			visionFallback: raw?.visionFallback ?? true,
			ocr: raw?.ocr ?? false,
			overlay: raw?.overlay ?? true,
			asr: raw?.asr ?? true,
		};
	}
	return raw ?? null;
}
