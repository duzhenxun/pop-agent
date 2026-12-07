/**
 * PopVoiceCall 原生锁屏语音桥接层：
 *   - 原生构建（`expo prebuild` + Xcode / Android Studio）下直接调用 Swift / Kotlin 原生模块；
 *   - Expo Go 下自动降级（`isNativeVoiceCallAvailable === false`），避免崩溃。
 */
import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core";

export type AndroidAsrMode = "auto" | "server" | "system";

export type VoiceSessionConfig = {
	/** 识别语言，默认 `zh-CN` */
	locale?: string;
	/** 说话结束后静音多久自动判句（毫秒），默认 1800ms */
	silenceMs?: number;
	/** 触发开口检测的音量阈值（dBFS，默认 -34） */
	speechThresholdDb?: number;
	/** 播报中触发人声打断的音量阈值（dBFS，默认 -24） */
	bargeInThresholdDb?: number;
	/** 优先离线识别（iOS SFSpeechRecognizer on-device），默认 true */
	preferOnDevice?: boolean;
	/** 锁屏媒体卡片应用名（默认 PopAgent） */
	appName?: string;
	/** 锁屏媒体卡片标题 */
	title?: string;
	/** 锁屏媒体卡片副标题（如主机名） */
	artist?: string;
	/** 锁屏媒体卡片封面（自定义头像或 App Logo URI） */
	artworkUri?: string;
	/** 传入主机地址与设备 Bearer Token 后，iOS Swift 层接管完整锁屏对话循环（规避 JS 线程降频） */
	baseUrl?: string;
	token?: string;
	clientId?: string;
	engine?: string;
	conversationId?: string;
	autoLoop?: boolean;
	speakerEnabled?: boolean;
	ttsProvider?: string;
	ttsVoice?: string;
	ttsRate?: number;
	/** 仅做纯语音听写（只吐识别文字到输入框，不启动锁屏自治对话与 TTS） */
	dictationOnly?: boolean;
	/** Android 语音识别策略：auto（默认，系统不可用或失败时自动降级电脑端）/ server（电脑端 ASR）/ system（系统语音） */
	asrMode?: AndroidAsrMode;
};

export type PopVoiceCallEvents = {
	onLevel: { db: number; speaking: boolean };
	onPartialTranscript: { text: string };
	onUtteranceFinal: { text: string; durationMs: number; handledByNative?: boolean };
	onBargeIn: { db: number };
	onSpeakStart: { source: "audio" | "system" };
	onSpeakEnd: { cancelled: boolean };
	onRemoteControl: { action: "toggle" | "play" | "pause" | "skip" | "hangup" };
	onPhaseChange: { phase: "idle" | "listening" | "transcribing" | "thinking" | "speaking" };
	onSubtitle: { text: string; fullText?: string };
	onNativeApproval: { requestId: string; toolName: string; argsSummary: string };
	onSessionError: { code: string; message: string };
	onAsrModeChange: {
		mode: AndroidAsrMode;
		active: "system" | "server";
		fallback: boolean;
		detail?: string;
	};
};

type NativePopVoiceCallModule = {
	startSession(config?: VoiceSessionConfig): Promise<{
		ok: boolean;
		onDeviceSupported?: boolean;
		nativeLoopActive?: boolean;
		activeAsr?: "system" | "server";
	}>;
	stopSession(): Promise<void>;
	updateNativeLoop?(patch: {
		engine?: string;
		conversationId?: string;
		autoLoop?: boolean;
		ttsProvider?: string;
		ttsVoice?: string;
		ttsRate?: number;
	}): void;
	startListening(): Promise<void>;
	stopListening(): Promise<void>;
	speakAudioBase64(base64: string, format?: string): Promise<{ cancelled: boolean }>;
	speakSystemTts(text: string, rate?: number, language?: string): Promise<{ cancelled: boolean }>;
	stopSpeaking(): Promise<void>;
	setSpeakerEnabled?(enabled: boolean): void;
	setSensitivity?(speechThresholdDb: number, bargeInThresholdDb: number): void;
	setAsrMode?(mode: AndroidAsrMode): void;
	setArtwork?(uri: string | null): void;
	updateNowPlaying(title: string, subtitle?: string, isPlaying?: boolean): void;
	copyText?(text: string): void;
	addListener<K extends keyof PopVoiceCallEvents>(
		eventName: K,
		listener: (event: PopVoiceCallEvents[K]) => void,
	): EventSubscription;
};

const nativeModule = requireOptionalNativeModule<NativePopVoiceCallModule>("PopVoiceCall");

export const isNativeVoiceCallAvailable = nativeModule !== null;

export const PopVoiceCall = {
	isAvailable: isNativeVoiceCallAvailable,

	async startSession(config?: VoiceSessionConfig): Promise<{
		ok: boolean;
		onDeviceSupported?: boolean;
		nativeLoopActive?: boolean;
		activeAsr?: "system" | "server";
	}> {
		if (!nativeModule) return { ok: false };
		return nativeModule.startSession(config ?? {});
	},

	async stopSession(): Promise<void> {
		if (!nativeModule) return;
		await nativeModule.stopSession();
	},

	updateNativeLoop(patch: {
		engine?: string;
		conversationId?: string;
		autoLoop?: boolean;
		ttsProvider?: string;
		ttsVoice?: string;
		ttsRate?: number;
	}): void {
		nativeModule?.updateNativeLoop?.(patch);
	},

	async startListening(): Promise<void> {
		if (!nativeModule) return;
		await nativeModule.startListening();
	},

	async stopListening(): Promise<void> {
		if (!nativeModule) return;
		await nativeModule.stopListening();
	},

	async speakAudioBase64(base64: string, format = "mp3"): Promise<{ cancelled: boolean }> {
		if (!nativeModule) return { cancelled: true };
		return nativeModule.speakAudioBase64(base64, format);
	},

	async speakSystemTts(text: string, rate = 0.52, language = "zh-CN"): Promise<{ cancelled: boolean }> {
		if (!nativeModule) return { cancelled: true };
		return nativeModule.speakSystemTts(text, rate, language);
	},

	async stopSpeaking(): Promise<void> {
		if (!nativeModule) return;
		await nativeModule.stopSpeaking();
	},

	setSpeakerEnabled(enabled: boolean): void {
		nativeModule?.setSpeakerEnabled?.(enabled);
	},

	setSensitivity(speechThresholdDb: number, bargeInThresholdDb: number): void {
		nativeModule?.setSensitivity?.(speechThresholdDb, bargeInThresholdDb);
	},

	setAsrMode(mode: AndroidAsrMode): void {
		nativeModule?.setAsrMode?.(mode);
	},

	setArtwork(uri?: string | null): void {
		nativeModule?.setArtwork?.(uri ?? null);
	},

	updateNowPlaying(title: string, subtitle = "PopAgent", isPlaying = true): void {
		nativeModule?.updateNowPlaying(title, subtitle, isPlaying);
	},

	copyText(text: string): void {
		nativeModule?.copyText?.(text);
	},

	addListener<K extends keyof PopVoiceCallEvents>(
		eventName: K,
		listener: (event: PopVoiceCallEvents[K]) => void,
	): EventSubscription | null {
		if (!nativeModule) return null;
		return nativeModule.addListener(eventName, listener);
	},
};
