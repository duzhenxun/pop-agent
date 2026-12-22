/**
 * 让「刚改过的 models.json / auth.json / 远端模型目录」立刻对 pi 生效。
 *
 * 以 pi 自己的 `ModelRuntime` 为唯一真源：
 *   - `ModelRuntime.refresh()` 内部本身就会重读 `models.json`（`ModelConfig.load`）、
 *     重建内置/自定义 provider、读取并按需联网刷新 `models-store.json` 与可用性；
 *   - **绝不再**把 `models-store.json` 或 `models.json` 读出来再调用 `registerProvider()`：
 *     那样会以扩展 provider 形态覆盖 pi 内置服务商（`openai-codex`、`google-vertex`、`deepseek` 等），
 *     剥掉 `thinkingLevelMap` / `compat` / `inputLimits` / `tiers` 等原生字段，并屏蔽 pi 新同步的模型。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setPriceIndex } from "../util/pricing-index.js";

type WarmSession = {
	unsubscribe: () => void;
	session: {
		dispose: () => void;
		modelRuntime?: {
			refresh?: (options?: { allowNetwork?: boolean }) => Promise<unknown>;
		};
	};
};

type ModelJson = {
	id: string;
	cost?: Record<string, number>;
	costSchedule?: unknown;
	[key: string]: unknown;
};

async function readJson<T>(path: string, fallback: T): Promise<T> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/** 只读读取价格配置供分时价格索引使用（绝不回灌进 pi 的 ModelRuntime） */
async function readPricingEntries(agentDir: string): Promise<{ provider: string; models: ModelJson[] }[]> {
	const [catalog, store] = await Promise.all([
		readJson<{ providers?: Record<string, { models?: ModelJson[] }> }>(join(agentDir, "models.json"), {}),
		readJson<Record<string, { models?: ModelJson[] }>>(join(agentDir, "models-store.json"), {}),
	]);
	const entries: { provider: string; models: ModelJson[] }[] = [];
	const seen = new Set<string>();
	for (const [provider, entry] of Object.entries(catalog.providers ?? {})) {
		if (!Array.isArray(entry?.models)) continue;
		entries.push({ provider, models: entry.models });
		seen.add(provider);
	}
	for (const [provider, entry] of Object.entries(store)) {
		if (seen.has(provider) || !Array.isArray(entry?.models)) continue;
		entries.push({ provider, models: entry.models });
	}
	return entries;
}

export async function reloadModelRegistry(
	sessions: Map<string, WarmSession>,
	prewarmId: string,
	prewarm: () => Promise<void> | undefined,
	agentDir: string,
	options?: { allowNetwork?: boolean },
): Promise<void> {
	const allowNetwork = options?.allowNetwork === true;
	const warm = sessions.get(prewarmId);
	if (warm) {
		try {
			warm.unsubscribe();
			warm.session.dispose();
		} catch {
			// 预热会话无关紧要，dispose 失败忽略
		}
		sessions.delete(prewarmId);
	}
	await prewarm();

	for (const handle of sessions.values()) {
		const runtime = handle.session.modelRuntime;
		await runtime?.refresh?.({ allowNetwork }).catch(() => undefined);
	}

	// 分时价格索引（ADR-0026 D 期）：refresh 可能刚更新过 models-store.json，刷新后再读一次
	const pricing = await readPricingEntries(agentDir);
	setPriceIndex(pricing);
}
