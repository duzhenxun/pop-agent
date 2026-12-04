/**
 * 豆包式锁屏语音对话音频控制层（基于 `expo-audio` + `expo-file-system`）：
 *   - 进入语音通话模式时，开启 `allowsRecording` + `playsInSilentMode` + `shouldPlayInBackground`
 *     （配合 `app.json` 里的 `UIBackgroundModes: ["audio"]` 与 Android 前台语音服务）；
 *   - 录制 16kHz 单声道 WAV/PCM 交给服务端 `/api/asr/transcribe`；
 *   - 逐段播放 `/api/tts/stream` 返回的音频片段，支持随时打断（立即停播 + abort 上游合成）。
 */
import {
	AudioModule,
	createAudioPlayer,
	setAudioModeAsync,
	type AudioPlayer,
	type AudioRecorder,
	type RecordingOptions,
} from "expo-audio";
import { File as ExpoFile, Paths } from "expo-file-system";

/** 16kHz 单声道 16-bit PCM WAV 录音参数，直接对接服务端 `/api/asr/transcribe` */
export const VOICE_RECORDING_OPTIONS: RecordingOptions = {
	extension: ".wav",
	sampleRate: 16000,
	numberOfChannels: 1,
	bitRate: 256000,
	android: {
		outputFormat: "default",
		audioEncoder: "default",
	},
	ios: {
		extension: ".wav",
		outputFormat: "lpcm",
		audioQuality: 96,
		linearPCMBitDepth: 16,
		linearPCMIsBigEndian: false,
		linearPCMIsFloat: false,
	},
	web: {
		mimeType: "audio/wav",
		bitsPerSecond: 256000,
	},
};

export async function enableLockScreenAudioMode(): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const perm = await AudioModule.requestRecordingPermissionsAsync();
		if (!perm.granted) {
			return { ok: false, error: "需要麦克风权限才能进入语音对话模式" };
		}
		await setAudioModeAsync({
			allowsRecording: true,
			playsInSilentMode: true,
			shouldPlayInBackground: true,
			interruptionMode: "doNotMix",
		});
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? `音频会话初始化失败：${error.message}` : "音频会话初始化失败",
		};
	}
}

export async function disableLockScreenAudioMode(): Promise<void> {
	try {
		await setAudioModeAsync({
			allowsRecording: false,
			playsInSilentMode: true,
			shouldPlayInBackground: false,
		});
	} catch {
		// 退出时静默收尾
	}
}

export async function createVoiceRecorder(): Promise<AudioRecorder> {
	const recorder = new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS);
	await recorder.prepareToRecordAsync();
	return recorder;
}

export async function readRecordedBytes(uri: string): Promise<Uint8Array> {
	const file = new ExpoFile(uri);
	return file.bytes();
}

export class SequentialAudioPlayer {
	private currentPlayer: AudioPlayer | null = null;
	private cancelled = false;
	private tempFiles: ExpoFile[] = [];

	stop(): void {
		this.cancelled = true;
		if (this.currentPlayer) {
			try {
				this.currentPlayer.pause();
				this.currentPlayer.remove();
			} catch {
				// ignore
			}
			this.currentPlayer = null;
		}
		this.cleanupFiles();
	}

	reset(): void {
		this.stop();
		this.cancelled = false;
	}

	private cleanupFiles(): void {
		for (const file of this.tempFiles.splice(0)) {
			try {
				if (file.exists) file.delete();
			} catch {
				// ignore
			}
		}
	}

	async playBase64Segment(audioBase64: string, contentType: string, index: number): Promise<void> {
		if (this.cancelled) return;
		const ext = contentType.includes("wav") ? "wav" : "mp3";
		const tempFile = new ExpoFile(Paths.cache, `pop-tts-${Date.now()}-${index}.${ext}`);
		tempFile.write(audioBase64, { encoding: "base64" });
		this.tempFiles.push(tempFile);

		if (this.cancelled) {
			this.cleanupFiles();
			return;
		}

		await new Promise<void>((resolve) => {
			const player = createAudioPlayer(tempFile.uri);
			this.currentPlayer = player;
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				try {
					sub.remove();
					player.remove();
				} catch {
					// ignore
				}
				if (this.currentPlayer === player) this.currentPlayer = null;
				resolve();
			};
			const sub = player.addListener("playbackStatusUpdate", (status) => {
				if (this.cancelled || status.didJustFinish) finish();
			});
			player.play();
		});
	}
}
