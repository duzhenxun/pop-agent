import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	displayPath,
	envVarNameFor,
	maskKey,
	normalizeApi,
	parseSimpleToml,
	readJsonObject,
	readYamlTopScalars,
	removeTomlSection,
	removeYamlTopScalar,
	upsertTomlSection,
	upsertTomlTopKey,
	upsertYamlTopScalar,
	writeJsonAtomic,
	writeTextAtomic,
} from "./helpers.js";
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
// 5. Codex（纯原生读写 `~/.codex/config.toml` 的 `[model_providers.*]` + `model_provider` + `model`）
// ---------------------------------------------------------------------------

export function createCodexProviderAdapter(options: {
	codexHome?: string | null;
	home?: string;
} = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const codexDir = options.codexHome?.trim() || process.env.CODEX_HOME?.trim() || join(home, ".codex");
	const configFile = join(codexDir, "config.toml");

	return {
		engine: "codex",
		editable: true,
		configPath: () => displayPath(configFile),
		note: "直接无损读写 ~/.codex/config.toml 中的 [model_providers.*]、model_provider 与 model（保留插件、桌面端等其它配置段）。",
		noteEn: "Directly edits [model_providers.*], model_provider, and model in ~/.codex/config.toml while preserving other sections.",
		loginCommand: "codex login",
		loginLabel: "终端登录 Codex",
		loginLabelEn: "Login Codex CLI",
		needsReloadOnChange: true,

		async list() {
			const text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const parsed = parseSimpleToml(text);
			const activeProv = parsed.top.model_provider ?? null;
			const activeModel = parsed.top.model ?? null;

			const providers: EngineProviderRecord[] = [];
			for (const sec of parsed.sections) {
				if (sec.path.length !== 2 || sec.path[0] !== "model_providers") continue;
				const id = sec.path[1]!;
				const baseUrl = sec.values.base_url ?? "";
				const envKey = sec.values.env_key ?? undefined;
				const bearer = sec.values.experimental_bearer_token ?? "";
				const resolvedKey = bearer || (envKey ? process.env[envKey] ?? "" : "");
				const wire = sec.values.wire_api ?? "responses";
				const models: EngineProviderModel[] = activeProv === id && activeModel ? [{ id: activeModel }] : [];
				providers.push({
					id,
					name: sec.values.name || undefined,
					api: wire === "chat" ? "openai-completions" : "openai-responses",
					baseUrl,
					hasKey: resolvedKey.trim() !== "",
					keyHint: maskKey(resolvedKey),
					apiKeyEnv: envKey,
					models,
					active: activeProv === id,
					source: "native",
				});
			}
			const defaultModel = activeProv && activeModel ? `${activeProv}/${activeModel}` : activeModel;
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			let text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const parsed = parseSimpleToml(text);
			const prevId = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevSec = parsed.sections.find(
				(s) => s.path.length === 2 && s.path[0] === "model_providers" && s.path[1] === prevId,
			);
			const existingBearer = prevSec?.values.experimental_bearer_token;
			const existingEnvKey = prevSec?.values.env_key;

			if (input.previousId && input.previousId !== input.id) {
				text = removeTomlSection(text, ["model_providers", input.previousId]);
			}

			const wireApi = input.api === "openai-completions" ? "chat" : "responses";
			const entries: Array<[string, string | number | boolean]> = [
				["name", input.name ?? input.id],
				["base_url", input.baseUrl],
				["wire_api", wireApi],
			];
			// 优先直接写入 Codex 原生支持的 `experimental_bearer_token`；若用户显式指定环境变量则写 `env_key`
			const bearer = input.apiKey ?? (!input.apiKeyEnv ? existingBearer : undefined);
			if (input.apiKeyEnv && !input.apiKey) {
				entries.push(["env_key", input.apiKeyEnv]);
			} else if (bearer) {
				entries.push(["experimental_bearer_token", bearer]);
			} else if (existingEnvKey) {
				entries.push(["env_key", existingEnvKey]);
			}

			text = upsertTomlSection(text, ["model_providers", input.id], entries);

			if (input.setAsDefault) {
				text = upsertTomlTopKey(text, "model_provider", input.id);
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) text = upsertTomlTopKey(text, "model", chosen);
			}
			writeTextAtomic(configFile, text, 0o600);
		},

		async remove(providerId: string) {
			if (!existsSync(configFile)) return false;
			const orig = readFileSync(configFile, "utf8");
			const next = removeTomlSection(orig, ["model_providers", providerId]);
			if (next === orig) return false;
			writeTextAtomic(configFile, next, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			let text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			text = upsertTomlTopKey(text, "model_provider", providerId);
			text = upsertTomlTopKey(text, "model", modelId);
			writeTextAtomic(configFile, text, 0o600);
		},

		async readSecretKey(providerId: string) {
			if (!existsSync(configFile)) return undefined;
			const parsed = parseSimpleToml(readFileSync(configFile, "utf8"));
			const sec = parsed.sections.find(
				(s) => s.path.length === 2 && s.path[0] === "model_providers" && s.path[1] === providerId,
			);
			if (!sec) return undefined;
			const bearer = sec.values.experimental_bearer_token?.trim();
			if (bearer) return bearer;
			const envKey = sec.values.env_key?.trim();
			return envKey ? process.env[envKey]?.trim() || undefined : undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 6. Kimi CLI（纯原生读写 `~/.kimi/config.toml` 的 `[providers.*]` + `[models.*]` + `default_model`）
// ---------------------------------------------------------------------------

export function createKimiProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const configFile = join(home, ".kimi", "config.toml");

	return {
		engine: "kimi",
		editable: true,
		configPath: () => displayPath(configFile),
		note: "无损读写 ~/.kimi/config.toml 中的 [providers.*]、[models.*] 与 default_model，支持 OpenAI / Anthropic / Responses 协议。",
		noteEn: "Surgically edits [providers.*], [models.*], and default_model in ~/.kimi/config.toml.",
		loginCommand: "kimi login",
		loginLabel: "终端登录 Kimi",
		loginLabelEn: "Run kimi login",
		needsReloadOnChange: true,

		async list() {
			const text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const parsed = parseSimpleToml(text);
			const defaultModel = parsed.top.default_model ?? null;

			const modelsByProvider = new Map<string, EngineProviderModel[]>();
			let activeProviderId: string | null = null;
			for (const sec of parsed.sections) {
				if (sec.path.length !== 2 || sec.path[0] !== "models") continue;
				const alias = sec.path[1]!;
				const provId = sec.values.provider ?? "";
				const modelId = sec.values.model ?? alias;
				if (!provId) continue;
				if (defaultModel === alias) activeProviderId = provId;
				const list = modelsByProvider.get(provId) ?? [];
				list.push(alias !== modelId ? { id: modelId, name: alias } : { id: modelId });
				modelsByProvider.set(provId, list);
			}

			const providers: EngineProviderRecord[] = [];
			for (const sec of parsed.sections) {
				if (sec.path.length !== 2 || sec.path[0] !== "providers") continue;
				const id = sec.path[1]!;
				const typeRaw = sec.values.type ?? "openai";
				const api: EngineProviderApi =
					typeRaw === "anthropic"
						? "anthropic-messages"
						: typeRaw === "openai_responses"
							? "openai-responses"
							: "openai-completions";
				const apiKey = sec.values.api_key ?? "";
				const envKey = sec.values.api_key_env || undefined;
				providers.push({
					id,
					api,
					baseUrl: sec.values.base_url ?? "",
					hasKey: apiKey.trim() !== "" || Boolean(envKey && process.env[envKey]),
					keyHint: maskKey(apiKey),
					apiKeyEnv: envKey,
					models: modelsByProvider.get(id) ?? [],
					active: activeProviderId === id,
					source: "native",
				});
			}

			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			let text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const parsed = parseSimpleToml(text);
			const prevId = input.previousId && input.previousId !== input.id ? input.previousId : input.id;
			const prevProv = parsed.sections.find((s) => s.path.length === 2 && s.path[0] === "providers" && s.path[1] === prevId);
			const existingKey = prevProv?.values.api_key;
			const apiKey = input.apiKey ?? existingKey;

			for (const sec of parsed.sections) {
				if (sec.path.length === 2 && sec.path[0] === "models" && sec.values.provider === prevId) {
					text = removeTomlSection(text, sec.path);
				}
			}
			if (input.previousId && input.previousId !== input.id) {
				text = removeTomlSection(text, ["providers", input.previousId]);
			}

			const kimiType =
				input.api === "anthropic-messages"
					? "anthropic"
					: input.api === "openai-responses"
						? "openai_responses"
						: "openai";
			const provEntries: Array<[string, string | number | boolean]> = [
				["type", kimiType],
				["base_url", input.baseUrl],
			];
			if (input.apiKeyEnv && !input.apiKey) {
				provEntries.push(["api_key_env", input.apiKeyEnv]);
			} else if (apiKey) {
				provEntries.push(["api_key", apiKey]);
			}
			text = upsertTomlSection(text, ["providers", input.id], provEntries);

			for (const m of input.models) {
				const alias = `${input.id}/${m.id}`;
				text = upsertTomlSection(text, ["models", alias], [
					["provider", input.id],
					["model", m.id],
					["max_context_size", 131072],
				]);
			}

			if (input.setAsDefault) {
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) text = upsertTomlTopKey(text, "default_model", `${input.id}/${chosen}`);
			}
			writeTextAtomic(configFile, text, 0o600);
		},

		async remove(providerId: string) {
			if (!existsSync(configFile)) return false;
			const orig = readFileSync(configFile, "utf8");
			const parsed = parseSimpleToml(orig);
			let next = removeTomlSection(orig, ["providers", providerId]);
			for (const sec of parsed.sections) {
				if (sec.path.length === 2 && sec.path[0] === "models" && sec.values.provider === providerId) {
					next = removeTomlSection(next, sec.path);
				}
			}
			if (next === orig) return false;
			writeTextAtomic(configFile, next, 0o600);
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			let text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const alias = modelId.includes("/") ? modelId : `${providerId}/${modelId}`;
			text = upsertTomlTopKey(text, "default_model", alias);
			writeTextAtomic(configFile, text, 0o600);
		},

		async readSecretKey(providerId: string) {
			if (!existsSync(configFile)) return undefined;
			const parsed = parseSimpleToml(readFileSync(configFile, "utf8"));
			const sec = parsed.sections.find(
				(s) => s.path.length === 2 && s.path[0] === "providers" && s.path[1] === providerId,
			);
			if (!sec) return undefined;
			const direct = sec.values.api_key?.trim();
			if (direct) return direct;
			const envKey = sec.values.api_key_env?.trim();
			return envKey ? process.env[envKey]?.trim() || undefined : undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 7. Goose（纯原生读写 `~/.config/goose/{config.yaml, secrets.yaml, custom_providers/*.json}`）
// ---------------------------------------------------------------------------

export function createGooseProviderAdapter(options: { home?: string } = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const gooseDir = join(home, ".config", "goose");
	const configFile = join(gooseDir, "config.yaml");
	const secretsFile = join(gooseDir, "secrets.yaml");
	const customDir = join(gooseDir, "custom_providers");

	return {
		engine: "goose",
		editable: true,
		configPath: () => displayPath(configFile),
		note: "直接读写 Goose 原生 custom_providers/*.json、secrets.yaml 与 config.yaml（保留 extensions 等既有字段）。",
		noteEn: "Directly edits Goose native custom_providers/*.json, secrets.yaml, and config.yaml while preserving extensions.",
		loginCommand: "goose configure",
		loginLabel: "终端运行 goose configure",
		loginLabelEn: "Run goose configure",
		needsReloadOnChange: true,

		extraEnv: () => {
			if (!existsSync(secretsFile)) return {};
			return readYamlTopScalars(readFileSync(secretsFile, "utf8"));
		},

		async list() {
			const cfgText = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			const secText = existsSync(secretsFile) ? readFileSync(secretsFile, "utf8") : "";
			const cfg = readYamlTopScalars(cfgText);
			const sec = readYamlTopScalars(secText);
			const activeProv = cfg.GOOSE_PROVIDER ?? null;
			const activeModel = cfg.GOOSE_MODEL ?? null;

			const providers: EngineProviderRecord[] = [];
			if (existsSync(customDir)) {
				for (const name of readdirSync(customDir).sort()) {
					if (!name.endsWith(".json")) continue;
					const doc = readJsonObject(join(customDir, name));
					const id = typeof doc.name === "string" && doc.name.trim() !== "" ? doc.name.trim() : name.replace(/\.json$/, "");
					const baseUrl = typeof doc.base_url === "string" ? doc.base_url : "";
					const envKey = typeof doc.api_key_env === "string" ? doc.api_key_env : undefined;
					const resolvedKey = envKey ? sec[envKey] ?? process.env[envKey] ?? "" : "";
					const engineKind = typeof doc.engine === "string" ? doc.engine : "openai";
					const rawModels = Array.isArray(doc.models) ? doc.models : [];
					const models: EngineProviderModel[] = [];
					for (const m of rawModels) {
						if (m && typeof m === "object" && typeof (m as { name?: unknown }).name === "string") {
							const mid = (m as { name: string }).name.trim();
							if (mid) models.push({ id: mid });
						}
					}
					providers.push({
						id,
						name: typeof doc.display_name === "string" ? doc.display_name : undefined,
						api: engineKind === "anthropic" ? "anthropic-messages" : "openai-completions",
						baseUrl,
						hasKey: resolvedKey.trim() !== "",
						keyHint: maskKey(resolvedKey),
						apiKeyEnv: envKey,
						models,
						active: activeProv === id,
						source: "native",
					});
				}
			}

			const defaultModel = activeProv && activeModel ? `${activeProv}/${activeModel}` : activeModel;
			return { providers, defaultModel };
		},

		async upsert(input: EngineProviderInput) {
			mkdirSync(customDir, { recursive: true });
			let secText = existsSync(secretsFile) ? readFileSync(secretsFile, "utf8") : "";
			const sec = readYamlTopScalars(secText);
			const envKey = input.apiKeyEnv || envVarNameFor("goose", input.id);

			if (input.previousId && input.previousId !== input.id) {
				rmSync(join(customDir, `${input.previousId}.json`), { force: true });
				const prevEnv = envVarNameFor("goose", input.previousId);
				if (!input.apiKey && sec[prevEnv]) {
					secText = upsertYamlTopScalar(secText, envKey, sec[prevEnv]!);
				}
				secText = removeYamlTopScalar(secText, prevEnv);
			}

			if (input.apiKey) {
				secText = upsertYamlTopScalar(secText, envKey, input.apiKey);
			}
			if (secText.trim() !== "") writeTextAtomic(secretsFile, secText, 0o600);

			const providerDoc = {
				name: input.id,
				engine: input.api === "anthropic-messages" ? "anthropic" : "openai",
				display_name: input.name ?? input.id,
				description: `Configured via PopAgent (${input.id})`,
				api_key_env: envKey,
				base_url: input.baseUrl,
				models: input.models.map((m) => ({ name: m.id, context_limit: 128000 })),
				supports_streaming: true,
			};
			writeJsonAtomic(join(customDir, `${input.id}.json`), providerDoc);

			if (input.setAsDefault) {
				let cfgText = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
				cfgText = upsertYamlTopScalar(cfgText, "GOOSE_PROVIDER", input.id);
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) cfgText = upsertYamlTopScalar(cfgText, "GOOSE_MODEL", chosen);
				writeTextAtomic(configFile, cfgText);
			}
		},

		async remove(providerId: string) {
			const file = join(customDir, `${providerId}.json`);
			if (!existsSync(file)) return false;
			const doc = readJsonObject(file);
			const envKey = typeof doc.api_key_env === "string" ? doc.api_key_env : envVarNameFor("goose", providerId);
			rmSync(file, { force: true });
			if (existsSync(secretsFile)) {
				const secText = removeYamlTopScalar(readFileSync(secretsFile, "utf8"), envKey);
				writeTextAtomic(secretsFile, secText, 0o600);
			}
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			let cfgText = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
			cfgText = upsertYamlTopScalar(cfgText, "GOOSE_PROVIDER", providerId);
			cfgText = upsertYamlTopScalar(cfgText, "GOOSE_MODEL", modelId);
			writeTextAtomic(configFile, cfgText);
		},

		async readSecretKey(providerId: string) {
			const file = join(customDir, `${providerId}.json`);
			if (!existsSync(file)) return undefined;
			const doc = readJsonObject(file);
			const envKey = typeof doc.api_key_env === "string" ? doc.api_key_env.trim() : "";
			if (!envKey) return undefined;
			const sec = existsSync(secretsFile) ? readYamlTopScalars(readFileSync(secretsFile, "utf8")) : {};
			return sec[envKey]?.trim() || process.env[envKey]?.trim() || undefined;
		},
	};
}

// ---------------------------------------------------------------------------
// 8. DeepSeek `dsh`（纯原生读写 `~/.dsh/profiles/acp/cordis.patch.yml` + `~/.dsh/.credentials.yaml`）
// ---------------------------------------------------------------------------

/** `@deepseek-ai/dsh-llm-pi-ai` 随 `@earendil-works/pi-ai` 内置集成的服务商 ID（省略 api/baseURL 时自动复用原生协议与内置模型目录） */
export const DSH_BUILTIN_CATALOG_PROVIDERS = new Set([
	"amazon-bedrock",
	"ant-ling",
	"anthropic",
	"azure-openai-responses",
	"baseten",
	"cerebras",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"deepseek",
	"fireworks",
	"github-copilot",
	"google",
	"google-vertex",
	"groq",
	"huggingface",
	"kimi-coding",
	"meta",
	"minimax",
	"minimax-cn",
	"mistral",
	"moonshotai",
	"moonshotai-cn",
	"nvidia",
	"openai",
	"opencode",
	"opencode-go",
	"openrouter",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"radius",
	"together",
	"vercel-ai-gateway",
	"xai",
	"xiaomi",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-cn",
	"xiaomi-token-plan-sgp",
	"zai",
	"zai-coding-cn",
]);

type StoredDshProvider = {
	id: string;
	name?: string;
	api: EngineProviderApi;
	baseUrl: string;
	apiKeyEnv: string;
	models: EngineProviderModel[];
	/** true = cordis.patch.yml 中省略 api/baseURL，复用 dsh 内置 pi-ai 目录提供者 */
	useBuiltinCatalog?: boolean;
};

function unquoteYamlScalar(raw: string): string {
	const s = raw.trim();
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		if (s.startsWith('"')) {
			try {
				return JSON.parse(s) as string;
			} catch {
				return s.slice(1, -1);
			}
		}
		return s.slice(1, -1);
	}
	return s;
}

/** 从 `~/.dsh/.credentials.yaml` 的 `refs:` 区块无损读取全部凭据引用 */
function readDshCredentialRefs(filePath: string): Record<string, string> {
	if (!existsSync(filePath)) return {};
	const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
	const refs: Record<string, string> = {};
	let inRefs = false;
	for (const line of lines) {
		if (!inRefs) {
			if (/^refs:\s*(\{\})?$/.test(line.trim()) && !line.startsWith(" ")) {
				if (line.trim().endsWith("{}")) return {};
				inRefs = true;
			}
			continue;
		}
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		if (!line.startsWith(" ") && !line.startsWith("\t")) break;
		const m = /^\s+([A-Za-z0-9_.-]+|"[^"]+")\s*:\s*(.+)$/.exec(line);
		if (m) refs[unquoteYamlScalar(m[1]!)] = unquoteYamlScalar(m[2]!);
	}
	return refs;
}

/** 无损更新 `~/.dsh/.credentials.yaml` 的 `refs:` 区块（保留 `version` 与 `records:` 原样不动） */
function writeDshCredentialRef(filePath: string, refName: string, value: string | null): void {
	const orig = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
	const refs = readDshCredentialRefs(filePath);
	if (value === null) {
		if (!(refName in refs)) return;
		delete refs[refName];
	} else {
		refs[refName] = value;
	}

	const lines = orig === "" ? ["version: 1", "records: {}"] : orig.split(/\r?\n/);
	const out: string[] = [];
	let skippingRefs = false;
	for (const line of lines) {
		if (!skippingRefs && /^refs:\s*/.test(line) && !line.startsWith(" ")) {
			skippingRefs = true;
			continue;
		}
		if (skippingRefs) {
			if (line.trim() !== "" && !line.startsWith(" ") && !line.startsWith("\t")) {
				skippingRefs = false;
			} else {
				continue;
			}
		}
		out.push(line);
	}
	while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();

	const refKeys = Object.keys(refs).sort();
	if (refKeys.length === 0) {
		out.push("refs: {}");
	} else {
		out.push("refs:");
		for (const k of refKeys) {
			out.push(`  ${k}: ${JSON.stringify(refs[k]!)}`);
		}
	}
	writeTextAtomic(filePath, `${out.join("\n")}\n`, 0o600);
}

/** 将 `cordis.patch.yml` 拆分成顶层条目数组（保留其它条目的原文本，包括 `!!js` 表达式） */
function splitCordisPatchBlocks(text: string): Array<{ id: string | null; raw: string }> {
	const lines = text.split(/\r?\n/);
	const blocks: Array<{ id: string | null; lines: string[] }> = [];
	let current: { id: string | null; lines: string[] } | null = null;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!current) {
			if (!trimmed || trimmed.startsWith("#") || trimmed === "[]") continue;
		}
		if (line.startsWith("- ")) {
			if (current) blocks.push(current);
			const idMatch = /^- id:\s*(.+)$/.exec(line);
			current = { id: idMatch ? unquoteYamlScalar(idMatch[1]!) : null, lines: [line] };
			continue;
		}
		if (current) {
			const idMatch = /^\s+id:\s*(.+)$/.exec(line);
			if (current.id === null && idMatch && /^\s{2}id:/.test(line)) {
				current.id = unquoteYamlScalar(idMatch[1]!);
			}
			current.lines.push(line);
		}
	}
	if (current) blocks.push(current);
	return blocks.map((b) => ({ id: b.id, raw: b.lines.join("\n").trimEnd() }));
}

