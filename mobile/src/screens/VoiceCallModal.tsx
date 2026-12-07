/**
 * 豆包式锁屏语音通话全屏界面（双模式自适应）：
 *   - 顶部紧凑状态条 + 单行 Agent/项目/会话胶囊；
 *   - 中部柔光自适应脉冲光球 + 精致可滚动 Markdown 对话阅读区（不再粗糙截断 4 行）；
 *   - 底部精简开关排（连续对话 / 外放·听筒 / 灵敏度）+ 主控按钮与挂断。
 */
import type { AudioRecorder } from "expo-audio";
import * as Haptics from "expo-haptics";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, PermissionsAndroid, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { PopVoiceCall } from "../../modules/pop-voice-call";
import type { PopAgentClient, TtsProviderInfo, TtsVoiceOption } from "../api/client";
import { MarkdownText } from "../components/MarkdownText";
import {
	type AndroidAsrMode,
	DEFAULT_TTS_PREFS,
	loadAndroidAsrMode,
	loadTtsPrefs,
	saveAndroidAsrMode,
	saveTtsPrefs,
	type TtsPrefs,
} from "../storage/hosts";
import { DARK_THEME, LIGHT_THEME, type AppTheme } from "../theme";
import type { ApprovalDecision, Snapshot } from "../types";
import {
	createVoiceRecorder,
	disableLockScreenAudioMode,
	enableLockScreenAudioMode,
	readRecordedBytes,
	SequentialAudioPlayer,
} from "../voice/audio-session";
import { SessionsModal } from "./SessionsModal";

type VoicePhase = "idle" | "listening" | "transcribing" | "thinking" | "speaking";
type SensitivityLevel = "low" | "medium" | "high";

const SENSITIVITY_PRESETS: Record<
	SensitivityLevel,
	{ label: string; speechDb: number; bargeInDb: number }
> = {
	low: { label: "防误触", speechDb: -18, bargeInDb: -16 },
	medium: { label: "标准", speechDb: -24, bargeInDb: -21 },
	high: { label: "灵敏", speechDb: -30, bargeInDb: -26 },
};

const TTS_RATE_OPTIONS = [0.85, 1.0, 1.15, 1.3, 1.5] as const;

const PROVIDER_SHORT_LABEL: Record<string, string> = {
	edge: "Edge",
	kokoro: "Kokoro",
	qwen3: "Qwen3",
	deepseek: "DeepSeek",
	qwen: "千问",
};

function shortProviderLabel(id: string): string {
	return PROVIDER_SHORT_LABEL[id] || id;
}

function lastAssistantReplyText(snapshot: Snapshot | null): { id: string; text: string } | null {
	const messages = snapshot?.active.messages ?? [];
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const text = msg.blocks
			.filter((b): b is { kind: "text"; text: string } => b.kind === "text")
			.map((b) => b.text.trim())
			.filter(Boolean)
			.join("\n");
		if (text) return { id: msg.id, text };
	}
	return null;
}

