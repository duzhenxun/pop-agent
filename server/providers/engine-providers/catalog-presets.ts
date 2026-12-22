/**
 * 各非 Pi Agent 的原生订阅 / 登录渠道与内置服务商目录元数据。
 *
 * 供「后台设置 → 模型」面板 1:1 复刻 Pi 风格（订阅服务 / 官方内置 / 从 Pi 导入 / 自己输入）：
 *   - 只列每个 Agent 原生真正支持的方式与目录，不编造不存在的能力；
 *   - `buildEngineCatalogMetadata()` 会结合当前已配置 `providers` 实时计算连接态与未配置目录。
 */
import { DSH_BUILTIN_CATALOG_PROVIDERS } from "./adapters-toml-yaml.js";
import type {
	EngineBuiltinCatalogEntry,
	EngineProviderRecord,
	EngineSubscriptionEntry,
} from "./types.js";

type SubscriptionPreset = Omit<EngineSubscriptionEntry, "connected">;

const DSH_PROVIDER_LABELS: Record<string, string> = {
	"amazon-bedrock": "Amazon Bedrock",
	"ant-ling": "Ant Ling",
	anthropic: "Anthropic",
	"azure-openai-responses": "Azure OpenAI",
	baseten: "Baseten",
	cerebras: "Cerebras",
	"cloudflare-ai-gateway": "Cloudflare AI Gateway",
	"cloudflare-workers-ai": "Cloudflare Workers AI",
	deepseek: "DeepSeek",
	fireworks: "Fireworks",
	"github-copilot": "GitHub Copilot",
	google: "Google Gemini",
	"google-vertex": "Google Vertex AI",
	groq: "Groq",
	huggingface: "Hugging Face",
	"kimi-coding": "Kimi Coding",
	meta: "Meta",
	minimax: "MiniMax",
	"minimax-cn": "MiniMax CN",
	mistral: "Mistral",
	moonshotai: "Moonshot AI",
	"moonshotai-cn": "Moonshot AI CN",
	nvidia: "NVIDIA",
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex",
	opencode: "OpenCode",
	"opencode-go": "OpenCode Go",
	openrouter: "OpenRouter",
	"qwen-token-plan": "Qwen Token Plan",
	"qwen-token-plan-cn": "Qwen Token Plan CN",
	"qwen-token-plan-individual": "Qwen Token Plan Individual",
	radius: "Radius",
	together: "Together",
	"vercel-ai-gateway": "Vercel AI Gateway",
	xai: "xAI",
	xiaomi: "Xiaomi",
	"xiaomi-token-plan-ams": "Xiaomi Token Plan (AMS)",
	"xiaomi-token-plan-cn": "Xiaomi Token Plan (CN)",
	"xiaomi-token-plan-sgp": "Xiaomi Token Plan (SGP)",
	zai: "Z.ai",
	"zai-coding-cn": "Z.ai Coding CN",
};

const DSH_EXTRA_CONFIG_IDS = new Set([
	"amazon-bedrock",
	"azure-openai-responses",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"google-vertex",
]);

function buildDshBuiltinCatalog(): EngineBuiltinCatalogEntry[] {
	return [...DSH_BUILTIN_CATALOG_PROVIDERS]
		.sort((a, b) => (DSH_PROVIDER_LABELS[a] ?? a).localeCompare(DSH_PROVIDER_LABELS[b] ?? b))
		.map((id) => ({
			id,
			name: DSH_PROVIDER_LABELS[id] ?? id,
			api: id === "anthropic" ? "anthropic-messages" : id === "openai" || id === "openai-codex" ? "openai-responses" : "openai-completions",
			baseUrl: "",
			useBuiltinCatalog: true,
			...(DSH_EXTRA_CONFIG_IDS.has(id) ? { needsExtraConfig: true } : {}),
			badge: DSH_EXTRA_CONFIG_IDS.has(id) ? "需额外配置" : "原生目录",
			badgeEn: DSH_EXTRA_CONFIG_IDS.has(id) ? "Needs setup" : "Built-in",
		}));
}

