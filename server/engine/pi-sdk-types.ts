/**
 * 本机动态加载的 Pi SDK（`@earendil-works/pi-coding-agent` / `pi-ai` / `pi-mcp`）的轻量结构类型。
 *
 * 与 Codex / Claude / Antigravity / Opencode / DeepSeek 保持一致：`package.json`（含 `devDependencies`）
 * 不再声明任何 `@earendil-works/pi-*` 依赖，工作台仅通过结构契约对接用户本机安装的 `pi`。
 */

export type JsonSchemaObject = Record<string, unknown>;

export type ToolCallEventResult = {
	block?: boolean;
	reason?: string;
};

export type ExtensionAPI = {
	on: (
		event: string,
		handler: (event: unknown) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined,
	) => void;
	registerTool: (tool: unknown) => void;
};

export type InlineExtension = {
	name: string;
	hidden?: boolean;
	factory: (pi: ExtensionAPI) => void;
};

export type PackageSource =
	| string
	| {
			source: string;
			autoload?: boolean;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

export type ResolvedResource = {
	path: string;
	enabled: boolean;
	metadata: {
		origin: string;
		scope: string;
		source: string;
		baseDir?: string;
	};
};

export type ResolvedPaths = {
	extensions: ResolvedResource[];
	skills: ResolvedResource[];
	prompts: ResolvedResource[];
	themes: ResolvedResource[];
};

export type SettingsManagerInstance = {
	drainErrors: () => Array<{ path?: string; scope?: string; error: unknown }>;
	getGlobalSettings: () => { packages?: PackageSource[] };
	getProjectSettings: () => { packages?: PackageSource[] };
	setPackages: (packages: PackageSource[]) => void;
	setProjectPackages: (packages: PackageSource[]) => void;
	isProjectTrusted: () => boolean;
	flush: () => Promise<void>;
};

export type DefaultPackageManagerInstance = {
	resolve: (onMissing?: (source: string) => Promise<"skip" | "install">) => Promise<ResolvedPaths>;
	listConfiguredPackages: () => Array<{ source: string; scope: string; installedPath?: string }>;
	installAndPersist: (source: string, options?: { local?: boolean }) => Promise<void>;
	removeAndPersist: (source: string, options?: { local?: boolean }) => Promise<void>;
	update: (source?: string) => Promise<void>;
};

export type SessionManagerInstance = {
	getSessionFile: () => string | undefined;
	getSessionId: () => string;
	getCwd: () => string;
	getLeafId: () => string | null;
	isPersisted: () => boolean;
	getEntries: () => unknown[];
	getBranch: (fromId?: string) => unknown[];
	getEntry: (id: string) => unknown;
	getChildren: (id: string) => unknown[];
	createBranchedSession: (leafId: string) => string | undefined;
	appendSessionInfo: (name: string) => void;
	appendContextEdit: (...args: unknown[]) => unknown;
};

export type AgentSession = {
	isStreaming: boolean;
	messages: unknown[];
	model?: unknown;
	systemPrompt?: string;
	state?: Record<string, unknown>;
	agent?: Record<string, unknown>;
	modelRuntime: {
		completeSimple: (
			model: unknown,
			input: { systemPrompt?: string; messages: unknown[] },
			options?: { signal?: AbortSignal; sessionId?: string },
		) => Promise<{
			stopReason?: string;
			content: Array<{ type: string; text?: string }>;
		}>;
		[key: string]: unknown;
	};
	prompt: (text: string, options?: Record<string, unknown>) => Promise<void>;
	abort: () => Promise<void>;
	dispose: () => void;
	subscribe: (listener: (event: unknown) => void) => () => void;
	exportToJsonl: (path: string) => void;
	refreshContext?: () => Promise<void>;
	reload?: () => Promise<void>;
	[key: string]: unknown;
};

export type DefaultResourceLoaderInstance = {
	reload: () => Promise<void>;
};

export type PiCodingAgentModule = {
	VERSION?: string;
	CONFIG_DIR_NAME: string;
	CURRENT_SESSION_VERSION: number;
	initTheme: () => void;
	getAgentDir: () => string;
	getPackageDir: () => string;
	defineTool: <TParams extends Record<string, unknown> = Record<string, unknown>, TResult = unknown>(tool: {
		name: string;
		label?: string;
		description: string;
		promptSnippet?: string;
		promptGuidelines?: string[];
		executionMode?: string;
		parameters: JsonSchemaObject;
		execute: (
			toolCallId: string,
			params: TParams,
			signal?: AbortSignal,
			onUpdate?: unknown,
			ctx?: unknown,
		) => Promise<TResult> | TResult;
	}) => unknown;
	DefaultResourceLoader: new (options: Record<string, unknown>) => DefaultResourceLoaderInstance;
	DefaultPackageManager: new (options: {
		cwd: string;
		agentDir: string;
		settingsManager: SettingsManagerInstance;
	}) => DefaultPackageManagerInstance;
	SettingsManager: {
		create: (cwd: string, agentDir: string) => SettingsManagerInstance;
	};
	SessionManager: {
		inMemory: (cwd?: string, options?: { id?: string }) => SessionManagerInstance;
		create: (cwd: string, sessionDir?: string, options?: { id?: string }) => SessionManagerInstance;
		open: (sessionPath: string, sessionDir?: string, cwd?: string) => SessionManagerInstance;
	};
	createAgentSession: (options: Record<string, unknown>) => Promise<{ session: AgentSession }>;
};

export type BuiltinModelEntry = {
	id: string;
	name?: string;
	type?: string;
	api?: string;
	baseUrl?: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: Record<string, unknown>;
};

export type PiAiProvidersAllModule = {
	getBuiltinProviders: () => string[];
	getBuiltinModels: (provider: string) => readonly BuiltinModelEntry[];
	getBuiltinClassifierModels: (provider: string) => readonly BuiltinModelEntry[];
	getBuiltinImageModels: (provider: string) => readonly BuiltinModelEntry[];
};

export type McpTransport = {
	close: () => Promise<void>;
};

export type StdioMcpTransport = McpTransport & {
	stderr: string;
};

export type McpClientInstance = {
	serverInfo?: { name?: string; version?: string };
	protocolVersion?: string;
	connect: (transport: McpTransport) => Promise<void>;
	listTools: () => Promise<Array<{ name: string; description?: string }>>;
};

export type PiMcpModule = {
	McpClient: new (options: { name: string; version: string; requestTimeoutMs?: number }) => McpClientInstance;
	StdioTransport: new (options: {
		command: string;
		args: string[];
		cwd: string;
		env: Record<string, string>;
		inheritEnv: boolean;
		stderr: "pipe";
	}) => StdioMcpTransport;
	StreamableHttpTransport: new (options: {
		url: string;
		headers: Record<string, string>;
		openGetStream: boolean;
	}) => McpTransport;
};