function parseDshLlmPiAiBlock(blockText: string): StoredDshProvider[] {
	const lines = blockText.split(/\r?\n/);
	const out: StoredDshProvider[] = [];
	let inProviders = false;
	let provIndent = -1;
	let curProv: (StoredDshProvider & { _hasApi?: boolean }) | null = null;
	let inModels = false;
	let curModel: EngineProviderModel | null = null;

	const flushModel = () => {
		if (curProv && curModel) {
			curProv.models.push(curModel);
			curModel = null;
		}
	};
	const flushProv = () => {
		flushModel();
		if (curProv) {
			const { _hasApi, ...rest } = curProv;
			if (!_hasApi && DSH_BUILTIN_CATALOG_PROVIDERS.has(rest.id)) {
				rest.useBuiltinCatalog = true;
			}
			out.push(rest);
			curProv = null;
		}
	};

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const indent = line.length - line.trimStart().length;

		if (!inProviders) {
			if (/^providers:\s*(\{\})?$/.test(trimmed)) {
				if (trimmed.endsWith("{}")) return [];
				inProviders = true;
				provIndent = indent;
			}
			continue;
		}

		if (indent <= provIndent) {
			flushProv();
			break;
		}

		if (indent === provIndent + 2 && trimmed.endsWith(":") && !trimmed.startsWith("-")) {
			flushProv();
			const id = unquoteYamlScalar(trimmed.slice(0, -1));
			curProv = {
				id,
				api: "openai-completions",
				baseUrl: "",
				apiKeyEnv: "",
				models: [],
			};
			inModels = false;
			continue;
		}

		if (!curProv) continue;

		if (indent === provIndent + 4) {
			flushModel();
			inModels = false;
			const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
			if (!kv) continue;
			const k = kv[1]!;
			const v = unquoteYamlScalar(kv[2]!);
			if (k === "displayName") curProv.name = v || undefined;
			else if (k === "api") {
				curProv.api = normalizeApi(v);
				curProv._hasApi = true;
			} else if (k === "baseURL" || k === "baseUrl") curProv.baseUrl = v;
			else if (k === "apiKeyEnv") curProv.apiKeyEnv = v;
			else if (k === "models") inModels = true;
			continue;
		}

		if (inModels && indent >= provIndent + 6) {
			const itemId = /^-\s*id:\s*(.+)$/.exec(trimmed);
			if (itemId) {
				flushModel();
				curModel = { id: unquoteYamlScalar(itemId[1]!) };
				continue;
			}
			const itemScalar = /^-\s*(.+)$/.exec(trimmed);
			if (itemScalar && !trimmed.includes(":")) {
				flushModel();
				curModel = { id: unquoteYamlScalar(itemScalar[1]!) };
				continue;
			}
			const subKv = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(trimmed);
			if (subKv && curModel) {
				if (subKv[1] === "id") curModel.id = unquoteYamlScalar(subKv[2]!);
				else if (subKv[1] === "name") curModel.name = unquoteYamlScalar(subKv[2]!);
			}
		}
	}
	flushProv();
	return out;
}

