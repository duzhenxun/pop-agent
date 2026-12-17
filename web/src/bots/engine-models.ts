/**
 * 按引擎名按需拉取并缓存可用模型与思考档位（供 Bot 编辑器两级联动与对话内模型切换共用）。
 */
import type { EngineCapabilities, EngineOption, ModelOption } from "../types.ts";

export type EngineModelsResult = {
	engine: string;
	models: ModelOption[];
	thinkingLevels: string[];
	capabilities: EngineCapabilities | null;
	error?: string;
};

const cache = new Map<string, EngineModelsResult>();
const inflight = new Map<string, Promise<EngineModelsResult>>();

export function getCachedEngineModels(engineName: string): EngineModelsResult | null {
	return cache.get(engineName.trim().toLowerCase()) ?? null;
}

export async function fetchEngineModels(engineName: string, refresh = false): Promise<EngineModelsResult> {
	const key = engineName.trim().toLowerCase() || "pi";
	if (!refresh) {
		const hit = cache.get(key);
		if (hit && hit.models.length > 0) return hit;
		const pending = inflight.get(key);
		if (pending) return pending;
	}
	const req = (async (): Promise<EngineModelsResult> => {
		try {
			const url = `/api/engines/${encodeURIComponent(key)}/models${refresh ? "?refresh=1" : ""}`;
			const res = await fetch(url);
			const data = (await res.json().catch(() => null)) as
				| (EngineModelsResult & { ok?: boolean; message?: string })
				| null;
			if (!res.ok || !data || data.ok === false) {
				return {
					engine: key,
					models: [],
					thinkingLevels: [],
					capabilities: null,
					error: data?.message || `HTTP ${res.status}`,
				};
			}
			const result: EngineModelsResult = {
				engine: data.engine || key,
				models: Array.isArray(data.models) ? data.models : [],
				thinkingLevels: Array.isArray(data.thinkingLevels) ? data.thinkingLevels : [],
				capabilities: data.capabilities ?? null,
			};
			cache.set(key, result);
			return result;
		} catch (error) {
			return {
				engine: key,
				models: [],
				thinkingLevels: [],
				capabilities: null,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			inflight.delete(key);
		}
	})();
	inflight.set(key, req);
	return req;
}

export function engineBadgeLabel(engineName: string | null | undefined, engines?: readonly EngineOption[]): string {
	const key = (engineName ?? "").trim().toLowerCase();
	if (!key) return "Pi";
	const matched = engines?.find((item) => item.name === key);
	if (matched?.badge) return matched.badge;
	if (matched?.label) return matched.label;
	if (key === "agy") return "Agy";
	if (key === "codex") return "Codex";
	if (key === "claude") return "Claude";
	if (key === "opencode") return "OpenCode";
	if (key === "dsh") return "DSH";
	if (key === "pi") return "Pi";
	return key;
}
