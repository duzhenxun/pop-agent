import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	displayPath,
	envVarNameFor,
	maskKey,
	readJsonObject,
	writeJsonAtomic,
} from "./helpers.js";
import { readFreehandChatGptAuth, readFreehandChatGptModels } from "../../engine/freehand-config.js";
import type {
	EngineProviderAdapter,
	EngineProviderApi,
	EngineProviderInput,
	EngineProviderModel,
	EngineProviderRecord,
	PiImportCandidate,
	PiImportPlan,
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
			const nextOpts: Record<string, unknown> = { ...prevOpts };
			if (input.baseUrl && !/\{[^}]+\}/.test(input.baseUrl)) {
				nextOpts.baseURL = input.baseUrl;
			} else if (input.useBuiltinCatalog) {
				delete nextOpts.baseURL;
			}
			if (apiKey) nextOpts.apiKey = apiKey;

			const nativeNpm =
				input.useBuiltinCatalog && input.id === "google-vertex"
					? "@ai-sdk/google-vertex"
					: input.useBuiltinCatalog && input.id === "google"
						? "@ai-sdk/google"
						: input.api === "anthropic-messages"
							? "@ai-sdk/anthropic"
							: "@ai-sdk/openai-compatible";

			provMap[input.id] = {
				...prevEntry,
				npm: nativeNpm,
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

		resolvePiImport(source: PiImportCandidate): PiImportPlan {
			if (source.isOAuth) {
				return {
					importable: false,
					...(source.api ? { rawApi: source.api } : {}),
					blockedReason: "OAuth 订阅凭据无法导出为静态 API Key，请在 Opencode 中原生登录或填写独立 Key",
					blockedReasonEn: "OAuth subscription tokens cannot be exported as a static API key.",
				};
			}
			if (source.id === "google" || source.api === "google-generative-ai") {
				return {
					importable: true,
					targetId: "google",
					api: "openai-completions",
					baseUrl: source.baseUrl,
					useBuiltinCatalog: true,
					modeBadge: "Opencode 原生 @ai-sdk/google",
					modeBadgeEn: "Opencode native @ai-sdk/google",
				};
			}
			if (source.id === "google-vertex" || source.api === "google-vertex") {
				return {
					importable: true,
					targetId: "google-vertex",
					api: "openai-completions",
					baseUrl: "",
					useBuiltinCatalog: true,
					modeBadge: "Opencode 原生 @ai-sdk/google-vertex",
					modeBadgeEn: "Opencode native @ai-sdk/google-vertex",
				};
			}
			const raw = (source.api ?? "").trim();
			if (raw === "anthropic-messages" || raw === "anthropic") {
				return { importable: true, api: "anthropic-messages", baseUrl: source.baseUrl };
			}
			if (raw === "" || raw === "openai-completions" || raw === "openai-responses" || raw === "responses") {
				if (/\{[^}]+\}/.test(source.baseUrl)) {
					return {
						importable: false,
						blockedReason: "Base URL 含未展开占位符，请切换到「自己输入」填写具体端点",
						blockedReasonEn: "Base URL contains an unresolved placeholder.",
					};
				}
				return {
					importable: true,
					api: raw === "openai-responses" || raw === "responses" ? "openai-responses" : "openai-completions",
					baseUrl: source.baseUrl,
				};
			}
			return {
				importable: false,
				rawApi: raw,
				blockedReason: `Opencode 未内置协议「${raw}」，无法直接导入`,
				blockedReasonEn: `Opencode does not include built-in support for protocol "${raw}".`,
			};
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

// ---------------------------------------------------------------------------
// 5. FreeHand（纯原生读写 `~/.freehand/config.json` 与 `~/.freehand/auth.json`）
// ---------------------------------------------------------------------------

function freehandProviderToApi(raw: unknown): EngineProviderApi {
	if (raw === "anthropic") return "anthropic-messages";
	if (raw === "openai-chat") return "openai-completions";
	return "openai-responses";
}

function apiToFreehandProvider(api: EngineProviderApi | undefined): "openai-responses" | "anthropic" | "openai-chat" {
	if (api === "anthropic-messages") return "anthropic";
	if (api === "openai-completions") return "openai-chat";
	return "openai-responses";
}

function freehandDefaultBaseUrl(fhProvider: string): string {
	return fhProvider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1";
}

function freehandDefaultKeyEnv(fhProvider: string, providerId: string): string {
	if (fhProvider === "anthropic") return "ANTHROPIC_API_KEY";
	if (fhProvider === "openai-responses") return "OPENAI_API_KEY";
	if (providerId === "openai" || providerId === "openai-chat") return "OPENAI_API_KEY";
	return envVarNameFor("freehand", providerId);
}

function readFreehandApiKeys(authFile: string): Record<string, string> {
	const auth = readJsonObject(authFile);
	const raw = auth.api_keys;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v === "string" && v.trim() !== "") out[k] = v.trim();
	}
	return out;
}

