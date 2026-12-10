/**
 * 多 Agent 原生模型 / 服务商配置适配层类型定义。
 *
 * 与 Pi 独有的 `~/.pi/agent/models.json` 解耦：每个引擎各自读写自己的原生配置文件，
 * 既让 PopAgent 里的「模型」面板具备与 Pi 一致的服务商增删改体验，也保证用户在原生 CLI
 * 里看到的仍是同一份配置。
 */

export type EngineProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export type EngineProviderModel = {
	id: string;
	name?: string;
};

export type EngineProviderRecord = {
	id: string;
	name?: string;
	api: EngineProviderApi;
	baseUrl: string;
	/** 脱敏后的密钥提示（如 `sk-12…89`），绝不返回原文密钥 */
	keyHint?: string;
	hasKey: boolean;
	/** 环境变量名（如 `OPENAI_API_KEY`），当该引擎通过环境变量读密钥时展示 */
	apiKeyEnv?: string;
	models: EngineProviderModel[];
	/** 是否为当前默认 / 激活的服务商 */
	active?: boolean;
	source?: "native" | "profile";
};

export type EngineProviderInput = {
	id: string;
	previousId?: string;
	name?: string;
	api?: EngineProviderApi;
	baseUrl: string;
	/** 编辑已有项时留空表示保留原密钥 */
	apiKey?: string;
	apiKeyEnv?: string;
	models: EngineProviderModel[];
	setAsDefault?: boolean;
	defaultModelId?: string;
};

export type EngineProviderConfigSummary = {
	engine: string;
	editable: boolean;
	/** 展示给用户的原生配置文件路径（带 `~` 缩写） */
	configPath: string | null;
	note?: string;
	noteEn?: string;
	/** 支持交互登录的终端快捷命令（如 `copilot`、`cursor-agent login`、`kimi login`） */
	loginCommand?: string;
	loginLabel?: string;
	loginLabelEn?: string;
	defaultModel: string | null;
	needsReloadOnChange: boolean;
	providers: EngineProviderRecord[];
};

export type EngineProviderAdapter = {
	engine: string;
	editable: boolean;
	configPath: () => string | null;
	note?: string;
	noteEn?: string;
	loginCommand?: string;
	loginLabel?: string;
	loginLabelEn?: string;
	needsReloadOnChange?: boolean;
	list: () => Promise<{ providers: EngineProviderRecord[]; defaultModel: string | null }>;
	upsert?: (input: EngineProviderInput) => Promise<void>;
	remove?: (providerId: string) => Promise<boolean>;
	setDefaultModel?: (providerId: string, modelId: string) => Promise<void>;
	/** 仅在服务端内部使用（拉取远端模型列表 / 测试连通性），绝不返回前端 */
	readSecretKey?: (providerId: string) => Promise<string | undefined>;
	/** 可选：启动对应引擎子进程时注入的环境变量（例如通过 UI 保存的密钥对应的 env var） */
	extraEnv?: () => Record<string, string>;
};

export type PiImportSource = {
	id: string;
	name: string;
	api: EngineProviderApi;
	baseUrl: string;
	hasKey: boolean;
	keyHint?: string;
	models: EngineProviderModel[];
	/** 若为 OAuth 订阅登录而非静态 API Key，无法直接导出为静态 key */
	isOAuth: boolean;
};
