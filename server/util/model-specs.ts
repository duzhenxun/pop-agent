/**
 * 跨引擎模型规格与价格索引（上下文窗口 / 最大输出 / 每百万 token 单价）。
 *
 * 为什么需要这一层：
 *   - `pi` 的模型规格存在 `~/.pi/agent/models*.json`，但 `agy` / `codex` / `claude` / `opencode` / `dsh`
 *     的 `providerConfig === false`，工作台不托管它们的 provider，协议也不一定下发窗口上限与单价；
 *   - 于是底部状态栏显示 `114.3K / —`，会话与子代理也算不出花费。
 *
 * 三层优先级（后者不覆盖前者）：
 *   1. **用户手动覆写**（`<dataDir>/model-specs.json`，通过非 `pi` 模型面板编辑/保存）；
 *   2. **本地 `pi` 模型配置**（`models-store.json` > `models.json`，与 `pricing-index.ts` 同步刷新）；
 *   3. **内置官方模型目录**（`loadBuiltinModelSpecs()`，离线可用，随 `@earendil-works/pi-ai` 更新）。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelOption } from "../protocol.js";
import { tempPathFor } from "./atomic-write.js";
import { normalizePrice, type PricePerMillion } from "./pricing.js";

export const MODEL_SPECS_FILE = "model-specs.json";

const MAX_CONTEXT_WINDOW = 100_000_000;
const MAX_MAX_TOKENS = 10_000_000;

export type ModelSpecData = {
	contextWindow?: number;
	maxTokens?: number;
	cost?: PricePerMillion;
};

export type ResolvedModelSpec = ModelSpecData & {
	source: "override" | "builtin";
};

export type BuiltinModelSpecInput = {
	provider: string;
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: unknown;
};

/** 裸模型名回退时优先采信的一方原厂 provider（避免中转/聚合商的自定义价压过原厂） */
const CANONICAL_PROVIDERS = new Set([
	"google",
	"anthropic",
	"openai",
	"openai-codex",
	"deepseek",
	"xai",
	"mistral",
	"moonshotai",
	"moonshotai-cn",
	"minimax",
	"minimax-cn",
	"zai",
	"qwen-token-plan",
	"meta",
]);

/** Claude / Gemini 等引擎上报的短别名或无 preview 后缀名 → 标准模型 id */
const SHORT_ALIASES: Record<string, string[]> = {
	default: ["claude-sonnet-4-6", "claude-sonnet-4-5"],
	opus: ["claude-opus-4-6", "claude-opus-4-5", "claude-opus-5-5"],
	sonnet: ["claude-sonnet-4-6", "claude-sonnet-4-5", "claude-sonnet-5-5"],
	haiku: ["claude-haiku-4-5", "claude-haiku-5-5"],
	"gemini-3.1-pro": ["gemini-3.1-pro-preview"],
	"gemini-3-pro": ["gemini-3.1-pro-preview"],
	"gemini-3-flash": ["gemini-3-flash-preview"],
};

/**
 * `@earendil-works/pi-ai` 内置目录未收录、但 DSH / Codex 等引擎常用的官方标准模型规格兜底
 * （优先级最低：内置目录、pi 本地配置、用户手动覆写同名项都会覆盖它）。
 */
