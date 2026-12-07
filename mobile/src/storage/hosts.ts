/**
 * 多主机凭证安全存储：基于 iOS Keychain / Android Keystore（`expo-secure-store`）。
 * 设备 Bearer Token 绝不落明文普通存储。
 */
import * as SecureStore from "expo-secure-store";
import type { ThemeMode } from "../theme";
import type { PairedHost } from "../types";

const HOSTS_KEY = "pop_agent_paired_hosts_v1";
const ACTIVE_HOST_KEY = "pop_agent_active_host_v1";
const UI_MODE_KEY = "pop_agent_ui_mode_v1";
const THEME_MODE_KEY = "pop_agent_theme_mode_v1";
const VOICE_AVATAR_KEY = "pop_agent_voice_avatar_v1";
const TTS_PREFS_KEY = "pop_agent_tts_prefs_v1";
const PROCESS_PREFS_KEY = "pop_agent_process_prefs_v1";
const ANDROID_ASR_MODE_KEY = "pop_agent_android_asr_mode_v1";

export type AndroidAsrMode = "auto" | "server" | "system";

export type ProcessPrefs = {
	thinkingOpen: boolean;
	toolOpen: boolean;
	autoCollapse: boolean;
	autoFoldRunning: boolean;
};

export const DEFAULT_PROCESS_PREFS: ProcessPrefs = {
	thinkingOpen: false,
	toolOpen: false,
	autoCollapse: true,
	autoFoldRunning: true,
};

export type TtsPrefs = {
	provider: string;
	voice?: string;
	rate: number;
	voicesByProvider?: Record<string, string>;
};

export const DEFAULT_TTS_PREFS: TtsPrefs = {
	provider: "edge",
	voice: "zh-CN-XiaoxiaoNeural",
	rate: 1.0,
	voicesByProvider: {
		edge: "zh-CN-XiaoxiaoNeural",
		kokoro: "zf_xiaoxiao",
		qwen3: "serena",
		deepseek: "stella",
		qwen: "longanlingxin_v3.1",
	},
};

export type UiMode = "web" | "native";

export async function loadPairedHosts(): Promise<PairedHost[]> {
	try {
		const raw = await SecureStore.getItemAsync(HOSTS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is PairedHost =>
				Boolean(item) &&
				typeof item === "object" &&
				typeof (item as PairedHost).id === "string" &&
				typeof (item as PairedHost).baseUrl === "string" &&
				typeof (item as PairedHost).token === "string",
		);
	} catch {
		return [];
	}
}

export async function savePairedHosts(hosts: PairedHost[]): Promise<void> {
	await SecureStore.setItemAsync(HOSTS_KEY, JSON.stringify(hosts));
}

export async function loadActiveHostId(): Promise<string | null> {
	try {
		return await SecureStore.getItemAsync(ACTIVE_HOST_KEY);
	} catch {
		return null;
	}
}

export async function saveActiveHostId(id: string | null): Promise<void> {
	if (!id) {
		await SecureStore.deleteItemAsync(ACTIVE_HOST_KEY);
		return;
	}
	await SecureStore.setItemAsync(ACTIVE_HOST_KEY, id);
}

export async function upsertPairedHost(host: PairedHost): Promise<PairedHost[]> {
	const existing = await loadPairedHosts();
	const filtered = existing.filter((item) => item.id !== host.id && item.baseUrl !== host.baseUrl);
	const next = [host, ...filtered];
	await savePairedHosts(next);
	await saveActiveHostId(host.id);
	return next;
}

export async function removePairedHost(id: string): Promise<PairedHost[]> {
	const existing = await loadPairedHosts();
	const next = existing.filter((item) => item.id !== id);
	await savePairedHosts(next);
	const active = await loadActiveHostId();
	if (active === id) {
		await saveActiveHostId(next[0]?.id ?? null);
	}
	return next;
}

export async function loadUiMode(): Promise<UiMode> {
	try {
		const raw = await SecureStore.getItemAsync(UI_MODE_KEY);
		return raw === "native" ? "native" : "web";
	} catch {
		return "web";
	}
}

export async function saveUiMode(mode: UiMode): Promise<void> {
	await SecureStore.setItemAsync(UI_MODE_KEY, mode);
}

