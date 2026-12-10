/**
 * 动态按需加载用户本机的 Pi SDK（`@earendil-works/pi-coding-agent` + 配套 `pi-ai` / `pi-mcp`）。
 *
 * 规则：
 *   1. 只加载用户本机安装的 `pi`（`POP_AGENT_PI_BIN` → `PATH` → `~/.pop-agent` prefix），不内置兜底；
 *   2. 模块导入阶段**零副作用、绝不抛错**：本机没装 `pi` 时服务照常启动，Codex / Claude /
 *      Antigravity / Opencode / DeepSeek 等其他引擎完全不受影响，界面会提示并引导安装 `pi`；
 *   3. 校验运行时必需导出（`createAgentSession` / `SessionManager` / `defineTool` 等），
 *      配套 `pi-ai/providers/all` 与 `pi-mcp` 从同一份本机安装里加载；
 *   4. 未安装时不永久缓存失败：用户在界面点「一键安装」或在终端装完后，调用 `reloadPiBundle()`
 *      或下次 `ensurePiBundle()` 即可热加载生效。
 *
 * 类型使用轻量的本地结构契约（`pi-sdk-types.ts`），`package.json` 零 `@earendil-works/pi-*` 依赖。
 */
import { pathToFileURL } from "node:url";
import type { PiAiProvidersAllModule, PiCodingAgentModule, PiMcpModule } from "./pi-sdk-types.js";
import {
	PI_AI_PACKAGE_NAME,
	PI_MCP_PACKAGE_NAME,
	resolveCompanionEntry,
	resolvePiCandidates,
	type PiCandidate,
	type PiResolveOptions,
} from "./pi-resolve.js";

export type PiLoadedInfo = PiCandidate & {
	/** 若高优先级候选加载失败而发生了回退，记录原因供日志排查 */
	fallbackWarnings: string[];
};

export type PiBundle = {
	codingAgent: PiCodingAgentModule;
	aiProvidersAll: PiAiProvidersAllModule | null;
	mcp: PiMcpModule | null;
	info: PiLoadedInfo;
};

export const PI_INSTALL_HINT =
	"本机未安装 Pi Agent（@earendil-works/pi-coding-agent）。请点击顶部引擎切换器一键安装，或在终端执行：npm install -g @earendil-works/pi-coding-agent";

export class PiNotInstalledError extends Error {
	readonly code = "PI_NOT_INSTALLED";
	constructor(message = PI_INSTALL_HINT) {
		super(message);
		this.name = "PiNotInstalledError";
	}
}

const REQUIRED_CODING_AGENT_EXPORTS = [
	"CONFIG_DIR_NAME",
	"CURRENT_SESSION_VERSION",
	"DefaultPackageManager",
	"DefaultResourceLoader",
	"SessionManager",
	"SettingsManager",
	"createAgentSession",
	"defineTool",
	"getAgentDir",
	"getPackageDir",
	"initTheme",
] as const;

const REQUIRED_AI_PROVIDERS_EXPORTS = [
	"getBuiltinClassifierModels",
	"getBuiltinImageModels",
	"getBuiltinModels",
	"getBuiltinProviders",
] as const;

const REQUIRED_MCP_EXPORTS = ["McpClient", "StdioTransport", "StreamableHttpTransport"] as const;

