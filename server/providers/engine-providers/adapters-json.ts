import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	displayPath,
	maskKey,
	readJsonObject,
	writeJsonAtomic,
} from "./helpers.js";
import type {
	EngineProviderAdapter,
	EngineProviderApi,
	EngineProviderInput,
	EngineProviderModel,
	EngineProviderRecord,
} from "./types.js";

// ---------------------------------------------------------------------------
// 1. Opencode (`~/.config/opencode/opencode.jsonc` 或 `opencode.json`)
// ---------------------------------------------------------------------------

export function createOpencodeProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const resolveFile = (): string => {
		const dir = join(home, ".config", "opencode");
		const jsonc = join(dir, "opencode.jsonc");
		if (existsSync(jsonc)) return jsonc;
		const json = join(dir, "opencode.json");
		if (existsSync(json)) return json;
		return jsonc;
	};

	return {
		engine: "opencode",
		editable: true,
		configPath: () => displayPath(resolveFile()),
		note: "直接读写 Opencode 原生配置中的 provider 与默认 model，保留原有 policies / mcp 等字段。",
		noteEn: "Reads and writes Opencode's native provider & default model config while preserving policies/MCP.",
		needsReloadOnChange: true,

		async list() {
			const file = resolveFile();
			const doc = readJsonObject(file);
			const defaultModel = typeof doc.model === "string" && doc.model.trim() !== "" ? doc.model.trim() : null;
			const activeProv = defaultModel?.includes("/") ? defaultModel.split("/")[0] : null;
			const provMap =
				doc.provider && typeof doc.provider === "object" && !Array.isArray(doc.provider)
					? (doc.provider as Record<string, unknown>)
					: {};

			const providers: EngineProviderRecord[] = [];
			for (const [id, entry] of Object.entries(provMap)) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				const opts =
					rec.options && typeof rec.options === "object" && !Array.isArray(rec.options)
						? (rec.options as Record<string, unknown>)
						: {};
				const baseUrl =
					typeof opts.baseURL === "string"
						? opts.baseURL
						: typeof opts.baseUrl === "string"
							? opts.baseUrl
							: "";
				const apiKey = typeof opts.apiKey === "string" ? opts.apiKey : "";
				const npmPkg = typeof rec.npm === "string" ? rec.npm : "";
				const api: EngineProviderApi = npmPkg.includes("anthropic")
					? "anthropic-messages"
					: "openai-completions";
				const modelsObj =
					rec.models && typeof rec.models === "object" && !Array.isArray(rec.models)
						? (rec.models as Record<string, unknown>)
						: {};
				const models: EngineProviderModel[] = [];
				for (const [mid, mval] of Object.entries(modelsObj)) {
					const mrec = mval && typeof mval === "object" ? (mval as Record<string, unknown>) : {};
					const mname = typeof mrec.name === "string" && mrec.name.trim() !== "" ? mrec.name.trim() : undefined;
					models.push(mname && mname !== mid ? { id: mid, name: mname } : { id: mid });
				}
				providers.push({
					id,
					name: typeof rec.name === "string" && rec.name.trim() !== "" ? rec.name.trim() : undefined,
					api,
					baseUrl,
					hasKey: apiKey.trim() !== "",
					keyHint: maskKey(apiKey),
					models,
					active: activeProv === id,
					source: "native",
				});
			}
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const file = resolveFile();
			const doc = readJsonObject(file);
			const provMap =
				doc.provider && typeof doc.provider === "object" && !Array.isArray(doc.provider)
					? ({ ...(doc.provider as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevId = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevEntry =
				provMap[prevId] && typeof provMap[prevId] === "object"
					? (provMap[prevId] as Record<string, unknown>)
					: {};
			const prevOpts =
				prevEntry.options && typeof prevEntry.options === "object"
					? (prevEntry.options as Record<string, unknown>)
					: {};
			const existingKey = typeof prevOpts.apiKey === "string" ? prevOpts.apiKey : undefined;
			const apiKey = input.apiKey ?? existingKey;

			const modelsObj: Record<string, Record<string, unknown>> = {};
			const prevModels =
				prevEntry.models && typeof prevEntry.models === "object"
					? (prevEntry.models as Record<string, unknown>)
					: {};
			for (const m of input.models) {
				const existingModel =
					prevModels[m.id] && typeof prevModels[m.id] === "object"
						? ({ ...(prevModels[m.id] as Record<string, unknown>) } as Record<string, unknown>)
						: {};
				modelsObj[m.id] = { ...existingModel, name: m.name ?? m.id };
			}

			if (input.previousId && input.previousId !== input.id) {
				delete provMap[input.previousId];
			}
			const nextOpts: Record<string, unknown> = { ...prevOpts, baseURL: input.baseUrl };
			if (apiKey) nextOpts.apiKey = apiKey;

			provMap[input.id] = {
				...prevEntry,
				npm: input.api === "anthropic-messages" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
				name: input.name ?? input.id,
				options: nextOpts,
				models: modelsObj,
			};

			const nextDoc: Record<string, unknown> = { ...doc, provider: provMap };
			if (!nextDoc.$schema) nextDoc.$schema = "https://opencode.ai/config.json";
			if (input.setAsDefault) {
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) nextDoc.model = `${input.id}/${chosen}`;
			}
			writeJsonAtomic(file, nextDoc);
		},

		async remove(providerId: string) {
			const file = resolveFile();
			if (!existsSync(file)) return false;
			const doc = readJsonObject(file);
			const provMap =
				doc.provider && typeof doc.provider === "object" && !Array.isArray(doc.provider)
					? ({ ...(doc.provider as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (!(providerId in provMap)) return false;
			delete provMap[providerId];
			const nextDoc: Record<string, unknown> = { ...doc, provider: provMap };
			if (typeof nextDoc.model === "string" && nextDoc.model.startsWith(`${providerId}/`)) {
				delete nextDoc.model;
			}
			writeJsonAtomic(file, nextDoc);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const file = resolveFile();
			const doc = readJsonObject(file);
			const nextDoc: Record<string, unknown> = {
				...doc,
				model: modelId.includes("/") ? modelId : `${providerId}/${modelId}`,
			};
			writeJsonAtomic(file, nextDoc);
		},

		async readSecretKey(providerId: string) {
			const doc = readJsonObject(resolveFile());
			const provMap = doc.provider && typeof doc.provider === "object" ? (doc.provider as Record<string, unknown>) : {};
			const entry = provMap[providerId] && typeof provMap[providerId] === "object" ? (provMap[providerId] as Record<string, unknown>) : {};
			const opts = entry.options && typeof entry.options === "object" ? (entry.options as Record<string, unknown>) : {};
			return typeof opts.apiKey === "string" && opts.apiKey.trim() !== "" ? opts.apiKey.trim() : undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 2. Claude Code（纯原生读写 `~/.claude/settings.json` 的 `env` 字段）
// ---------------------------------------------------------------------------

export function createClaudeProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const settingsFile = join(home, ".claude", "settings.json");

	return {
		engine: "claude",
		editable: true,
		configPath: () => displayPath(settingsFile),
		note: "直接读写 ~/.claude/settings.json 的 env（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL 等），保留 permissions、插件与 MCP 等字段。",
		noteEn: "Directly reads and writes ~/.claude/settings.json env while preserving permissions, plugins, and MCP.",
		loginCommand: "claude",
		loginLabel: "终端登录 Claude",
		loginLabelEn: "Login Claude CLI",
		needsReloadOnChange: true,

		async list() {
			const doc = readJsonObject(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? (doc.env as Record<string, unknown>)
					: {};
			const currentUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL.trim() : "";
			const currentToken =
				typeof env.ANTHROPIC_AUTH_TOKEN === "string"
					? env.ANTHROPIC_AUTH_TOKEN.trim()
					: typeof env.ANTHROPIC_API_KEY === "string"
						? env.ANTHROPIC_API_KEY.trim()
						: "";
			const currentModel =
				typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim() !== ""
					? env.ANTHROPIC_MODEL.trim()
					: typeof doc.model === "string" && doc.model.trim() !== ""
						? doc.model.trim()
						: null;

			const providers: EngineProviderRecord[] = [];
			if (currentUrl || currentToken) {
				const models: EngineProviderModel[] = [];
				for (const key of [
					"ANTHROPIC_MODEL",
					"ANTHROPIC_DEFAULT_OPUS_MODEL",
					"ANTHROPIC_DEFAULT_SONNET_MODEL",
					"ANTHROPIC_DEFAULT_HAIKU_MODEL",
					"ANTHROPIC_CUSTOM_MODEL_OPTION",
				]) {
					const val = typeof env[key] === "string" ? env[key].trim() : "";
					if (val && !models.some((m) => m.id === val)) models.push({ id: val });
				}
				if (models.length === 0 && currentModel) models.push({ id: currentModel });
				providers.push({
					id: "anthropic",
					name: "Claude settings.json",
					api: "anthropic-messages",
					baseUrl: currentUrl || "https://api.anthropic.com",
					hasKey: currentToken !== "",
					keyHint: maskKey(currentToken),
					models,
					active: true,
					source: "native",
				});
			}

			return { providers, defaultModel: currentModel };
		},

		async upsert(input: EngineProviderInput) {
			const doc = readJsonObject(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const existingToken =
				typeof env.ANTHROPIC_AUTH_TOKEN === "string"
					? env.ANTHROPIC_AUTH_TOKEN
					: typeof env.ANTHROPIC_API_KEY === "string"
						? env.ANTHROPIC_API_KEY
						: undefined;
			const token = input.apiKey ?? existingToken;

			env.ANTHROPIC_BASE_URL = input.baseUrl;
			if (token) env.ANTHROPIC_AUTH_TOKEN = token;

			const primary = input.defaultModelId ?? input.models[0]?.id;
			if (primary) {
				env.ANTHROPIC_MODEL = primary;
				env.ANTHROPIC_DEFAULT_SONNET_MODEL = primary;
			}
			if (input.models[1]?.id) env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.models[1].id;
			if (input.models[2]?.id) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.models[2].id;

			writeJsonAtomic(settingsFile, { ...doc, env });
		},

		async remove(_providerId: string) {
			if (!existsSync(settingsFile)) return false;
			const doc = readJsonObject(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const had = Boolean(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY);
			if (!had) return false;
			delete env.ANTHROPIC_BASE_URL;
			delete env.ANTHROPIC_AUTH_TOKEN;
			delete env.ANTHROPIC_API_KEY;
			delete env.ANTHROPIC_MODEL;
			writeJsonAtomic(settingsFile, { ...doc, env });
			return true;
		},

		async setDefaultModel(_providerId: string, modelId: string) {
			const doc = readJsonObject(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			env.ANTHROPIC_MODEL = modelId;
			env.ANTHROPIC_DEFAULT_SONNET_MODEL = modelId;
			writeJsonAtomic(settingsFile, { ...doc, env });
		},

		async readSecretKey() {
			const doc = readJsonObject(settingsFile);
			const env = doc.env && typeof doc.env === "object" ? (doc.env as Record<string, unknown>) : {};
			const token =
				typeof env.ANTHROPIC_AUTH_TOKEN === "string"
					? env.ANTHROPIC_AUTH_TOKEN
					: typeof env.ANTHROPIC_API_KEY === "string"
						? env.ANTHROPIC_API_KEY
						: "";
			return token.trim() || undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 3. Qwen Code (`~/.qwen/settings.json` 的 modelProviders + providerProtocol)
// ---------------------------------------------------------------------------

const QWEN_BUILTIN_PROTOCOLS = new Set(["openai", "anthropic", "gemini", "qwen-oauth"]);

export function createQwenProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const settingsFile = join(home, ".qwen", "settings.json");

	return {
		engine: "qwen",
		editable: true,
		configPath: () => displayPath(settingsFile),
		note: "直接读写 ~/.qwen/settings.json 的 modelProviders 与 providerProtocol，支持任意 OpenAI / Anthropic 兼容服务商。",
		noteEn: "Reads and writes ~/.qwen/settings.json modelProviders & providerProtocol (OpenAI / Anthropic compatible).",
		loginCommand: "qwen",
		loginLabel: "终端登录通义账号",
		loginLabelEn: "Login Qwen CLI",
		needsReloadOnChange: true,

		async list() {
			const doc = readJsonObject(settingsFile);
			const modelObj =
				doc.model && typeof doc.model === "object" && !Array.isArray(doc.model)
					? (doc.model as Record<string, unknown>)
					: {};
			const defaultModel = typeof modelObj.name === "string" && modelObj.name.trim() !== "" ? modelObj.name.trim() : null;
			const security =
				doc.security && typeof doc.security === "object" ? (doc.security as Record<string, unknown>) : {};
			const auth =
				security.auth && typeof security.auth === "object" ? (security.auth as Record<string, unknown>) : {};
			const selectedType = typeof auth.selectedType === "string" ? auth.selectedType.trim() : "";
			const fallbackKey = typeof auth.apiKey === "string" ? auth.apiKey : "";
			const protocolMap =
				doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)
					? (doc.providerProtocol as Record<string, unknown>)
					: {};
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? (doc.modelProviders as Record<string, unknown>)
					: {};

			const providers: EngineProviderRecord[] = [];
			for (const [id, rawList] of Object.entries(mp)) {
				if (!Array.isArray(rawList)) continue;
				const entries = rawList.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
				if (entries.length === 0) continue;
				const first = entries[0]!;
				const baseUrl = typeof first.baseUrl === "string" ? first.baseUrl : "";
				const apiKey = typeof first.apiKey === "string" ? first.apiKey : selectedType === id ? fallbackKey : "";
				const envKey = typeof first.envKey === "string" && first.envKey.trim() !== "" ? first.envKey.trim() : undefined;
				const proto = typeof protocolMap[id] === "string" ? protocolMap[id] : id;
				const wireApi = typeof first.wireApi === "string" ? first.wireApi : "";
				const api: EngineProviderApi =
					proto === "anthropic"
						? "anthropic-messages"
						: wireApi === "responses"
							? "openai-responses"
							: "openai-completions";
				const models: EngineProviderModel[] = [];
				for (const item of entries) {
					const mid = typeof item.id === "string" ? item.id.trim() : "";
					if (!mid) continue;
					const mname = typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : undefined;
					models.push(mname && mname !== mid ? { id: mid, name: mname } : { id: mid });
				}
				providers.push({
					id,
					api,
					baseUrl,
					hasKey: apiKey.trim() !== "" || Boolean(envKey && process.env[envKey]),
					keyHint: maskKey(apiKey),
					apiKeyEnv: envKey,
					models,
					active: selectedType === id || (defaultModel !== null && models.some((m) => m.id === defaultModel)),
					source: "native",
				});
			}
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const doc = readJsonObject(settingsFile);
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? ({ ...(doc.modelProviders as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const protocolMap =
				doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)
					? ({ ...(doc.providerProtocol as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			const prevKey = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevArr = Array.isArray(mp[prevKey]) ? (mp[prevKey] as Array<Record<string, unknown>>) : [];
			const existingKey = typeof prevArr[0]?.apiKey === "string" ? prevArr[0].apiKey : undefined;
			const apiKey = input.apiKey ?? existingKey;

			if (input.previousId && input.previousId !== input.id) {
				delete mp[input.previousId];
				delete protocolMap[input.previousId];
			}

			const entries = input.models.map((m) => {
				const item: Record<string, unknown> = {
					id: m.id,
					name: m.name ?? m.id,
					baseUrl: input.baseUrl,
				};
				if (apiKey) item.apiKey = apiKey;
				if (input.apiKeyEnv) item.envKey = input.apiKeyEnv;
				if (input.api === "openai-responses") item.wireApi = "responses";
				return item;
			});
			mp[input.id] = entries;

			if (!QWEN_BUILTIN_PROTOCOLS.has(input.id)) {
				protocolMap[input.id] = input.api === "anthropic-messages" ? "anthropic" : "openai";
			}

			const nextDoc: Record<string, unknown> = { ...doc, modelProviders: mp };
			if (Object.keys(protocolMap).length > 0) nextDoc.providerProtocol = protocolMap;

			if (input.setAsDefault) {
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				const prevModel =
					doc.model && typeof doc.model === "object" && !Array.isArray(doc.model)
						? ({ ...(doc.model as Record<string, unknown>) } as Record<string, unknown>)
						: {};
				if (chosen) nextDoc.model = { ...prevModel, name: chosen };
				const prevSec =
					doc.security && typeof doc.security === "object" && !Array.isArray(doc.security)
						? ({ ...(doc.security as Record<string, unknown>) } as Record<string, unknown>)
						: {};
				const prevAuth =
					prevSec.auth && typeof prevSec.auth === "object" && !Array.isArray(prevSec.auth)
						? ({ ...(prevSec.auth as Record<string, unknown>) } as Record<string, unknown>)
						: {};
				const nextAuth: Record<string, unknown> = { ...prevAuth, selectedType: input.id };
				if (apiKey) nextAuth.apiKey = apiKey;
				nextDoc.security = { ...prevSec, auth: nextAuth };
			}
			writeJsonAtomic(settingsFile, nextDoc, 0o600);
		},

		async remove(providerId: string) {
			if (!existsSync(settingsFile)) return false;
			const doc = readJsonObject(settingsFile);
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? ({ ...(doc.modelProviders as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (!(providerId in mp)) return false;
			delete mp[providerId];
			const nextDoc: Record<string, unknown> = { ...doc, modelProviders: mp };
			if (doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)) {
				const protocolMap = { ...(doc.providerProtocol as Record<string, unknown>) };
				delete protocolMap[providerId];
				nextDoc.providerProtocol = protocolMap;
			}
			writeJsonAtomic(settingsFile, nextDoc, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const doc = readJsonObject(settingsFile);
			const prevModel =
				doc.model && typeof doc.model === "object" && !Array.isArray(doc.model)
					? ({ ...(doc.model as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevSec =
				doc.security && typeof doc.security === "object" && !Array.isArray(doc.security)
					? ({ ...(doc.security as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevAuth =
				prevSec.auth && typeof prevSec.auth === "object" && !Array.isArray(prevSec.auth)
					? ({ ...(prevSec.auth as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? (doc.modelProviders as Record<string, unknown>)
					: {};
			const provList = Array.isArray(mp[providerId]) ? (mp[providerId] as Array<Record<string, unknown>>) : [];
			const apiKey = typeof provList[0]?.apiKey === "string" ? provList[0].apiKey : undefined;
			const nextAuth: Record<string, unknown> = { ...prevAuth, selectedType: providerId };
			if (apiKey) nextAuth.apiKey = apiKey;
			writeJsonAtomic(
				settingsFile,
				{
					...doc,
					model: { ...prevModel, name: modelId },
					security: { ...prevSec, auth: nextAuth },
				},
				0o600,
			);
		},

		async readSecretKey(providerId: string) {
			const doc = readJsonObject(settingsFile);
			const mp = doc.modelProviders && typeof doc.modelProviders === "object" ? (doc.modelProviders as Record<string, unknown>) : {};
			const arr = Array.isArray(mp[providerId]) ? (mp[providerId] as Array<Record<string, unknown>>) : [];
			const inline = typeof arr[0]?.apiKey === "string" ? arr[0].apiKey.trim() : "";
			if (inline) return inline;
			const envKey = typeof arr[0]?.envKey === "string" ? arr[0].envKey.trim() : "";
			if (envKey && process.env[envKey]) return process.env[envKey];
			const sec = doc.security && typeof doc.security === "object" ? (doc.security as Record<string, unknown>) : {};
			const auth = sec.auth && typeof sec.auth === "object" ? (sec.auth as Record<string, unknown>) : {};
			return typeof auth.apiKey === "string" && auth.apiKey.trim() !== "" ? auth.apiKey.trim() : undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 4. Cline（纯原生读写 `~/.cline/data/globalState.json` 与 `~/.cline/data/secrets.json`）
// ---------------------------------------------------------------------------

export function createClineProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const globalStateFile = join(home, ".cline", "data", "globalState.json");
	const secretsFile = join(home, ".cline", "data", "secrets.json");

	return {
		engine: "cline",
		editable: true,
		configPath: () => displayPath(globalStateFile),
		note: "直接读写 Cline 原生配置（~/.cline/data/globalState.json 与 secrets.json），支持 OpenAI 兼容与 Anthropic 协议。",
		noteEn: "Directly reads and writes ~/.cline/data/globalState.json & secrets.json (OpenAI compatible / Anthropic).",
		loginCommand: "cline auth",
		loginLabel: "终端配置 Cline 认证",
		loginLabelEn: "Run cline auth",
		needsReloadOnChange: true,

		async list() {
			const gs = readJsonObject(globalStateFile);
			const sec = readJsonObject(secretsFile);
			const activeProv = typeof gs.actModeApiProvider === "string" ? gs.actModeApiProvider : "";
			const providers: EngineProviderRecord[] = [];

			const openAiUrl = typeof gs.openAiBaseUrl === "string" ? gs.openAiBaseUrl.trim() : "";
			const openAiKey = typeof sec.openAiApiKey === "string" ? sec.openAiApiKey : "";
			const openAiModel =
				typeof gs.actModeOpenAiModelId === "string" && gs.actModeOpenAiModelId.trim() !== ""
					? gs.actModeOpenAiModelId.trim()
					: typeof gs.openAiModelId === "string" && gs.openAiModelId.trim() !== ""
						? gs.openAiModelId.trim()
						: "";
			if (openAiUrl || openAiKey || openAiModel) {
				providers.push({
					id: "openai",
					name: "OpenAI Compatible",
					api: "openai-completions",
					baseUrl: openAiUrl,
					hasKey: openAiKey.trim() !== "",
					keyHint: maskKey(openAiKey),
					models: openAiModel ? [{ id: openAiModel }] : [],
					active: activeProv === "openai" || (activeProv === "" && Boolean(openAiUrl)),
					source: "native",
				});
			}

			const anthropicUrl = typeof gs.anthropicBaseUrl === "string" ? gs.anthropicBaseUrl.trim() : "";
			const anthropicKey = typeof sec.apiKey === "string" ? sec.apiKey : "";
			const anthropicModel =
				typeof gs.actModeApiModelId === "string" && gs.actModeApiModelId.trim() !== ""
					? gs.actModeApiModelId.trim()
					: "";
			if (anthropicUrl || anthropicKey || (activeProv === "anthropic" && anthropicModel)) {
				providers.push({
					id: "anthropic",
					name: "Anthropic",
					api: "anthropic-messages",
					baseUrl: anthropicUrl || "https://api.anthropic.com",
					hasKey: anthropicKey.trim() !== "",
					keyHint: maskKey(anthropicKey),
					models: anthropicModel ? [{ id: anthropicModel }] : [],
					active: activeProv === "anthropic",
					source: "native",
				});
			}

			const defaultModel =
				activeProv === "anthropic" ? (anthropicModel || null) : (openAiModel || anthropicModel || null);
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const gs = readJsonObject(globalStateFile);
			const sec = readJsonObject(secretsFile);
			const chosen = input.defaultModelId ?? input.models[0]?.id ?? "";
			const isAnthropic = input.api === "anthropic-messages";

			if (isAnthropic) {
				gs.anthropicBaseUrl = input.baseUrl;
				if (chosen) {
					gs.planModeApiModelId = chosen;
					gs.actModeApiModelId = chosen;
				}
				if (input.apiKey) sec.apiKey = input.apiKey;
				if (input.setAsDefault || !gs.actModeApiProvider) {
					gs.planModeApiProvider = "anthropic";
					gs.actModeApiProvider = "anthropic";
				}
			} else {
				gs.openAiBaseUrl = input.baseUrl;
				if (chosen) {
					gs.openAiModelId = chosen;
					gs.planModeOpenAiModelId = chosen;
					gs.actModeOpenAiModelId = chosen;
				}
				if (input.apiKey) sec.openAiApiKey = input.apiKey;
				if (input.setAsDefault || !gs.actModeApiProvider) {
					gs.planModeApiProvider = "openai";
					gs.actModeApiProvider = "openai";
				}
			}
			writeJsonAtomic(globalStateFile, gs);
			writeJsonAtomic(secretsFile, sec, 0o600);
		},

		async remove(providerId: string) {
			if (!existsSync(globalStateFile) && !existsSync(secretsFile)) return false;
			const gs = readJsonObject(globalStateFile);
			const sec = readJsonObject(secretsFile);
			if (providerId === "anthropic") {
				const had = Boolean(gs.anthropicBaseUrl || sec.apiKey || gs.actModeApiModelId);
				if (!had) return false;
				delete gs.anthropicBaseUrl;
				delete gs.planModeApiModelId;
				delete gs.actModeApiModelId;
				delete sec.apiKey;
				if (gs.actModeApiProvider === "anthropic") {
					delete gs.actModeApiProvider;
					delete gs.planModeApiProvider;
				}
			} else {
				const had = Boolean(gs.openAiBaseUrl || sec.openAiApiKey || gs.openAiModelId || gs.actModeOpenAiModelId);
				if (!had) return false;
				delete gs.openAiBaseUrl;
				delete gs.openAiModelId;
				delete gs.planModeOpenAiModelId;
				delete gs.actModeOpenAiModelId;
				delete sec.openAiApiKey;
				if (gs.actModeApiProvider === "openai") {
					delete gs.actModeApiProvider;
					delete gs.planModeApiProvider;
				}
			}
			writeJsonAtomic(globalStateFile, gs);
			writeJsonAtomic(secretsFile, sec, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const gs = readJsonObject(globalStateFile);
			if (providerId === "anthropic") {
				gs.planModeApiProvider = "anthropic";
				gs.actModeApiProvider = "anthropic";
				gs.planModeApiModelId = modelId;
				gs.actModeApiModelId = modelId;
			} else {
				gs.planModeApiProvider = "openai";
				gs.actModeApiProvider = "openai";
				gs.openAiModelId = modelId;
				gs.planModeOpenAiModelId = modelId;
				gs.actModeOpenAiModelId = modelId;
			}
			writeJsonAtomic(globalStateFile, gs);
		},

		async readSecretKey(providerId: string) {
			const sec = readJsonObject(secretsFile);
			const raw = providerId === "anthropic" ? sec.apiKey : sec.openAiApiKey;
			return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
		},
	};
}
