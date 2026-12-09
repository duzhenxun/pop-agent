/**
 * 上传附件的服务端设置（`<dataDir>/upload-settings.json`）。
 *
 * 与 `voice-settings.json` 保持同一套落盘规矩：
 *   1. 文件不存在时回落默认值（保留 7 天，单文件上限 10MB），不主动建空文件；
 *   2. 写入走临时文件 + rename（`writeJsonObject`），避免写一半损坏；
 *   3. `retentionDays = 0` 表示永久保留（不自动清理）。
 */
import { join } from "node:path";
import { readJsonObject, writeJsonObject } from "../util/json-file.js";

export type UploadSettings = {
	/** 自动保留天数；0 表示永久保留（不自动清理），其余为 1–3650 整数 */
	retentionDays: number;
	/** 单文件上传上限（MB），范围 1–100，默认 10 */
	maxFileSizeMb: number;
};

export const UPLOAD_SETTINGS_FILE = "upload-settings.json";
export const DEFAULT_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 3650;
export const DEFAULT_MAX_FILE_SIZE_MB = 10;
export const MIN_FILE_SIZE_MB = 1;
export const MAX_FILE_SIZE_MB = 100;
/** HTTP 原始请求体允许的最大上限（实际拦截由 maxFileSizeMb 动态决定） */
export const HARD_MAX_UPLOAD_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

export const DEFAULT_UPLOAD_SETTINGS: Readonly<UploadSettings> = Object.freeze({
	retentionDays: DEFAULT_RETENTION_DAYS,
	maxFileSizeMb: DEFAULT_MAX_FILE_SIZE_MB,
});

export function uploadSettingsPath(dataDir: string): string {
	return join(dataDir, UPLOAD_SETTINGS_FILE);
}

/** 宽松归一化（读盘时兜底，防止手改文件出现越界或坏字段导致崩溃） */
export function normalizeUploadSettings(raw: unknown): UploadSettings {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	let retentionDays = DEFAULT_RETENTION_DAYS;
	if (typeof obj.retentionDays === "number" && Number.isFinite(obj.retentionDays)) {
		const rounded = Math.round(obj.retentionDays);
		retentionDays = rounded <= 0 ? 0 : Math.min(MAX_RETENTION_DAYS, rounded);
	}
	let maxFileSizeMb = DEFAULT_MAX_FILE_SIZE_MB;
	if (typeof obj.maxFileSizeMb === "number" && Number.isFinite(obj.maxFileSizeMb)) {
		maxFileSizeMb = Math.min(MAX_FILE_SIZE_MB, Math.max(MIN_FILE_SIZE_MB, Math.round(obj.maxFileSizeMb)));
	}
	return { retentionDays, maxFileSizeMb };
}

/** 严格校验写入补丁（非法字段直接抛错，由路由转成 400） */
export function validateUploadSettingsPatch(raw: unknown): Partial<UploadSettings> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("设置必须是 JSON 对象");
	}
	const obj = raw as Record<string, unknown>;
	const patch: Partial<UploadSettings> = {};
	if (obj.retentionDays !== undefined) {
		const value = obj.retentionDays;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_RETENTION_DAYS) {
			throw new Error(`保留时长必须是 0（永久）或 1–${MAX_RETENTION_DAYS} 之间的整数天`);
		}
		patch.retentionDays = value;
	}
	if (obj.maxFileSizeMb !== undefined) {
		const value = obj.maxFileSizeMb;
		if (
			typeof value !== "number" ||
			!Number.isInteger(value) ||
			value < MIN_FILE_SIZE_MB ||
			value > MAX_FILE_SIZE_MB
		) {
			throw new Error(`单文件上限必须是 ${MIN_FILE_SIZE_MB}–${MAX_FILE_SIZE_MB} MB 之间的整数`);
		}
		patch.maxFileSizeMb = value;
	}
	return patch;
}

/** 读取当前设置；文件缺失或损坏时回落默认值 */
export function readUploadSettings(dataDir: string): { settings: UploadSettings; stored: boolean; error?: string } {
	const read = readJsonObject(uploadSettingsPath(dataDir));
	if ("error" in read) {
		return { settings: { ...DEFAULT_UPLOAD_SETTINGS }, stored: false, error: read.error };
	}
	return { settings: normalizeUploadSettings(read.json), stored: read.exists };
}

/** 写入补丁并返回完整设置（保留文件中其它未知字段） */
export function writeUploadSettings(dataDir: string, rawPatch: unknown): UploadSettings {
	const patch = validateUploadSettingsPatch(rawPatch);
	const file = uploadSettingsPath(dataDir);
	const read = readJsonObject(file);
	if ("error" in read) {
		throw new Error(read.error);
	}
	const current = normalizeUploadSettings(read.json);
	const next: UploadSettings = {
		retentionDays: patch.retentionDays ?? current.retentionDays,
		maxFileSizeMb: patch.maxFileSizeMb ?? current.maxFileSizeMb,
	};
	writeJsonObject(file, { ...read.json, ...next });
	return next;
}
