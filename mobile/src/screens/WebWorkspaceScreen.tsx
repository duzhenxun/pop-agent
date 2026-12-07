/**
 * 完整手机 H5 工作台容器（默认主界面）：
 *   - 内嵌桌面端自带的完整手机网页版（120+ 组件：选 Agent/引擎、全部项目与会话、
 *     模型/思考强度/审批模式、可交互画布、后台任务、子代理、文件/预览/终端、Skills/MCP/全部设置）；
 *   - 启动时通过 `POST /api/auth/device-session`（携带已配对的 Bearer 令牌）换取设备级
 *     `pop-agent-dev` HttpOnly Cookie，自动免密直通且桌面端踢下线立即失效；
 *   - 顶部保留一条精简原生条：切换电脑 / 刷新 / 切到极简原生模式 / 一键拉起 Swift 原生锁屏语音通话。
 */
import * as Haptics from "expo-haptics";
import type { ComponentType, Ref } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewProps } from "react-native-webview";
import type { ConnectionState, PopAgentClient } from "../api/client";
import { loadTtsPrefs, saveProcessPrefs, saveTtsPrefs } from "../storage/hosts";
import { LIGHT_THEME, type AppTheme } from "../theme";
import type { ApprovalDecision, PairedHost, Snapshot } from "../types";
import { VoiceCallModal } from "./VoiceCallModal";

const NativeWebView = WebView as unknown as ComponentType<WebViewProps & { ref?: Ref<WebView> }>;

const MOBILE_USER_AGENT =
	Platform.OS === "ios"
		? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1 PopAgentApp/1.0"
		: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 PopAgentApp/1.0";