export function parseDshDefaultModelBlock(blockText: string): string | null {
	let provider = "";
	let model = "";
	for (const line of blockText.split(/\r?\n/)) {
		const trimmed = line.trim();
		const m = /^(provider|model):\s*(.+)$/.exec(trimmed);
		if (!m) continue;
		if (m[1] === "provider") provider = unquoteYamlScalar(m[2]!);
		else if (m[1] === "model") model = unquoteYamlScalar(m[2]!);
	}
	if (provider && model) return `${provider}/${model}`;
	return model || null;
}

/** 从 `~/.dsh/profiles/acp/cordis.patch.yml` 读取原生默认模型（供 `wiring.ts` 复用） */
export function readDshNativeDefaultModel(dshHome?: string | null, home: string = homedir()): string | null {
	const root = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(home, ".dsh");
	const patchFile = join(root, "profiles", "acp", "cordis.patch.yml");
	if (!existsSync(patchFile)) return null;
	try {
		const blocks = splitCordisPatchBlocks(readFileSync(patchFile, "utf8"));
		const defBlock = blocks.find((b) => b.id === "agent-default-model");
		return defBlock ? parseDshDefaultModelBlock(defBlock.raw) : null;
	} catch {
		return null;
	}
}

function renderDshLlmPiAiBlock(providers: StoredDshProvider[]): string {
	const lines = [
		"- id: llm-pi-ai",
		'  name: "@deepseek-ai/dsh-llm-pi-ai"',
		"  config:",
		providers.length === 0 ? "    providers: {}" : "    providers:",
	];
	for (const p of providers) {
		lines.push(`      ${JSON.stringify(p.id)}:`);
		if (p.name && p.name !== p.id) lines.push(`        displayName: ${JSON.stringify(p.name)}`);
		if (p.useBuiltinCatalog) {
			// dsh 内置 pi-ai 目录服务商：不覆写 api 与 baseURL，让 dsh 走 reuseCatalogProvider 启用原生协议与内置模型表
			if (p.apiKeyEnv) lines.push(`        apiKeyEnv: ${JSON.stringify(p.apiKeyEnv)}`);
		} else {
			lines.push(`        api: ${JSON.stringify(p.api)}`);
			if (p.baseUrl) lines.push(`        baseURL: ${JSON.stringify(p.baseUrl)}`);
			if (p.apiKeyEnv) lines.push(`        apiKeyEnv: ${JSON.stringify(p.apiKeyEnv)}`);
		}
		if (!p.useBuiltinCatalog && p.models.length > 0) {
			lines.push("        models:");
			for (const m of p.models) {
				lines.push(`          - id: ${JSON.stringify(m.id)}`);
				if (m.name && m.name !== m.id) lines.push(`            name: ${JSON.stringify(m.name)}`);
			}
		}
	}
	return lines.join("\n");
}

