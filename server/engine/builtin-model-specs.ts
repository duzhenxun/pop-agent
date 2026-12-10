/**
 * 从 `@earendil-works/pi-ai` 内置目录提取模型规格（上下文窗口、最大输出、每百万 token 单价）。
 *
 * 为什么放在 `server/engine/` 下：遵循 ADR-0003 边界，只有 `server/engine/` 允许 import `@earendil-works/*`；
 * 非 `pi` 引擎（agy / codex / claude / opencode / dsh）复用这份离线内置目录自动补全规格与价格，
 * 启动不打外网，且随依赖升级自动同步新模型（如 `gemini-4-*`、`claude-opus-5-5`、`gpt-6.*`、`deepseek-*`）。
 */
import { getLoadedPiBundle, onPiBundleLoaded } from "./pi-loader.js";
import { isChatModel } from "../providers/model-kind.js";
import type { BuiltinModelSpecInput } from "../util/model-specs.js";

let cached: BuiltinModelSpecInput[] | null = null;
onPiBundleLoaded(() => {
	cached = null;
});

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function nonNeg(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 读取 `@earendil-works/pi-ai` 内置的全部聊天模型规格（本机未装 pi 时返回空表，不影响兜底规格） */
export function loadBuiltinModelSpecs(): BuiltinModelSpecInput[] {
	if (cached) return cached;
	const aiProvidersAll = getLoadedPiBundle()?.aiProvidersAll;
	if (!aiProvidersAll) return [];
	const { getBuiltinModels, getBuiltinProviders } = aiProvidersAll;
	const out: BuiltinModelSpecInput[] = [];
	const providers = getBuiltinProviders();
	for (const provider of providers) {
		let models: readonly unknown[];
		try {
			models = getBuiltinModels(provider);
		} catch {
			continue;
		}
		for (const item of models) {
			if (typeof item !== "object" || item === null) continue;
			const model = item as {
				id?: unknown;
				name?: unknown;
				type?: string;
				api?: string;
				contextWindow?: unknown;
				maxTokens?: unknown;
				cost?: Record<string, unknown>;
			};
			if (typeof model.id !== "string" || model.id.trim() === "") continue;
			if (!isChatModel(model)) continue;

			const contextWindow = positiveInt(model.contextWindow);
			const maxTokens = positiveInt(model.maxTokens);
			const rawCost = model.cost;
			const input = nonNeg(rawCost?.input);
			const output = nonNeg(rawCost?.output);
			const cacheRead = nonNeg(rawCost?.cacheRead);
			const cacheWrite = nonNeg(rawCost?.cacheWrite);
			const hasCost = input !== null || output !== null || cacheRead !== null || cacheWrite !== null;

			if (contextWindow === undefined && maxTokens === undefined && !hasCost) continue;
			out.push({
				provider,
				id: model.id.trim(),
				...(typeof model.name === "string" && model.name.trim() !== "" ? { name: model.name.trim() } : {}),
				...(contextWindow !== undefined ? { contextWindow } : {}),
				...(maxTokens !== undefined ? { maxTokens } : {}),
				...(hasCost
					? {
							cost: {
								input: input ?? 0,
								output: output ?? 0,
								cacheRead: cacheRead ?? 0,
								cacheWrite: cacheWrite ?? 0,
							},
						}
					: {}),
			});
		}
	}
	cached = out;
	return out;
}