function buildNativeBridgeJs(target: {
	engine?: string;
	conversationId?: string;
	nonce: string;
}): string {
	return `
(function () {
	try {
		if (document.documentElement) {
			document.documentElement.lang = "zh-CN";
		}
		var styleId = "__pop_native_font_fallback";
		if (!document.getElementById(styleId)) {
			var st = document.createElement("style");
			st.id = styleId;
			st.textContent = 'html, body, button, input, textarea, select { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans", "Hiragino Kaku Gothic ProN", sans-serif; }';
			(document.head || document.documentElement).appendChild(st);
		}
	} catch (e) {}

	// 极简模式切回完整 H5 时：在 H5 main.tsx 执行之前把目标会话与引擎写进地址栏和 sessionStorage，
	// 即使桌面端旧进程 303 重定向回 "/" 也能 100% 精准直达当前会话与引擎（一次性生效，不干扰后续点击）。
	try {
		var bootstrapNonce = ${JSON.stringify(target.nonce)};
		var targetSession = ${JSON.stringify(target.conversationId ?? "")};
		var targetEngine = ${JSON.stringify(target.engine ?? "")};
		var path = String(window.location.pathname || "/");
		var isAppEntry = path === "/" || path === "/index.html" || /^\\/h\\/[^/]+\\/?$/.test(path);
		if (isAppEntry && (targetSession || targetEngine) && sessionStorage.getItem("__pop_bootstrap_nonce") !== bootstrapNonce) {
			sessionStorage.setItem("__pop_bootstrap_nonce", bootstrapNonce);
			if (targetEngine) {
				sessionStorage.setItem("pop-agent-engine", targetEngine);
			}
			var u = new URL(window.location.href);
			var changed = false;
			if (targetSession && u.searchParams.get("session") !== targetSession) {
				u.searchParams.set("session", targetSession);
				changed = true;
			}
			if (targetEngine && u.searchParams.get("engine") !== targetEngine) {
				u.searchParams.set("engine", targetEngine);
				changed = true;
			}
			if (changed) {
				window.history.replaceState(null, "", u.pathname + u.search + u.hash);
			}
		}
	} catch (e) {}

	if (window.__POP_NATIVE_APP__) return;
	function currentEngine() {
		try {
			return String(sessionStorage.getItem("pop-agent-engine") || "");
		} catch (e) {
			return "";
		}
	}
	function currentTtsRaw() {
		try {
			return String(localStorage.getItem("pop-agent.voice.tts") || "");
		} catch (e) {
			return "";
		}
	}
	function readBoolPref(key, fallback) {
		try {
			var v = localStorage.getItem(key);
			if (v === "true" || v === "1") return true;
			if (v === "false" || v === "0") return false;
		} catch (e) {}
		return fallback;
	}
	function currentProcessPrefs() {
		return {
			thinkingOpen: readBoolPref("pop-agent.chat.thinkingOpen", false),
			toolOpen: readBoolPref("pop-agent.chat.toolOpen", false),
			autoCollapse: readBoolPref("pop-agent.chat.processAutoCollapse", true),
			autoFoldRunning: readBoolPref("pop-agent.chat.processAutoFoldRunning", true)
		};
	}
	function reportContext() {
		try {
			if (window.ReactNativeWebView) {
				window.ReactNativeWebView.postMessage(JSON.stringify({
					type: "context_sync",
					url: String(window.location.href || ""),
					engine: currentEngine(),
					ttsRaw: currentTtsRaw(),
					processPrefs: currentProcessPrefs()
				}));
			}
		} catch (e) {}
	}
	var origPush = history.pushState;
	var origReplace = history.replaceState;
	history.pushState = function () {
		var ret = origPush.apply(this, arguments);
		reportContext();
		return ret;
	};
	history.replaceState = function () {
		var ret = origReplace.apply(this, arguments);
		reportContext();
		return ret;
	};
	window.addEventListener("popstate", reportContext);
	window.addEventListener("hashchange", reportContext);
	document.addEventListener("DOMContentLoaded", reportContext);
	window.addEventListener("load", reportContext);
	setTimeout(reportContext, 300);

	window.addEventListener("pop-agent:tts-settings", reportContext);
	window.addEventListener("pop-agent:pref", reportContext);
	window.addEventListener("storage", reportContext);

	window.__POP_SYNC_CONTEXT__ = function (andSwitchNative) {
		try {
			if (window.ReactNativeWebView) {
				window.ReactNativeWebView.postMessage(JSON.stringify({
					type: andSwitchNative ? "context_sync_and_switch_native" : "context_sync",
					url: String(window.location.href || ""),
					engine: currentEngine(),
					ttsRaw: currentTtsRaw(),
					processPrefs: currentProcessPrefs()
				}));
			}
		} catch (e) {}
	};

	window.__POP_NATIVE_APP__ = {
		platform: ${JSON.stringify(Platform.OS)},
		openVoiceCall: function () {
			reportContext();
			if (window.ReactNativeWebView) {
				window.ReactNativeWebView.postMessage(JSON.stringify({ type: "open_voice_call" }));
			}
		},
		openHosts: function () {
			if (window.ReactNativeWebView) {
				window.ReactNativeWebView.postMessage(JSON.stringify({ type: "open_hosts" }));
			}
		},
		switchToNativeMode: function () {
			if (window.ReactNativeWebView) {
				window.ReactNativeWebView.postMessage(JSON.stringify({ type: "switch_native" }));
			}
		}
	};
})();
true;
`;
}

function parseH5UrlContext(rawUrl: string): { engine?: string; conversationId?: string } {
	try {
		const parsed = new URL(rawUrl);
		const engine = parsed.searchParams.get("engine")?.trim() || undefined;
		const conversationId =
			parsed.searchParams.get("s")?.trim() ||
			parsed.searchParams.get("session")?.trim() ||
			parsed.searchParams.get("conversation")?.trim() ||
			undefined;
		return {
			...(engine ? { engine } : {}),
			...(conversationId ? { conversationId } : {}),
		};
	} catch {
		return {};
	}
}

