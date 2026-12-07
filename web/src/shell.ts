/**
 * 「我是不是跑在桌面壳里」—— 只在需要**跟着壳变布局**的地方用。
 *
 * 为什么必须判断：macOS 桌面壳（src-tauri/src/lib.rs）用 `TitleBarStyle::Overlay`，
 * 没有系统标题栏，只有三颗红绿灯浮在窗口左上角。页面需要自己让出那块位置、并标记拖动区；
 * 而在浏览器里这两件事都不该发生。
 *
 * 判定方式：Tauri 壳给 WebView 设置的 `navigator.userAgent` 带 `PopAgentDesktop/tauri`。
 *
 * 三个取值：
 *   - 不存在 → 浏览器（默认形态）
 *   - `desktop-mac` → macOS 壳（红绿灯让位 + 拖动区）
 *   - `desktop` → Windows / Linux 壳（系统原生标题栏，不需要让位）
 */
export function initShell(): void {
	const ua = navigator.userAgent;
	if (!ua.includes("PopAgentDesktop/")) return;
	const mac = /Macintosh|Mac OS X/.test(ua);
	document.documentElement.dataset.shell = mac ? "desktop-mac" : "desktop";
}

/** 供 JS 里需要按壳分支的地方用 */
export function isDesktopShell(): boolean {
	return (document.documentElement.dataset.shell ?? "").startsWith("desktop");
}