export function createFreehandProviderAdapter(options: { home?: string; freehandHome?: string | null } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const freehandDir = options.freehandHome?.trim() || process.env.FREEHAND_HOME?.trim() || join(home, ".freehand");
	const configFile = join(freehandDir, "config.json");
	const authFile = join(freehandDir, "auth.json");
	const modelsFile = join(freehandDir, "models.json");

	const buildRecord = (
		id: string,
		name: string | undefined,
		cfg: Record<string, unknown>,
		rawModels: unknown,
		apiKeys: Record<string, string>,
		active: boolean,
	): EngineProviderRecord => {
		const fhProv = typeof cfg.provider === "string" && cfg.provider.trim() ? cfg.provider.trim() : "openai-responses";
		const api = freehandProviderToApi(fhProv);
		const baseUrl =
			typeof cfg.api_base === "string" && cfg.api_base.trim() ? cfg.api_base.trim() : freehandDefaultBaseUrl(fhProv);
		const keyEnv =
			typeof cfg.api_key_env === "string" && cfg.api_key_env.trim()
				? cfg.api_key_env.trim()
				: freehandDefaultKeyEnv(fhProv, id);
		const savedKey = apiKeys[keyEnv] ?? process.env[keyEnv] ?? "";
		const modelId = typeof cfg.model === "string" && cfg.model.trim() ? cfg.model.trim() : "";
		const models: EngineProviderModel[] = [];
		const seen = new Set<string>();
		const pushModel = (value: unknown) => {
			if (typeof value !== "string") return;
			const trimmed = value.trim();
			if (!trimmed || seen.has(trimmed)) return;
			seen.add(trimmed);
			models.push({ id: trimmed });
		};
		if (Array.isArray(rawModels)) {
			for (const item of rawModels) pushModel(item);
		}
		pushModel(modelId);
		return {
			id,
			name: name && name.trim() ? name.trim() : id,
			api,
			baseUrl,
			hasKey: savedKey.trim() !== "",
			keyHint: maskKey(savedKey),
			apiKeyEnv: keyEnv,
			models,
			active,
			source: "native",
		};
	};

	const syncTopLevel = (doc: Record<string, unknown>, connCfg: Record<string, unknown>): void => {
		const keys = ["provider", "model", "api_base", "api_key_env", "auth"] as const;
		for (const k of keys) {
			if (connCfg[k] !== undefined && connCfg[k] !== "") doc[k] = connCfg[k];
			else delete doc[k];
		}
	};

	return {
		engine: "freehand",
		editable: true,
		configPath: () => displayPath(configFile),
		note: "FreeHand 本身无独立账号，直接读写 ~/.freehand/config.json 与 auth.json：用 API Key / 第三方服务商直接点下方「新增服务商」或「一键导入」即可；用 ChatGPT Plus/Pro 订阅再点右上角登录。",
		noteEn:
			"FreeHand has no separate account and uses ~/.freehand/config.json & auth.json directly: use Add Provider / Import below for API keys, or Sign in with ChatGPT for a ChatGPT Plus/Pro subscription.",
		loginCommand: "freehand login",
		loginLabel: "ChatGPT 订阅登录",
		loginLabelEn: "Sign in with ChatGPT",
		needsReloadOnChange: true,

		async list() {
			const doc = readJsonObject(configFile);
			const apiKeys = readFreehandApiKeys(authFile);
			const chatgpt = readFreehandChatGptAuth(authFile);
			const providers: EngineProviderRecord[] = [];
			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? (doc.connections as Record<string, unknown>)
					: null;
			const activeId = typeof doc.active_connection === "string" ? doc.active_connection : "";

			let hasChatGptConn = false;
			if (connections !== null) {
				for (const [id, rawEntry] of Object.entries(connections)) {
					if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
					const entry = rawEntry as { name?: unknown; config?: unknown; models?: unknown };
					const cfg =
						entry.config && typeof entry.config === "object" && !Array.isArray(entry.config)
							? (entry.config as Record<string, unknown>)
							: {};
					if (id === "chatgpt" || cfg.auth === "chatgpt") {
						hasChatGptConn = true;
						const models = [...new Set([...(Array.isArray(entry.models) ? entry.models : []), ...readFreehandChatGptModels(modelsFile)])];
						const rec = buildRecord(id, typeof entry.name === "string" ? entry.name : id, cfg, models, apiKeys, id === activeId);
						if (chatgpt.signedIn) {
							rec.hasKey = true;
							rec.keyHint = chatgpt.email ? `ChatGPT · ${chatgpt.email}` : "ChatGPT OAuth";
						}
						providers.push(rec);
						continue;
					}
					providers.push(
						buildRecord(id, typeof entry.name === "string" ? entry.name : id, cfg, entry.models, apiKeys, id === activeId),
					);
				}
			} else if (doc.provider || doc.api_base || doc.model || doc.api_key_env || Object.keys(apiKeys).length > 0) {
				const fhProv = typeof doc.provider === "string" && doc.provider.trim() ? doc.provider.trim() : "openai-responses";
				const id = fhProv === "anthropic" ? "anthropic" : fhProv === "openai-chat" ? "openai-chat" : "openai";
				providers.push(buildRecord(id, id, doc, undefined, apiKeys, true));
			}

			if (chatgpt.signedIn && !hasChatGptConn) {
				const chatgptModels = readFreehandChatGptModels(modelsFile).map((id) => ({ id }));
				const isChatGptActive =
					(!doc.provider || doc.provider === "openai-responses") &&
					(doc.auth === "chatgpt" || (!doc.api_base && !doc.api_key_env));
				providers.unshift({
					id: "chatgpt",
					name: chatgpt.email ? `ChatGPT (${chatgpt.email})` : "ChatGPT",
					api: "openai-responses",
					baseUrl: "https://api.openai.com/v1",
					hasKey: true,
					keyHint: "ChatGPT OAuth",
					models: chatgptModels,
					active: isChatGptActive,
					source: "native",
				});
			}

			const defaultModel = typeof doc.model === "string" && doc.model.trim() ? doc.model.trim() : null;
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const doc = readJsonObject(configFile);
			const fhProv = apiToFreehandProvider(input.api);
			const keyEnv = input.apiKeyEnv?.trim() || freehandDefaultKeyEnv(fhProv, input.id);
			const chosen = input.defaultModelId ?? input.models[0]?.id ?? "";

			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? { ...(doc.connections as Record<string, unknown>) }
					: {};
			if (input.previousId && input.previousId !== input.id) {
				delete connections[input.previousId];
				if (doc.active_connection === input.previousId) doc.active_connection = input.id;
			}

			const modelIds = [...new Set(input.models.map((m) => m.id.trim()).filter(Boolean))];
			if (chosen && !modelIds.includes(chosen)) modelIds.unshift(chosen);
			const connConfig: Record<string, unknown> = {
				provider: fhProv,
				api_base: input.baseUrl,
				api_key_env: keyEnv,
				auth: "api_key",
				...(chosen ? { model: chosen } : {}),
			};
			connections[input.id] = {
				name: input.name?.trim() || input.id,
				...(modelIds.length > 0 ? { models: modelIds } : {}),
				config: connConfig,
			};
			doc.connections = connections;

			const shouldActivate =
				input.setAsDefault === true ||
				!doc.active_connection ||
				doc.active_connection === input.id;
			if (shouldActivate) {
				doc.active_connection = input.id;
				syncTopLevel(doc, connConfig);
			}
			writeJsonAtomic(configFile, doc);

			if (input.apiKey) {
				const auth = readJsonObject(authFile);
				const apiKeys =
					auth.api_keys && typeof auth.api_keys === "object" && !Array.isArray(auth.api_keys)
						? { ...(auth.api_keys as Record<string, unknown>) }
						: {};
				apiKeys[keyEnv] = input.apiKey;
				auth.api_keys = apiKeys;
				writeJsonAtomic(authFile, auth, 0o600);
			}
		},

		async remove(providerId: string) {
			if (!existsSync(configFile)) return false;
			const doc = readJsonObject(configFile);
			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? { ...(doc.connections as Record<string, unknown>) }
					: null;
			if (connections && providerId in connections) {
				const removedEntry = connections[providerId] as { config?: Record<string, unknown> } | undefined;
				const removedEnv =
					typeof removedEntry?.config?.api_key_env === "string" ? removedEntry.config.api_key_env.trim() : "";
				delete connections[providerId];
				doc.connections = connections;
				if (doc.active_connection === providerId) {
					const remainingIds = Object.keys(connections);
					const nextId = remainingIds[0];
					if (nextId) {
						doc.active_connection = nextId;
						const nextEntry = connections[nextId] as { config?: Record<string, unknown> } | undefined;
						if (nextEntry?.config) syncTopLevel(doc, nextEntry.config);
					} else {
						delete doc.active_connection;
						syncTopLevel(doc, {});
					}
				}
				writeJsonAtomic(configFile, doc);
				const stillUsed =
					removedEnv !== "" &&
					Object.values(connections).some((entry) => {
						const cfg = (entry as { config?: Record<string, unknown> } | undefined)?.config;
						return typeof cfg?.api_key_env === "string" && cfg.api_key_env.trim() === removedEnv;
					});
				if (removedEnv && !stillUsed && existsSync(authFile)) {
					const auth = readJsonObject(authFile);
					if (auth.api_keys && typeof auth.api_keys === "object" && !Array.isArray(auth.api_keys)) {
						const nextKeys = { ...(auth.api_keys as Record<string, unknown>) };
						if (removedEnv in nextKeys) {
							delete nextKeys[removedEnv];
							auth.api_keys = nextKeys;
							writeJsonAtomic(authFile, auth, 0o600);
						}
					}
				}
				return true;
			}
			const hadFlat = Boolean(doc.provider || doc.api_base || doc.model || doc.api_key_env);
			if (!hadFlat) return false;
			syncTopLevel(doc, {});
			writeJsonAtomic(configFile, doc);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const doc = readJsonObject(configFile);
			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? { ...(doc.connections as Record<string, unknown>) }
					: null;
			if (connections && providerId in connections) {
				const entry = connections[providerId] as { name?: string; models?: unknown; config?: Record<string, unknown> };
				const existingModels = Array.isArray(entry?.models)
					? entry.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
					: [];
				const nextModels = existingModels.includes(modelId) ? existingModels : [...existingModels, modelId];
				const nextCfg: Record<string, unknown> = { ...entry?.config, model: modelId };
				connections[providerId] = { name: entry?.name || providerId, models: nextModels, config: nextCfg };
				doc.connections = connections;
				doc.active_connection = providerId;
				syncTopLevel(doc, nextCfg);
			} else {
				doc.model = modelId;
			}
			writeJsonAtomic(configFile, doc);
		},

		async readSecretKey(providerId: string) {
			const doc = readJsonObject(configFile);
			const apiKeys = readFreehandApiKeys(authFile);
			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? (doc.connections as Record<string, unknown>)
					: null;
			const entry = connections?.[providerId] as { config?: Record<string, unknown> } | undefined;
			const cfg = entry?.config ?? doc;
			const fhProv = typeof cfg.provider === "string" ? cfg.provider : "openai-responses";
			const keyEnv =
				typeof cfg.api_key_env === "string" && cfg.api_key_env.trim()
					? cfg.api_key_env.trim()
					: freehandDefaultKeyEnv(fhProv, providerId);
			const raw = apiKeys[keyEnv] ?? process.env[keyEnv];
			return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
		},

		resolvePiImport(source: PiImportCandidate): PiImportPlan {
			if (source.isOAuth) {
				return {
					importable: false,
					...(source.api ? { rawApi: source.api } : {}),
					blockedReason: "OAuth 订阅凭据无法导出为静态 API Key，请在 FreeHand 中原生登录或填写独立 Key",
					blockedReasonEn: "OAuth subscription tokens cannot be exported as a static API key.",
				};
			}
			const raw = (source.api ?? "").trim();
			if (raw === "google-generative-ai" || source.id === "google") {
				return {
					importable: true,
					targetId: "gemini",
					api: "openai-completions",
					baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
					modeBadge: "适配 FreeHand Gemini 端点",
					modeBadgeEn: "Adapted to FreeHand Gemini endpoint",
				};
			}
			if (raw === "google-vertex" || source.id === "google-vertex") {
				return {
					importable: false,
					rawApi: raw || "google-vertex",
					blockedReason: "FreeHand 的 Vertex AI 仅支持 gcloud 账号登录（freehand login vertex），不支持导入 Vertex API Key",
					blockedReasonEn: "FreeHand Vertex AI uses gcloud sign-in (`freehand login vertex`), not a Vertex API key.",
				};
			}
			if (/\{[^}]+\}/.test(source.baseUrl)) {
				return {
					importable: false,
					...(raw ? { rawApi: raw } : {}),
					blockedReason: "Base URL 含未展开占位符，请切换到「自己输入」填写具体端点",
					blockedReasonEn: "Base URL contains an unresolved placeholder.",
				};
			}
			if (raw === "anthropic-messages" || raw === "anthropic") {
				return { importable: true, api: "anthropic-messages", baseUrl: source.baseUrl };
			}
			if (raw === "" || raw === "openai-completions" || raw === "openai-responses" || raw === "responses") {
				return {
					importable: true,
					api: raw === "openai-responses" || raw === "responses" ? "openai-responses" : "openai-completions",
					baseUrl: source.baseUrl,
				};
			}
			return {
				importable: false,
				rawApi: raw,
				blockedReason: `FreeHand 未内置协议「${raw}」，无法直接导入`,
				blockedReasonEn: `FreeHand does not support protocol "${raw}".`,
			};
		},
	};
}