export function WebWorkspaceScreen({
	host,
	client,
	connection,
	connectionDetail,
	snapshot,
	theme = LIGHT_THEME,
	onOpenHosts,
	onSwitchToNative,
}: {
	host: PairedHost;
	client: PopAgentClient;
	connection: ConnectionState;
	connectionDetail: string;
	snapshot: Snapshot | null;
	theme?: AppTheme;
	onOpenHosts: () => void;
	onSwitchToNative: () => void;
}) {
	const [reloadKey, setReloadKey] = useState(0);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [needsDesktopRestart, setNeedsDesktopRestart] = useState(false);
	const [voiceOpen, setVoiceOpen] = useState(false);
	const webViewRef = useRef<WebView | null>(null);
	const lastSyncedEngineRef = useRef<string | undefined>(snapshot?.engine || undefined);
	const lastSyncedConvRef = useRef<string | undefined>(snapshot?.active.conversationId ?? undefined);
	const [bootstrapTarget, setBootstrapTarget] = useState<{ engine?: string; conversationId?: string; nonce: string }>(() => ({
		...(snapshot?.engine ? { engine: snapshot.engine } : {}),
		...(snapshot?.active.conversationId ? { conversationId: snapshot.active.conversationId } : {}),
		nonce: `boot_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
	}));
	const latestSnapshotRef = useRef(snapshot);
	latestSnapshotRef.current = snapshot;

	// 切换或重新配对主机时自动清理旧报错并重新加载
	useEffect(() => {
		setLoadError(null);
		setNeedsDesktopRestart(false);
		setLoading(true);
		const snap = latestSnapshotRef.current;
		lastSyncedEngineRef.current = snap?.engine || undefined;
		lastSyncedConvRef.current = snap?.active.conversationId ?? undefined;
		setBootstrapTarget({
			...(snap?.engine ? { engine: snap.engine } : {}),
			...(snap?.active.conversationId ? { conversationId: snap.active.conversationId } : {}),
			nonce: `host_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
		});
	}, [host.id, host.token, host.baseUrl]);

	const syncContextFromUrl = useCallback(
		async (rawUrl: string, reportedEngine?: string) => {
			if (!rawUrl || rawUrl.includes("/api/auth/device-session")) return;
			const ctx = parseH5UrlContext(rawUrl);
			const nextEngine = ctx.engine || reportedEngine?.trim() || undefined;
			if (nextEngine && nextEngine !== lastSyncedEngineRef.current) {
				lastSyncedEngineRef.current = nextEngine;
				await client.setEngine(nextEngine);
			}
			if (ctx.conversationId && ctx.conversationId !== lastSyncedConvRef.current) {
				lastSyncedConvRef.current = ctx.conversationId;
				await client.switchConversation(ctx.conversationId);
			}
		},
		[client],
	);

	const nativeBridgeJs = useMemo(
		() => buildNativeBridgeJs(bootstrapTarget),
		[bootstrapTarget],
	);

	const bootstrapUrl = useMemo(() => {
		const base = `${host.baseUrl.replace(/\/+$/, "")}/api/auth/device-session`;
		const params = new URLSearchParams();
		if (bootstrapTarget.conversationId) params.set("session", bootstrapTarget.conversationId);
		if (bootstrapTarget.engine) params.set("engine", bootstrapTarget.engine);
		const qs = params.toString();
		return qs ? `${base}?${qs}` : base;
	}, [host.baseUrl, bootstrapTarget.conversationId, bootstrapTarget.engine]);

	const webSource = useMemo(() => {
		if (Platform.OS === "android") {
			// Android `WebView.postUrl(url, bytes)` 既忽略 headers 又不发 Content-Type，老服务端 body-parser 会跳过解析。
			// 改为同源 HTML 自动提交标准 form-urlencoded 表单，Chromium 网络栈会携带正确 Content-Type 与同源上下文。
			const escapeAttr = (value: string) =>
				value
					.replace(/&/g, "&amp;")
					.replace(/"/g, "&quot;")
					.replace(/</g, "&lt;")
					.replace(/>/g, "&gt;");
			const html =
				`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
				`<body style="margin:0;background:#ffffff">` +
				`<form id="f" method="POST" action="${escapeAttr(bootstrapUrl)}" enctype="application/x-www-form-urlencoded">` +
				`<input type="hidden" name="token" value="${escapeAttr(host.token)}">` +
				`<input type="hidden" name="redirect" value="1">` +
				`</form>` +
				`<script>document.getElementById("f").submit();</script>` +
				`</body></html>`;
			return {
				html,
				baseUrl: host.baseUrl.replace(/\/+$/, "") + "/",
			};
		}
		const body = `token=${encodeURIComponent(host.token)}&redirect=1`;
		return {
			uri: bootstrapUrl,
			method: "POST" as const,
			headers: {
				Authorization: `Bearer ${host.token}`,
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			},
			body,
		};
	}, [bootstrapUrl, host.baseUrl, host.token]);

	const handleReload = useCallback(() => {
		const snap = latestSnapshotRef.current;
		setBootstrapTarget({
			...(snap?.engine ? { engine: snap.engine } : {}),
			...(snap?.active.conversationId ? { conversationId: snap.active.conversationId } : {}),
			nonce: `reload_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
		});
		setLoadError(null);
		setNeedsDesktopRestart(false);
		setLoading(true);
		setReloadKey((k) => k + 1);
	}, []);

	/** 从完整模式切去极简模式前，先主动抓一次 WebView 当前 URL，把会话与引擎同步到原生 client */
	const handleSwitchToNative = useCallback(() => {
		if (webViewRef.current && !loadError && !needsDesktopRestart) {
			try {
				webViewRef.current.injectJavaScript(
					"window.__POP_SYNC_CONTEXT__ ? window.__POP_SYNC_CONTEXT__(true) : (window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'context_sync_and_switch_native', url: String(window.location.href || '') }))); true;",
				);
				return;
			} catch {
				// 注入失败直接切
			}
		}
		onSwitchToNative();
	}, [loadError, needsDesktopRestart, onSwitchToNative]);

	/** 语音挂断后保持停留在完整模式；若通话中切过会话或引擎，自动把 WebView 也切到同一会话 */
	const handleCloseVoice = useCallback(() => {
		setVoiceOpen(false);
		const snap = latestSnapshotRef.current;
		const nextConv = snap?.active.conversationId ?? undefined;
		const nextEngine = snap?.engine || undefined;
		const convChanged = Boolean(nextConv && nextConv !== lastSyncedConvRef.current);
		const engineChanged = Boolean(nextEngine && nextEngine !== lastSyncedEngineRef.current);
		if ((convChanged || engineChanged) && webViewRef.current) {
			lastSyncedConvRef.current = nextConv;
			lastSyncedEngineRef.current = nextEngine;
			const params = new URLSearchParams();
			if (nextConv) params.set("session", nextConv);
			if (nextEngine) params.set("engine", nextEngine);
			const targetPath = params.toString() ? `/?${params.toString()}` : "/";
			webViewRef.current.injectJavaScript(`window.location.replace(${JSON.stringify(targetPath)}); true;`);
		}
	}, []);

	const handleApprove = useCallback(
		async (requestId: string, decision: ApprovalDecision) => {
			void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
			await client.approve(requestId, decision);
		},
		[client],
	);

	const syncWebTtsSettings = useCallback(async (ttsRaw?: string) => {
		if (!ttsRaw) return;
		try {
			const parsed = JSON.parse(ttsRaw) as {
				provider?: string;
				edgeVoice?: string;
				kokoroVoice?: string;
				qwen3Voice?: string;
				deepseekVoice?: string;
				qwenVoice?: string;
				rate?: number;
			};
			if (!parsed.provider || parsed.provider === "browser") return;
			const cur = await loadTtsPrefs();
			const voicesByProvider: Record<string, string> = { ...(cur.voicesByProvider ?? {}) };
			if (parsed.edgeVoice) voicesByProvider.edge = parsed.edgeVoice;
			if (parsed.kokoroVoice) voicesByProvider.kokoro = parsed.kokoroVoice;
			if (parsed.qwen3Voice) voicesByProvider.qwen3 = parsed.qwen3Voice;
			if (parsed.deepseekVoice) voicesByProvider.deepseek = parsed.deepseekVoice;
			if (parsed.qwenVoice) voicesByProvider.qwen = parsed.qwenVoice;
			const nextVoice = voicesByProvider[parsed.provider];
			const nextRate =
				typeof parsed.rate === "number" && Number.isFinite(parsed.rate)
					? Math.round(Math.max(0.5, Math.min(2, parsed.rate)) * 100) / 100
					: cur.rate;
			if (cur.provider === parsed.provider && cur.voice === nextVoice && cur.rate === nextRate) return;
			await saveTtsPrefs({
				provider: parsed.provider,
				...(nextVoice ? { voice: nextVoice } : {}),
				rate: nextRate,
				voicesByProvider,
			});
		} catch {
			// ignore malformed storage
		}
	}, []);

	const handleMessage = useCallback(
		(event: WebViewMessageEvent) => {
			try {
				const msg = JSON.parse(event.nativeEvent.data) as {
					type?: string;
					url?: string;
					engine?: string;
					ttsRaw?: string;
					processPrefs?: {
						thinkingOpen?: boolean;
						toolOpen?: boolean;
						autoCollapse?: boolean;
						autoFoldRunning?: boolean;
					};
				};
				if (typeof msg.ttsRaw === "string" && msg.ttsRaw) {
					void syncWebTtsSettings(msg.ttsRaw);
				}
				if (msg.processPrefs && typeof msg.processPrefs === "object") {
					void saveProcessPrefs({
						thinkingOpen: msg.processPrefs.thinkingOpen === true,
						toolOpen: msg.processPrefs.toolOpen === true,
						autoCollapse: msg.processPrefs.autoCollapse !== false,
						autoFoldRunning: msg.processPrefs.autoFoldRunning !== false,
					});
				}
				if (msg.type === "context_sync" && typeof msg.url === "string") {
					void syncContextFromUrl(msg.url, typeof msg.engine === "string" ? msg.engine : undefined);
					return;
				}
				if (msg.type === "context_sync_and_switch_native") {
					void Promise.resolve(
						typeof msg.url === "string"
							? syncContextFromUrl(msg.url, typeof msg.engine === "string" ? msg.engine : undefined)
							: undefined,
					).finally(() => {
						onSwitchToNative();
					});
					return;
				}
				if (msg.type === "open_voice_call") setVoiceOpen(true);
				else if (msg.type === "open_hosts") onOpenHosts();
				else if (msg.type === "switch_native") handleSwitchToNative();
			} catch {
				// ignore
			}
		},
		[handleSwitchToNative, onOpenHosts, onSwitchToNative, syncContextFromUrl, syncWebTtsSettings],
	);

	const dotColor =
		connection === "connected" ? "#22c55e" : connection === "offline" || connection === "revoked" ? "#ef4444" : "#f59e0b";

	return (
		<View style={[styles.root, { backgroundColor: theme.bg }]}>
			{/* 精简原生顶条：切电脑 / 刷新 / 极简原生模式 / Swift 原生锁屏语音 */}
			<View style={[styles.nativeBar, { backgroundColor: theme.bg, borderBottomColor: theme.border }]}>
				<Pressable
					style={[styles.hostPill, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
					onPress={onOpenHosts}
				>
					<View style={[styles.dot, { backgroundColor: dotColor }]} />
					<Text style={[styles.hostText, { color: theme.text }]} numberOfLines={1}>
						{host.name}
					</Text>
					<Text style={[styles.caret, { color: theme.textFaint }]}>▾</Text>
				</Pressable>

				<View style={styles.rightActions}>
					<Pressable
						style={[styles.ghostBtn, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
						onPress={handleReload}
					>
						<Text style={[styles.ghostBtnText, { color: theme.textDim }]}>刷新</Text>
					</Pressable>
					<Pressable
						style={[styles.ghostBtn, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
						onPress={handleSwitchToNative}
					>
						<Text style={[styles.ghostBtnText, { color: theme.textDim }]}>极简</Text>
					</Pressable>
					<Pressable style={[styles.voiceBtn, { backgroundColor: theme.accent }]} onPress={() => setVoiceOpen(true)}>
						<Text style={[styles.voiceBtnText, { color: theme.onAccent }]}>语音</Text>
					</Pressable>
				</View>
			</View>

			{/* 完整手机网页版主体 */}
			<View style={[styles.webWrap, { backgroundColor: theme.bg }]}>
				{needsDesktopRestart ? (
					<View style={[styles.noticeCardWrap, { backgroundColor: theme.bg }]}>
						<View style={[styles.noticeCard, { backgroundColor: theme.bgElev, borderColor: theme.border }]}>
							<Text style={[styles.noticeTitle, { color: theme.text }]}>电脑端需重启一次以启用完整 H5 免密直连</Text>
							<Text style={[styles.noticeBody, { color: theme.textDim }]}>
								检测到你电脑上正在运行的 pop-agent 还是重启前的旧进程，尚未加载最新的设备免密接口（/api/auth/device-session）。
							</Text>
							<Text style={[styles.noticeBody, { color: theme.textDim }]}>
								重启一次电脑端 pop-agent 后点下方「重新连接」，即可免输密码/验证码直接打开完整的手机网页版（含选 Agent、项目、会话、画布、文件、终端与全部设置）。
							</Text>
							<View style={styles.noticeBtns}>
								<Pressable style={[styles.primaryBtn, { backgroundColor: theme.accent }]} onPress={handleReload}>
									<Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>我已重启 · 重新连接</Text>
								</Pressable>
								<Pressable
									style={[styles.secondaryBtn, { backgroundColor: theme.bg, borderWidth: 1, borderColor: theme.border }]}
									onPress={onSwitchToNative}
								>
									<Text style={[styles.secondaryBtnText, { color: theme.text }]}>先切到极简原生模式</Text>
								</Pressable>
							</View>
						</View>
					</View>
				) : loadError ? (
					<View style={[styles.noticeCardWrap, { backgroundColor: theme.bg }]}>
						<View style={[styles.noticeCard, { backgroundColor: theme.bgElev, borderColor: theme.border }]}>
							<Text style={[styles.noticeTitle, { color: theme.text }]}>无法加载完整工作台</Text>
							<Text style={[styles.noticeBody, { color: theme.textDim }]}>{loadError}</Text>
							{connectionDetail ? (
								<Text style={[styles.noticeSub, { color: theme.textFaint }]}>{connectionDetail}</Text>
							) : null}
							<View style={styles.noticeBtns}>
								<Pressable style={[styles.primaryBtn, { backgroundColor: theme.accent }]} onPress={handleReload}>
									<Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>重试</Text>
								</Pressable>
								<Pressable
									style={[styles.secondaryBtn, { backgroundColor: theme.bg, borderWidth: 1, borderColor: theme.border }]}
									onPress={onSwitchToNative}
								>
									<Text style={[styles.secondaryBtnText, { color: theme.text }]}>切到极简原生模式</Text>
								</Pressable>
							</View>
						</View>
					</View>
				) : (
					<NativeWebView
						ref={(node: unknown) => {
							webViewRef.current = node as WebView | null;
						}}
						key={`${host.id}-${reloadKey}`}
						source={webSource}
						style={[styles.webView, { backgroundColor: theme.bg }]}
						userAgent={MOBILE_USER_AGENT}
						injectedJavaScriptBeforeContentLoaded={nativeBridgeJs}
						onMessage={handleMessage}
						sharedCookiesEnabled={true}
						thirdPartyCookiesEnabled={true}
						javaScriptEnabled={true}
						domStorageEnabled={true}
						allowsInlineMediaPlayback={true}
						mediaPlaybackRequiresUserAction={false}
						allowsBackForwardNavigationGestures={true}
						pullToRefreshEnabled={true}
						originWhitelist={["https://*", "http://*"]}
						onNavigationStateChange={(navState) => {
							if (navState.url) void syncContextFromUrl(navState.url);
						}}
						onContentProcessDidTerminate={handleReload}
						onLoadStart={() => setLoading(true)}
						onLoadEnd={() => setLoading(false)}
						onHttpError={(event) => {
							const { statusCode, url } = event.nativeEvent;
							if (url.includes("/api/auth/device-session")) {
								if (statusCode === 404) {
									setNeedsDesktopRestart(true);
									setLoading(false);
									return;
								}
								if (statusCode === 401 || statusCode === 403) {
									setLoadError("设备登录已失效或已被电脑端移除，请点击左上角重新扫码配对。");
									setLoading(false);
									return;
								}
								if (statusCode === 429) {
									setLoadError(
										"触发了电脑端登录防爆破锁定（失败次数过多）。请在电脑端「设置 → 远程」重新保存一次访问密码以立刻解锁，或稍后再试。",
									);
									setLoading(false);
									return;
								}
								if (statusCode === 503) {
									setLoadError("目标电脑当前离线或未连接到中继服务，请检查电脑端 pop-agent 是否运行中。");
									setLoading(false);
								}
							}
						}}
						onError={(event) => {
							setLoading(false);
							setLoadError(event.nativeEvent.description || "网络连接异常，请检查网络后重试");
						}}
					/>
				)}

				{loading && !loadError && !needsDesktopRestart ? (
					<View
						style={[
							styles.loadingOverlay,
							{
								backgroundColor:
									theme.mode === "light" ? "rgba(255, 255, 255, 0.96)" : "rgba(15, 23, 42, 0.92)",
								borderColor: theme.border,
							},
						]}
						pointerEvents="none"
					>
						<ActivityIndicator size="small" color={theme.accent} />
						<Text style={[styles.loadingText, { color: theme.textDim }]}>正在安全连接 {host.name}…</Text>
					</View>
				) : null}
			</View>

			{/* 原生 Swift / Kotlin 锁屏语音通话（从完整 H5 随时一键拉起，挂断后停留在完整模式） */}
			<VoiceCallModal
				visible={voiceOpen}
				client={client}
				snapshot={snapshot}
				theme={theme}
				onApprove={(requestId, decision) => void handleApprove(requestId, decision)}
				onClose={handleCloseVoice}
			/>
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: "#0b1120" },
	nativeBar: {
		height: 44,
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 10,
		backgroundColor: "#0b1120",
		borderBottomWidth: 1,
		borderBottomColor: "#1e293b",
		gap: 8,
	},
	hostPill: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#1f2937",
		borderRadius: 999,
		paddingHorizontal: 10,
		paddingVertical: 5,
		maxWidth: "46%",
	},
	dot: { width: 7, height: 7, borderRadius: 4 },
	hostText: { color: "#e2e8f0", fontSize: 13, fontWeight: "600", flexShrink: 1 },
	caret: { color: "#94a3b8", fontSize: 11 },
	rightActions: { flexDirection: "row", alignItems: "center", gap: 6 },
	ghostBtn: {
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#334155",
		borderRadius: 999,
		paddingHorizontal: 10,
		paddingVertical: 5,
	},
	ghostBtnText: { color: "#cbd5e1", fontSize: 12, fontWeight: "600" },
	voiceBtn: {
		backgroundColor: "#2563eb",
		borderRadius: 999,
		paddingHorizontal: 12,
		paddingVertical: 5,
	},
	voiceBtnText: { color: "#ffffff", fontSize: 12, fontWeight: "700" },
	webWrap: { flex: 1 },
	webView: { flex: 1 },
	loadingOverlay: {
		position: "absolute",
		top: 12,
		alignSelf: "center",
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		borderWidth: 1,
		paddingHorizontal: 14,
		paddingVertical: 8,
		borderRadius: 999,
		shadowColor: "#000000",
		shadowOpacity: 0.08,
		shadowRadius: 8,
		shadowOffset: { width: 0, height: 2 },
		elevation: 3,
	},
	loadingText: { fontSize: 12, fontWeight: "500" },
	noticeCardWrap: { flex: 1, justifyContent: "center", padding: 20 },
	noticeCard: {
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#1f2937",
		borderRadius: 16,
		padding: 18,
		gap: 10,
	},
	noticeTitle: { color: "#f8fafc", fontSize: 16, fontWeight: "700" },
	noticeBody: { color: "#cbd5e1", fontSize: 13, lineHeight: 20 },
	noticeSub: { color: "#94a3b8", fontSize: 12 },
	noticeBtns: { gap: 10, marginTop: 6 },
	primaryBtn: { backgroundColor: "#2563eb", borderRadius: 12, paddingVertical: 12, alignItems: "center" },
	primaryBtnText: { color: "#ffffff", fontSize: 14, fontWeight: "700" },
	secondaryBtn: {
		backgroundColor: "#1e293b",
		borderRadius: 12,
		paddingVertical: 11,
		alignItems: "center",
	},
	secondaryBtnText: { color: "#e2e8f0", fontSize: 14, fontWeight: "600" },
});
