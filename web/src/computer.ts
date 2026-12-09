/** 电脑控制的前端接口（与 server/computer/ 的返回结构保持一致；见 /api/computer） */

export type HelperCapabilities = {
	accessibility?: boolean;
	uia?: boolean;
	visionFallback?: boolean;
	ocr?: boolean;
	overlay?: boolean;
	asr?: boolean;
};

export type ComputerStatus = {
	/** 服务进程所在平台：前端据此切换 macOS / Windows 专属状态与文案 */
	platform?: string;
	/** 预留标志 */
	comingSoon?: boolean;
	supported: boolean;
	/** 是否需要系统隐私权限开关（macOS 为 true，Windows 免授权为 false） */
	requiresPrivacyGrants?: boolean;
	transport?: "stdio" | "socket";
	helper: { installed: boolean; path: string | null };
	running: boolean;
	helperVersion: string | null;
	capabilities?: HelperCapabilities | null;
	permissions: {
		accessibility: boolean;
		screenRecording: boolean;
		uipiRestricted?: boolean;
	} | null;
	error: string | null;
	/** 没装驱动时的安装指引（已安装或不支持平台为 null） */
	install: {
		artifactName?: string;
		downloadUrl: string;
		requiresRightClickOpen: boolean;
		steps: string[];
	} | null;
	skill: { enabled: boolean; dir: string; cli: string };
};

export type ComputerSettings = {
	activateTarget: boolean;
	borrowFront: boolean;
	previewEnabled: boolean;
	watermarkEnabled: boolean;
	pointerEnabled: boolean;
	pointerSpeed: number;
	typingKeyDelayMs: number;
	unprotectedApps: string[];
};

export const POINTER_SPEED_RANGE = { min: 0.25, max: 4 } as const;
export const KEY_DELAY_RANGE = { min: 0, max: 200 } as const;

async function call<T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
	const response = await fetch(`/api/computer${path}`, {
		method: init?.method ?? "GET",
		credentials: "same-origin",
		cache: "no-store",
		...(init?.signal ? { signal: init.signal } : {}),
		...(init?.body === undefined
			? {}
			: { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
	});
	const data = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
	return data as T;
}

/** 已安装应用（给「解除保护的应用」做模糊搜索） */
export type InstalledAppOption = { name: string; bundleId: string; path: string };

export const fetchComputerStatus = () => call<ComputerStatus>("/status");
export const fetchComputerApps = (query: string, signal?: AbortSignal) =>
	call<{ apps: InstalledAppOption[]; total: number }>(`/apps?query=${encodeURIComponent(query)}`, { signal });
export const fetchComputerSettings = () => call<ComputerSettings>("/settings");
export const saveComputerSettings = (patch: Partial<ComputerSettings>) =>
	call<ComputerSettings>("/settings", { method: "PUT", body: patch });
/**
 * 打开 macOS「系统设置 → 隐私与安全性」里对应的那一页。
 *
 * 为什么不让前端直接 `window.open("x-apple.systempreferences:...")`：自定义 scheme
 * 在浏览器/Electron 渲染进程里处理不一致（有的静默丢掉）——交给服务端 `open` 一条命令最稳。
 */
/** 主动申请权限：会触发系统弹框，并把 App 登记进「辅助功能 / 屏幕录制」列表 */
export const requestComputerAccess = () => call<ComputerStatus>("/request-access", { method: "POST" });

export const openComputerPrivacyPane = (pane: "accessibility" | "screen") =>
	call<{ ok: boolean }>("/open-privacy", { method: "POST", body: { pane } });

export const setComputerSkill = (enabled: boolean) =>
	call<ComputerStatus>("/skill", { method: "POST", body: { enabled } });
/**
 * 「重新生成 Skill」：按**当前这份 CLI**（node 绝对路径 + cli.js）重写 SKILL.md，不改启用状态。
 * 换过 node / 挪过安装位置之后，旧文件里的路径就失效了，点一下重新对齐。
 */
export const regenerateComputerSkill = () =>
	call<ComputerStatus>("/skill", { method: "POST", body: { regenerate: true } });
