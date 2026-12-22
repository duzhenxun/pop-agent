import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	displayPath,
	envVarNameFor,
	maskKey,
	readJsonObject,
	readJsonObjectStrict,
	writeJsonAtomic,
} from "./helpers.js";
import { readFreehandChatGptAuth, readFreehandChatGptModels } from "../../engine/freehand-config.js";
import { importNodeSqlite } from "../../util/sqlite.js";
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
// 1. Opencode (`~/.config/opencode/opencode.jsonc` / `opencode.json` + v2 `opencode.db`)
// ---------------------------------------------------------------------------

function opencodePkgToApi(pkg: string): EngineProviderApi {
	const cleaned = pkg.replace(/^aisdk:/, "").trim().toLowerCase();
	if (cleaned.includes("anthropic")) return "anthropic-messages";
	if (cleaned === "@ai-sdk/openai" || cleaned.endsWith("/openai")) return "openai-responses";
	return "openai-completions";
}

function apiToOpencodeNpm(input: EngineProviderInput): string {
	if (input.useBuiltinCatalog && input.id === "google-vertex") return "@ai-sdk/google-vertex";
	if (input.useBuiltinCatalog && input.id === "google") return "@ai-sdk/google";
	if (input.api === "anthropic-messages") return "@ai-sdk/anthropic";
	if (input.api === "openai-responses") return "@ai-sdk/openai";
	return "@ai-sdk/openai-compatible";
}

async function readOpencodeDbCredentialIds(dbFile: string): Promise<{
	hasCredentialTable: boolean;
	creds: Array<{ id: string; label?: string; kind: "oauth" | "api" }>;
}> {
	if (!existsSync(dbFile)) return { hasCredentialTable: false, creds: [] };
	try {
		const { DatabaseSync } = await importNodeSqlite();
		const db = new DatabaseSync(dbFile, { readOnly: true });
		try {
			try {
				db.exec("PRAGMA busy_timeout = 500");
			} catch {
				// ignore
			}
			const creds: Array<{ id: string; label?: string; kind: "oauth" | "api" }> = [];
			const seen = new Set<string>();
			let hasCredentialTable = false;
			try {
				const rows = db
					.prepare(
						"SELECT integration_id, label, method_id, active, json_extract(value, '$.type') AS val_type FROM credential WHERE integration_id IS NOT NULL",
					)
					.all() as Array<{
					integration_id?: unknown;
					label?: unknown;
					method_id?: unknown;
					active?: unknown;
					val_type?: unknown;
				}>;
				hasCredentialTable = true;
				for (const row of rows) {
					// Opencode v2 退出登录或停用凭据时把 active 置为 null/0，只展示 active = 1 的已激活凭据
					if (row.active !== 1 && row.active !== true) continue;
					const id = typeof row.integration_id === "string" ? row.integration_id.trim() : "";
					if (!id || seen.has(id)) continue;
					seen.add(id);
					const label = typeof row.label === "string" && row.label.trim() !== "" ? row.label.trim() : undefined;
					const method = typeof row.method_id === "string" ? row.method_id.toLowerCase() : "";
					const valType = typeof row.val_type === "string" ? row.val_type.toLowerCase() : "";
					creds.push({ id, label, kind: method.includes("oauth") || valType === "oauth" ? "oauth" : "api" });
				}
			} catch {
				// table may not exist on v1 installs
			}
			try {
				const stateRows = db
					.prepare("SELECT active_account_id FROM account_state WHERE active_account_id IS NOT NULL LIMIT 1")
					.all() as Array<{ active_account_id?: unknown }>;
				if (stateRows.length > 0 && !seen.has("opencode")) {
					creds.push({ id: "opencode", label: "OpenCode Console", kind: "oauth" });
				}
			} catch {
				// ignore when account_state table does not exist
			}
			return { hasCredentialTable, creds };
		} finally {
			db.close();
		}
	} catch {
		return { hasCredentialTable: false, creds: [] };
	}
}