const ENGINE_SUBSCRIPTION_PRESETS: Record<string, SubscriptionPreset[]> = {
	dsh: [
		{
			id: "deepseek-account",
			name: "DeepSeek 账号",
			nameEn: "DeepSeek Account",
			command: "dsh",
			subscription: true,
			providerId: "deepseek-account",
			description: "DeepSeek 官方账号额度",
			descriptionEn: "DeepSeek official account quota",
		},
	],
	freehand: [
		{
			id: "chatgpt",
			name: "ChatGPT Plus / Pro",
			command: "freehand login",
			subscription: true,
			providerId: "chatgpt",
			description: "使用 ChatGPT 订阅额度",
			descriptionEn: "Use ChatGPT Plus/Pro subscription",
		},
		{
			id: "copilot",
			name: "GitHub Copilot",
			command: "freehand login copilot",
			subscription: true,
			providerId: "copilot",
			description: "复用 GitHub Copilot 订阅",
			descriptionEn: "Use GitHub Copilot subscription",
		},
		{
			id: "vertex",
			name: "Google Vertex AI (gcloud)",
			command: "freehand login vertex",
			subscription: true,
			providerId: "vertex",
			description: "通过 gcloud 登录 Vertex AI",
			descriptionEn: "Sign in to Vertex AI via gcloud",
		},
	],
	cline: [
		{
			id: "openai-codex",
			name: "ChatGPT Plus / Pro (Codex)",
			command: "cline auth",
			subscription: true,
			providerId: "openai-codex",
			description: "在 cline auth 中选择 ChatGPT 订阅登录",
			descriptionEn: "Sign in with ChatGPT inside `cline auth`",
		},
		{
			id: "cline",
			name: "Cline 账号",
			nameEn: "Cline Account",
			command: "cline auth",
			subscription: true,
			providerId: "cline",
			description: "使用 Cline 官方账号与免费/付费额度",
			descriptionEn: "Sign in with Cline account",
		},
		{
			id: "cline-local",
			name: "本地模型向导 (Ollama / LM Studio)",
			nameEn: "Local Models (Ollama / LM Studio)",
			command: "cline local",
			subscription: false,
			description: "交互接入本机 Ollama 或 LM Studio",
			descriptionEn: "Connect local Ollama or LM Studio",
		},
	],
	opencode: [
		{
			id: "opencode",
			name: "OpenCode Console",
			command: "opencode auth login",
			subscription: true,
			providerId: "opencode",
			description: "OpenCode 官方账号（内置多厂商模型）",
			descriptionEn: "OpenCode Console account",
		},
		{
			id: "opencode-auth",
			name: "OAuth / 第三方集成认证",
			nameEn: "OAuth / Provider Auth",
			command: "opencode auth login",
			subscription: false,
			description: "通过 opencode auth login 接入任意内置服务商",
			descriptionEn: "Authenticate any provider via `opencode auth login`",
		},
	],
	codex: [
		{
			id: "codex-chatgpt",
			name: "ChatGPT 订阅账号",
			nameEn: "ChatGPT Subscription",
			command: "codex login",
			subscription: true,
			description: "浏览器 OAuth 登录 ChatGPT Plus/Pro",
			descriptionEn: "Sign in with ChatGPT OAuth",
		},
		{
			id: "codex-device",
			name: "设备码登录",
			nameEn: "Device Code Login",
			command: "codex login --device-auth",
			subscription: true,
			description: "无浏览器环境通过设备码授权",
			descriptionEn: "Headless device-code authorization",
		},
		{
			id: "codex-apikey",
			name: "OpenAI API Key 登录",
			nameEn: "Login with API Key",
			command: "codex login --with-api-key",
			subscription: false,
			description: "写入 ~/.codex/auth.json",
			descriptionEn: "Store API key into ~/.codex/auth.json",
		},
	],
	claude: [
		{
			id: "claude-account",
			name: "Claude 订阅账号",
			nameEn: "Claude Subscription",
			command: "claude",
			subscription: true,
			description: "使用 Claude Pro / Max / Team 订阅登录",
			descriptionEn: "Sign in with Claude subscription",
		},
	],
	qwen: [
		{
			id: "qwen-subscription",
			name: "通义千问账号 / 订阅",
			nameEn: "Qwen Account / Subscription",
			command: "qwen",
			subscription: true,
			providerId: "qwen-subscription",
			description: "终端运行 qwen 完成通义账号授权",
			descriptionEn: "Run `qwen` to authorize your Qwen account",
		},
	],
	kimi: [
		{
			id: "kimi-account",
			name: "Kimi Coding 订阅账号",
			nameEn: "Kimi Coding Subscription",
			command: "kimi login",
			subscription: true,
			description: "登录 Moonshot / Kimi Coding 订阅",
			descriptionEn: "Sign in with Kimi Coding subscription",
		},
	],
	goose: [
		{
			id: "goose-configure",
			name: "Goose 交互配置向导",
			nameEn: "Goose Configure Wizard",
			command: "goose configure",
			subscription: false,
			description: "配置 Goose 内置服务商、OAuth 与系统 Keyring",
			descriptionEn: "Configure built-in providers, OAuth, and system keyring",
		},
	],
	copilot: [
		{
			id: "github-copilot",
			name: "GitHub Copilot",
			command: "copilot login",
			subscription: true,
			description: "登录 GitHub 账号复用 Copilot 订阅额度",
			descriptionEn: "Sign in with GitHub for Copilot subscription",
		},
	],
	grok: [
		{
			id: "grok-account",
			name: "xAI / Grok 账号",
			nameEn: "xAI / Grok Account",
			command: "grok login",
			subscription: true,
			description: "登录 xAI 账号（支持浏览器与设备码）",
			descriptionEn: "Sign in with xAI account",
		},
	],
	agy: [
		{
			id: "agy-google",
			name: "Google Antigravity 账号",
			nameEn: "Google Antigravity Account",
			command: "agy login",
			subscription: true,
			description: "登录 Google 账号使用内置模型目录",
			descriptionEn: "Sign in with Google account",
		},
	],
};