export async function loadThemeMode(): Promise<ThemeMode> {
	try {
		const raw = await SecureStore.getItemAsync(THEME_MODE_KEY);
		return raw === "dark" ? "dark" : "light";
	} catch {
		return "light";
	}
}

export async function saveThemeMode(mode: ThemeMode): Promise<void> {
	await SecureStore.setItemAsync(THEME_MODE_KEY, mode);
}

export async function loadVoiceAvatarUri(): Promise<string | null> {
	try {
		const raw = await SecureStore.getItemAsync(VOICE_AVATAR_KEY);
		return raw && raw.trim() ? raw.trim() : null;
	} catch {
		return null;
	}
}

export async function saveVoiceAvatarUri(uri: string | null): Promise<void> {
	if (!uri) {
		await SecureStore.deleteItemAsync(VOICE_AVATAR_KEY);
		return;
	}
	await SecureStore.setItemAsync(VOICE_AVATAR_KEY, uri);
}

export async function loadTtsPrefs(): Promise<TtsPrefs> {
	try {
		const raw = await SecureStore.getItemAsync(TTS_PREFS_KEY);
		if (!raw) return { ...DEFAULT_TTS_PREFS, voicesByProvider: { ...DEFAULT_TTS_PREFS.voicesByProvider } };
		const parsed = JSON.parse(raw) as Partial<TtsPrefs>;
		const provider = typeof parsed.provider === "string" && parsed.provider.trim() ? parsed.provider.trim() : DEFAULT_TTS_PREFS.provider;
		const rate =
			typeof parsed.rate === "number" && Number.isFinite(parsed.rate)
				? Math.round(Math.max(0.5, Math.min(2, parsed.rate)) * 100) / 100
				: DEFAULT_TTS_PREFS.rate;
		const voicesByProvider: Record<string, string> = {
			...DEFAULT_TTS_PREFS.voicesByProvider,
			...(parsed.voicesByProvider && typeof parsed.voicesByProvider === "object" ? parsed.voicesByProvider : {}),
		};
		const voice =
			(typeof parsed.voice === "string" && parsed.voice.trim() ? parsed.voice.trim() : undefined) ??
			voicesByProvider[provider];
		return { provider, ...(voice ? { voice } : {}), rate, voicesByProvider };
	} catch {
		return { ...DEFAULT_TTS_PREFS, voicesByProvider: { ...DEFAULT_TTS_PREFS.voicesByProvider } };
	}
}

export async function saveTtsPrefs(prefs: TtsPrefs): Promise<void> {
	await SecureStore.setItemAsync(TTS_PREFS_KEY, JSON.stringify(prefs));
}

export async function loadProcessPrefs(): Promise<ProcessPrefs> {
	try {
		const raw = await SecureStore.getItemAsync(PROCESS_PREFS_KEY);
		if (!raw) return { ...DEFAULT_PROCESS_PREFS };
		const parsed = JSON.parse(raw) as Partial<ProcessPrefs>;
		return {
			thinkingOpen: typeof parsed.thinkingOpen === "boolean" ? parsed.thinkingOpen : DEFAULT_PROCESS_PREFS.thinkingOpen,
			toolOpen: typeof parsed.toolOpen === "boolean" ? parsed.toolOpen : DEFAULT_PROCESS_PREFS.toolOpen,
			autoCollapse: typeof parsed.autoCollapse === "boolean" ? parsed.autoCollapse : DEFAULT_PROCESS_PREFS.autoCollapse,
			autoFoldRunning:
				typeof parsed.autoFoldRunning === "boolean" ? parsed.autoFoldRunning : DEFAULT_PROCESS_PREFS.autoFoldRunning,
		};
	} catch {
		return { ...DEFAULT_PROCESS_PREFS };
	}
}

export async function saveProcessPrefs(prefs: ProcessPrefs): Promise<void> {
	await SecureStore.setItemAsync(PROCESS_PREFS_KEY, JSON.stringify(prefs));
}

export async function loadAndroidAsrMode(): Promise<AndroidAsrMode> {
	try {
		const raw = await SecureStore.getItemAsync(ANDROID_ASR_MODE_KEY);
		if (raw === "server" || raw === "system" || raw === "auto") return raw;
		return "auto";
	} catch {
		return "auto";
	}
}

export async function saveAndroidAsrMode(mode: AndroidAsrMode): Promise<void> {
	await SecureStore.setItemAsync(ANDROID_ASR_MODE_KEY, mode);
}
