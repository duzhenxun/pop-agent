import {
	createClaudeProviderAdapter,
	createClineProviderAdapter,
	createFreehandProviderAdapter,
	createOpencodeProviderAdapter,
	createQwenProviderAdapter,
} from "./adapters-json.js";
import {
	createCodexProviderAdapter,
	createDshProviderAdapter,
	createGooseProviderAdapter,
	createKimiProviderAdapter,
} from "./adapters-toml-yaml.js";
import { buildEngineCatalogMetadata } from "./catalog-presets.js";
import type { EngineLoginOption, EngineProviderAdapter, EngineProviderConfigSummary } from "./types.js";

const ENGINE_LOGIN_OPTIONS: Record<string, EngineLoginOption[]> = {
	freehand: [
		{ id: "chatgpt", command: "freehand login", label: "ChatGPT 订阅登录", labelEn: "Sign in with ChatGPT", description: "Plus / Pro 订阅额度", descriptionEn: "Plus / Pro subscription" },
		{ id: "copilot", command: "freehand login copilot", label: "GitHub Copilot 登录", labelEn: "Login GitHub Copilot", description: "复用 Copilot 订阅", descriptionEn: "Use Copilot subscription" },
		{ id: "anthropic", command: "freehand login anthropic", label: "Anthropic 登录", labelEn: "Login Anthropic" },
		{ id: "deepseek", command: "freehand login deepseek", label: "DeepSeek 登录", labelEn: "Login DeepSeek" },
		{ id: "openrouter", command: "freehand login openrouter", label: "OpenRouter 登录", labelEn: "Login OpenRouter" },
		{ id: "gemini", command: "freehand login gemini", label: "Gemini 登录", labelEn: "Login Gemini" },
		{ id: "vertex", command: "freehand login vertex", label: "Vertex AI (gcloud)", labelEn: "Vertex AI (gcloud)" },
		{ id: "bedrock", command: "freehand login bedrock", label: "AWS Bedrock", labelEn: "AWS Bedrock" },
		{ id: "azure", command: "freehand login azure", label: "Azure OpenAI", labelEn: "Azure OpenAI" },
	],
	codex: [
		{ id: "oauth", command: "codex login", label: "ChatGPT 订阅登录", labelEn: "Sign in with ChatGPT" },
		{ id: "device", command: "codex login --device-auth", label: "设备码登录", labelEn: "Device code login" },
		{ id: "apikey", command: "codex login --with-api-key", label: "API Key 登录", labelEn: "Login with API key" },
	],
	cline: [
		{ id: "auth", command: "cline auth", label: "配置服务商认证 (cline auth)", labelEn: "Configure auth (cline auth)" },
		{ id: "local", command: "cline local", label: "连接本地模型 (Ollama / LM Studio)", labelEn: "Local model (cline local)" },
	],
};

function createAccountManagedAdapter(options: {
	engine: string;
	note: string;
	noteEn: string;
	loginCommand?: string;
	loginLabel?: string;
	loginLabelEn?: string;
}): EngineProviderAdapter {
	return {
		engine: options.engine,
		editable: false,
		configPath: () => null,
		note: options.note,
		noteEn: options.noteEn,
		loginCommand: options.loginCommand,
		loginLabel: options.loginLabel,
		loginLabelEn: options.loginLabelEn,
		needsReloadOnChange: false,
		list: async () => ({ providers: [], defaultModel: null }),
	};
}

export type EngineProviderRegistry = {
	get: (engine: string) => EngineProviderAdapter | null;
	summary: (engine: string) => Promise<EngineProviderConfigSummary>;
	extraEnvFor: (engine: string) => Record<string, string>;
};