function renderDshDefaultModelBlock(provider: string, model: string): string {
	return [
		"- id: agent-default-model",
		'  name: "@deepseek-ai/dsh-agent-default-model"',
		"  config:",
		`    provider: ${JSON.stringify(provider)}`,
		`    model: ${JSON.stringify(model)}`,
	].join("\n");
}

function writeCordisPatchBlocks(filePath: string, blocks: Array<{ id: string | null; raw: string }>): void {
	const header = [
		"# Your patch layer for this dsh profile, applied after every bundle layer:",
		"# a top-level YAML array of loader patch entries (id-targeted config",
		"# overrides, disables, and insert lists; `!!js` expressions allowed).",
	].join("\n");
	if (blocks.length === 0) {
		writeTextAtomic(filePath, `${header}\n[]\n`);
		return;
	}
	writeTextAtomic(filePath, `${header}\n${blocks.map((b) => b.raw).join("\n")}\n`);
}

export function createDshProviderAdapter(options: {
	dshHome?: string | null;
	home?: string;
} = {}): EngineProviderAdapter {
	const home = options.home ?? homedir();
	const dshRoot = options.dshHome?.trim() || process.env.DSH_HOME?.trim() || join(home, ".dsh");
	const patchFile = join(dshRoot, "profiles", "acp", "cordis.patch.yml");
	const credentialsFile = join(dshRoot, ".credentials.yaml");

	const readCordis = (): {
		blocks: Array<{ id: string | null; raw: string }>;
		providers: StoredDshProvider[];
		defaultModel: string | null;
	} => {
		const text = existsSync(patchFile) ? readFileSync(patchFile, "utf8") : "";
		const blocks = splitCordisPatchBlocks(text);
		const llmBlock = blocks.find((b) => b.id === "llm-pi-ai");
		const defBlock = blocks.find((b) => b.id === "agent-default-model");
		const providers = llmBlock ? parseDshLlmPiAiBlock(llmBlock.raw) : [];
		const defaultModel = defBlock ? parseDshDefaultModelBlock(defBlock.raw) : null;
		return { blocks, providers, defaultModel };
	};

	return {
		engine: "dsh",
		editable: true,
		configPath: () => displayPath(patchFile),
		note: "直接无损读写 ~/.dsh/profiles/acp/cordis.patch.yml（llm-pi-ai / agent-default-model）与 ~/.dsh/.credentials.yaml（refs 凭据），保留原有条目。",
		noteEn: "Directly edits ~/.dsh/profiles/acp/cordis.patch.yml and ~/.dsh/.credentials.yaml refs while preserving other entries.",
		needsReloadOnChange: true,

		async list() {
			const { providers: list, defaultModel } = readCordis();
			const refs = readDshCredentialRefs(credentialsFile);
			const activeProv = defaultModel?.includes("/") ? defaultModel.split("/")[0] : null;

			const providers: EngineProviderRecord[] = list.map((p) => {
				const resolvedKey = p.apiKeyEnv ? (refs[p.apiKeyEnv] ?? process.env[p.apiKeyEnv] ?? "") : "";
				return {
					id: p.id,
					name: p.name,
					api: p.api,
					baseUrl: p.baseUrl,
					hasKey: resolvedKey.trim() !== "",
					keyHint: maskKey(resolvedKey),
					apiKeyEnv: p.apiKeyEnv || undefined,
					models: p.models,
					active: activeProv === p.id,
					...(p.useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
					source: "native",
				};
			});

			return { providers, defaultModel };
		},

		resolvePiImport(source: PiImportCandidate): PiImportPlan {
			if (source.isOAuth) {
				return {
					importable: false,
					...(source.api ? { rawApi: source.api } : {}),
					blockedReason: "OAuth 订阅凭据无法导出为静态 API Key，请在目标引擎中单独登录或填写 API Key",
					blockedReasonEn:
						"OAuth subscription tokens cannot be exported as a static API key; sign in or add an API key directly.",
				};
			}
			if (DSH_BUILTIN_CATALOG_PROVIDERS.has(source.id)) {
				return {
					importable: true,
					api: normalizeApi(source.api),
					baseUrl: source.baseUrl,
					useBuiltinCatalog: true,
					modeBadge: "DeepSeek 内置原生集成",
					modeBadgeEn: "DeepSeek built-in native",
				};
			}
			const raw = (source.api ?? "").trim();
			const std = raw === "" || raw === "openai-completions" || raw === "openai-responses" || raw === "responses" || raw === "anthropic-messages" || raw === "anthropic";
			if (/\{[^}]+\}/.test(source.baseUrl)) {
				return {
					importable: false,
					...(raw && !std ? { rawApi: raw } : {}),
					blockedReason: "Base URL 含未展开占位符，请切换到「自己输入」填写具体端点",
					blockedReasonEn: "Base URL contains an unresolved placeholder; enter the concrete endpoint manually.",
				};
			}
			if (!std) {
				return {
					importable: false,
					rawApi: raw,
					blockedReason: `DeepSeek 未内置协议「${raw}」，无法直接导入`,
					blockedReasonEn: `DeepSeek does not include built-in support for protocol "${raw}".`,
				};
			}
			return {
				importable: true,
				api: normalizeApi(source.api),
				baseUrl: source.baseUrl,
			};
		},

		async upsert(input: EngineProviderInput) {
			const { blocks, providers: list } = readCordis();
			const refs = readDshCredentialRefs(credentialsFile);
			const prevKey = input.previousId ?? input.id;
			const existing = list.find((p) => p.id === prevKey);
			const apiKeyEnv = input.apiKeyEnv || existing?.apiKeyEnv || envVarNameFor("dsh", input.id);

			if (existing && existing.apiKeyEnv && existing.apiKeyEnv !== apiKeyEnv) {
				if (!input.apiKey && refs[existing.apiKeyEnv]) {
					writeDshCredentialRef(credentialsFile, apiKeyEnv, refs[existing.apiKeyEnv]!);
				}
				writeDshCredentialRef(credentialsFile, existing.apiKeyEnv, null);
			}
			if (input.apiKey) {
				writeDshCredentialRef(credentialsFile, apiKeyEnv, input.apiKey);
			}

			const useBuiltinCatalog =
				input.useBuiltinCatalog === true ||
				(input.useBuiltinCatalog === undefined &&
					existing?.useBuiltinCatalog === true &&
					DSH_BUILTIN_CATALOG_PROVIDERS.has(input.id));

			const nextItem: StoredDshProvider = {
				id: input.id,
				name: input.name,
				api: input.api ?? "openai-completions",
				baseUrl: useBuiltinCatalog ? "" : input.baseUrl,
				apiKeyEnv,
				models: useBuiltinCatalog ? [] : input.models,
				...(useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
			};
			const nextProviders = list.filter((p) => p.id !== prevKey && p.id !== input.id);
			nextProviders.push(nextItem);

			const nextBlocks = blocks.filter((b) => b.id !== "llm-pi-ai");
			nextBlocks.push({ id: "llm-pi-ai", raw: renderDshLlmPiAiBlock(nextProviders) });

			if (input.setAsDefault) {
				const chosen = input.defaultModelId ?? input.models[0]?.id;
				if (chosen) {
					const withoutDef = nextBlocks.filter((b) => b.id !== "agent-default-model");
					withoutDef.push({ id: "agent-default-model", raw: renderDshDefaultModelBlock(input.id, chosen) });
					writeCordisPatchBlocks(patchFile, withoutDef);
					return;
				}
			}
			writeCordisPatchBlocks(patchFile, nextBlocks);
		},

		async remove(providerId: string) {
			const { blocks, providers: list, defaultModel } = readCordis();
			const target = list.find((p) => p.id === providerId);
			if (!target) return false;
			const nextProviders = list.filter((p) => p.id !== providerId);
			let nextBlocks = blocks.filter((b) => b.id !== "llm-pi-ai");
			if (nextProviders.length > 0) {
				nextBlocks.push({ id: "llm-pi-ai", raw: renderDshLlmPiAiBlock(nextProviders) });
			}
			// 删除当前默认服务商时一并清掉失效的 agent-default-model，避免 dsh 找不到模型报错
			if (defaultModel && defaultModel.startsWith(`${providerId}/`)) {
				nextBlocks = nextBlocks.filter((b) => b.id !== "agent-default-model");
			}
			writeCordisPatchBlocks(patchFile, nextBlocks);
			if (target.apiKeyEnv) {
				writeDshCredentialRef(credentialsFile, target.apiKeyEnv, null);
			}
			return true;
		},

		async setDefaultModel(providerId: string, modelId: string) {
			const { blocks } = readCordis();
			const nextBlocks = blocks.filter((b) => b.id !== "agent-default-model");
			nextBlocks.push({ id: "agent-default-model", raw: renderDshDefaultModelBlock(providerId, modelId) });
			writeCordisPatchBlocks(patchFile, nextBlocks);
		},

		async readSecretKey(providerId: string) {
			const { providers: list } = readCordis();
			const target = list.find((p) => p.id === providerId);
			if (!target?.apiKeyEnv) return undefined;
			const refs = readDshCredentialRefs(credentialsFile);
			return refs[target.apiKeyEnv]?.trim() || process.env[target.apiKeyEnv]?.trim() || undefined;
		},
	};
}
