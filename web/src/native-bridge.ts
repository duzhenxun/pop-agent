/**
 * 原生伴侣 App（iOS / Android `react-native-webview`）注入的桥接能力检测。
 *
 * 桌面浏览器 / 普通手机 Safari 下 `window.__POP_NATIVE_APP__` 不存在，
 * 所有函数均安全返回 `null` / `false`，不影响原有 Web 语音体验。
 */
export type PopNativeAppBridge = {
	platform?: string;
	openVoiceCall?: () => void;
	openHosts?: () => void;
	switchToNativeMode?: () => void;
};

export function getNativeAppBridge(): PopNativeAppBridge | null {
	if (typeof window === "undefined") return null;
	const bridge = (window as unknown as { __POP_NATIVE_APP__?: PopNativeAppBridge }).__POP_NATIVE_APP__;
	return bridge && typeof bridge === "object" ? bridge : null;
}

export function isInNativeApp(): boolean {
	return getNativeAppBridge() !== null;
}

/** 若运行在原生伴侣 App 内，拉起原生 Swift / Kotlin 锁屏语音通话并返回 true */
export function openNativeVoiceCall(): boolean {
	const bridge = getNativeAppBridge();
	if (typeof bridge?.openVoiceCall === "function") {
		bridge.openVoiceCall();
		return true;
	}
	return false;
}
