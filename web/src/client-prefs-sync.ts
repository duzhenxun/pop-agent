/**
 * AI / API 设置的服务端实时同步（覆盖设置页 7 个页签中的前端偏好项）：
 *
 * 与 `appearance-sync.ts`（ADR-0050）同一纪律，但用单调修订号 `rev` + `touchedKeys` 做精细同步：
 *   1. `clientPrefs === null` 或 `rev <= lastAppliedRev`：不动（保护用户在界面里刚手动改过的偏好）；
 *   2. `rev === lastAppliedRev + 1` 且带 `touchedKeys`：只应用本次修订实际改动的字段；
 *   3. `rev > lastAppliedRev + 1`（离线追赶 / 新设备首次同步）：应用包内全部已设置字段。
 */
import type { ClientPrefsView } from "./types.ts";
import { setTheme, type ThemeId } from "./theme.ts";
import { writeLanguage } from "./language.ts";
import { setChatWidth } from "./chat-display.ts";
import { setBrandLogoShown, setBrandMode, setBrandName, setBrandShown } from "./brand-name.ts";
import { saveStatusbarOrder } from "./statusbar-order.ts";
import { normalizeCombo, storedShortcuts, writeShortcuts, type ShortcutId } from "./shortcuts.ts";
import {
	APPBAR_ITEM_KEY,
	APPBAR_PART_KEY,
	APPBAR_TEMPCHAT_KEY,
	APPBAR_TOGGLES,
	CHAT_IMAGE_WIDTH_KEY,
	COMPOSER_ENTER_SEND_KEY,
	COMPOSER_ITEM_KEY,
	COMPOSER_TOGGLES,
	PROCESS_AUTO_COLLAPSE_KEY,
	PROCESS_AUTO_FOLD_RUNNING_KEY,
	SELECTION_TOOLBAR_KEY,
	SESSIONS_PER_PROJECT_KEY,
	SPLIT_CHAT_SIDE_KEY,
	STATUSBAR_ITEM_KEY,
	STATUSBAR_TOGGLES,
	TERMINAL_FONT_KEY,
	THINKING_OPEN_KEY,
	TOOL_OPEN_KEY,
	writeStored,
	writeStoredBool,
	writeStoredNumber,
	type AppbarPart,
	type AppbarToggle,
	type ComposerToggle,
	type StatusbarToggle,
} from "./ui-prefs.ts";

const REV_STORAGE_KEY = "pop-agent.client-prefs.rev";

let lastAppliedRev: number | null = null;

function readStoredRev(): number {
	if (typeof localStorage === "undefined") return 0;
	try {
		const raw = localStorage.getItem(REV_STORAGE_KEY);
		const n = raw ? Number(raw) : 0;
		return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
	} catch {
		return 0;
	}
}

function saveStoredRev(rev: number): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(REV_STORAGE_KEY, String(rev));
	} catch {
		// 隐私模式静默忽略
	}
}

/** 纯函数：判定需要应用哪些字段（`null` 表示无需应用） */
export function selectClientPrefsKeysToApply(
	prevRev: number,
	view: ClientPrefsView | null | undefined,
): Set<string> | null {
	if (!view || typeof view.rev !== "number" || !Number.isFinite(view.rev) || view.rev <= 0) return null;
	if (view.rev <= prevRev) return null;
	if (view.rev === prevRev + 1 && Array.isArray(view.touchedKeys) && view.touchedKeys.length > 0) {
		return new Set(view.touchedKeys);
	}
	const allKeys = new Set<string>();
	for (const key of Object.keys(view)) {
		if (key !== "rev" && key !== "touchedKeys") allKeys.add(key);
	}
	return allKeys;
}

const VALID_APPBAR = new Set<string>(APPBAR_TOGGLES);
const VALID_COMPOSER = new Set<string>(COMPOSER_TOGGLES);
const VALID_STATUSBAR = new Set<string>(STATUSBAR_TOGGLES);