export function createEngineProviderRegistry(options: {
	codexHome?: string | null;
	dshHome?: string | null;
	home?: string;
} = {}): EngineProviderRegistry {
	const adapters = new Map<string, EngineProviderAdapter>();
	const register = (adapter: EngineProviderAdapter) => adapters.set(adapter.engine, adapter);

	// 8 个支持自定义模型 / 服务商配置的引擎（全部纯原生配置路径，不在 ~/.pop-agent 留任何影子文件）
	register(createOpencodeProviderAdapter({ home: options.home }));
	register(createClaudeProviderAdapter({ home: options.home }));
	register(createCodexProviderAdapter({ codexHome: options.codexHome, home: options.home }));
	register(createQwenProviderAdapter({ home: options.home }));
	register(createKimiProviderAdapter({ home: options.home }));
	register(createGooseProviderAdapter({ home: options.home }));
	register(createClineProviderAdapter({ home: options.home }));
	register(createFreehandProviderAdapter({ home: options.home }));
	register(createDshProviderAdapter({ dshHome: options.dshHome, home: options.home }));

	// 3 个官方账号 / 订阅托管模型引擎（提供快捷终端登录入口）
	register(
		createAccountManagedAdapter({
			engine: "copilot",
			note: "GitHub Copilot 支持 GitHub 账号登录（copilot login），新版 CLI 也原生支持 BYOK（~/.copilot/providers.json 与 Ollama 本地发现）。",
			noteEn: "GitHub Copilot supports GitHub sign-in (`copilot login`) and native BYOK (`~/.copilot/providers.json` and local Ollama).",
			loginCommand: "copilot login",
			loginLabel: "终端登录 GitHub Copilot",
			loginLabelEn: "Login GitHub Copilot",
		}),
	);
	register(
		createAccountManagedAdapter({
			engine: "grok",
			note: "Grok Build 的模型由 xAI / Grok 账号或 XAI_API_KEY 托管，也支持 ~/.grok/config.toml 的 [model.*] 自定义模型；可在下方一键打开终端完成账号登录。",
			noteEn: "Grok Build models are managed by your xAI / Grok account, XAI_API_KEY, or custom `[model.*]` entries in `~/.grok/config.toml`.",
			loginCommand: "grok login",
			loginLabel: "终端登录 Grok Build",
			loginLabelEn: "Login Grok Build",
		}),
	);
	register(
		createAccountManagedAdapter({
			engine: "agy",
			note: "Antigravity 使用 Google 账号体系与内置模型目录，不支持自定义第三方 API 服务商。",
			noteEn: "Antigravity uses your Google account and built-in model catalog.",
			loginCommand: "agy login",
			loginLabel: "终端登录 Antigravity",
			loginLabelEn: "Login Antigravity",
		}),
	);

	return {
		get(engine: string) {
			return adapters.get(engine) ?? null;
		},

		async summary(engine: string): Promise<EngineProviderConfigSummary> {
			const adapter = adapters.get(engine);
			if (!adapter) {
				return {
					engine,
					editable: false,
					configPath: null,
					defaultModel: null,
					needsReloadOnChange: false,
					providers: [],
				};
			}
			const { providers, defaultModel } = await adapter.list();
			const loginOptions = ENGINE_LOGIN_OPTIONS[engine];
			const { subscriptions, builtinCatalog } = buildEngineCatalogMetadata(engine, providers);
			return {
				engine,
				editable: adapter.editable,
				configPath: adapter.configPath(),
				note: adapter.note,
				noteEn: adapter.noteEn,
				loginCommand: adapter.loginCommand,
				loginLabel: adapter.loginLabel,
				loginLabelEn: adapter.loginLabelEn,
				...(loginOptions && loginOptions.length > 0 ? { loginOptions } : {}),
				...(subscriptions.length > 0 ? { subscriptions } : {}),
				...(builtinCatalog.length > 0 ? { builtinCatalog } : {}),
				defaultModel,
				needsReloadOnChange: adapter.needsReloadOnChange === true,
				providers,
			};
		},

		extraEnvFor(engine: string): Record<string, string> {
			return adapters.get(engine)?.extraEnv?.() ?? {};
		},
	};
}
