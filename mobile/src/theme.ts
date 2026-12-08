/**
 * 与桌面 Web 版 `web/src/styles/base.css`（清亮白）与 `theme.css`（东京夜）对齐的移动端主题色板。
 */
export type ThemeMode = "light" | "dark";

export type AppTheme = {
	mode: ThemeMode;
	statusBar: "dark" | "light";
	bg: string;
	bgElev: string;
	bgElev2: string;
	border: string;
	borderStrong: string;
	text: string;
	textDim: string;
	textFaint: string;
	textWhisper: string;
	accent: string;
	accentSoft: string;
	accentBorder: string;
	onAccent: string;
	userBubbleBg: string;
	userBubbleBorder: string;
	userBubbleText: string;
	codeBg: string;
	codeBorder: string;
	codeText: string;
	inlineCodeBg: string;
	inlineCodeText: string;
	linkText: string;
	quoteBg: string;
	green: string;
	amber: string;
	amberBg: string;
	amberBorder: string;
	red: string;
	redBg: string;
	redText: string;
};

export const LIGHT_THEME: AppTheme = {
	mode: "light",
	statusBar: "dark",
	bg: "#ffffff",
	bgElev: "#f7f8fa",
	bgElev2: "#eef1f5",
	border: "#e2e6ec",
	borderStrong: "#cfd6df",
	text: "#1b2530",
	textDim: "#4a5a6a",
	textFaint: "#7b8794",
	textWhisper: "#8c98a6",
	accent: "#1f6feb",
	accentSoft: "#eaf2fe",
	accentBorder: "#b6d2fa",
	onAccent: "#ffffff",
	userBubbleBg: "#edf4ff",
	userBubbleBorder: "#cfe0fc",
	userBubbleText: "#1b2530",
	codeBg: "#f5f7fa",
	codeBorder: "#e2e6ec",
	codeText: "#1b2530",
	inlineCodeBg: "rgba(15, 23, 42, 0.045)",
	inlineCodeText: "#344054",
	linkText: "#23507a",
	quoteBg: "#f7f9fc",
	green: "#1a7f37",
	amber: "#b06a00",
	amberBg: "#fff8eb",
	amberBorder: "#f0c97a",
	red: "#c62828",
	redBg: "#fef2f2",
	redText: "#991b1b",
};

export const DARK_THEME: AppTheme = {
	mode: "dark",
	statusBar: "light",
	bg: "#1a1b26",
	bgElev: "#1f2335",
	bgElev2: "#292e42",
	border: "#2f334d",
	borderStrong: "#3b4261",
	text: "#c0caf5",
	textDim: "#a9b1d6",
	textFaint: "#7f8ab3",
	textWhisper: "#6c769d",
	accent: "#7aa2f7",
	accentSoft: "#1f2b4d",
	accentBorder: "#3d59a1",
	onAccent: "#16161e",
	userBubbleBg: "#24335c",
	userBubbleBorder: "#3b4f85",
	userBubbleText: "#e6edff",
	codeBg: "#16161e",
	codeBorder: "#2f334d",
	codeText: "#c0caf5",
	inlineCodeBg: "rgba(192, 202, 245, 0.065)",
	inlineCodeText: "#c8d2f0",
	linkText: "#6b96eb",
	quoteBg: "#1f2335",
	green: "#9ece6a",
	amber: "#e0af68",
	amberBg: "#282218",
	amberBorder: "#6b5026",
	red: "#f7768e",
	redBg: "#331c24",
	redText: "#fecdd3",
};

export function getTheme(mode: ThemeMode): AppTheme {
	return mode === "dark" ? DARK_THEME : LIGHT_THEME;
}