/** 快照到达时调用（在 `App.tsx` 中挂载一次）；返回本次实际应用的字段集合（未应用则为 null） */
export function syncClientPrefsFromSnapshot(view: ClientPrefsView | null | undefined): Set<string> | null {
	if (!view) {
		if (lastAppliedRev === null) lastAppliedRev = readStoredRev();
		return null;
	}
	if (lastAppliedRev === null) lastAppliedRev = readStoredRev();

	const keys = selectClientPrefsKeysToApply(lastAppliedRev, view);
	if (!keys) return null;

	lastAppliedRev = view.rev;
	saveStoredRev(view.rev);

	if (keys.has("theme") && view.theme) {
		setTheme(view.theme as ThemeId);
	}
	if (keys.has("language") && (view.language === "zh" || view.language === "en")) {
		writeLanguage(view.language);
	}
	if (keys.has("chatWidthPx") && typeof view.chatWidthPx === "number") {
		setChatWidth(view.chatWidthPx);
	}
	if (keys.has("terminalFontPx") && typeof view.terminalFontPx === "number") {
		writeStoredNumber(TERMINAL_FONT_KEY, view.terminalFontPx);
	}
	if (keys.has("chatImageMaxWidth") && typeof view.chatImageMaxWidth === "number") {
		writeStoredNumber(CHAT_IMAGE_WIDTH_KEY, view.chatImageMaxWidth);
	}
	if (keys.has("sessionsPerProject") && typeof view.sessionsPerProject === "number") {
		writeStoredNumber(SESSIONS_PER_PROJECT_KEY, view.sessionsPerProject);
	}
	if (keys.has("composerEnterSend") && typeof view.composerEnterSend === "boolean") {
		writeStoredBool(COMPOSER_ENTER_SEND_KEY, view.composerEnterSend);
	}
	if (keys.has("thinkingOpen") && typeof view.thinkingOpen === "boolean") {
		writeStoredBool(THINKING_OPEN_KEY, view.thinkingOpen);
	}
	if (keys.has("toolOpen") && typeof view.toolOpen === "boolean") {
		writeStoredBool(TOOL_OPEN_KEY, view.toolOpen);
	}
	if (keys.has("processAutoCollapse") && typeof view.processAutoCollapse === "boolean") {
		writeStoredBool(PROCESS_AUTO_COLLAPSE_KEY, view.processAutoCollapse);
	}
	if (keys.has("processAutoFoldRunning") && typeof view.processAutoFoldRunning === "boolean") {
		writeStoredBool(PROCESS_AUTO_FOLD_RUNNING_KEY, view.processAutoFoldRunning);
	}
	if (keys.has("selectionToolbar") && typeof view.selectionToolbar === "boolean") {
		writeStoredBool(SELECTION_TOOLBAR_KEY, view.selectionToolbar);
	}
	if (keys.has("appbarTempChat") && typeof view.appbarTempChat === "boolean") {
		writeStoredBool(APPBAR_TEMPCHAT_KEY, view.appbarTempChat);
	}
	if (keys.has("appbarItems") && view.appbarItems) {
		for (const [k, v] of Object.entries(view.appbarItems)) {
			if (VALID_APPBAR.has(k) && typeof v === "boolean") {
				writeStoredBool(APPBAR_ITEM_KEY(k as AppbarToggle), v);
			}
		}
	}
	if (keys.has("appbarParts") && view.appbarParts) {
		for (const part of ["label", "icon"] as const satisfies readonly AppbarPart[]) {
			const v = view.appbarParts[part];
			if (typeof v === "boolean") writeStoredBool(APPBAR_PART_KEY(part), v);
		}
	}
	if (keys.has("composerItems") && view.composerItems) {
		for (const [k, v] of Object.entries(view.composerItems)) {
			if (VALID_COMPOSER.has(k) && typeof v === "boolean") {
				writeStoredBool(COMPOSER_ITEM_KEY(k as ComposerToggle), v);
			}
		}
	}
	if (keys.has("statusbarItems") && view.statusbarItems) {
		for (const [k, v] of Object.entries(view.statusbarItems)) {
			if (VALID_STATUSBAR.has(k) && typeof v === "boolean") {
				writeStoredBool(STATUSBAR_ITEM_KEY(k as StatusbarToggle), v);
			}
		}
	}
	if (keys.has("statusbarOrder") && Array.isArray(view.statusbarOrder) && view.statusbarOrder.length > 0) {
		saveStatusbarOrder(view.statusbarOrder as StatusbarToggle[]);
	}
	if (keys.has("brandShown") && typeof view.brandShown === "boolean") {
		setBrandShown(view.brandShown);
	}
	if (keys.has("brandLogoShown") && typeof view.brandLogoShown === "boolean") {
		setBrandLogoShown(view.brandLogoShown);
	}
	if (keys.has("brandMode") && (view.brandMode === "brand" || view.brandMode === "engine")) {
		setBrandMode(view.brandMode);
	}
	if (keys.has("brandName") && typeof view.brandName === "string") {
		setBrandName(view.brandName);
	}
	if (keys.has("splitChatSide") && (view.splitChatSide === "left" || view.splitChatSide === "right")) {
		writeStored(SPLIT_CHAT_SIDE_KEY, view.splitChatSide);
		try {
			window.dispatchEvent(new StorageEvent("storage", { key: SPLIT_CHAT_SIDE_KEY, newValue: view.splitChatSide }));
		} catch {
			// ignore
		}
	}
	if (keys.has("shortcuts") && view.shortcuts) {
		const next = { ...storedShortcuts() };
		for (const [id, combo] of Object.entries(view.shortcuts)) {
			if (!(id in next)) continue;
			if (combo === null || combo === "") {
				next[id as ShortcutId] = null;
			} else if (typeof combo === "string") {
				const normalized = normalizeCombo(combo);
				if (normalized) next[id as ShortcutId] = normalized;
			}
		}
		writeShortcuts(next);
	}
	return keys;
}

/** 测试用：重置内存修订基线 */
export function resetClientPrefsSync(): void {
	lastAppliedRev = null;
}