function missingExports(mod: unknown, required: readonly string[]): string[] {
	if (typeof mod !== "object" || mod === null) return [...required];
	const record = mod as Record<string, unknown>;
	return required.filter((key) => record[key] === undefined);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

let cachedBundle: PiBundle | null = null;
let inflightLoad: Promise<PiBundle | null> | null = null;
let lastLoadWarnings: string[] = [];
const loadListeners = new Set<(bundle: PiBundle) => void>();

/** 注册「本机 pi 成功加载完成」监听（用于刷新模型规格缓存等） */
export function onPiBundleLoaded(listener: (bundle: PiBundle) => void): () => void {
	loadListeners.add(listener);
	return () => loadListeners.delete(listener);
}

async function loadLocalPiBundle(options?: PiResolveOptions): Promise<PiBundle | null> {
	const candidates = resolvePiCandidates(options);
	const fallbackWarnings: string[] = [];

	let chosenCandidate: PiCandidate | null = null;
	let codingAgent: PiCodingAgentModule | null = null;

	for (const candidate of candidates) {
		try {
			const loaded = (await import(pathToFileURL(candidate.entry).href)) as PiCodingAgentModule;
			const missing = missingExports(loaded, REQUIRED_CODING_AGENT_EXPORTS);
			if (missing.length > 0) {
				throw new Error(`缺少必需导出：${missing.join(", ")}`);
			}
			chosenCandidate = candidate;
			codingAgent = loaded;
			break;
		} catch (error) {
			fallbackWarnings.push(
				`跳过 ${candidate.source} pi (${candidate.version ?? "unknown"} @ ${candidate.root})：${errorMessage(error)}`,
			);
		}
	}

	lastLoadWarnings = fallbackWarnings;

	if (!codingAgent || !chosenCandidate) {
		return null;
	}

	// pi 的 theme 是全局 Proxy，加载完立刻初始化一次（幂等），避免后续会话构造阶段抛错
	try {
		codingAgent.initTheme();
	} catch {
		// 某些定制版本若 initTheme 不可重复调用，不阻断主流程
	}

	// 配套 pi-ai/providers/all：从同一份本机安装里解析
	let aiProvidersAll: PiAiProvidersAllModule | null = null;
	const aiEntry = resolveCompanionEntry(chosenCandidate.root, PI_AI_PACKAGE_NAME, "./providers/all");
	if (aiEntry) {
		try {
			const loaded = (await import(pathToFileURL(aiEntry).href)) as PiAiProvidersAllModule;
			const missing = missingExports(loaded, REQUIRED_AI_PROVIDERS_EXPORTS);
			if (missing.length === 0) aiProvidersAll = loaded;
			else fallbackWarnings.push(`本机 pi-ai 缺少导出（${missing.join(", ")}）`);
		} catch (error) {
			fallbackWarnings.push(`本机 pi-ai 加载失败（${errorMessage(error)}）`);
		}
	}

	// 配套 pi-mcp：从同一份本机安装里解析
	let mcp: PiMcpModule | null = null;
	const mcpEntry = resolveCompanionEntry(chosenCandidate.root, PI_MCP_PACKAGE_NAME, ".");
	if (mcpEntry) {
		try {
			const loaded = (await import(pathToFileURL(mcpEntry).href)) as PiMcpModule;
			const missing = missingExports(loaded, REQUIRED_MCP_EXPORTS);
			if (missing.length === 0) mcp = loaded;
			else fallbackWarnings.push(`本机 pi-mcp 缺少导出（${missing.join(", ")}）`);
		} catch (error) {
			fallbackWarnings.push(`本机 pi-mcp 加载失败（${errorMessage(error)}）`);
		}
	}

	const bundle: PiBundle = {
		codingAgent,
		aiProvidersAll,
		mcp,
		info: { ...chosenCandidate, fallbackWarnings },
	};
	cachedBundle = bundle;
	for (const listener of loadListeners) {
		try {
			listener(bundle);
		} catch {
			// 单个监听异常不阻断加载结果返回
		}
	}
	return bundle;
}

/** 同步读取当前已加载的 Pi SDK（尚未加载或未安装时返回 `null`） */
export function getLoadedPiBundle(): PiBundle | null {
	return cachedBundle;
}

/** 同步读取已加载的 Pi 包元信息（尚未加载或未安装时返回 `null`） */
export function getPiLoadedInfo(): PiLoadedInfo | null {
	return cachedBundle?.info ?? null;
}

/** 最近一次尝试加载时记录的告警（排查「装了但版本不兼容」用） */
export function getPiLoadWarnings(): readonly string[] {
	return lastLoadWarnings;
}

/**
 * 确保本机 Pi SDK 已加载；若本机未安装或不可用则返回 `null`（不抛错、不缓存失败结果）。
 */
export async function ensurePiBundle(options?: PiResolveOptions): Promise<PiBundle | null> {
	if (cachedBundle) return cachedBundle;
	if (!inflightLoad) {
		inflightLoad = loadLocalPiBundle(options).finally(() => {
			inflightLoad = null;
		});
	}
	return inflightLoad;
}

/**
 * 必须拿到本机 Pi SDK 时调用；未安装则抛出带安装引导的 `PiNotInstalledError`。
 */
export async function requirePiBundle(options?: PiResolveOptions): Promise<PiBundle> {
	const bundle = await ensurePiBundle(options);
	if (bundle) return bundle;
	const detail = lastLoadWarnings.length > 0 ? `（${lastLoadWarnings[0]}）` : "";
	throw new PiNotInstalledError(`${PI_INSTALL_HINT}${detail}`);
}

/**
 * 供仅在活跃 pi 会话内被回调的同步代码（如内置扩展 `factory`）使用。
 */
export function requireLoadedPiBundle(): PiBundle {
	if (!cachedBundle) throw new PiNotInstalledError();
	return cachedBundle;
}

/**
 * 清空缓存并重新探测加载本机 Pi SDK（用于界面「一键安装」或「重新检测」后热生效）。
 */
export async function reloadPiBundle(options?: PiResolveOptions): Promise<PiBundle | null> {
	cachedBundle = null;
	inflightLoad = null;
	return ensurePiBundle(options);
}

/**
 * 启动期预热：本机装了 `pi` 就提前把 SDK / 模型目录拉进内存，没装则静默返回 `null`。
 */
export async function warmupPiBundle(options?: PiResolveOptions): Promise<PiBundle | null> {
	try {
		return await ensurePiBundle(options);
	} catch {
		return null;
	}
}