const FALLBACK_CANONICAL_SPECS: BuiltinModelSpecInput[] = [
	{
		provider: "deepseek",
		id: "deepseek-chat",
		contextWindow: 128_000,
		maxTokens: 8_192,
		cost: { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
	},
	{
		provider: "deepseek",
		id: "deepseek-reasoner",
		contextWindow: 128_000,
		maxTokens: 64_000,
		cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
	},
	{
		provider: "deepseek",
		id: "deepseek-v3",
		contextWindow: 128_000,
		maxTokens: 8_192,
		cost: { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
	},
	{
		provider: "deepseek",
		id: "deepseek-r1",
		contextWindow: 128_000,
		maxTokens: 64_000,
		cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
	},
	{
		provider: "openai",
		id: "codex-mini-latest",
		contextWindow: 200_000,
		maxTokens: 100_000,
		cost: { input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },
	},
];

type SpecLayer = {
	byRef: Map<string, ModelSpecData>;
	byBare: Map<string, { spec: ModelSpecData; canonical: boolean }>;
};

const emptyLayer = (): SpecLayer => ({ byRef: new Map(), byBare: new Map() });

let builtinLayer: SpecLayer = emptyLayer();
let configLayer: SpecLayer = emptyLayer();
let overrideMap = new Map<string, ModelSpecData>();
let overrideFilePath: string | null = null;

function cleanSpec(raw: { contextWindow?: unknown; maxTokens?: unknown; cost?: unknown }): ModelSpecData | null {
	const contextWindow =
		typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
			? Math.floor(raw.contextWindow)
			: undefined;
	const maxTokens =
		typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0
			? Math.floor(raw.maxTokens)
			: undefined;
	const cost = normalizePrice(raw.cost) ?? undefined;
	if (contextWindow === undefined && maxTokens === undefined && cost === undefined) return null;
	return {
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxTokens !== undefined ? { maxTokens } : {}),
		...(cost !== undefined ? { cost } : {}),
	};
}

function buildLayer(entries: BuiltinModelSpecInput[]): SpecLayer {
	const byRef = new Map<string, ModelSpecData>();
	const byBare = new Map<string, { spec: ModelSpecData; canonical: boolean }>();
	for (const entry of entries) {
		const id = entry.id.trim();
		if (id === "") continue;
		const spec = cleanSpec(entry);
		if (!spec) continue;
		const provider = entry.provider.trim().toLowerCase();
		const bareKey = id.toLowerCase();
		const refKey = provider ? `${provider}/${bareKey}` : bareKey;
		byRef.set(refKey, spec);

		const canonical = CANONICAL_PROVIDERS.has(provider);
		const existing = byBare.get(bareKey);
		// 原厂优先；同级后者覆盖（例如 models-store.json 覆盖 models.json）
		if (!existing || canonical || !existing.canonical) {
			byBare.set(bareKey, { spec, canonical });
		}
	}
	return { byRef, byBare };
}

/** 注入离线内置模型目录（通常在服务启动时调一次；官方标准兜底垫在最底层，有内置项即被覆盖） */
export function setBuiltinModelSpecs(entries: BuiltinModelSpecInput[]): void {
	builtinLayer = buildLayer([...FALLBACK_CANONICAL_SPECS, ...entries]);
}

/** 注入本地 `pi` 配置里的模型规格（与 `pricing-index.ts` 同步刷新） */
export function setConfigModelSpecs(entries: BuiltinModelSpecInput[]): void {
	configLayer = buildLayer(entries);
}

/** 清空内存覆写（测试隔离用） */
export function setModelSpecOverrides(entries: Record<string, ModelSpecData>): void {
	overrideMap = new Map();
	for (const [key, value] of Object.entries(entries)) {
		const trimmed = key.trim().toLowerCase();
		if (!trimmed) continue;
		const cleaned = cleanSpec(value);
		if (cleaned) overrideMap.set(trimmed, cleaned);
	}
}

/** 从 `<dataDir>/model-specs.json` 加载用户覆写（文件不存在时为空表，不报错） */
export async function loadModelSpecOverrides(dataDir: string): Promise<void> {
	overrideFilePath = join(dataDir, MODEL_SPECS_FILE);
	try {
		const parsed: unknown = JSON.parse(await readFile(overrideFilePath, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			overrideMap = new Map();
			return;
		}
		setModelSpecOverrides(parsed as Record<string, ModelSpecData>);
	} catch {
		overrideMap = new Map();
	}
}

async function persistOverrides(): Promise<void> {
	if (!overrideFilePath) return;
	await mkdir(dirname(overrideFilePath), { recursive: true });
	const plain: Record<string, ModelSpecData> = {};
	for (const [key, value] of [...overrideMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		plain[key] = value;
	}
	const tmp = tempPathFor(overrideFilePath);
	await writeFile(tmp, `${JSON.stringify(plain, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, overrideFilePath);
}

/**
 * 推导一个模型 id 的候选裸名（用于匹配带推理档位后缀或版本号写法差异的模型）：
 *   - `google/gemini-4-neon-high` → `["gemini-4-neon-high", "gemini-4-neon"]`
 *   - `anthropic/claude-opus-4.6-thinking` → `["claude-opus-4.6-thinking", "claude-opus-4.6", "claude-opus-4-6"]`
 */
export function modelLookupCandidates(modelRef: string): string[] {
	const trimmed = modelRef.trim().toLowerCase();
	if (trimmed === "") return [];
	const slash = trimmed.indexOf("/");
	const bare = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const out: string[] = [];
	const add = (value: string) => {
		if (value !== "" && !out.includes(value)) out.push(value);
	};

	add(bare);
	// 剥掉推理档位 / thinking 后缀（agy / opencode / claude 常见）
	const stripped = bare
		.replace(/:(thinking|reasoning|low|medium|high|xhigh|max)$/i, "")
		.replace(/-(low|medium|high|xhigh|max|thinking|reasoning)$/i, "");
	add(stripped);

	// 点号/连字符版本写法互换（4.6 ↔ 4-6）
	const snapshot = out.slice();
	for (const item of snapshot) {
		add(item.replace(/(\d)\.(\d)/g, "$1-$2"));
		add(item.replace(/(\d)-(\d)/g, "$1.$2"));
	}

	// 短别名展开（opus / sonnet / haiku）
	for (const alias of SHORT_ALIASES[stripped] ?? []) add(alias);

	return out;
}

function lookupInLayer(layer: SpecLayer, rawRef: string): ModelSpecData | null {
	const lower = rawRef.trim().toLowerCase();
	if (lower === "") return null;
	const slash = lower.indexOf("/");
	const provider = slash >= 0 ? lower.slice(0, slash) : "";

	// 1. 精确 `provider/model`
	const exact = layer.byRef.get(lower);
	if (exact) return exact;

	const candidates = modelLookupCandidates(lower);
	// 2. 同 provider 下的规范化候选（如 google/gemini-4-neon-high → google/gemini-4-neon）
	if (provider) {
		for (const candidate of candidates) {
			const hit = layer.byRef.get(`${provider}/${candidate}`);
			if (hit) return hit;
		}
	}
	// 3. 跨 provider 裸名匹配（原厂优先；例如 codex 报裸 `gpt-6.2-sol` 或 `openai/gpt-6.2-sol` 命中 `openai-codex/gpt-6.2-sol`）
	for (const candidate of candidates) {
		const hit = layer.byBare.get(candidate);
		if (hit) return hit.spec;
	}
	return null;
}

function lookupOverride(rawRef: string): ModelSpecData | null {
	const lower = rawRef.trim().toLowerCase();
	if (lower === "") return null;
	const exact = overrideMap.get(lower);
	if (exact) return exact;
	const slash = lower.indexOf("/");
	if (slash >= 0) {
		const bare = overrideMap.get(lower.slice(slash + 1));
		if (bare) return bare;
	}
	return null;
}

/** 解析单个模型的规格与价格（override > pi 本地配置 > 内置官方目录） */
export function resolveModelSpec(modelRef: string | undefined | null): ResolvedModelSpec | null {
	if (typeof modelRef !== "string" || modelRef.trim() === "") return null;
	const override = lookupOverride(modelRef);
	if (override) return { ...override, source: "override" };
	const fromConfig = lookupInLayer(configLayer, modelRef);
	if (fromConfig) return { ...fromConfig, source: "builtin" };
	const fromBuiltin = lookupInLayer(builtinLayer, modelRef);
	if (fromBuiltin) return { ...fromBuiltin, source: "builtin" };
	return null;
}

/** 只查自动匹配层（忽略手动覆写；「自动获取」或「恢复默认」时用） */
export function resolveAutoModelSpec(modelRef: string | undefined | null): ModelSpecData | null {
	if (typeof modelRef !== "string" || modelRef.trim() === "") return null;
	return lookupInLayer(configLayer, modelRef) ?? lookupInLayer(builtinLayer, modelRef);
}

/** 价格是否包含至少一项非零费率（免费模型不编 $0.000，沿用全仓口径） */
export function hasNonZeroPrice(price: PricePerMillion | undefined | null): price is PricePerMillion {
	if (!price) return false;
	return price.input > 0 || price.output > 0 || price.cacheRead > 0 || price.cacheWrite > 0;
}

/** 把规格与价格挂到单条 ModelOption 上 */
export function enrichModelOption<T extends { id: string; label: string; baseUrl?: string; api?: string }>(
	model: T,
): ModelOption {
	const resolved = resolveModelSpec(model.id);
	return {
		id: model.id,
		label: model.label,
		...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
		...(model.api ? { api: model.api } : {}),
		...(resolved?.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
		...(resolved?.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
		...(resolved?.cost !== undefined ? { cost: resolved.cost } : {}),
		...(resolved ? { specSource: resolved.source } : {}),
	};
}

/** 批量补齐模型列表的上下文窗口、最大输出与价格 */
export function enrichModelOptions<T extends { id: string; label: string; baseUrl?: string; api?: string }>(
	models: readonly T[],
): ModelOption[] {
	return models.map((model) => enrichModelOption(model));
}

function positiveIntField(
	raw: unknown,
	limit: number,
	label: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
	if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
	const value = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(value) || value <= 0) return { ok: false, error: `${label} 必须是正整数` };
	const rounded = Math.floor(value);
	if (rounded > limit) return { ok: false, error: `${label} 不能超过 ${limit}` };
	return { ok: true, value: rounded };
}

function priceField(raw: unknown, label: string): { ok: true; value: number } | { ok: false; error: string } {
	if (raw === undefined || raw === null || raw === "") return { ok: true, value: 0 };
	const value = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(value) || value < 0) return { ok: false, error: `${label} 必须是非负数` };
	return { ok: true, value };
}

/** 校验用户手动提交的模型规格覆写 */
export function validateModelSpecOverride(
	input: unknown,
): { ok: true; value: { modelId: string; spec: ModelSpecData } } | { ok: false; errors: string[] } {
	if (typeof input !== "object" || input === null) return { ok: false, errors: ["入参不是对象"] };
	const record = input as Record<string, unknown>;
	const errors: string[] = [];

	const modelId = typeof record.modelId === "string" ? record.modelId.trim() : "";
	if (modelId === "" || modelId.length > 160) errors.push("缺少合法的模型 id");

	const contextWindow = positiveIntField(record.contextWindow, MAX_CONTEXT_WINDOW, "上下文窗口");
	if (!contextWindow.ok) errors.push(contextWindow.error);
	const maxTokens = positiveIntField(record.maxTokens, MAX_MAX_TOKENS, "最大输出 tokens");
	if (!maxTokens.ok) errors.push(maxTokens.error);

	const costInput =
		record.cost !== null && typeof record.cost === "object" ? (record.cost as Record<string, unknown>) : undefined;
	const inputPrice = priceField(costInput?.input, "输入价格");
	const outputPrice = priceField(costInput?.output, "输出价格");
	const cacheReadPrice = priceField(costInput?.cacheRead, "缓存读价格");
	const cacheWritePrice = priceField(costInput?.cacheWrite, "缓存写价格");
	for (const item of [inputPrice, outputPrice, cacheReadPrice, cacheWritePrice]) {
		if (!item.ok) errors.push(item.error);
	}
	const costProvided =
		costInput !== undefined &&
		Object.values(costInput).some((value) => value !== "" && value !== null && value !== undefined);

	if (errors.length > 0) return { ok: false, errors };

	const spec: ModelSpecData = {
		...(contextWindow.ok && contextWindow.value !== null ? { contextWindow: contextWindow.value } : {}),
		...(maxTokens.ok && maxTokens.value !== null ? { maxTokens: maxTokens.value } : {}),
		...(costProvided
			? {
					cost: {
						input: inputPrice.ok ? inputPrice.value : 0,
						output: outputPrice.ok ? outputPrice.value : 0,
						cacheRead: cacheReadPrice.ok ? cacheReadPrice.value : 0,
						cacheWrite: cacheWritePrice.ok ? cacheWritePrice.value : 0,
					},
				}
			: {}),
	};
	if (spec.contextWindow === undefined && spec.maxTokens === undefined && spec.cost === undefined) {
		return { ok: false, errors: ["至少填写上下文窗口、最大输出或价格中的一项"] };
	}
	return { ok: true, value: { modelId, spec } };
}

/** 保存单条用户覆写并落盘 */
export async function saveModelSpecOverride(modelId: string, spec: ModelSpecData): Promise<ResolvedModelSpec> {
	const key = modelId.trim().toLowerCase();
	overrideMap.set(key, spec);
	await persistOverrides();
	return { ...spec, source: "override" };
}

/** 删除单条用户覆写并落盘（恢复自动匹配） */
export async function deleteModelSpecOverride(modelId: string): Promise<ResolvedModelSpec | null> {
	const key = modelId.trim().toLowerCase();
	const slash = key.indexOf("/");
	overrideMap.delete(key);
	if (slash >= 0) overrideMap.delete(key.slice(slash + 1));
	await persistOverrides();
	return resolveModelSpec(modelId);
}