const ENGINE_BUILTIN_CATALOGS: Record<string, EngineBuiltinCatalogEntry[]> = {
	dsh: buildDshBuiltinCatalog(),
	freehand: [
		{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", defaultModels: [{ id: "gpt-6.1-sol" }], badge: "Responses", badgeEn: "Responses" },
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", defaultModels: [{ id: "claude-opus-5-5" }], badge: "Anthropic", badgeEn: "Anthropic" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", defaultModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }], badge: "2 个模型", badgeEn: "2 models" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "gemini", name: "Google Gemini", api: "openai-completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY", badge: "Gemini", badgeEn: "Gemini" },
		{ id: "kimi", name: "Kimi (Moonshot)", api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1", apiKeyEnv: "MOONSHOT_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "qwen", name: "Qwen (DashScope)", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "xai", name: "xAI (Grok)", api: "openai-completions", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "groq", name: "Groq", api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "mistral", name: "Mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "minimax", name: "MiniMax", api: "openai-completions", baseUrl: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "zhipu", name: "智谱 Z.ai", api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyEnv: "ZHIPU_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "bedrock", name: "AWS Bedrock", api: "anthropic-messages", baseUrl: "", needsExtraConfig: true, loginCommand: "freehand login bedrock", badge: "需额外配置", badgeEn: "Needs setup" },
		{ id: "azure", name: "Azure OpenAI", api: "openai-responses", baseUrl: "", needsExtraConfig: true, loginCommand: "freehand login azure", badge: "需额外配置", badgeEn: "Needs setup" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "lmstudio", name: "LM Studio (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
	cline: [
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", badge: "Anthropic", badgeEn: "Anthropic" },
		{ id: "openai-compatible", name: "OpenAI Compatible", api: "openai-completions", baseUrl: "https://api.openai.com/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com", defaultModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }], badge: "2 个模型", badgeEn: "2 models" },
		{ id: "gemini", name: "Google Gemini", api: "openai-completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", badge: "Gemini", badgeEn: "Gemini" },
		{ id: "xai", name: "xAI (Grok)", api: "openai-completions", baseUrl: "https://api.x.ai/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "qwen", name: "Qwen (DashScope)", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "moonshot", name: "Moonshot / Kimi", api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "lmstudio", name: "LM Studio (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "bedrock", name: "AWS Bedrock", api: "anthropic-messages", baseUrl: "", needsExtraConfig: true, loginCommand: "cline auth", badge: "需额外配置", badgeEn: "Needs setup" },
		{ id: "vertex", name: "Google Vertex AI", api: "anthropic-messages", baseUrl: "", needsExtraConfig: true, loginCommand: "cline auth", badge: "需额外配置", badgeEn: "Needs setup" },
	],
	opencode: [
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", badge: "@ai-sdk/anthropic", badgeEn: "@ai-sdk/anthropic" },
		{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", badge: "@ai-sdk/openai", badgeEn: "@ai-sdk/openai" },
		{ id: "google", name: "Google Gemini", api: "openai-completions", baseUrl: "", useBuiltinCatalog: true, badge: "@ai-sdk/google", badgeEn: "@ai-sdk/google" },
		{ id: "google-vertex", name: "Google Vertex AI", api: "openai-completions", baseUrl: "", useBuiltinCatalog: true, needsExtraConfig: true, badge: "需额外配置", badgeEn: "Needs setup" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", defaultModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }], badge: "2 个模型", badgeEn: "2 models" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "xai", name: "xAI (Grok)", api: "openai-completions", baseUrl: "https://api.x.ai/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "groq", name: "Groq", api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "mistral", name: "Mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "lmstudio", name: "LM Studio (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
	codex: [
		{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", badge: "Responses", badgeEn: "Responses" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-responses", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", badge: "Responses", badgeEn: "Responses" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-responses", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", badge: "Responses", badgeEn: "Responses" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-responses", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "lmstudio", name: "LM Studio (本地)", api: "openai-responses", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
	claude: [
		{ id: "anthropic", name: "Anthropic 官方", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", badge: "Anthropic", badgeEn: "Anthropic" },
		{ id: "deepseek", name: "DeepSeek (Anthropic 兼容)", api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic", defaultModels: [{ id: "deepseek-chat" }], badge: "Anthropic 兼容", badgeEn: "Anthropic compat" },
		{ id: "minimax", name: "MiniMax (Anthropic 兼容)", api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", badge: "Anthropic 兼容", badgeEn: "Anthropic compat" },
		{ id: "zhipu", name: "智谱 (Anthropic 兼容)", api: "anthropic-messages", baseUrl: "https://open.bigmodel.cn/api/anthropic", badge: "Anthropic 兼容", badgeEn: "Anthropic compat" },
	],
	qwen: [
		{ id: "openai", name: "OpenAI", api: "openai-completions", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", badge: "原生协议", badgeEn: "Native" },
		{ id: "openai-responses", name: "OpenAI Responses", api: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", badge: "Responses", badgeEn: "Responses" },
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", badge: "原生协议", badgeEn: "Native" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", defaultModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }], badge: "2 个模型", badgeEn: "2 models" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
	kimi: [
		{ id: "moonshot", name: "Moonshot / Kimi", api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1", apiKeyEnv: "MOONSHOT_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", badge: "Responses", badgeEn: "Responses" },
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", badge: "Anthropic", badgeEn: "Anthropic" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
	goose: [
		{ id: "openai", name: "OpenAI", api: "openai-completions", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", badge: "OpenAI", badgeEn: "OpenAI" },
		{ id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", badge: "Anthropic", badgeEn: "Anthropic" },
		{ id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", defaultModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }], badge: "2 个模型", badgeEn: "2 models" },
		{ id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", badge: "多厂商网关", badgeEn: "Multi-provider" },
		{ id: "google", name: "Google Gemini", api: "openai-completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY", badge: "Gemini", badgeEn: "Gemini" },
		{ id: "groq", name: "Groq", api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "mistral", name: "Mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "xai", name: "xAI (Grok)", api: "openai-completions", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY", badge: "OpenAI 兼容", badgeEn: "OpenAI compat" },
		{ id: "ollama", name: "Ollama (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
		{ id: "lmstudio", name: "LM Studio (本地)", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, badge: "本地免密钥", badgeEn: "Local keyless" },
	],
};

export function buildEngineCatalogMetadata(
	engine: string,
	configuredProviders: readonly EngineProviderRecord[],
): {
	subscriptions: EngineSubscriptionEntry[];
	builtinCatalog: EngineBuiltinCatalogEntry[];
} {
	const configuredById = new Map(configuredProviders.map((p) => [p.id.toLowerCase(), p]));
	const subPresets = ENGINE_SUBSCRIPTION_PRESETS[engine] ?? [];
	const subscriptions: EngineSubscriptionEntry[] = subPresets
		.map((preset) => {
			const matched = preset.providerId ? configuredById.get(preset.providerId.toLowerCase()) : undefined;
			return {
				...preset,
				connected: Boolean(matched?.hasKey),
			};
		})
		.sort((a, b) => Number(b.connected) - Number(a.connected));

	const rawCatalog = ENGINE_BUILTIN_CATALOGS[engine] ?? [];
	const builtinCatalog = rawCatalog.filter((entry) => !configuredById.has(entry.id.toLowerCase()));
	return { subscriptions, builtinCatalog };
}
