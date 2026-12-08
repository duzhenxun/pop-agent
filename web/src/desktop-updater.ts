/**
 * Tauri v2 桌面端后台静默更新桥接与更新日志解析（纯逻辑可单测）。
 *
 * 仅在 Tauri 桌面壳内生效（通过 `window.__TAURI_INTERNALS__.invoke` 调用 Rust 命令，
 * 不引入额外前端 SDK 依赖）；浏览器/CLI 访问时自动静默返回 null。
 */
import { useEffect, useState } from "react";
import type { Language } from "./language.ts";

export type DesktopUpdateState =
	| "idle"
	| "checking"
	| "downloading"
	| "ready"
	| "installing"
	| "up_to_date"
	| "error";

export type DesktopUpdateInfo = {
	state: DesktopUpdateState;
	currentVersion: string;
	version: string | null;
	pubDate: string | null;
	notes: string | null;
	releaseUrl: string | null;
	downloadedBytes: number;
	totalBytes: number | null;
	error: string | null;
};

type TauriInternals = {
	invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
};

const UPDATE_EVENT = "popagent:desktop-update";
export const DESKTOP_ZOOM_EVENT = "popagent:desktop-zoom";

export type DesktopZoomAction = "in" | "out" | "reset";

function tauriInvoke(): TauriInternals["invoke"] | null {
	if (typeof window === "undefined") return null;
	const internals = (window as Window & { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
	return typeof internals?.invoke === "function" ? internals.invoke : null;
}

export function isTauriUpdaterAvailable(): boolean {
	return tauriInvoke() !== null;
}

/** 桌面 App 整页等比缩放（对应浏览器 Cmd/Ctrl + +/-/0，持久化保存） */
export async function desktopZoom(action: DesktopZoomAction): Promise<number | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	try {
		const scale = await invoke<number>("desktop_zoom", { action });
		return typeof scale === "number" && Number.isFinite(scale) ? scale : null;
	} catch {
		return null;
	}
}

/** 桌面 App 内单击打开外部网页/邮箱链接（直接交由系统默认浏览器新标签页打开，避免 WKWebView 吞掉 target="_blank"） */
export async function desktopOpenUrl(url: string): Promise<boolean> {
	const invoke = tauriInvoke();
	if (!invoke) return false;
	try {
		await invoke("desktop_open_url", { url });
		return true;
	} catch {
		return false;
	}
}

export async function fetchDesktopUpdateStatus(): Promise<DesktopUpdateInfo | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	try {
		return await invoke<DesktopUpdateInfo>("desktop_update_status");
	} catch {
		return null;
	}
}

export async function triggerDesktopCheckUpdate(): Promise<DesktopUpdateInfo | null> {
	const invoke = tauriInvoke();
	if (!invoke) return null;
	return invoke<DesktopUpdateInfo>("desktop_check_update");
}

export async function installDesktopUpdateAndRestart(): Promise<void> {
	const invoke = tauriInvoke();
	if (!invoke) throw new Error("当前不在桌面 App 环境中");
	await invoke("desktop_install_and_restart");
}

/** 清理 Markdown 粗体/行内代码/链接标记，用于浮层里的简洁要点列表 */
function stripInlineMarkdown(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * 从 GitHub Release / `latest.json` 的双语或单语更新说明中提取适合浮层展示的精简要点。
 * 若正文同时包含中文与英文分段（如 `**新增功能与核心升级**` 与 `**Highlights & New Features**`），
 * 自动按当前界面语言挑选对应段落。
 */
export function extractUpdateHighlights(
	notes: string | null | undefined,
	language: Language,
	maxItems = 4,
): string[] {
	const raw = (notes ?? "").trim();
	if (raw === "") return [];

	const lines = raw.split(/\r?\n/);
	const zhBullets: string[] = [];
	const enBullets: string[] = [];
	const genericBullets: string[] = [];

	let section: "zh" | "en" | "generic" = "generic";
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed === "") continue;
		if (/^(?:#{1,4}\s*|\*\*)?(?:Highlights|New Features|What's Changed|Changelog|Changes)/i.test(trimmed)) {
			section = "en";
			continue;
		}
		if (/^(?:#{1,4}\s*|\*\*)?(?:新增|更新|变更|核心升级|修复|功能)/.test(trimmed) && !/^[-*•]\s+/.test(trimmed)) {
			section = "zh";
			continue;
		}
		const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
		if (!bulletMatch?.[1]) continue;
		const cleaned = stripInlineMarkdown(bulletMatch[1]);
		if (cleaned === "") continue;
		const clipped = cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
		if (section === "zh") zhBullets.push(clipped);
		else if (section === "en") enBullets.push(clipped);
		else genericBullets.push(clipped);
	}

	const preferred =
		language === "en"
			? enBullets.length > 0
				? enBullets
				: genericBullets.length > 0
					? genericBullets
					: zhBullets
			: zhBullets.length > 0
				? zhBullets
				: genericBullets.length > 0
					? genericBullets
					: enBullets;

	if (preferred.length > 0) return preferred.slice(0, maxItems);

	// 无列表项时退化为前几行纯文本摘要
	return lines
		.map((line) => stripInlineMarkdown(line.replace(/^#{1,6}\s*/, "")))
		.filter((line) => line !== "")
		.slice(0, maxItems)
		.map((line) => (line.length > 96 ? `${line.slice(0, 95)}…` : line));
}

/** 订阅 Rust 后台更新器推送的状态变化（仅桌面壳内激活） */
export function useDesktopUpdate(): DesktopUpdateInfo | null {
	const [info, setInfo] = useState<DesktopUpdateInfo | null>(null);

	useEffect(() => {
		if (!isTauriUpdaterAvailable()) return;
		let alive = true;

		void fetchDesktopUpdateStatus().then((initial) => {
			if (alive && initial) setInfo(initial);
		});

		const onUpdate = (event: Event) => {
			const detail = (event as CustomEvent<DesktopUpdateInfo>).detail;
			if (alive && detail && typeof detail.state === "string") {
				setInfo(detail);
			}
		};
		window.addEventListener(UPDATE_EVENT, onUpdate);
		return () => {
			alive = false;
			window.removeEventListener(UPDATE_EVENT, onUpdate);
		};
	}, []);

	return info;
}
