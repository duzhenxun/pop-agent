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
	/** true = 复用目标引擎自带的内置目录协议与端点（如 dsh 的 pi-ai 内置服务商） */
	useBuiltinCatalog?: boolean;
	/** true = 来自原生 OAuth / 订阅登录的只读凭据，不在表单里编辑或删除 */
	readOnly?: boolean;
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
	/** true = 走目标引擎内置服务商目录格式（不强写自定义 api / baseURL） */
	useBuiltinCatalog?: boolean;
};

export type PiImportCandidate = {
	id: string;
	api?: string;
	baseUrl: string;
	models: EngineProviderModel[];
	isOAuth: boolean;
	hasKey: boolean;
};

export type PiImportPlan =
	| {
			importable: true;
			targetId?: string;
			api: EngineProviderApi;
			baseUrl: string;
			useBuiltinCatalog?: boolean;
			/** 界面展示的原生集成 / 协议适配徽标 */
			modeBadge?: string;
			modeBadgeEn?: string;
	  }
	| {
			importable: false;
			rawApi?: string;
			blockedReason: string;
			blockedReasonEn: string;
	  };

export type EngineLoginOption = {
	id: string;
	command: string;
	label: string;
	labelEn?: string;
	description?: string;
	descriptionEn?: string;
};

export type EngineSubscriptionEntry = {
	id: string;
	name: string;
	nameEn?: string;
	command: string;
	subscription: boolean;
	connected: boolean;
	providerId?: string;
	description?: string;
	descriptionEn?: string;
};

export type EngineBuiltinCatalogEntry = {
	id: string;
	name: string;
	api: EngineProviderApi;
	baseUrl: string;
	apiKeyEnv?: string;
	useBuiltinCatalog?: boolean;
	needsExtraConfig?: boolean;
	keyless?: boolean;
	loginCommand?: string;
	defaultModels?: EngineProviderModel[];
	badge?: string;
	badgeEn?: string;
};

export type EngineProviderConfigSummary = {
	engine: string;
	editable: boolean;
	/** 展示给用户的原生配置文件路径（带 `~` 缩写） */
	configPath: string | null;
	note?: string;
	noteEn?: string;
	/** 支持交互登录的终端快捷命令（如 `copilot login`、`grok login`、`kimi login`） */
	loginCommand?: string;
	loginLabel?: string;
	loginLabelEn?: string;
	/** 多登录/接入命令清单（如 FreeHand 的 ChatGPT / Copilot / Vertex / Anthropic / DeepSeek 等） */
	loginOptions?: EngineLoginOption[];
	/** 原生订阅 / OAuth / 终端登录渠道（对齐 Pi 的「订阅服务」Tab） */
	subscriptions?: EngineSubscriptionEntry[];
	/** 原生内置服务商目录（自动过滤已配置项，对齐 Pi 的「官方内置」Tab） */
	builtinCatalog?: EngineBuiltinCatalogEntry[];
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
	/** 可选：按当前目标引擎实际集成的服务商/协议判定 Pi 来源能否导入以及转换格式 */
	resolvePiImport?: (source: PiImportCandidate) => PiImportPlan;
};

export type PiImportSource = {
	id: string;
	name: string;
	api: EngineProviderApi;
	/** Pi 里的原始协议名（当它不是标准 OpenAI / Anthropic 协议时保留，供前端如实展示） */
	rawApi?: string;
	baseUrl: string;
	hasKey: boolean;
	keyHint?: string;
	models: EngineProviderModel[];
	/** 若为 OAuth 订阅登录而非静态 API Key，无法直接导出为静态 key */
	isOAuth: boolean;
	/** 是否支持直接一键导入到目标引擎 */
	importable: boolean;
	/** true = 将按目标引擎内置服务商格式导入 */
	useBuiltinCatalog?: boolean;
	/** 原生集成 / 自动适配的说明标签 */
	modeBadge?: string;
	modeBadgeEn?: string;
	/** 不可导入时的简短中文说明 */
	blockedReason?: string;
	/** 不可导入时的英文说明 */
	blockedReasonEn?: string;
};