export function VoiceCallModal({
	visible,
	client,
	snapshot,
	theme = LIGHT_THEME,
	onApprove,
	onClose,
}: {
	visible: boolean;
	client: PopAgentClient;
	snapshot: Snapshot | null;
	theme?: AppTheme;
	onApprove: (requestId: string, decision: ApprovalDecision) => void;
	onClose: () => void;
}) {
	const nativeMode = PopVoiceCall.isAvailable;
	const [nativeAutonomous, setNativeAutonomous] = useState(false);
	const [phase, setPhase] = useState<VoicePhase>("idle");
	const [audioReady, setAudioReady] = useState(false);
	const [autoLoop, setAutoLoop] = useState(true);
	const [speakerEnabled, setSpeakerEnabled] = useState(true);
	const [sensitivity, setSensitivity] = useState<SensitivityLevel>("medium");
	const [levelDb, setLevelDb] = useState(-60);
	const [transcript, setTranscript] = useState("");
	const [liveSpokenLine, setLiveSpokenLine] = useState("");
	const [spokenSubtitle, setSpokenSubtitle] = useState("");
	const [error, setError] = useState("");
	const [asrMode, setAsrMode] = useState<AndroidAsrMode>("auto");
	const [activeAsr, setActiveAsr] = useState<"system" | "server">("system");
	const [asrNotice, setAsrNotice] = useState("");
	const [sessionsOpen, setSessionsOpen] = useState(false);
	const [creatingSession, setCreatingSession] = useState(false);
	// 默认保持和刚开始聆听时一样干净（只留居中光球与状态），点底部「文案」才展开完整 Markdown 卡片
	const [showDialogueCard, setShowDialogueCard] = useState(false);
	const [ttsPrefs, setTtsPrefs] = useState<TtsPrefs>(DEFAULT_TTS_PREFS);
	const [ttsPickerOpen, setTtsPickerOpen] = useState(false);
	const [ttsProviders, setTtsProviders] = useState<TtsProviderInfo[]>([]);
	const [ttsVoices, setTtsVoices] = useState<TtsVoiceOption[]>([]);
	const [ttsLoadingVoices, setTtsLoadingVoices] = useState(false);
	const [ttsPreviewing, setTtsPreviewing] = useState(false);
	const ttsPrefsRef = useRef<TtsPrefs>(DEFAULT_TTS_PREFS);
	ttsPrefsRef.current = ttsPrefs;

	const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
	const recorderRef = useRef<AudioRecorder | null>(null);
	const fallbackPlayerRef = useRef(new SequentialAudioPlayer());
	const ttsAbortRef = useRef<AbortController | null>(null);
	const spokenMsgIdRef = useRef<string | null>(null);
	const spokenApprovalIdRef = useRef<string | null>(null);
	const waitingTurnRef = useRef(false);
	const autoLoopRef = useRef(autoLoop);
	autoLoopRef.current = autoLoop;
	const speakerEnabledRef = useRef(speakerEnabled);
	speakerEnabledRef.current = speakerEnabled;
	const sensitivityRef = useRef<SensitivityLevel>(sensitivity);
	sensitivityRef.current = sensitivity;

	const activeConversationIdRef = useRef<string | undefined>(snapshot?.active.conversationId ?? undefined);
	activeConversationIdRef.current = snapshot?.active.conversationId ?? undefined;
	const activeEngineRef = useRef<string | undefined>(snapshot?.engine || undefined);
	activeEngineRef.current = snapshot?.engine || undefined;
	const isStreamingRef = useRef(snapshot?.running.status === "streaming");
	isStreamingRef.current = snapshot?.running.status === "streaming";

	const stopSpeaking = async () => {
		ttsAbortRef.current?.abort();
		ttsAbortRef.current = null;
		if (nativeMode) {
			await PopVoiceCall.stopSpeaking();
		} else {
			fallbackPlayerRef.current.stop();
		}
	};

	const sendRecognizedText = async (text: string) => {
		const cleaned = text.trim();
		if (!cleaned) return;
		setTranscript(cleaned);
		setPhase("thinking");
		waitingTurnRef.current = true;
		if (nativeMode) {
			PopVoiceCall.updateNowPlaying("电脑端正在执行…", client.getHost().name, true);
		}
		const sendRes = await client.sendMessage(cleaned, {
			conversationId: activeConversationIdRef.current,
			mode: isStreamingRef.current ? "steer" : "now",
		});
		if (!sendRes.ok) {
			waitingTurnRef.current = false;
			setError(sendRes.error);
			setPhase("idle");
		}
	};

	const speakReply = async (text: string, autoResumeListening: boolean) => {
		const cleaned = text.trim();
		if (!cleaned) return;
		await stopSpeaking();
		const controller = new AbortController();
		ttsAbortRef.current = controller;
		setPhase("speaking");
		setLiveSpokenLine(cleaned);
		setSpokenSubtitle(cleaned);

		let playedAny = false;
		let cancelled = false;

		const curTts = ttsPrefsRef.current;
		const res = await client.streamTts(cleaned, {
			provider: curTts.provider,
			voice: curTts.voice,
			rate: curTts.rate,
			signal: controller.signal,
			onSegment: async (seg) => {
				if (controller.signal.aborted || cancelled) return;
				playedAny = true;
				if (seg.text) setLiveSpokenLine(seg.text);
				if (nativeMode) {
					const r = await PopVoiceCall.speakAudioBase64(seg.audioBase64, "mp3");
					if (r.cancelled) cancelled = true;
				} else {
					await fallbackPlayerRef.current.playBase64Segment(seg.audioBase64, seg.contentType, seg.index);
				}
			},
		});

		if (!playedAny && !controller.signal.aborted && !cancelled && nativeMode) {
			const fallback = await PopVoiceCall.speakSystemTts(cleaned, 0.52, "zh-CN");
			cancelled = fallback.cancelled;
		} else if (!res.ok && !controller.signal.aborted && !playedAny) {
			setError(res.error);
		}

		if (ttsAbortRef.current === controller) {
			ttsAbortRef.current = null;
		}
		if (!controller.signal.aborted && !cancelled) {
			if (nativeMode && autoResumeListening && autoLoopRef.current) {
				setPhase("listening");
				await PopVoiceCall.startListening();
			} else {
				setPhase("idle");
			}
		}
	};

	// 打开通话界面时激活音频会话与事件监听
	useEffect(() => {
		if (!visible) return;
		setError("");
		setAsrNotice("");
		setTranscript("");
		setLiveSpokenLine("");
		setSpokenSubtitle("");
		setPhase("idle");
		waitingTurnRef.current = false;
		spokenMsgIdRef.current = lastAssistantReplyText(snapshot)?.id ?? null;

		if (nativeMode) {
			const host = client.getHost();
			const subs = [
				PopVoiceCall.addListener("onLevel", (e) => setLevelDb(e.db)),
				PopVoiceCall.addListener("onPartialTranscript", (e) => setTranscript(e.text)),
				PopVoiceCall.addListener("onUtteranceFinal", (e) => {
					void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
					setError("");
					setTranscript(e.text);
					if (!e.handledByNative) {
						void sendRecognizedText(e.text);
					}
				}),
				PopVoiceCall.addListener("onPhaseChange", (e) => setPhase(e.phase)),
				PopVoiceCall.addListener("onSubtitle", (e) => {
					if (typeof e.text === "string" && e.text.trim() !== "") {
						setLiveSpokenLine(e.text.trim());
					}
					const rich = typeof e.fullText === "string" && e.fullText.trim() !== "" ? e.fullText : e.text;
					setSpokenSubtitle(rich);
				}),
				PopVoiceCall.addListener("onBargeIn", () => {
					ttsAbortRef.current?.abort();
					ttsAbortRef.current = null;
					setTranscript("");
					setLiveSpokenLine("");
					setPhase("listening");
					void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
				}),
				PopVoiceCall.addListener("onRemoteControl", (e) => {
					if (e.action === "hangup") {
						ttsAbortRef.current?.abort();
						ttsAbortRef.current = null;
						onClose();
						return;
					}
					if (e.action === "toggle" || e.action === "pause" || e.action === "play") {
						ttsAbortRef.current?.abort();
						ttsAbortRef.current = null;
						setPhase("listening");
					}
				}),
				PopVoiceCall.addListener("onSessionError", (e) => {
					setError(e.message);
				}),
				PopVoiceCall.addListener("onAsrModeChange", (e) => {
					setAsrMode(e.mode);
					setActiveAsr(e.active);
					if (e.fallback && e.detail) {
						setError("");
						setAsrNotice(e.detail);
					} else {
						setAsrNotice("");
					}
				}),
			];

			let cancelled = false;
			const preset = SENSITIVITY_PRESETS[sensitivityRef.current];
			const ensureAndroidMicPermission = async (): Promise<boolean> => {
				if (Platform.OS !== "android") return true;
				const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
				if (granted) return true;
				const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
					title: "需要麦克风权限",
					message: "语音通话需要访问麦克风以聆听你的语音并支持锁屏对话。",
					buttonPositive: "允许",
					buttonNegative: "取消",
				});
				return status === PermissionsAndroid.RESULTS.GRANTED;
			};
			void (async () => {
				const micOk = await ensureAndroidMicPermission();
				if (cancelled) return;
				if (!micOk) {
					setError("未授予麦克风权限，请在系统设置中开启后重试");
					return;
				}
				const [loadedTts, loadedAsrMode] = await Promise.all([
					loadTtsPrefs(),
					Platform.OS === "android" ? loadAndroidAsrMode() : Promise.resolve<AndroidAsrMode>("auto"),
				]);
				if (cancelled) return;
				setTtsPrefs(loadedTts);
				ttsPrefsRef.current = loadedTts;
				if (Platform.OS === "android") setAsrMode(loadedAsrMode);
				const res = await PopVoiceCall.startSession({
					locale: "zh-CN",
					silenceMs: 1800,
					speechThresholdDb: preset.speechDb,
					bargeInThresholdDb: preset.bargeInDb,
					preferOnDevice: true,
					title: "PopAgent 语音对话",
					artist: host.name,
					baseUrl: host.baseUrl,
					token: host.token,
					clientId: `${Platform.OS}-voice-${host.deviceId}`,
					...(activeEngineRef.current ? { engine: activeEngineRef.current } : {}),
					...(activeConversationIdRef.current ? { conversationId: activeConversationIdRef.current } : {}),
					autoLoop: autoLoopRef.current,
					speakerEnabled: speakerEnabledRef.current,
					ttsProvider: loadedTts.provider,
					...(loadedTts.voice ? { ttsVoice: loadedTts.voice } : {}),
					ttsRate: loadedTts.rate,
					...(Platform.OS === "android" ? { asrMode: loadedAsrMode } : {}),
				});
				if (cancelled || !res) return;
				if (!res.ok) {
					setError("原生锁屏语音会话启动失败");
					return;
				}
				if (res.activeAsr) setActiveAsr(res.activeAsr);
				setNativeAutonomous(res.nativeLoopActive === true);
				setAudioReady(true);
				setPhase("listening");
				await PopVoiceCall.startListening();
			})().catch((err) => {
				if (cancelled) return;
				setError(err instanceof Error ? err.message : "启动原生语音失败");
			});

			return () => {
				cancelled = true;
				for (const sub of subs) sub?.remove();
				ttsAbortRef.current?.abort();
				ttsAbortRef.current = null;
				setNativeAutonomous(false);
				void PopVoiceCall.stopSession();
			};
		}

		void loadTtsPrefs().then((loadedTts) => {
			setTtsPrefs(loadedTts);
			ttsPrefsRef.current = loadedTts;
		});

		void enableLockScreenAudioMode().then((res) => {
			if (!res.ok) {
				setError(res.error);
				setAudioReady(false);
				return;
			}
			setAudioReady(true);
		});

		return () => {
			ttsAbortRef.current?.abort();
			ttsAbortRef.current = null;
			fallbackPlayerRef.current.stop();
			const rec = recorderRef.current;
			recorderRef.current = null;
			if (rec?.isRecording) void rec.stop().catch(() => undefined);
			void disableLockScreenAudioMode();
		};
	}, [visible, nativeMode]);

	// 同步连续对话开关、当前引擎、会话 ID 与 TTS 播报模型/音色/语速到原生自治循环
	useEffect(() => {
		if (!visible || !nativeAutonomous) return;
		PopVoiceCall.updateNativeLoop({
			autoLoop,
			...(snapshot?.engine ? { engine: snapshot.engine } : {}),
			...(snapshot?.active.conversationId ? { conversationId: snapshot.active.conversationId } : {}),
			ttsProvider: ttsPrefs.provider,
			ttsVoice: ttsPrefs.voice ?? "",
			ttsRate: ttsPrefs.rate,
		});
	}, [
		visible,
		nativeAutonomous,
		autoLoop,
		snapshot?.engine,
		snapshot?.active.conversationId,
		ttsPrefs.provider,
		ttsPrefs.voice,
		ttsPrefs.rate,
	]);

	// 打开音色选择弹窗时拉取电脑端最新的 TTS 模型列表与当前模型音色
	useEffect(() => {
		if (!ttsPickerOpen) return;
		let alive = true;
		void client.fetchTtsProviders().then((res) => {
			if (alive && res.ok) setTtsProviders(res.providers);
		});
		return () => {
			alive = false;
		};
	}, [ttsPickerOpen, client]);

	useEffect(() => {
		if (!ttsPickerOpen) return;
		let alive = true;
		setTtsLoadingVoices(true);
		void client.fetchTtsVoices(ttsPrefs.provider).then((res) => {
			if (!alive) return;
			setTtsLoadingVoices(false);
			if (res.ok) {
				setTtsVoices(res.voices);
				const currentVoice = ttsPrefsRef.current.voice;
				if (res.voices.length > 0 && (!currentVoice || !res.voices.some((v) => v.id === currentVoice))) {
					const fallbackId = res.voices[0].id;
					const nextPrefs: TtsPrefs = {
						...ttsPrefsRef.current,
						voice: fallbackId,
						voicesByProvider: {
							...(ttsPrefsRef.current.voicesByProvider ?? {}),
							[ttsPrefs.provider]: fallbackId,
						},
					};
					setTtsPrefs(nextPrefs);
					ttsPrefsRef.current = nextPrefs;
					void saveTtsPrefs(nextPrefs);
				}
			} else {
				setTtsVoices([]);
			}
		});
		return () => {
			alive = false;
		};
	}, [ttsPickerOpen, ttsPrefs.provider, client]);

	const updateTtsSelection = (patch: { provider?: string; voice?: string; rate?: number }) => {
		const prev = ttsPrefsRef.current;
		const nextProvider = patch.provider ?? prev.provider;
		const voicesByProvider = { ...(prev.voicesByProvider ?? {}) };
		let nextVoice = patch.voice;
		if (patch.provider && patch.provider !== prev.provider) {
			nextVoice = voicesByProvider[nextProvider] ?? undefined;
		} else if (nextVoice === undefined) {
			nextVoice = prev.voice;
		}
		if (nextVoice) voicesByProvider[nextProvider] = nextVoice;
		const next: TtsPrefs = {
			provider: nextProvider,
			...(nextVoice ? { voice: nextVoice } : {}),
			rate: patch.rate ?? prev.rate,
			voicesByProvider,
		};
		setTtsPrefs(next);
		ttsPrefsRef.current = next;
		void saveTtsPrefs(next);
		void Haptics.selectionAsync();
	};

	const handlePreviewTts = async () => {
		if (ttsPreviewing) return;
		setTtsPreviewing(true);
		setError("");
		const cur = ttsPrefsRef.current;
		try {
			await stopSpeaking();
			const res = await client.streamTts("你好，现在已经切换到这个语音播报模型。", {
				provider: cur.provider,
				voice: cur.voice,
				rate: cur.rate,
				concise: false,
				onSegment: async (seg) => {
					if (nativeMode) {
						await PopVoiceCall.speakAudioBase64(seg.audioBase64, "mp3");
					} else {
						await fallbackPlayerRef.current.playBase64Segment(seg.audioBase64, seg.contentType, seg.index);
					}
				},
			});
			if (!res.ok) setError(res.error);
		} finally {
			setTtsPreviewing(false);
		}
	};

	// 监听电脑端回复完成（非原生自治模式）
	useEffect(() => {
		if (!visible || !waitingTurnRef.current || nativeAutonomous) return;
		if (snapshot?.running.status === "idle") {
			const latest = lastAssistantReplyText(snapshot);
			if (latest && latest.id !== spokenMsgIdRef.current) {
				spokenMsgIdRef.current = latest.id;
				waitingTurnRef.current = false;
				void speakReply(latest.text, true);
			}
		}
	}, [visible, snapshot, nativeAutonomous]);

	// 审批提醒
	useEffect(() => {
		if (!visible || nativeAutonomous) return;
		const approval = snapshot?.pendingApproval;
		if (approval && approval.requestId !== spokenApprovalIdRef.current) {
			spokenApprovalIdRef.current = approval.requestId;
			void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
			if (nativeMode) {
				PopVoiceCall.updateNowPlaying(`等待审批：${approval.toolName}`, client.getHost().name, true);
				void PopVoiceCall.speakSystemTts(`电脑端需要你审批 ${approval.toolName}，请点开确认。`, 0.52, "zh-CN");
			}
		}
	}, [visible, snapshot?.pendingApproval, nativeMode, nativeAutonomous]);

	const handlePrimaryButton = async () => {
		setError("");
		if (nativeMode) {
			if (phase === "listening") {
				await PopVoiceCall.stopListening();
			} else if (phase === "speaking") {
				await stopSpeaking();
				setPhase("listening");
				await PopVoiceCall.startListening();
			} else {
				setPhase("listening");
				await PopVoiceCall.startListening();
			}
			return;
		}

		if (phase === "listening") {
			const rec = recorderRef.current;
			recorderRef.current = null;
			if (!rec) {
				setPhase("idle");
				return;
			}
			setPhase("transcribing");
			try {
				await rec.stop();
				if (!rec.uri) {
					setError("未录到音频文件");
					setPhase("idle");
					return;
				}
				const bytes = await readRecordedBytes(rec.uri);
				const asrRes = await client.transcribeAudio(bytes, "auto");
				if (!asrRes.ok) {
					setError(asrRes.error);
					setPhase("idle");
					return;
				}
				if (!asrRes.text) {
					setError("没有听清，请再说一次");
					setPhase("idle");
					return;
				}
				await sendRecognizedText(asrRes.text);
			} catch (err) {
				setError(err instanceof Error ? err.message : "录音处理失败");
				setPhase("idle");
			}
			return;
		}

		if (phase === "speaking") {
			await stopSpeaking();
		}
		try {
			const rec = await createVoiceRecorder();
			recorderRef.current = rec;
			setPhase("listening");
		} catch (err) {
			setError(err instanceof Error ? err.message : "无法开启录音");
			setPhase("idle");
		}
	};

	const approval = snapshot?.pendingApproval ?? null;
	const orbScale = phase === "listening" ? Math.min(1.16, Math.max(1, 1 + (levelDb + 45) / 140)) : 1;

	const activeConv = snapshot?.conversations.find((c) => c.id === snapshot.active.conversationId) ?? null;
	const currentEngineObj = snapshot?.engines?.find((e) => e.name === snapshot.engine) ?? null;
	const currentEngineLabel = currentEngineObj?.label || snapshot?.engine || "未连接";
	const currentWorkspace = activeConv?.workspace || snapshot?.active.workspace || snapshot?.workspace || "";
	const currentProjectName = currentWorkspace
		? currentWorkspace.split(/[\\/]/).filter(Boolean).pop() || currentWorkspace
		: "默认项目";
	const currentConvTitle = activeConv?.title || (snapshot?.active.conversationId ? "当前会话" : "未选定会话");
	const hasReply = Boolean(spokenSubtitle);
	const dialogueVisible = showDialogueCard && hasReply;

	const handleNewSessionInCurrentProject = async () => {
		if (creatingSession) return;
		setCreatingSession(true);
		setError("");
		const res = await client.newConversation(currentWorkspace || undefined);
		setCreatingSession(false);
		if (!res.ok) {
			setError(res.error);
		} else {
			setTranscript("");
			setSpokenSubtitle("");
		}
	};

	const phaseLabel =
		phase === "listening"
			? "正在聆听 · 说完自动发送"
			: phase === "transcribing"
				? "正在识别语音…"
				: phase === "thinking"
					? "电脑端正在思考…"
					: phase === "speaking"
						? "正在播报 · 开口或捏耳机可打断"
						: "锁屏语音通话已就绪";

	const orbAccent =
		phase === "listening"
			? "#22c55e"
			: phase === "speaking"
				? "#818cf8"
				: phase === "thinking"
					? "#f59e0b"
					: "#3b82f6";

	return (
		<Modal visible={visible} animationType="fade" presentationStyle="fullScreen" onRequestClose={onClose}>
			<View style={styles.root}>
				{/* 顶部状态与当前会话上下文条 */}
				<View style={styles.header}>
					<View style={styles.statusRow}>
						<View style={styles.statusPill}>
							<View style={[styles.statusDot, { backgroundColor: audioReady ? "#22c55e" : "#f59e0b" }]} />
							<Text style={styles.statusPillText}>
								{audioReady
									? nativeAutonomous
										? Platform.OS === "ios"
											? "Swift 锁屏自治"
											: "原生锁屏自治"
										: nativeMode
											? "原生锁屏语音"
											: "语音预览"
									: "初始化中…"}
							</Text>
						</View>
						<View style={styles.contextActions}>
							<Pressable style={styles.ctxMiniBtn} onPress={() => setSessionsOpen(true)}>
								<Text style={styles.ctxMiniBtnText}>切换</Text>
							</Pressable>
							<Pressable
								style={styles.ctxMiniBtn}
								onPress={() => void handleNewSessionInCurrentProject()}
								disabled={creatingSession}
							>
								<Text style={styles.ctxMiniBtnText}>{creatingSession ? "…" : "+ 新建"}</Text>
							</Pressable>
						</View>
					</View>

					<Pressable style={styles.contextStrip} onPress={() => setSessionsOpen(true)}>
						<Text style={styles.contextBadge}>{currentEngineLabel}</Text>
						<Text style={styles.contextSep}>·</Text>
						<Text style={styles.contextProject} numberOfLines={1}>
							{currentProjectName}
						</Text>
						<Text style={styles.contextSep}>/</Text>
						<Text style={styles.contextSession} numberOfLines={1}>
							{currentConvTitle}
						</Text>
					</Pressable>
				</View>

				{/* 中部：默认居中柔光光球（干净简洁），点底部「文案」后再展开可滚动 Markdown 对话卡片 */}
				<View style={styles.stage}>
					<View style={[styles.orbArea, dialogueVisible && styles.orbAreaCompact]}>
						<View
							style={[
								styles.orbHalo,
								dialogueVisible && styles.orbHaloCompact,
								{ borderColor: `${orbAccent}33`, transform: [{ scale: orbScale }] },
							]}
						>
							<View
								style={[
									styles.orb,
									dialogueVisible && styles.orbCompact,
									{ borderColor: orbAccent },
								]}
							>
								<Text style={[styles.orbText, dialogueVisible && styles.orbTextCompact]}>
									{phase === "listening"
										? "聆听"
										: phase === "transcribing"
											? "识别"
											: phase === "speaking"
												? "播报"
												: phase === "thinking"
													? "思考"
													: "通话"}
								</Text>
							</View>
						</View>
						<Text style={styles.phaseText}>{phaseLabel}</Text>
						{/* 默认只在光球下方轻放一两行实时字幕（聆听时显示你说的话，播报时显示正在念的这一句）；完整回复点「查看文案」展开 */}
						{!dialogueVisible ? (
							phase === "speaking" && liveSpokenLine ? (
								<Text style={styles.liveReplyLine} numberOfLines={3}>
									{liveSpokenLine}
								</Text>
							) : transcript ? (
								<Text style={styles.liveUserLine} numberOfLines={2}>
									{transcript}
								</Text>
							) : null
						) : null}
						{asrNotice && !error ? <Text style={styles.asrNoticeText}>{asrNotice}</Text> : null}
						{error ? <Text style={styles.errorText}>{error}</Text> : null}
					</View>

					{dialogueVisible ? (
						<View style={styles.dialogueCard}>
							<ScrollView
								ref={scrollRef}
								contentContainerStyle={styles.dialogueContent}
								showsVerticalScrollIndicator={false}
								onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
							>
								<View style={styles.replyWrap}>
									<View style={styles.replyHead}>
										<View style={[styles.replyDot, { backgroundColor: orbAccent }]} />
										<Text style={styles.replyLabel}>
											{currentEngineLabel}
											{snapshot?.model ? ` · ${snapshot.model.split("/").pop()}` : ""}
										</Text>
									</View>
									<MarkdownText text={spokenSubtitle} theme={DARK_THEME} color="#e2e8f0" />
								</View>
							</ScrollView>
						</View>
					) : null}
				</View>

				{/* 锁屏中审批强提醒 */}
				{approval ? (
					<View style={styles.approvalBox}>
						<Text style={styles.approvalTitle}>! 需要审批 · {approval.toolName}</Text>
						<Text style={styles.approvalArgs} numberOfLines={2}>
							{approval.argsSummary}
						</Text>
						<View style={styles.approvalActions}>
							<Pressable style={styles.approveBtn} onPress={() => onApprove(approval.requestId, "once")}>
								<Text style={styles.approveBtnText}>允许本次</Text>
							</Pressable>
							<Pressable style={styles.denyBtn} onPress={() => onApprove(approval.requestId, "deny")}>
								<Text style={styles.denyBtnText}>拒绝</Text>
							</Pressable>
						</View>
					</View>
				) : null}

				{/* 底部控制区：紧凑参数条 + 主按钮 + 挂断 */}
				<View style={styles.bottomDock}>
					<View style={styles.toggleRow}>
						{hasReply ? (
							<Pressable
								style={[styles.modeChip, showDialogueCard && styles.modeChipActive]}
								onPress={() => {
									setShowDialogueCard((v) => !v);
									void Haptics.selectionAsync();
								}}
							>
								<Text style={styles.modeChipText}>{showDialogueCard ? "收起文案" : "查看文案"}</Text>
							</Pressable>
						) : null}
						<Pressable
							style={[styles.modeChip, styles.modeChipActive]}
							onPress={() => {
								void Haptics.selectionAsync();
								setTtsPickerOpen(true);
							}}
						>
							<Text style={styles.modeChipText}>
								音色：{shortProviderLabel(ttsPrefs.provider)} ▾
							</Text>
						</Pressable>
						{nativeMode ? (
							<>
								{Platform.OS === "android" ? (
									<Pressable
										style={[
											styles.modeChip,
											activeAsr === "server" ? styles.modeChipTeal : styles.modeChipActive,
										]}
										onPress={() => {
											const order: AndroidAsrMode[] = ["auto", "server", "system"];
											const next = order[(order.indexOf(asrMode) + 1) % order.length];
											setAsrMode(next);
											setError("");
											setAsrNotice("");
											void saveAndroidAsrMode(next);
											PopVoiceCall.setAsrMode(next);
											void Haptics.selectionAsync();
										}}
									>
										<Text style={styles.modeChipText}>
											{asrMode === "server"
												? "识别：电脑端"
												: asrMode === "system"
													? "识别：系统"
													: activeAsr === "server"
														? "识别：自动(电脑)"
														: "识别：自动(系统)"}
										</Text>
									</Pressable>
								) : null}
								<Pressable
									style={[styles.modeChip, autoLoop && styles.modeChipActive]}
									onPress={() => {
										setAutoLoop((v) => !v);
										void Haptics.selectionAsync();
									}}
								>
									<Text style={styles.modeChipText}>{autoLoop ? "连续对话" : "单轮对话"}</Text>
								</Pressable>
								<Pressable
									style={[styles.modeChip, speakerEnabled ? styles.modeChipActive : styles.modeChipTeal]}
									onPress={() => {
										const next = !speakerEnabled;
										setSpeakerEnabled(next);
										PopVoiceCall.setSpeakerEnabled(next);
										void Haptics.selectionAsync();
									}}
								>
									<Text style={styles.modeChipText}>{speakerEnabled ? "外放" : "听筒"}</Text>
								</Pressable>
								<Pressable
									style={styles.modeChip}
									onPress={() => {
										const order: SensitivityLevel[] = ["low", "medium", "high"];
										const next = order[(order.indexOf(sensitivity) + 1) % order.length];
										setSensitivity(next);
										const p = SENSITIVITY_PRESETS[next];
										PopVoiceCall.setSensitivity(p.speechDb, p.bargeInDb);
										void Haptics.selectionAsync();
									}}
								>
									<Text style={styles.modeChipText}>拾音：{SENSITIVITY_PRESETS[sensitivity].label}</Text>
								</Pressable>
							</>
						) : null}
					</View>

					<View style={styles.controls}>
						<Pressable
							style={[
								styles.actionBtn,
								phase === "listening"
									? styles.sendVoiceBtn
									: phase === "speaking"
										? styles.interruptBtn
										: styles.talkBtn,
							]}
							onPress={() => void handlePrimaryButton()}
							disabled={phase === "transcribing"}
						>
							<Text style={styles.actionBtnText}>
								{phase === "listening"
									? nativeMode
										? "立刻发出去"
										: "说完了 · 发送"
									: phase === "speaking"
										? "打断并说话"
										: phase === "thinking"
											? "插话"
											: "开始说话"}
							</Text>
						</Pressable>
						<Pressable
							style={styles.hangupBtn}
							onPress={() => {
								void stopSpeaking();
								onClose();
							}}
						>
							<Text style={styles.hangupText}>挂断</Text>
						</Pressable>
					</View>
				</View>

				{/* 语音播报模型 / 音色 / 语速切换弹层 */}
				<Modal
					visible={ttsPickerOpen}
					transparent
					animationType="slide"
					onRequestClose={() => setTtsPickerOpen(false)}
				>
					<Pressable style={styles.ttsBackdrop} onPress={() => setTtsPickerOpen(false)}>
						<Pressable style={styles.ttsSheet} onPress={() => undefined}>
							<View style={styles.ttsHead}>
								<Text style={styles.ttsTitle}>语音播报模型与音色</Text>
								<Pressable onPress={() => setTtsPickerOpen(false)}>
									<Text style={styles.ttsDone}>完成</Text>
								</Pressable>
							</View>

							<Text style={styles.ttsSectionLabel}>播报模型（来自电脑端配置）</Text>
							<ScrollView
								horizontal
								showsHorizontalScrollIndicator={false}
								contentContainerStyle={styles.ttsChipRow}
							>
								{(ttsProviders.length > 0
									? ttsProviders
									: [
											{ id: "edge", label: "Edge", configured: true },
											{ id: "kokoro", label: "Kokoro", configured: true },
											{ id: "qwen3", label: "Qwen3", configured: true },
											{ id: "deepseek", label: "DeepSeek", configured: true },
											{ id: "qwen", label: "千问", configured: true },
										]
								).map((p) => {
									const active = ttsPrefs.provider === p.id;
									return (
										<Pressable
											key={p.id}
											style={[
												styles.ttsProviderChip,
												active && styles.ttsProviderChipActive,
												!p.configured && styles.ttsProviderChipDisabled,
											]}
											disabled={!p.configured}
											onPress={() => updateTtsSelection({ provider: p.id })}
										>
											<Text
												style={[
													styles.ttsProviderChipText,
													active && styles.ttsProviderChipTextActive,
												]}
											>
												{shortProviderLabel(p.id)}
												{!p.configured ? "（未配）" : ""}
											</Text>
										</Pressable>
									);
								})}
							</ScrollView>

							<Text style={styles.ttsSectionLabel}>语速</Text>
							<View style={styles.ttsRateRow}>
								{TTS_RATE_OPTIONS.map((r) => {
									const active = Math.abs(ttsPrefs.rate - r) < 0.04;
									return (
										<Pressable
											key={String(r)}
											style={[styles.ttsRateChip, active && styles.ttsProviderChipActive]}
											onPress={() => updateTtsSelection({ rate: r })}
										>
											<Text
												style={[
													styles.ttsRateText,
													active && styles.ttsProviderChipTextActive,
												]}
											>
												{r}x
											</Text>
										</Pressable>
									);
								})}
							</View>

							<Text style={styles.ttsSectionLabel}>音色</Text>
							{ttsLoadingVoices ? (
								<View style={styles.ttsLoadingBox}>
									<ActivityIndicator color="#60a5fa" size="small" />
									<Text style={styles.ttsLoadingText}>正在拉取音色列表…</Text>
								</View>
							) : (
								<ScrollView style={styles.ttsVoiceList} showsVerticalScrollIndicator={false}>
									{ttsVoices.length === 0 ? (
										<Text style={styles.ttsLoadingText}>暂无可选音色</Text>
									) : (
										ttsVoices.map((v) => {
											const active = ttsPrefs.voice === v.id;
											return (
												<Pressable
													key={v.id}
													style={[styles.ttsVoiceRow, active && styles.ttsVoiceRowActive]}
													onPress={() => updateTtsSelection({ voice: v.id })}
												>
													<View style={styles.ttsVoiceInfo}>
														<Text
															style={[
																styles.ttsVoiceName,
																active && styles.ttsVoiceNameActive,
															]}
															numberOfLines={1}
														>
															{v.name || v.id}
														</Text>
														{v.name && v.name !== v.id ? (
															<Text style={styles.ttsVoiceId} numberOfLines={1}>
																{v.id}
															</Text>
														) : null}
													</View>
													{active ? <Text style={styles.ttsVoiceCheck}>✓</Text> : null}
												</Pressable>
											);
										})
									)}
								</ScrollView>
							)}

							<View style={styles.ttsFooter}>
								<Pressable
									style={styles.ttsPreviewBtn}
									onPress={() => void handlePreviewTts()}
									disabled={ttsPreviewing}
								>
									<Text style={styles.ttsPreviewBtnText}>
										{ttsPreviewing ? "正在合成试听…" : "试听当前音色"}
									</Text>
								</Pressable>
							</View>
						</Pressable>
					</Pressable>
				</Modal>

				<SessionsModal
					visible={sessionsOpen}
					snapshot={snapshot}
					theme={theme}
					onClose={() => setSessionsOpen(false)}
					onNewChat={(workspace) => void client.newConversation(workspace)}
					onSelectConversation={(id) => void client.switchConversation(id)}
					onSelectEngine={(engine) => void client.setEngine(engine)}
				/>
			</View>
		</Modal>
	);
}