export function createOpencodeProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const resolveConfigDir = (): string => {
		if (!options.home && process.env.XDG_CONFIG_HOME?.trim()) {
			return join(process.env.XDG_CONFIG_HOME.trim(), "opencode");
		}
		return join(home, ".config", "opencode");
	};
	const resolveDataDir = (): string => {
		if (!options.home && process.env.XDG_DATA_HOME?.trim()) {
			return join(process.env.XDG_DATA_HOME.trim(), "opencode");
		}
		return join(home, ".local", "share", "opencode");
	};
	const resolveFile = (): string => {
		const dir = resolveConfigDir();
		const jsonc = join(dir, "opencode.jsonc");
		if (existsSync(jsonc)) return jsonc;
		const json = join(dir, "opencode.json");
		if (existsSync(json)) return json;
		return jsonc;
	};
	const isV2Doc = (doc: Record<string, unknown>): boolean =>
		!doc.provider && Boolean(doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers));
	const readDefaultModelFromDoc = (doc: Record<string, unknown>): string | null => {
		if (typeof doc.model === "string" && doc.model.trim() !== "") return doc.model.trim();
		if (doc.model && typeof doc.model === "object" && !Array.isArray(doc.model)) {
			const m = doc.model as { providerID?: unknown; model?: unknown };
			if (typeof m.providerID === "string" && typeof m.model === "string" && m.providerID.trim() && m.model.trim()) {
				return `${m.providerID.trim()}/${m.model.trim()}`;
			}
			if (typeof m.model === "string" && m.model.trim()) return m.model.trim();
		}
		return null;
	};

	return {
		engine: "opencode",
		editable: true,
		configPath: () => displayPath(resolveFile()),
		note: "直接读写 Opencode 原生配置（兼容 v1 provider 与 v2 providers 格式），并只读展示 auth.json / opencode.db 里的已登录凭据。",
		noteEn: "Reads and writes Opencode native config (v1 & v2 formats) and shows read-only auth.json / opencode.db credentials.",
		loginCommand: "opencode auth login",
		loginLabel: "终端登录 Opencode",
		loginLabelEn: "Login Opencode",
		needsReloadOnChange: true,

		async list() {
			const file = resolveFile();
			const doc = readJsonObject(file);
			const defaultModel = readDefaultModelFromDoc(doc);
			const activeProv = defaultModel?.includes("/") ? defaultModel.split("/")[0] : null;
			const v2 = isV2Doc(doc);
			const provMap =
				(v2 ? doc.providers : doc.provider) &&
				typeof (v2 ? doc.providers : doc.provider) === "object" &&
				!Array.isArray(v2 ? doc.providers : doc.provider)
					? ((v2 ? doc.providers : doc.provider) as Record<string, unknown>)
					: {};

			const providers: EngineProviderRecord[] = [];
			const seenIds = new Set<string>();
			for (const [id, entry] of Object.entries(provMap)) {
				if (!entry || typeof entry !== "object") continue;
				seenIds.add(id);
				const rec = entry as Record<string, unknown>;
				const rawOpts = v2 ? (rec.settings ?? rec.options) : (rec.options ?? rec.settings);
				const opts =
					rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)
						? (rawOpts as Record<string, unknown>)
						: {};
				const baseUrl =
					typeof opts.baseURL === "string"
						? opts.baseURL
						: typeof opts.baseUrl === "string"
							? opts.baseUrl
							: "";
				const apiKey = typeof opts.apiKey === "string" ? opts.apiKey : "";
				const pkgName =
					typeof rec.npm === "string"
						? rec.npm
						: typeof rec.package === "string"
							? rec.package
							: "";
				const api = opencodePkgToApi(pkgName);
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

			// 只读合并凭据（绝不返回密钥原文）：
			// Opencode v2 已有 opencode.db credential 表时，以 opencode.db 中 active = 1 为准，不再回读旧版 v1 auth.json
			// （否则用户在 v2 里退出登录后，遗留的 v1 auth.json 会把已退出服务商重新挂出来）。
			const dataDir = resolveDataDir();
			const dbResult = await readOpencodeDbCredentialIds(join(dataDir, "opencode.db"));
			if (!dbResult.hasCredentialTable) {
				const authFile = join(dataDir, "auth.json");
				if (existsSync(authFile)) {
					const authDoc = readJsonObject(authFile);
					for (const [id, rawCred] of Object.entries(authDoc)) {
						if (seenIds.has(id) || !rawCred || typeof rawCred !== "object") continue;
						seenIds.add(id);
						const cred = rawCred as { type?: unknown };
						providers.push({
							id,
							name: id,
							api: "openai-completions",
							baseUrl: "",
							hasKey: true,
							keyHint: cred.type === "oauth" ? "OAuth (auth.json)" : "auth.json",
							models: [],
							active: activeProv === id,
							readOnly: true,
							source: "native",
						});
					}
				}
			}
			for (const cred of dbResult.creds) {
				if (seenIds.has(cred.id)) continue;
				seenIds.add(cred.id);
				providers.push({
					id: cred.id,
					name: cred.label ? `${cred.id} (${cred.label})` : cred.id,
					api: "openai-completions",
					baseUrl: "",
					hasKey: true,
					keyHint: cred.kind === "oauth" ? "OAuth (opencode.db)" : "opencode.db",
					models: [],
					active: activeProv === cred.id,
					readOnly: true,
					source: "native",
				});
			}
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const file = resolveFile();
			const doc = readJsonObjectStrict(file);
			const v2 = isV2Doc(doc);
			const provKey = v2 ? "providers" : "provider";
			const rawProvMap = doc[provKey];
			const provMap =
				rawProvMap && typeof rawProvMap === "object" && !Array.isArray(rawProvMap)
					? ({ ...(rawProvMap as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevId = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevEntry =
				provMap[prevId] && typeof provMap[prevId] === "object"
					? (provMap[prevId] as Record<string, unknown>)
					: {};
			const optsField = v2 ? "settings" : "options";
			const pkgField = v2 ? "package" : "npm";
			const prevOptsRaw = prevEntry[optsField] ?? prevEntry[v2 ? "options" : "settings"];
			const prevOpts =
				prevOptsRaw && typeof prevOptsRaw === "object"
					? (prevOptsRaw as Record<string, unknown>)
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

			const nativeNpm = apiToOpencodeNpm(input);
			const pkgValue = v2 ? `aisdk:${nativeNpm}` : nativeNpm;

			provMap[input.id] = {
				...prevEntry,
				[pkgField]: pkgValue,
				name: input.name ?? input.id,
				[optsField]: nextOpts,
				models: modelsObj,
			};

			const nextDoc: Record<string, unknown> = { ...doc, [provKey]: provMap };
			if (!nextDoc.$schema) nextDoc.$schema = "https://opencode.ai/config.json";
			if (input.setAsDefault) {
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) {
					nextDoc.model = v2 ? { providerID: input.id, model: chosen } : `${input.id}/${chosen}`;
				}
			}
			writeJsonAtomic(file, nextDoc, 0o600);
		},

		async remove(providerId: string) {
			const file = resolveFile();
			if (!existsSync(file)) return false;
			const doc = readJsonObjectStrict(file);
			const v2 = isV2Doc(doc);
			const provKey = v2 ? "providers" : "provider";
			const rawProvMap = doc[provKey];
			const provMap =
				rawProvMap && typeof rawProvMap === "object" && !Array.isArray(rawProvMap)
					? ({ ...(rawProvMap as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (!(providerId in provMap)) return false;
			delete provMap[providerId];
			const nextDoc: Record<string, unknown> = { ...doc, [provKey]: provMap };
			const defModel = readDefaultModelFromDoc(nextDoc);
			if (defModel && defModel.startsWith(`${providerId}/`)) {
				delete nextDoc.model;
			}
			writeJsonAtomic(file, nextDoc, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const file = resolveFile();
			const doc = readJsonObjectStrict(file);
			const v2 = isV2Doc(doc);
			const full = modelId.includes("/") ? modelId : `${providerId}/${modelId}`;
			let nextModel: unknown = full;
			if (v2) {
				const slash = full.indexOf("/");
				nextModel = slash > 0 ? { providerID: full.slice(0, slash), model: full.slice(slash + 1) } : { providerID: providerId, model: modelId };
			}
			writeJsonAtomic(file, { ...doc, model: nextModel }, 0o600);
		},

		async readSecretKey(providerId: string) {
			const doc = readJsonObject(resolveFile());
			const v2 = isV2Doc(doc);
			const rawProvMap = v2 ? doc.providers : doc.provider;
			const provMap = rawProvMap && typeof rawProvMap === "object" ? (rawProvMap as Record<string, unknown>) : {};
			const entry = provMap[providerId] && typeof provMap[providerId] === "object" ? (provMap[providerId] as Record<string, unknown>) : {};
			const rawOpts = v2 ? (entry.settings ?? entry.options) : (entry.options ?? entry.settings);
			const opts = rawOpts && typeof rawOpts === "object" ? (rawOpts as Record<string, unknown>) : {};
			if (typeof opts.apiKey === "string" && opts.apiKey.trim() !== "") return opts.apiKey.trim();
			// 若只配在 auth.json，服务端内部可读用于拉模型/测速
			const authDoc = readJsonObject(join(resolveDataDir(), "auth.json"));
			const cred = authDoc[providerId];
			if (cred && typeof cred === "object" && typeof (cred as { key?: unknown }).key === "string") {
				const k = (cred as { key: string }).key.trim();
				if (k) return k;
			}
			return undefined;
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
	const claudeDir = options.home
		? join(options.home, ".claude")
		: process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
	const settingsFile = join(claudeDir, "settings.json");

	const CLAUDE_MODEL_ENV_KEYS = [
		"ANTHROPIC_BASE_URL",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
		"ANTHROPIC_CUSTOM_MODEL_OPTION",
		"ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
		"ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
		"CLAUDE_CODE_SUBAGENT_MODEL",
	] as const;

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
			const hasCloudBackend = Boolean(
				env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY,
			);

			const providers: EngineProviderRecord[] = [];
			if (currentUrl || currentToken || currentModel || hasCloudBackend) {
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
			const doc = readJsonObjectStrict(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			if (input.baseUrl) env.ANTHROPIC_BASE_URL = input.baseUrl;
			if (input.apiKey) {
				// 避免 ANTHROPIC_AUTH_TOKEN 与 ANTHROPIC_API_KEY 并存冲突：沿用原有字段名，无则写 ANTHROPIC_AUTH_TOKEN
				const hadApiKeyOnly =
					typeof env.ANTHROPIC_API_KEY === "string" &&
					env.ANTHROPIC_API_KEY.trim() !== "" &&
					!(typeof env.ANTHROPIC_AUTH_TOKEN === "string" && env.ANTHROPIC_AUTH_TOKEN.trim() !== "");
				if (hadApiKeyOnly) {
					env.ANTHROPIC_API_KEY = input.apiKey;
				} else {
					env.ANTHROPIC_AUTH_TOKEN = input.apiKey;
					delete env.ANTHROPIC_API_KEY;
				}
			}

			const primary = input.defaultModelId ?? input.models[0]?.id;
			const shouldUpdateDefault = input.setAsDefault === true || !env.ANTHROPIC_MODEL;
			if (primary && shouldUpdateDefault) {
				env.ANTHROPIC_MODEL = primary;
			}
			// 不再把扁平化的 models[0/1/2] 硬塞进 SONNET/OPUS/HAIKU 槽位：原样保留用户既有槽位与子代理配置；
			// 仅在新增一个不在任何既有槽位里的模型且 ANTHROPIC_CUSTOM_MODEL_OPTION 为空时补入自定义选项。
			const existingSlots = new Set(
				[
					env.ANTHROPIC_MODEL,
					env.ANTHROPIC_DEFAULT_OPUS_MODEL,
					env.ANTHROPIC_DEFAULT_SONNET_MODEL,
					env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
					env.ANTHROPIC_CUSTOM_MODEL_OPTION,
				]
					.filter((v): v is string => typeof v === "string" && v.trim() !== "")
					.map((v) => v.trim()),
			);
			const extraCustom = input.models.find((m) => !existingSlots.has(m.id));
			if (extraCustom && !(typeof env.ANTHROPIC_CUSTOM_MODEL_OPTION === "string" && env.ANTHROPIC_CUSTOM_MODEL_OPTION.trim() !== "")) {
				env.ANTHROPIC_CUSTOM_MODEL_OPTION = extraCustom.id;
			}

			writeJsonAtomic(settingsFile, { ...doc, env }, 0o600);
		},

		async remove(_providerId: string) {
			if (!existsSync(settingsFile)) return false;
			const doc = readJsonObjectStrict(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const had = CLAUDE_MODEL_ENV_KEYS.some((key) => env[key] !== undefined && env[key] !== "");
			if (!had) return false;
			for (const key of CLAUDE_MODEL_ENV_KEYS) delete env[key];
			writeJsonAtomic(settingsFile, { ...doc, env }, 0o600);
			return true;
		},

		async setDefaultModel(_providerId: string, modelId: string) {
			const doc = readJsonObjectStrict(settingsFile);
			const env =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			env.ANTHROPIC_MODEL = modelId;
			writeJsonAtomic(settingsFile, { ...doc, env }, 0o600);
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

const QWEN_BUILTIN_PROTOCOLS = new Set([
	"openai",
	"openai-responses",
	"anthropic",
	"gemini",
	"vertex-ai",
	"qwen-oauth",
	"qwen-subscription",
]);

function qwenAuthTypeFor(providerId: string, protocolMap: Record<string, unknown>, api: EngineProviderApi): string {
	if (QWEN_BUILTIN_PROTOCOLS.has(providerId)) return providerId;
	const mapped = typeof protocolMap[providerId] === "string" ? protocolMap[providerId].trim() : "";
	if (QWEN_BUILTIN_PROTOCOLS.has(mapped)) return mapped;
	if (api === "anthropic-messages") return "anthropic";
	if (api === "openai-responses") return "openai-responses";
	return "openai";
}

function readQwenSettingsEnv(doc: Record<string, unknown>): Record<string, string> {
	const raw = doc.env;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v === "string" && v.trim() !== "") out[k] = v.trim();
	}
	return out;
}

export function createQwenProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const settingsFile = join(home, ".qwen", "settings.json");

	return {
		engine: "qwen",
		editable: true,
		configPath: () => displayPath(settingsFile),
		note: "直接读写 ~/.qwen/settings.json 的 modelProviders、providerProtocol 与 env，支持任意 OpenAI / Anthropic 兼容服务商。",
		noteEn: "Reads and writes ~/.qwen/settings.json modelProviders, providerProtocol, and env (OpenAI / Anthropic compatible).",
		loginCommand: "qwen",
		loginLabel: "终端登录通义账号",
		loginLabelEn: "Login Qwen CLI",
		needsReloadOnChange: true,

		async list() {
			const doc = readJsonObject(settingsFile);
			const settingsEnv = readQwenSettingsEnv(doc);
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
				const envKey = typeof first.envKey === "string" && first.envKey.trim() !== "" ? first.envKey.trim() : undefined;
				const envVal = envKey ? (settingsEnv[envKey] ?? process.env[envKey] ?? "") : "";
				const inlineKey = typeof first.apiKey === "string" ? first.apiKey : "";
				const resolvedKey = envVal || inlineKey || (selectedType === id ? fallbackKey : "");
				const proto = typeof protocolMap[id] === "string" ? protocolMap[id].trim() : id;
				const wireApi = typeof first.wireApi === "string" ? first.wireApi : "";
				const api: EngineProviderApi =
					proto === "anthropic"
						? "anthropic-messages"
						: proto === "openai-responses" || wireApi === "responses"
							? "openai-responses"
							: "openai-completions";
				const models: EngineProviderModel[] = [];
				for (const item of entries) {
					const mid = typeof item.id === "string" ? item.id.trim() : "";
					if (!mid) continue;
					const mname = typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : undefined;
					models.push(mname && mname !== mid ? { id: mid, name: mname } : { id: mid });
				}
				const authType = qwenAuthTypeFor(id, protocolMap, api);
				const hasDefaultModel = defaultModel !== null && models.some((m) => m.id === defaultModel);
				const active =
					selectedType === id ||
					(hasDefaultModel && (!selectedType || selectedType === authType || !QWEN_BUILTIN_PROTOCOLS.has(selectedType)));
				providers.push({
					id,
					api,
					baseUrl,
					hasKey: resolvedKey.trim() !== "",
					keyHint: maskKey(resolvedKey),
					apiKeyEnv: envKey,
					models,
					active,
					source: "native",
				});
			}
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const doc = readJsonObjectStrict(settingsFile);
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? ({ ...(doc.modelProviders as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const protocolMap =
				doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)
					? ({ ...(doc.providerProtocol as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const envObj =
				doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)
					? ({ ...(doc.env as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			const prevKey = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevArr = Array.isArray(mp[prevKey]) ? (mp[prevKey] as Array<Record<string, unknown>>) : [];
			const prevById = new Map<string, Record<string, unknown>>();
			for (const entry of prevArr) {
				if (typeof entry.id === "string" && entry.id.trim() !== "") prevById.set(entry.id.trim(), entry);
			}
			const firstPrevEnv = typeof prevArr[0]?.envKey === "string" && prevArr[0].envKey.trim() !== "" ? prevArr[0].envKey.trim() : "";
			const envKey = input.apiKeyEnv || firstPrevEnv || envVarNameFor("qwen", input.id);
			const existingInlineKey = typeof prevArr[0]?.apiKey === "string" ? prevArr[0].apiKey : undefined;

			// 迁移重命名后的自动生成 envKey（保留旧密钥不丢）
			if (input.previousId && input.previousId !== input.id) {
				if (firstPrevEnv && firstPrevEnv !== envKey && !input.apiKey && typeof envObj[firstPrevEnv] === "string") {
					envObj[envKey] = envObj[firstPrevEnv];
					if (firstPrevEnv.startsWith("POP_AGENT_QWEN_")) delete envObj[firstPrevEnv];
				}
				delete mp[input.previousId];
				delete protocolMap[input.previousId];
			}

			// Qwen 0.30.9 原生从 settings.json 的 env[model.envKey] 或 process.env[model.envKey] 读取密钥
			if (input.apiKey) {
				envObj[envKey] = input.apiKey;
			} else if (existingInlineKey && !envObj[envKey]) {
				envObj[envKey] = existingInlineKey;
			}

			const entries = input.models.map((m) => {
				const prevModel = prevById.get(m.id);
				const item: Record<string, unknown> = {
					...(prevModel ?? {}),
					id: m.id,
					name: m.name ?? (typeof prevModel?.name === "string" ? prevModel.name : m.id),
					baseUrl: input.baseUrl,
					envKey: typeof prevModel?.envKey === "string" && prevModel.envKey.trim() !== "" && !input.apiKeyEnv ? prevModel.envKey.trim() : envKey,
				};
				if (input.api === "openai-responses") {
					item.wireApi = "responses";
				} else if (prevModel?.wireApi === "responses") {
					delete item.wireApi;
				}
				return item;
			});
			mp[input.id] = entries;

			const effectiveApi: EngineProviderApi = input.api ?? "openai-completions";
			if (!QWEN_BUILTIN_PROTOCOLS.has(input.id)) {
				const rawProto = protocolMap[input.id];
				const existingProto = typeof rawProto === "string" ? rawProto.trim() : "";
				// 保留原生的 gemini / vertex-ai 等协议映射，仅在标准 OpenAI / Anthropic 间切换
				if (existingProto !== "gemini" && existingProto !== "vertex-ai") {
					protocolMap[input.id] = effectiveApi === "anthropic-messages" ? "anthropic" : "openai";
				}
			}

			const nextDoc: Record<string, unknown> = { ...doc, modelProviders: mp };
			if (Object.keys(protocolMap).length > 0) nextDoc.providerProtocol = protocolMap;
			if (Object.keys(envObj).length > 0) nextDoc.env = envObj;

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
				// 写入 Qwen 原生合法的 AuthType，绝不把自定义 providerId 塞进 selectedType
				const validAuthType = qwenAuthTypeFor(input.id, protocolMap, effectiveApi);
				const resolvedKey = (input.apiKey ?? (typeof envObj[envKey] === "string" ? envObj[envKey] : "") ?? "").trim();
				const nextAuth: Record<string, unknown> = { ...prevAuth, selectedType: validAuthType };
				if (resolvedKey) nextAuth.apiKey = resolvedKey;
				nextDoc.security = { ...prevSec, auth: nextAuth };
			}
			writeJsonAtomic(settingsFile, nextDoc, 0o600);
		},

		async remove(providerId: string) {
			if (!existsSync(settingsFile)) return false;
			const doc = readJsonObjectStrict(settingsFile);
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? ({ ...(doc.modelProviders as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (!(providerId in mp)) return false;

			const removedEntries = Array.isArray(mp[providerId]) ? (mp[providerId] as Array<Record<string, unknown>>) : [];
			const removedModelIds = new Set(
				removedEntries.map((item) => (typeof item?.id === "string" ? item.id.trim() : "")).filter(Boolean),
			);
			const removedEnvKeys = new Set(
				removedEntries.map((item) => (typeof item?.envKey === "string" ? item.envKey.trim() : "")).filter(Boolean),
			);
			delete mp[providerId];

			const nextDoc: Record<string, unknown> = { ...doc, modelProviders: mp };
			if (doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)) {
				const protocolMap = { ...(doc.providerProtocol as Record<string, unknown>) };
				delete protocolMap[providerId];
				nextDoc.providerProtocol = protocolMap;
			}

			// 收集剩余 provider 仍在使用的模型 ID 和 envKey
			const remainingModelIds = new Set<string>();
			const remainingEnvKeys = new Set<string>();
			for (const rawList of Object.values(mp)) {
				if (!Array.isArray(rawList)) continue;
				for (const item of rawList) {
					if (!item || typeof item !== "object") continue;
					const rec = item as Record<string, unknown>;
					if (typeof rec.id === "string" && rec.id.trim() !== "") remainingModelIds.add(rec.id.trim());
					if (typeof rec.envKey === "string" && rec.envKey.trim() !== "") remainingEnvKeys.add(rec.envKey.trim());
				}
			}

			if (doc.env && typeof doc.env === "object" && !Array.isArray(doc.env)) {
				const nextEnv = { ...(doc.env as Record<string, unknown>) };
				for (const key of removedEnvKeys) {
					if (key.startsWith("POP_AGENT_QWEN_") && !remainingEnvKeys.has(key)) {
						delete nextEnv[key];
					}
				}
				nextDoc.env = nextEnv;
			}

			const prevModel =
				doc.model && typeof doc.model === "object" && !Array.isArray(doc.model)
					? ({ ...(doc.model as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const currentModelName = typeof prevModel.name === "string" ? prevModel.name.trim() : "";
			let clearedDefaultModel = false;
			if (currentModelName && removedModelIds.has(currentModelName) && !remainingModelIds.has(currentModelName)) {
				delete prevModel.name;
				nextDoc.model = prevModel;
				clearedDefaultModel = true;
			}

			const prevSec =
				doc.security && typeof doc.security === "object" && !Array.isArray(doc.security)
					? ({ ...(doc.security as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevAuth =
				prevSec.auth && typeof prevSec.auth === "object" && !Array.isArray(prevSec.auth)
					? ({ ...(prevSec.auth as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (prevAuth.selectedType === providerId || (clearedDefaultModel && Object.keys(mp).length === 0)) {
				const nextAuth = { ...prevAuth };
				delete nextAuth.selectedType;
				delete nextAuth.apiKey;
				nextDoc.security = { ...prevSec, auth: nextAuth };
			}

			writeJsonAtomic(settingsFile, nextDoc, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const doc = readJsonObjectStrict(settingsFile);
			const settingsEnv = readQwenSettingsEnv(doc);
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
			const protocolMap =
				doc.providerProtocol && typeof doc.providerProtocol === "object" && !Array.isArray(doc.providerProtocol)
					? (doc.providerProtocol as Record<string, unknown>)
					: {};
			const mp =
				doc.modelProviders && typeof doc.modelProviders === "object" && !Array.isArray(doc.modelProviders)
					? (doc.modelProviders as Record<string, unknown>)
					: {};
			const provList = Array.isArray(mp[providerId]) ? (mp[providerId] as Array<Record<string, unknown>>) : [];
			const targetEntry = provList.find((item) => item?.id === modelId) ?? provList[0];
			const envKey = typeof targetEntry?.envKey === "string" ? targetEntry.envKey.trim() : "";
			const wireApi = typeof targetEntry?.wireApi === "string" ? targetEntry.wireApi : "";
			const api: EngineProviderApi =
				protocolMap[providerId] === "anthropic"
					? "anthropic-messages"
					: protocolMap[providerId] === "openai-responses" || wireApi === "responses"
						? "openai-responses"
						: "openai-completions";
			const resolvedKey =
				(envKey ? (settingsEnv[envKey] ?? process.env[envKey] ?? "") : "") ||
				(typeof targetEntry?.apiKey === "string" ? targetEntry.apiKey : "");
			const validAuthType = qwenAuthTypeFor(providerId, protocolMap, api);
			const nextAuth: Record<string, unknown> = { ...prevAuth, selectedType: validAuthType };
			if (resolvedKey) nextAuth.apiKey = resolvedKey;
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
			const settingsEnv = readQwenSettingsEnv(doc);
			const mp = doc.modelProviders && typeof doc.modelProviders === "object" ? (doc.modelProviders as Record<string, unknown>) : {};
			const arr = Array.isArray(mp[providerId]) ? (mp[providerId] as Array<Record<string, unknown>>) : [];
			const envKey = typeof arr[0]?.envKey === "string" ? arr[0].envKey.trim() : "";
			if (envKey) {
				const fromEnv = settingsEnv[envKey] ?? process.env[envKey];
				if (fromEnv && fromEnv.trim() !== "") return fromEnv.trim();
			}
			const inline = typeof arr[0]?.apiKey === "string" ? arr[0].apiKey.trim() : "";
			if (inline) return inline;
			const sec = doc.security && typeof doc.security === "object" ? (doc.security as Record<string, unknown>) : {};
			const auth = sec.auth && typeof sec.auth === "object" ? (sec.auth as Record<string, unknown>) : {};
			// 仅当 selectedType 明确指向当前 providerId 时才回退全局 security.auth.apiKey，避免拿串其他服务商的密钥
			if (auth.selectedType === providerId && typeof auth.apiKey === "string" && auth.apiKey.trim() !== "") {
				return auth.apiKey.trim();
			}
			return undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 4. Cline 3.x（纯原生读写 `~/.cline/data/settings/providers.json` 与 `models.json`）
// ---------------------------------------------------------------------------

function resolveClineSettingsFiles(home?: string): { providersFile: string; modelsFile: string } {
	const explicit = !home ? process.env.CLINE_PROVIDER_SETTINGS_PATH?.trim() : "";
	if (explicit) {
		const dir = join(explicit, "..");
		return { providersFile: explicit, modelsFile: join(dir, "models.json") };
	}
	const baseHome = home ?? homedir();
	const settingsDir = join(baseHome, ".cline", "data", "settings");
	return {
		providersFile: join(settingsDir, "providers.json"),
		modelsFile: join(settingsDir, "models.json"),
	};
}

const VALID_CLINE_TOKEN_SOURCES = new Set(["manual", "oauth", "migration"]);

function normalizeClineTokenSource(raw: unknown, hasAuth: boolean): "manual" | "oauth" | "migration" {
	if (typeof raw === "string" && VALID_CLINE_TOKEN_SOURCES.has(raw)) {
		return raw as "manual" | "oauth" | "migration";
	}
	return hasAuth ? "oauth" : "manual";
}

/** Cline 3.x 用 Zod 严格校验 providers.json，任一条目 tokenSource 非法都会导致整份文件被丢弃 */
function sanitizeClineProvidersMap(provMap: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [id, rawEntry] of Object.entries(provMap)) {
		if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
		const entry = { ...(rawEntry as Record<string, unknown>) };
		const settings =
			entry.settings && typeof entry.settings === "object" && !Array.isArray(entry.settings)
				? (entry.settings as Record<string, unknown>)
				: {};
		entry.tokenSource = normalizeClineTokenSource(entry.tokenSource, Boolean(settings.auth));
		if (typeof entry.updatedAt !== "string" || Number.isNaN(Date.parse(entry.updatedAt))) {
			entry.updatedAt = new Date().toISOString();
		}
		out[id] = entry;
	}
	return out;
}

function clineProviderApiOf(
	providerId: string,
	providerMeta?: Record<string, unknown>,
): EngineProviderApi {
	const protocol = typeof providerMeta?.protocol === "string" ? providerMeta.protocol : "";
	const client = typeof providerMeta?.client === "string" ? providerMeta.client : "";
	if (protocol === "anthropic" || client === "anthropic" || providerId === "anthropic") {
		return "anthropic-messages";
	}
	if (protocol === "openai-responses" || providerId === "openai-codex" || providerId === "openai-native") {
		return "openai-responses";
	}
	return "openai-completions";
}

function clineProtocolForApi(api: EngineProviderApi | undefined): { protocol: string; client: string } {
	if (api === "anthropic-messages") return { protocol: "anthropic", client: "anthropic" };
	if (api === "openai-responses") return { protocol: "openai-responses", client: "openai" };
	return { protocol: "openai-chat", client: "openai-compatible" };
}

function clineProviderDisplayName(providerId: string): string {
	if (providerId === "openai-compatible") return "OpenAI Compatible";
	if (providerId === "openai-codex") return "OpenAI Codex (OAuth)";
	if (providerId === "openai-native") return "OpenAI";
	if (providerId === "anthropic") return "Anthropic";
	if (providerId === "openrouter") return "OpenRouter";
	return providerId;
}

export function createClineProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const files = () => resolveClineSettingsFiles(options.home);

	return {
		engine: "cline",
		editable: true,
		configPath: () => displayPath(files().providersFile),
		note: "直接读写 Cline 3.x 原生配置（~/.cline/data/settings/providers.json 与 models.json），保留 OAuth 订阅与所有其他服务商。",
		noteEn: "Directly reads and writes Cline 3.x ~/.cline/data/settings/providers.json & models.json while preserving OAuth and other providers.",
		loginCommand: "cline auth",
		loginLabel: "终端配置 Cline 认证",
		loginLabelEn: "Run cline auth",
		needsReloadOnChange: true,

		async list() {
			const { providersFile, modelsFile } = files();
			const doc = readJsonObject(providersFile);
			const modelsDoc = readJsonObject(modelsFile);
			const provMap =
				doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
					? (doc.providers as Record<string, unknown>)
					: {};
			const modelsProvMap =
				modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)
					? (modelsDoc.providers as Record<string, unknown>)
					: {};
			const activeProv = typeof doc.lastUsedProvider === "string" ? doc.lastUsedProvider.trim() : "";

			const providers: EngineProviderRecord[] = [];
			for (const [id, rawEntry] of Object.entries(provMap)) {
				if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
				const entry = rawEntry as { settings?: unknown };
				const settings =
					entry.settings && typeof entry.settings === "object" && !Array.isArray(entry.settings)
						? (entry.settings as Record<string, unknown>)
						: {};
				const authObj =
					settings.auth && typeof settings.auth === "object" && !Array.isArray(settings.auth)
						? (settings.auth as Record<string, unknown>)
						: null;
				const hasOAuth = Boolean(
					authObj &&
						((typeof authObj.accessToken === "string" && authObj.accessToken.trim() !== "") ||
							(typeof authObj.refreshToken === "string" && authObj.refreshToken.trim() !== "")),
				);
				const rawApiKey =
					typeof settings.apiKey === "string"
						? settings.apiKey
						: typeof settings.openAiApiKey === "string"
							? settings.openAiApiKey
							: "";
				const modelCatalogEntry =
					modelsProvMap[id] && typeof modelsProvMap[id] === "object" && !Array.isArray(modelsProvMap[id])
						? (modelsProvMap[id] as { provider?: Record<string, unknown>; models?: Record<string, unknown> })
						: undefined;
				const baseUrl =
					typeof settings.baseUrl === "string" && settings.baseUrl.trim() !== ""
						? settings.baseUrl.trim()
						: typeof modelCatalogEntry?.provider?.baseUrl === "string"
							? modelCatalogEntry.provider.baseUrl.trim()
							: id === "anthropic"
								? "https://api.anthropic.com"
								: "";

				const models: EngineProviderModel[] = [];
				const seen = new Set<string>();
				const pushModel = (mid: string, mname?: string) => {
					const trimmed = mid.trim();
					if (!trimmed || seen.has(trimmed)) return;
					seen.add(trimmed);
					const cleanName = mname?.trim();
					models.push(cleanName && cleanName !== trimmed ? { id: trimmed, name: cleanName } : { id: trimmed });
				};
				if (modelCatalogEntry?.models && typeof modelCatalogEntry.models === "object") {
					for (const [mid, mval] of Object.entries(modelCatalogEntry.models)) {
						const mrec = mval && typeof mval === "object" ? (mval as Record<string, unknown>) : {};
						pushModel(mid, typeof mrec.name === "string" ? mrec.name : undefined);
					}
				}
				if (typeof settings.model === "string" && settings.model.trim() !== "") {
					pushModel(settings.model);
				}

				const displayName =
					typeof modelCatalogEntry?.provider?.name === "string" && modelCatalogEntry.provider.name.trim() !== ""
						? modelCatalogEntry.provider.name.trim()
						: clineProviderDisplayName(id);
				providers.push({
					id,
					name: displayName,
					api: clineProviderApiOf(id, modelCatalogEntry?.provider),
					baseUrl,
					hasKey: hasOAuth || rawApiKey.trim() !== "",
					keyHint: hasOAuth ? "OAuth" : maskKey(rawApiKey),
					models,
					active: activeProv === id,
					...(hasOAuth ? { readOnly: true } : {}),
					source: "native",
				});
			}

			const activeEntry = activeProv ? (provMap[activeProv] as { settings?: Record<string, unknown> } | undefined) : undefined;
			const activeModel =
				typeof activeEntry?.settings?.model === "string" && activeEntry.settings.model.trim() !== ""
					? activeEntry.settings.model.trim()
					: null;
			const defaultModel = activeProv && activeModel ? `${activeProv}/${activeModel}` : activeModel;
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const { providersFile, modelsFile } = files();
			const doc = readJsonObjectStrict(providersFile);
			const modelsDoc = readJsonObjectStrict(modelsFile);
			const provMap =
				doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
					? ({ ...(doc.providers as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const modelsProvMap =
				modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)
					? ({ ...(modelsDoc.providers as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			const prevId = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const targetId =
				input.id === "openai" && !provMap.openai && input.api !== "anthropic-messages"
					? "openai-compatible"
					: input.id;
			const existingEntry =
				provMap[prevId] && typeof provMap[prevId] === "object" && !Array.isArray(provMap[prevId])
					? ({ ...(provMap[prevId] as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const existingSettings =
				existingEntry.settings && typeof existingEntry.settings === "object" && !Array.isArray(existingEntry.settings)
					? ({ ...(existingEntry.settings as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			const chosen = input.defaultModelId ?? input.models[0]?.id ?? "";
			const nextSettings: Record<string, unknown> = {
				...existingSettings,
				provider: targetId,
			};
			if (input.baseUrl) nextSettings.baseUrl = input.baseUrl;
			if (input.apiKey) nextSettings.apiKey = input.apiKey;
			if (chosen && (input.setAsDefault === true || !nextSettings.model)) {
				nextSettings.model = chosen;
			}

			if (input.previousId && input.previousId !== targetId) {
				delete provMap[input.previousId];
				if (doc.lastUsedProvider === input.previousId) doc.lastUsedProvider = targetId;
			}

			provMap[targetId] = {
				...existingEntry,
				settings: nextSettings,
				updatedAt: new Date().toISOString(),
				tokenSource: normalizeClineTokenSource(existingEntry.tokenSource, Boolean(existingSettings.auth)),
			};

			const nextDoc: Record<string, unknown> = {
				version: typeof doc.version === "number" ? doc.version : 1,
				...doc,
				providers: sanitizeClineProvidersMap(provMap),
			};
			if (input.setAsDefault === true || !nextDoc.lastUsedProvider) {
				nextDoc.lastUsedProvider = targetId;
			}

			// 同步全部模型清单到 ~/.cline/data/settings/models.json（保留已有模型元数据）
			const prevModelsEntry =
				modelsProvMap[prevId] && typeof modelsProvMap[prevId] === "object" && !Array.isArray(modelsProvMap[prevId])
					? (modelsProvMap[prevId] as { provider?: Record<string, unknown>; models?: Record<string, unknown> })
					: undefined;
			const prevModelsMap =
				prevModelsEntry?.models && typeof prevModelsEntry.models === "object" ? prevModelsEntry.models : {};
			const nextModelsMap: Record<string, unknown> = {};
			for (const m of input.models) {
				const existingMeta =
					prevModelsMap[m.id] && typeof prevModelsMap[m.id] === "object"
						? ({ ...(prevModelsMap[m.id] as Record<string, unknown>) } as Record<string, unknown>)
						: {};
				nextModelsMap[m.id] = {
					...existingMeta,
					id: m.id,
					name: m.name ?? (typeof existingMeta.name === "string" ? existingMeta.name : m.id),
				};
			}
			if (input.previousId && input.previousId !== targetId) {
				delete modelsProvMap[input.previousId];
			}
			if (Object.keys(nextModelsMap).length > 0) {
				const proto = clineProtocolForApi(input.api);
				modelsProvMap[targetId] = {
					provider: {
						...prevModelsEntry?.provider,
						name: input.name?.trim() || (typeof prevModelsEntry?.provider?.name === "string" ? prevModelsEntry.provider.name : clineProviderDisplayName(targetId)),
						...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
						...(chosen ? { defaultModelId: chosen } : {}),
						protocol: proto.protocol,
						client: proto.client,
					},
					models: nextModelsMap,
				};
			}
			const nextModelsDoc: Record<string, unknown> = {
				version: typeof modelsDoc.version === "number" ? modelsDoc.version : 1,
				...modelsDoc,
				providers: modelsProvMap,
			};

			writeJsonAtomic(providersFile, nextDoc, 0o600);
			if (Object.keys(nextModelsMap).length > 0 || existsSync(modelsFile)) {
				writeJsonAtomic(modelsFile, nextModelsDoc, 0o600);
			}
		},

		async remove(providerId: string) {
			const { providersFile, modelsFile } = files();
			if (!existsSync(providersFile)) return false;
			const doc = readJsonObjectStrict(providersFile);
			const provMap =
				doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
					? ({ ...(doc.providers as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			if (!(providerId in provMap)) return false;
			delete provMap[providerId];

			const nextDoc: Record<string, unknown> = { ...doc, providers: sanitizeClineProvidersMap(provMap) };
			if (nextDoc.lastUsedProvider === providerId) {
				const nextId = Object.keys(provMap)[0];
				if (nextId) nextDoc.lastUsedProvider = nextId;
				else delete nextDoc.lastUsedProvider;
			}
			if (nextDoc.modes && typeof nextDoc.modes === "object" && !Array.isArray(nextDoc.modes)) {
				const nextModes = { ...(nextDoc.modes as Record<string, unknown>) };
				for (const modeKey of ["plan", "act"]) {
					const modeVal = nextModes[modeKey];
					if (modeVal && typeof modeVal === "object" && (modeVal as { provider?: unknown }).provider === providerId) {
						delete nextModes[modeKey];
					}
				}
				nextDoc.modes = nextModes;
			}
			writeJsonAtomic(providersFile, nextDoc, 0o600);

			if (existsSync(modelsFile)) {
				const modelsDoc = readJsonObjectStrict(modelsFile);
				if (modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)) {
					const modelsProvMap = { ...(modelsDoc.providers as Record<string, unknown>) };
					if (providerId in modelsProvMap) {
						delete modelsProvMap[providerId];
						writeJsonAtomic(modelsFile, { ...modelsDoc, providers: modelsProvMap }, 0o600);
					}
				}
			}
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const { providersFile } = files();
			const doc = readJsonObjectStrict(providersFile);
			const provMap =
				doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
					? ({ ...(doc.providers as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const entry =
				provMap[providerId] && typeof provMap[providerId] === "object" && !Array.isArray(provMap[providerId])
					? ({ ...(provMap[providerId] as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const settings =
				entry.settings && typeof entry.settings === "object" && !Array.isArray(entry.settings)
					? ({ ...(entry.settings as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			settings.provider = providerId;
			settings.model = modelId;
			provMap[providerId] = {
				...entry,
				settings,
				updatedAt: new Date().toISOString(),
				tokenSource: normalizeClineTokenSource(entry.tokenSource, Boolean(settings.auth)),
			};
			writeJsonAtomic(
				providersFile,
				{
					version: typeof doc.version === "number" ? doc.version : 1,
					...doc,
					lastUsedProvider: providerId,
					providers: sanitizeClineProvidersMap(provMap),
				},
				0o600,
			);
		},

		extraEnv() {
			const doc = readJsonObject(files().providersFile);
			const provMap = doc.providers && typeof doc.providers === "object" ? (doc.providers as Record<string, unknown>) : {};
			const activeId = typeof doc.lastUsedProvider === "string" && doc.lastUsedProvider.trim() ? doc.lastUsedProvider.trim() : "";
			if (!activeId || !(activeId in provMap)) return {};
			const entry = provMap[activeId];
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
			const settings = (entry as { settings?: Record<string, unknown> }).settings;
			if (!settings || typeof settings !== "object") return {};
			const env: Record<string, string> = { CLINE_PROVIDER: activeId };
			if (typeof settings.model === "string" && settings.model.trim() !== "") {
				env.CLINE_MODEL = settings.model.trim();
			}
			// OAuth 服务商（如 openai-codex / cline）走 Cline 原生 tryRestoreAuth，不强传 CLINE_API_KEY；
			// API Key 服务商必须透传 CLINE_API_KEY，否则 cline --acp 的 isSessionReady() 会拒建会话
			if (!settings.auth && typeof settings.apiKey === "string" && settings.apiKey.trim() !== "") {
				env.CLINE_API_KEY = settings.apiKey.trim();
			}
			return env;
		},

		async readSecretKey(providerId: string) {
			const doc = readJsonObject(files().providersFile);
			const provMap = doc.providers && typeof doc.providers === "object" ? (doc.providers as Record<string, unknown>) : {};
			const entry = provMap[providerId] && typeof provMap[providerId] === "object" ? (provMap[providerId] as { settings?: Record<string, unknown> }) : undefined;
			const raw = entry?.settings?.apiKey ?? entry?.settings?.openAiApiKey;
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
		const authMode = typeof cfg.auth === "string" ? cfg.auth.trim() : "";
		const isCopilot = fhProv === "copilot" || id === "copilot";
		const isVertex = authMode === "google";
		const isKeylessLocal = authMode === "none";
		const isChatGpt = id === "chatgpt" || authMode === "chatgpt";
		const api = freehandProviderToApi(fhProv);
		const baseUrl =
			typeof cfg.api_base === "string" && cfg.api_base.trim()
				? cfg.api_base.trim()
				: isCopilot || isVertex
					? ""
					: freehandDefaultBaseUrl(fhProv);
		const usesApiKey = !isCopilot && !isVertex && !isKeylessLocal && !isChatGpt;
		const keyEnv = usesApiKey
			? typeof cfg.api_key_env === "string" && cfg.api_key_env.trim()
				? cfg.api_key_env.trim()
				: freehandDefaultKeyEnv(fhProv, id)
			: undefined;
		const savedKey = keyEnv ? (apiKeys[keyEnv] ?? process.env[keyEnv] ?? "") : "";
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
			hasKey: isCopilot || isVertex || isKeylessLocal ? true : savedKey.trim() !== "",
			keyHint: isCopilot
				? "GitHub Copilot"
				: isVertex
					? "Vertex (gcloud)"
					: isKeylessLocal
						? "免密钥本地"
						: maskKey(savedKey),
			...(keyEnv ? { apiKeyEnv: keyEnv } : {}),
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
						rec.readOnly = true;
						providers.push(rec);
						continue;
					}
					const rec = buildRecord(id, typeof entry.name === "string" ? entry.name : id, cfg, entry.models, apiKeys, id === activeId);
					if (cfg.provider === "copilot" || cfg.auth === "google") {
						rec.readOnly = true;
					}
					providers.push(rec);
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
					readOnly: true,
					source: "native",
				});
			}

			const defaultModel = typeof doc.model === "string" && doc.model.trim() ? doc.model.trim() : null;
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			const doc = readJsonObjectStrict(configFile);
			const chosen = input.defaultModelId ?? input.models[0]?.id ?? "";

			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? { ...(doc.connections as Record<string, unknown>) }
					: {};
			const prevKey = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevEntry =
				connections[prevKey] && typeof connections[prevKey] === "object" && !Array.isArray(connections[prevKey])
					? ({ ...(connections[prevKey] as Record<string, unknown>) } as Record<string, unknown>)
					: {};
			const prevCfg =
				prevEntry.config && typeof prevEntry.config === "object" && !Array.isArray(prevEntry.config)
					? ({ ...(prevEntry.config as Record<string, unknown>) } as Record<string, unknown>)
					: {};

			if (input.previousId && input.previousId !== input.id) {
				delete connections[input.previousId];
				if (doc.active_connection === input.previousId) doc.active_connection = input.id;
			}

			const prevAuth = typeof prevCfg.auth === "string" ? prevCfg.auth.trim() : "";
			const prevProvider = typeof prevCfg.provider === "string" ? prevCfg.provider.trim() : "";
			const preserveSpecialAuth =
				prevAuth === "chatgpt" || prevAuth === "google" || prevAuth === "none" || prevProvider === "copilot";
			const fhProv = preserveSpecialAuth ? (prevProvider || apiToFreehandProvider(input.api)) : apiToFreehandProvider(input.api);
			const keyEnv = input.apiKeyEnv?.trim() || (typeof prevCfg.api_key_env === "string" && prevCfg.api_key_env.trim() ? prevCfg.api_key_env.trim() : freehandDefaultKeyEnv(fhProv, input.id));

			const modelIds = [...new Set(input.models.map((m) => m.id.trim()).filter(Boolean))];
			if (chosen && !modelIds.includes(chosen)) modelIds.unshift(chosen);

			// 保留既有连接扩展字段（reasoning_effort / gateway / request_extra / context_window 等），
			// 对 chatgpt / copilot / vertex(google) / ollama(none) 绝不覆写为 auth: "api_key"
			const connConfig: Record<string, unknown> = {
				...prevCfg,
				provider: fhProv,
				...(preserveSpecialAuth
					? {
							...(prevAuth === "none" && input.baseUrl ? { api_base: input.baseUrl } : {}),
						}
					: {
							api_base: input.baseUrl,
							api_key_env: keyEnv,
							auth: "api_key",
						}),
				...(chosen ? { model: chosen } : {}),
			};
			connections[input.id] = {
				...prevEntry,
				name: input.name?.trim() || (typeof prevEntry.name === "string" && prevEntry.name.trim() ? prevEntry.name.trim() : input.id),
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
			writeJsonAtomic(configFile, doc, 0o600);

			if (input.apiKey && !preserveSpecialAuth) {
				const auth = readJsonObjectStrict(authFile);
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
			const doc = readJsonObjectStrict(configFile);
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
				writeJsonAtomic(configFile, doc, 0o600);
				// 与 FreeHand 原生语义一致：绝不删除共享的标准环境变量 Key（如 OPENAI_API_KEY / OPENROUTER_API_KEY），
				// 仅清理 PopAgent 自己生成的且无其他连接引用的 POP_AGENT_FREEHAND_* 私有 key
				const stillUsed =
					removedEnv !== "" &&
					Object.values(connections).some((entry) => {
						const cfg = (entry as { config?: Record<string, unknown> } | undefined)?.config;
						return typeof cfg?.api_key_env === "string" && cfg.api_key_env.trim() === removedEnv;
					});
				if (removedEnv.startsWith("POP_AGENT_FREEHAND_") && !stillUsed && existsSync(authFile)) {
					const auth = readJsonObjectStrict(authFile);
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
			writeJsonAtomic(configFile, doc, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const doc = readJsonObjectStrict(configFile);
			const connections =
				doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
					? { ...(doc.connections as Record<string, unknown>) }
					: null;
			if (connections && providerId in connections) {
				const entry = connections[providerId] as Record<string, unknown>;
				const existingModels = Array.isArray(entry?.models)
					? entry.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
					: [];
				const nextModels = existingModels.includes(modelId) ? existingModels : [...existingModels, modelId];
				const existingCfg =
					entry?.config && typeof entry.config === "object" && !Array.isArray(entry.config)
						? (entry.config as Record<string, unknown>)
						: {};
				const nextCfg: Record<string, unknown> = { ...existingCfg, model: modelId };
				connections[providerId] = { ...entry, name: typeof entry?.name === "string" && entry.name ? entry.name : providerId, models: nextModels, config: nextCfg };
				doc.connections = connections;
				doc.active_connection = providerId;
				syncTopLevel(doc, nextCfg);
			} else {
				doc.model = modelId;
			}
			writeJsonAtomic(configFile, doc, 0o600);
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
			const authMode = typeof cfg.auth === "string" ? cfg.auth.trim() : "";
			const fhProv = typeof cfg.provider === "string" ? cfg.provider : "openai-responses";
			if (authMode === "chatgpt" || authMode === "google" || authMode === "none" || fhProv === "copilot" || providerId === "chatgpt" || providerId === "copilot") {
				return undefined;
			}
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
