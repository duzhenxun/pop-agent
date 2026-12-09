/**
 * 终端配色与右键菜单（从 TerminalPanel 拆出以保持单文件精简）。
 *
 * 注意：`@xterm/xterm` v6 的 `css.toColor` 只支持 `#hex` 和逗号分隔的 `rgba(r, g, b, a)`，
 * 写成 CSS4 空格语法 `rgb(r g b / a%)` 会抛出异常并回退到默认半透明白（白底上会完全看不见选区）。
 */
import type { ITheme } from "@xterm/xterm";
import { ProjectMenuPopover, type MenuPoint } from "./ProjectMenuPopover.tsx";
import { useT } from "../use-language.ts";

/** 浅色主题用的 ANSI 配色：按浅底取深一档，白底 / 暖纸 / 雾青上都看得清 */
const LIGHT_ANSI: ITheme = {
	black: "#24292f",
	red: "#cf222e",
	green: "#116329",
	yellow: "#7d4e00",
	blue: "#0969da",
	magenta: "#8250df",
	cyan: "#1b7c83",
	white: "#6e7781",
	brightBlack: "#57606a",
	brightRed: "#a40e26",
	brightGreen: "#1a7f37",
	brightYellow: "#633c01",
	brightBlue: "#218bff",
	brightMagenta: "#a475f9",
	brightCyan: "#3192aa",
	brightWhite: "#8c959f",
};

/** 深色主题用的 ANSI 配色：按深底取亮一档 */
const DARK_ANSI: ITheme = {
	black: "#484f58",
	red: "#ff7b72",
	green: "#3fb950",
	yellow: "#d29922",
	blue: "#58a6ff",
	magenta: "#bc8cff",
	cyan: "#39c5cf",
	white: "#b1bac4",
	brightBlack: "#6e7681",
	brightRed: "#ffa198",
	brightGreen: "#56d364",
	brightYellow: "#e3b341",
	brightBlue: "#79c0ff",
	brightMagenta: "#d2a8ff",
	brightCyan: "#56d4dd",
	brightWhite: "#f0f6fc",
};

/** 把 `#rgb` / `#rrggbb` 转成 xterm 认得的 `rgba(r, g, b, a)`（不认得的颜色返回 null） */
function hexToRgba(hex: string, alpha: number): string | null {
	const raw = hex.trim().replace(/^#/, "");
	const full = raw.length === 3 ? [...raw].map((ch) => ch + ch).join("") : raw;
	if (!/^[\da-f]{6}$/i.test(full)) return null;
	const n = Number.parseInt(full, 16);
	return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** 只接受 xterm 能解析的十六进制色，否则用兜底色（避免主题变量写成别的格式时整套配色失效） */
function hexOr(value: string, fallback: string): string {
	return /^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value.trim()) ? value.trim() : fallback;
}

/**
 * 按当前主题生成终端配色：底色 / 文字 / 光标 / 选区都取主题变量（`--bg` / `--text` / `--accent`），
 * ANSI 16 色按主题亮暗挑一套。切主题时重新调用一次，把结果赋给 `term.options.theme` 即可。
 */
export function buildTerminalTheme(): ITheme {
	const root = document.documentElement;
	const css = getComputedStyle(root);
	const dark = root.dataset.themeMode === "dark";
	const bg = hexOr(css.getPropertyValue("--bg"), dark ? "#1a1b26" : "#ffffff");
	const fg = hexOr(css.getPropertyValue("--text"), dark ? "#c0caf5" : "#111827");
	const accent = css.getPropertyValue("--accent");
	const fallbackSel = dark ? "rgba(122, 162, 247, 0.40)" : "rgba(31, 111, 235, 0.25)";
	return {
		...(dark ? DARK_ANSI : LIGHT_ANSI),
		background: bg,
		foreground: fg,
		cursor: fg,
		cursorAccent: bg,
		selectionBackground: hexToRgba(accent, dark ? 0.4 : 0.25) ?? fallbackSel,
		selectionInactiveBackground: hexToRgba(accent, dark ? 0.25 : 0.15) ?? fallbackSel,
		selectionForeground: fg,
	};
}

/** 终端右键菜单：复制 / 粘贴 / 全选 / 清屏 */
export function TerminalContextMenu({
	point,
	hasSelection,
	onCopy,
	onPaste,
	onSelectAll,
	onClear,
	onClose,
}: {
	point: MenuPoint;
	hasSelection: boolean;
	onCopy: () => void;
	onPaste: () => void;
	onSelectAll: () => void;
	onClear: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const act = (fn: () => void) => () => {
		onClose();
		fn();
	};

	return (
		<ProjectMenuPopover point={point} className="pi-menu" closeOnLeave onClose={onClose}>
			<button
				type="button"
				className="proj-menu-item"
				disabled={!hasSelection}
				title={
					hasSelection
						? t("复制选中的终端文本（⌘C / Ctrl+Shift+C）", "Copy selected terminal text (⌘C / Ctrl+Shift+C)")
						: t("先划选文字再复制", "Select text first to copy")
				}
				onClick={act(onCopy)}
			>
				📋 {t("复制", "Copy")}
			</button>
			<button
				type="button"
				className="proj-menu-item"
				title={t("粘贴剪贴板内容到终端（⌘V / Ctrl+Shift+V）", "Paste clipboard text into terminal")}
				onClick={act(onPaste)}
			>
				📥 {t("粘贴", "Paste")}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onSelectAll)}>
				☑ {t("全选", "Select all")}
			</button>
			<button type="button" className="proj-menu-item" onClick={act(onClear)}>
				🧹 {t("清屏", "Clear")}
			</button>
		</ProjectMenuPopover>
	);
}