const styles = StyleSheet.create({
	root: {
		flex: 1,
		backgroundColor: "#090d16",
		paddingTop: 56,
		paddingBottom: 34,
		paddingHorizontal: 18,
		justifyContent: "space-between",
		gap: 14,
	},
	header: { gap: 10 },
	statusRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		gap: 8,
	},
	statusPill: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#1f2937",
		paddingHorizontal: 10,
		paddingVertical: 5,
		borderRadius: 999,
	},
	statusDot: { width: 7, height: 7, borderRadius: 4 },
	statusPillText: { color: "#cbd5e1", fontSize: 12, fontWeight: "600" },
	contextActions: { flexDirection: "row", alignItems: "center", gap: 6 },
	ctxMiniBtn: {
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#334155",
		paddingHorizontal: 10,
		paddingVertical: 5,
		borderRadius: 999,
	},
	ctxMiniBtnText: { color: "#cbd5e1", fontSize: 12, fontWeight: "600" },
	contextStrip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		backgroundColor: "#0f172a",
		borderWidth: 1,
		borderColor: "#1e293b",
		borderRadius: 10,
		paddingHorizontal: 11,
		paddingVertical: 8,
	},
	contextBadge: { color: "#60a5fa", fontSize: 12, fontWeight: "700" },
	contextSep: { color: "#475569", fontSize: 12 },
	contextProject: { color: "#94a3b8", fontSize: 12.5, fontWeight: "600", maxWidth: "34%" },
	contextSession: { color: "#e2e8f0", fontSize: 12.5, fontWeight: "600", flex: 1 },
	stage: { flex: 1, justifyContent: "center", gap: 14, minHeight: 0 },
	orbArea: { alignItems: "center", gap: 12 },
	orbAreaCompact: { gap: 8 },
	orbHalo: {
		width: 158,
		height: 158,
		borderRadius: 79,
		borderWidth: 10,
		justifyContent: "center",
		alignItems: "center",
	},
	orbHaloCompact: {
		width: 96,
		height: 96,
		borderRadius: 48,
		borderWidth: 6,
	},
	orb: {
		width: 132,
		height: 132,
		borderRadius: 66,
		backgroundColor: "#111827",
		borderWidth: 2.5,
		justifyContent: "center",
		alignItems: "center",
	},
	orbCompact: {
		width: 78,
		height: 78,
		borderRadius: 39,
		borderWidth: 2,
	},
	orbText: { fontSize: 26, fontWeight: "700", color: "#f8fafc", letterSpacing: 2 },
	orbTextCompact: { fontSize: 17, letterSpacing: 1 },
	phaseText: { color: "#94a3b8", fontSize: 13.5, fontWeight: "500", textAlign: "center" },
	liveUserLine: {
		color: "#e2e8f0",
		fontSize: 15,
		lineHeight: 22,
		textAlign: "center",
		paddingHorizontal: 18,
		marginTop: 4,
	},
	liveReplyLine: {
		color: "#c7d2fe",
		fontSize: 14.5,
		lineHeight: 22,
		textAlign: "center",
		paddingHorizontal: 18,
		marginTop: 4,
	},
	errorText: { color: "#f87171", fontSize: 12.5, textAlign: "center", paddingHorizontal: 12 },
	asrNoticeText: { color: "#7dd3fc", fontSize: 12, textAlign: "center", paddingHorizontal: 12 },
	dialogueCard: {
		flex: 1,
		backgroundColor: "#0f172a",
		borderWidth: 1,
		borderColor: "#1e293b",
		borderRadius: 16,
		overflow: "hidden",
		minHeight: 160,
	},
	dialogueContent: { padding: 14, gap: 14 },
	userTranscriptWrap: { alignItems: "flex-end", gap: 4 },
	userTranscriptTag: { color: "#64748b", fontSize: 11, fontWeight: "600", paddingRight: 4 },
	userTranscriptBubble: {
		backgroundColor: "#1e293b",
		borderWidth: 1,
		borderColor: "#334155",
		borderTopLeftRadius: 12,
		borderTopRightRadius: 12,
		borderBottomLeftRadius: 12,
		borderBottomRightRadius: 4,
		paddingHorizontal: 12,
		paddingVertical: 8,
		maxWidth: "90%",
	},
	userTranscriptText: { color: "#f1f5f9", fontSize: 14, lineHeight: 20 },
	replyWrap: { gap: 8 },
	replyHead: { flexDirection: "row", alignItems: "center", gap: 6 },
	replyDot: { width: 6, height: 6, borderRadius: 3 },
	replyLabel: { color: "#93c5fd", fontSize: 12, fontWeight: "700" },
	approvalBox: {
		backgroundColor: "#1f172a",
		borderWidth: 1,
		borderColor: "#f59e0b",
		borderRadius: 14,
		padding: 12,
		gap: 8,
	},
	approvalTitle: { color: "#fbbf24", fontSize: 13.5, fontWeight: "700" },
	approvalArgs: { color: "#e2e8f0", fontSize: 12.5 },
	approvalActions: { flexDirection: "row", gap: 10 },
	approveBtn: { flex: 1, backgroundColor: "#16a34a", paddingVertical: 9, borderRadius: 10, alignItems: "center" },
	approveBtnText: { color: "#ffffff", fontWeight: "700", fontSize: 13.5 },
	denyBtn: { flex: 1, backgroundColor: "#991b1b", paddingVertical: 9, borderRadius: 10, alignItems: "center" },
	denyBtnText: { color: "#ffffff", fontWeight: "700", fontSize: 13.5 },
	bottomDock: { gap: 12 },
	toggleRow: { flexDirection: "row", justifyContent: "center", gap: 8, flexWrap: "wrap" },
	modeChip: {
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#334155",
		paddingHorizontal: 11,
		paddingVertical: 6,
		borderRadius: 999,
	},
	modeChipActive: { borderColor: "#2563eb", backgroundColor: "#172554" },
	modeChipTeal: { borderColor: "#0d9488", backgroundColor: "#134e4a" },
	modeChipText: { color: "#e2e8f0", fontSize: 12, fontWeight: "600" },
	controls: { flexDirection: "row", gap: 10, alignItems: "center" },
	actionBtn: { flex: 1, paddingVertical: 15, borderRadius: 999, alignItems: "center" },
	talkBtn: { backgroundColor: "#2563eb" },
	sendVoiceBtn: { backgroundColor: "#16a34a" },
	interruptBtn: { backgroundColor: "#6366f1" },
	actionBtnText: { color: "#ffffff", fontSize: 15.5, fontWeight: "700" },
	hangupBtn: {
		backgroundColor: "#dc2626",
		paddingHorizontal: 22,
		paddingVertical: 15,
		borderRadius: 999,
	},
	hangupText: { color: "#ffffff", fontSize: 15, fontWeight: "700" },
	ttsBackdrop: {
		flex: 1,
		backgroundColor: "rgba(2, 6, 23, 0.72)",
		justifyContent: "flex-end",
	},
	ttsSheet: {
		backgroundColor: "#0f172a",
		borderTopLeftRadius: 20,
		borderTopRightRadius: 20,
		borderTopWidth: 1,
		borderColor: "#1e293b",
		paddingHorizontal: 16,
		paddingTop: 14,
		paddingBottom: 30,
		maxHeight: "76%",
		gap: 10,
	},
	ttsHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingBottom: 4,
	},
	ttsTitle: { color: "#f8fafc", fontSize: 16, fontWeight: "700" },
	ttsDone: { color: "#60a5fa", fontSize: 14.5, fontWeight: "600" },
	ttsSectionLabel: { color: "#94a3b8", fontSize: 12, fontWeight: "600", marginTop: 2 },
	ttsChipRow: { gap: 8, paddingVertical: 2 },
	ttsProviderChip: {
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#334155",
		borderRadius: 999,
		paddingHorizontal: 13,
		paddingVertical: 7,
	},
	ttsProviderChipActive: { backgroundColor: "#172554", borderColor: "#3b82f6" },
	ttsProviderChipDisabled: { opacity: 0.4 },
	ttsProviderChipText: { color: "#cbd5e1", fontSize: 13, fontWeight: "600" },
	ttsProviderChipTextActive: { color: "#93c5fd", fontWeight: "700" },
	ttsRateRow: { flexDirection: "row", gap: 8 },
	ttsRateChip: {
		flex: 1,
		backgroundColor: "#111827",
		borderWidth: 1,
		borderColor: "#334155",
		borderRadius: 10,
		paddingVertical: 7,
		alignItems: "center",
	},
	ttsRateText: { color: "#cbd5e1", fontSize: 12.5, fontWeight: "600" },
	ttsLoadingBox: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 18, justifyContent: "center" },
	ttsLoadingText: { color: "#94a3b8", fontSize: 13, textAlign: "center", paddingVertical: 12 },
	ttsVoiceList: { maxHeight: 240 },
	ttsVoiceRow: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 12,
		paddingVertical: 10,
		borderRadius: 10,
		gap: 8,
	},
	ttsVoiceRowActive: { backgroundColor: "#172554" },
	ttsVoiceInfo: { flex: 1, minWidth: 0, gap: 1 },
	ttsVoiceName: { color: "#e2e8f0", fontSize: 14 },
	ttsVoiceNameActive: { color: "#93c5fd", fontWeight: "700" },
	ttsVoiceId: { color: "#64748b", fontSize: 11.5 },
	ttsVoiceCheck: { color: "#60a5fa", fontSize: 16, fontWeight: "700" },
	ttsFooter: { paddingTop: 6 },
	ttsPreviewBtn: {
		backgroundColor: "#1e293b",
		borderWidth: 1,
		borderColor: "#334155",
		borderRadius: 12,
		paddingVertical: 11,
		alignItems: "center",
	},
	ttsPreviewBtnText: { color: "#e2e8f0", fontSize: 14, fontWeight: "600" },
});
