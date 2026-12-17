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
import type { EngineProviderAdapter, EngineProviderConfigSummary } from "./types.js";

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
			note: "GitHub Copilot 的模型由 GitHub 订阅账号托管，不支持自定义第三方 API 服务商；可在下方一键打开终端登录或切换 GitHub 账号。",
			noteEn: "GitHub Copilot models are managed by your GitHub subscription. Use the login button below to sign in or switch accounts.",
			loginCommand: "copilot",
			loginLabel: "终端登录 GitHub Copilot",
			loginLabelEn: "Login GitHub Copilot",
		}),
	);
	register(
		createAccountManagedAdapter({
			engine: "grok",
			note: "Grok Build（原 Cursor）的模型由 xAI / Grok 账号（或 XAI_API_KEY）托管；可在下方一键打开终端完成账号登录。",
			noteEn: "Grok Build (formerly Cursor) models are managed by your xAI / Grok account (or XAI_API_KEY). Use the button below to sign in.",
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
			return {
				engine,
				editable: adapter.editable,
				configPath: adapter.configPath(),
				note: adapter.note,
				noteEn: adapter.noteEn,
				loginCommand: adapter.loginCommand,
				loginLabel: adapter.loginLabel,
				loginLabelEn: adapter.loginLabelEn,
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
