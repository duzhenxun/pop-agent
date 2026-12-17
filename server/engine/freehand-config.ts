/**
 * FreeHand 原生模型与思考强度桥接层。
 *
 * FreeHand 当前的 `freehand acp` 实现不暴露 ACP `configOptions` / `models` 选择器
 * （`docs/acp.md`），而是直接读取 `~/.freehand/config.json`（新会话）与
 * `~/.freehand/sessions/<sessionId>/config.json`（已有会话）。
 *
 * 本模块在不发明任何私有文件的前提下，直接对接 FreeHand 原生配置：
 *   - 列出已配置连接（`connections.*.models` 与 `config.model`）下的全部模型；
 *   - 读取当前默认 / 当前会话正在使用的模型与 `reasoning_effort`；
 *   - 切换模型或思考档时同步更新全局配置与当前会话 `config.json`（调用方随后用
 *     `session/load` 让运行中的 `freehand acp` 热重载新配置）。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonObject, writeJsonAtomic } from "../providers/engine-providers/helpers.js";
import type { EngineModelInfo } from "./port.js";

export type GenericAcpNativeModelStore = {
	listModels: (engineSessionId?: string) => EngineModelInfo[];
	currentModelId: (engineSessionId?: string) => string | null;
	switchModel: (modelId: string, engineSessionId?: string) => { ok: boolean; reloadSession: boolean; error?: string };
	listThinkingLevels: (engineSessionId?: string) => string[];
	getThinkingLevel: (engineSessionId?: string) => string | null;
	setThinkingLevel: (level: string, engineSessionId?: string) => { ok: boolean; reloadSession: boolean; error?: string };
};

export const FREEHAND_THINKING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

/** FreeHand 官方 ChatGPT Plus/Pro 订阅支持的前沿模型默认清单（与 `session.py` 同步；若 `models.json` 有缓存则优先合并） */
export const FREEHAND_CHATGPT_DEFAULT_MODELS = [
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.1-terra",
	"gpt-6.1-sol",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
] as const;

const OPENAI_RESPONSES_BASE = "https://api.openai.com/v1";
const SESSION_CONN_KEYS = ["provider", "model", "api_base", "api_key_env", "auth"] as const;

export type FreehandChatGptAuth = {
	signedIn: boolean;
	email: string | null;
};

/** 检查 `~/.freehand/auth.json` 里是否存在有效的 ChatGPT 订阅登录（与 FreeHand `auth.Store.has_login()` 口径一致） */
export function readFreehandChatGptAuth(authFile: string): FreehandChatGptAuth {
	const auth = readJsonObject(authFile);
	const active = typeof auth.active === "string" ? auth.active.trim() : "";
	const accounts =
		auth.accounts && typeof auth.accounts === "object" && !Array.isArray(auth.accounts)
			? (auth.accounts as Record<string, unknown>)
			: null;
	const acct = active && accounts ? (accounts[active] as Record<string, unknown> | undefined) : undefined;
	if (!acct || typeof acct !== "object") return { signedIn: false, email: null };
	const refresh = typeof acct.refresh_token === "string" && acct.refresh_token.trim() !== "";
	// FreeHand `plan_usage` 必须为真（或未显式为 false）才允许用 ChatGPT 订阅额度
	const planUsage = acct.plan_usage !== false;
	if (!refresh || !planUsage) return { signedIn: false, email: null };
	const email = typeof acct.email === "string" && acct.email.trim() ? acct.email.trim() : active;
	return { signedIn: true, email };
}

/** 读取 ChatGPT 订阅可用模型：合并 `~/.freehand/models.json` 里缓存的 OpenAI/GPT 模型 + FreeHand 内置默认表 */
export function readFreehandChatGptModels(modelsFile: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (slug: string) => {
		const s = slug.trim();
		if (!s || seen.has(s)) return;
		seen.add(s);
		out.push(s);
	};
	const cache = readJsonObject(modelsFile);
	const rawModels = cache.models;
	if (rawModels && typeof rawModels === "object" && !Array.isArray(rawModels)) {
		for (const [slug, meta] of Object.entries(rawModels as Record<string, unknown>)) {
			const rec = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
			if (rec.visibility === "hide") continue;
			if (/^(gpt-|o[1-9]|codex-)/i.test(slug)) push(slug);
		}
	}
	for (const model of FREEHAND_CHATGPT_DEFAULT_MODELS) push(model);
	return out;
}

function isChatGptConfig(cfg: Record<string, unknown>, chatgptSignedIn: boolean): boolean {
	const prov = typeof cfg.provider === "string" && cfg.provider.trim() ? cfg.provider.trim() : "openai-responses";
	if (prov !== "openai-responses") return false;
	const base = typeof cfg.api_base === "string" && cfg.api_base.trim() ? cfg.api_base.trim().replace(/\/+$/, "") : OPENAI_RESPONSES_BASE;
	if (base !== OPENAI_RESPONSES_BASE) return false;
	const authMode = typeof cfg.auth === "string" ? cfg.auth.trim() : "auto";
	if (authMode === "chatgpt") return true;
	return authMode === "auto" && chatgptSignedIn && !cfg.api_key_env;
}

export function resolveFreehandHome(options: { home?: string; freehandHome?: string | null; env?: NodeJS.ProcessEnv } = {}): string {
	const env = options.env ?? process.env;
	const explicit = options.freehandHome?.trim() || env.FREEHAND_HOME?.trim();
	if (explicit) return explicit;
	return join(options.home ?? homedir(), ".freehand");
}

type ConnectionEntry = {
	id: string;
	name: string;
	config: Record<string, unknown>;
	models: string[];
};

function readConnections(doc: Record<string, unknown>): ConnectionEntry[] {
	const raw = doc.connections;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const out: ConnectionEntry[] = [];
	for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as { name?: unknown; config?: unknown; models?: unknown };
		const config =
			rec.config && typeof rec.config === "object" && !Array.isArray(rec.config)
				? (rec.config as Record<string, unknown>)
				: {};
		const models: string[] = [];
		const seen = new Set<string>();
		const pushModel = (value: unknown) => {
			if (typeof value !== "string") return;
			const trimmed = value.trim();
			if (!trimmed || seen.has(trimmed)) return;
			seen.add(trimmed);
			models.push(trimmed);
		};
		if (Array.isArray(rec.models)) {
			for (const item of rec.models) pushModel(item);
		}
		pushModel(config.model);
		out.push({
			id,
			name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
			config,
			models,
		});
	}
	return out;
}

function flatConnectionId(doc: Record<string, unknown>): string {
	const prov = typeof doc.provider === "string" ? doc.provider.trim() : "";
	if (prov === "anthropic") return "anthropic";
	if (prov === "openai-chat") return "openai-chat";
	return "openai";
}

function defaultModelForProvider(provider: unknown): string {
	if (provider === "anthropic") return "claude-opus-5-5";
	return "gpt-6.1-sol";
}

function hasAnyAuth(authFile: string, doc: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
	const auth = readJsonObject(authFile);
	const accounts = auth.accounts;
	if (accounts && typeof accounts === "object" && Object.keys(accounts as Record<string, unknown>).length > 0) {
		return true;
	}
	const apiKeys = auth.api_keys;
	if (apiKeys && typeof apiKeys === "object" && Object.keys(apiKeys as Record<string, unknown>).length > 0) {
		return true;
	}
	const keyEnv = typeof doc.api_key_env === "string" ? doc.api_key_env.trim() : "";
	if (keyEnv && env[keyEnv]?.trim()) return true;
	return Boolean(env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim());
}

function formatQualifiedModel(connId: string, model: string): string {
	return `${connId}/${model}`;
}

function matchConnectionForSession(
	connections: ConnectionEntry[],
	sessionCfg: Record<string, unknown>,
	activeConnId: string,
): string | null {
	const sessProv = typeof sessionCfg.provider === "string" ? sessionCfg.provider.trim() : "";
	const sessBase = typeof sessionCfg.api_base === "string" ? sessionCfg.api_base.trim().replace(/\/+$/, "") : "";
	const sessModel = typeof sessionCfg.model === "string" ? sessionCfg.model.trim() : "";
	for (const conn of connections) {
		const cProv = typeof conn.config.provider === "string" ? conn.config.provider.trim() : "";
		const cBase = typeof conn.config.api_base === "string" ? conn.config.api_base.trim().replace(/\/+$/, "") : "";
		if (cProv === sessProv && cBase === sessBase && (!sessModel || conn.models.includes(sessModel))) {
			return conn.id;
		}
	}
	for (const conn of connections) {
		const cProv = typeof conn.config.provider === "string" ? conn.config.provider.trim() : "";
		const cBase = typeof conn.config.api_base === "string" ? conn.config.api_base.trim().replace(/\/+$/, "") : "";
		if (cProv === sessProv && cBase === sessBase) return conn.id;
	}
	if (activeConnId && connections.some((c) => c.id === activeConnId)) return activeConnId;
	return connections[0]?.id ?? null;
}

export function createFreehandNativeModelStore(
	options: { home?: string; freehandHome?: string | null; env?: NodeJS.ProcessEnv } = {},
): GenericAcpNativeModelStore {
	const env = options.env ?? process.env;
	const root = resolveFreehandHome(options);
	const configFile = join(root, "config.json");
	const authFile = join(root, "auth.json");
	const modelsFile = join(root, "models.json");
	const sessionConfigFile = (engineSessionId?: string): string | null => {
		const sid = engineSessionId?.trim();
		if (!sid) return null;
		return join(root, "sessions", sid, "config.json");
	};

	const activeModelIdFor = (engineSessionId?: string): string | null => {
		const doc = readJsonObject(configFile);
		const connections = readConnections(doc);
		const chatgpt = readFreehandChatGptAuth(authFile);
		const activeConnId = typeof doc.active_connection === "string" ? doc.active_connection.trim() : "";
		const sessFile = sessionConfigFile(engineSessionId);
		if (sessFile && existsSync(sessFile)) {
			const sessCfg = readJsonObject(sessFile);
			const sessModel = typeof sessCfg.model === "string" ? sessCfg.model.trim() : "";
			if (sessModel) {
				if (isChatGptConfig(sessCfg, chatgpt.signedIn)) {
					const existingChatGpt = connections.find((c) => c.id === "chatgpt" || c.config.auth === "chatgpt");
					return formatQualifiedModel(existingChatGpt?.id ?? "chatgpt", sessModel);
				}
				const connId = matchConnectionForSession(connections, sessCfg, activeConnId) ?? flatConnectionId(sessCfg);
				return formatQualifiedModel(connId, sessModel);
			}
		}
		if (isChatGptConfig(doc, chatgpt.signedIn)) {
			const existingChatGpt = connections.find((c) => c.id === "chatgpt" || c.config.auth === "chatgpt");
			const model =
				(typeof doc.model === "string" && doc.model.trim()) ||
				(typeof existingChatGpt?.config.model === "string" && existingChatGpt.config.model.trim()) ||
				"gpt-6.1-sol";
			return formatQualifiedModel(existingChatGpt?.id ?? "chatgpt", model);
		}
		if (activeConnId) {
			const active = connections.find((c) => c.id === activeConnId);
			const activeModel =
				(typeof active?.config.model === "string" && active.config.model.trim()) ||
				(typeof doc.model === "string" && doc.model.trim()) ||
				active?.models[0] ||
				"";
			if (active && activeModel) return formatQualifiedModel(active.id, activeModel);
		}
		if (typeof doc.model === "string" && doc.model.trim()) {
			const connId = connections[0]?.id ?? flatConnectionId(doc);
			return formatQualifiedModel(connId, doc.model.trim());
		}
		if (connections.length > 0 && connections[0]?.models[0]) {
			return formatQualifiedModel(connections[0].id, connections[0].models[0]);
		}
		if (chatgpt.signedIn) {
			return formatQualifiedModel("chatgpt", "gpt-6.1-sol");
		}
		if (hasAnyAuth(authFile, doc, env)) {
			return formatQualifiedModel(flatConnectionId(doc), defaultModelForProvider(doc.provider));
		}
		return null;
	};

	return {
		listModels(engineSessionId?: string): EngineModelInfo[] {
			const doc = readJsonObject(configFile);
			const connections = readConnections(doc);
			const chatgpt = readFreehandChatGptAuth(authFile);
			const currentId = activeModelIdFor(engineSessionId);
			const out: EngineModelInfo[] = [];
			const seen = new Set<string>();

			const push = (connId: string, model: string) => {
				const id = formatQualifiedModel(connId, model);
				if (seen.has(id)) return;
				seen.add(id);
				out.push({
					id,
					label: model,
					...(id === currentId ? { current: true } : {}),
				});
			};

			// 1. 已登录 ChatGPT Plus/Pro 订阅时，始终列出 ChatGPT 订阅模型（不因已配其他 API 连接而隐藏）
			const chatgptConn = connections.find((c) => c.id === "chatgpt" || c.config.auth === "chatgpt");
			if (chatgpt.signedIn) {
				const chatgptId = chatgptConn?.id ?? "chatgpt";
				for (const model of chatgptConn?.models ?? []) push(chatgptId, model);
				for (const model of readFreehandChatGptModels(modelsFile)) push(chatgptId, model);
			}

			// 2. 用户在 ~/.freehand/config.json 里配置的全部连接模型
			if (connections.length > 0) {
				for (const conn of connections) {
					for (const model of conn.models) push(conn.id, model);
				}
			} else if (typeof doc.model === "string" && doc.model.trim()) {
				push(flatConnectionId(doc), doc.model.trim());
			} else if (!chatgpt.signedIn && hasAnyAuth(authFile, doc, env)) {
				push(flatConnectionId(doc), defaultModelForProvider(doc.provider));
			}

			if (currentId && !seen.has(currentId)) {
				const slash = currentId.indexOf("/");
				const connId = slash > 0 ? currentId.slice(0, slash) : flatConnectionId(doc);
				const model = slash > 0 ? currentId.slice(slash + 1) : currentId;
				push(connId, model);
			}
			return out;
		},

		currentModelId(engineSessionId?: string): string | null {
			return activeModelIdFor(engineSessionId);
		},

		switchModel(modelId: string, engineSessionId?: string) {
			const wanted = modelId.trim();
			if (!wanted) return { ok: false, reloadSession: false, error: "模型 ID 不能为空" };
			const doc = readJsonObject(configFile);
			const connections = readConnections(doc);
			const chatgpt = readFreehandChatGptAuth(authFile);

			let targetConn: ConnectionEntry | null = null;
			let bareModel = wanted;
			let useChatGpt = false;

			// 0. 显式切到 ChatGPT 订阅模型（`chatgpt/<model>`）
			if (wanted.startsWith("chatgpt/") && wanted.length > "chatgpt/".length) {
				bareModel = wanted.slice("chatgpt/".length);
				targetConn = connections.find((c) => c.id === "chatgpt") ?? null;
				useChatGpt = true;
			}

			// 1. 精确匹配 `<connId>/<model>`（避免模型名本身含 `/` 时误切，如 `anthropic/claude-opus-5.5`）
			if (!useChatGpt) {
				for (const conn of connections) {
					const prefix = `${conn.id}/`;
					if (wanted.startsWith(prefix) && wanted.length > prefix.length) {
						targetConn = conn;
						bareModel = wanted.slice(prefix.length);
						useChatGpt = conn.config.auth === "chatgpt";
						break;
					}
				}
			}
			// 2. 按模型名反查所属连接
			if (!targetConn && !useChatGpt) {
				targetConn = connections.find((conn) => conn.models.includes(wanted)) ?? null;
				if (!targetConn && chatgpt.signedIn && readFreehandChatGptModels(modelsFile).includes(wanted)) {
					useChatGpt = true;
				}
			}
			// 3. 退回当前活跃连接或第一个连接
			if (!targetConn && !useChatGpt && connections.length > 0) {
				const activeId = typeof doc.active_connection === "string" ? doc.active_connection : "";
				targetConn = connections.find((c) => c.id === activeId) ?? connections[0] ?? null;
			}

			let nextConnCfg: Record<string, unknown>;
			if (useChatGpt) {
				const connId = targetConn?.id ?? "chatgpt";
				const rawConnections =
					doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
						? { ...(doc.connections as Record<string, unknown>) }
						: {};
				const existingModels = targetConn?.models ?? readFreehandChatGptModels(modelsFile);
				const nextModels = existingModels.includes(bareModel) ? existingModels : [bareModel, ...existingModels];
				nextConnCfg = {
					provider: "openai-responses",
					api_base: OPENAI_RESPONSES_BASE,
					auth: "chatgpt",
					model: bareModel,
				};
				rawConnections[connId] = {
					name: targetConn?.name || (chatgpt.email ? `ChatGPT (${chatgpt.email})` : "ChatGPT"),
					models: nextModels,
					config: nextConnCfg,
				};
				doc.connections = rawConnections;
				doc.active_connection = connId;
				for (const key of SESSION_CONN_KEYS) {
					if (nextConnCfg[key] !== undefined && nextConnCfg[key] !== "") doc[key] = nextConnCfg[key];
					else delete doc[key];
				}
			} else if (targetConn) {
				const rawConnections =
					doc.connections && typeof doc.connections === "object" && !Array.isArray(doc.connections)
						? { ...(doc.connections as Record<string, unknown>) }
						: {};
				const nextModels = targetConn.models.includes(bareModel)
					? targetConn.models
					: [...targetConn.models, bareModel];
				nextConnCfg = { ...targetConn.config, model: bareModel };
				rawConnections[targetConn.id] = {
					name: targetConn.name,
					models: nextModels,
					config: nextConnCfg,
				};
				doc.connections = rawConnections;
				doc.active_connection = targetConn.id;
				for (const key of SESSION_CONN_KEYS) {
					if (nextConnCfg[key] !== undefined && nextConnCfg[key] !== "") doc[key] = nextConnCfg[key];
					else delete doc[key];
				}
			} else {
				const slash = wanted.indexOf("/");
				if (slash > 0 && slash < wanted.length - 1) {
					const prefix = wanted.slice(0, slash);
					if (prefix === "openai" || prefix === "anthropic" || prefix === "openai-chat") {
						bareModel = wanted.slice(slash + 1);
					}
				}
				doc.model = bareModel;
				nextConnCfg = {
					...(doc.provider ? { provider: doc.provider } : {}),
					...(doc.api_base ? { api_base: doc.api_base } : {}),
					...(doc.api_key_env ? { api_key_env: doc.api_key_env } : {}),
					...(doc.auth ? { auth: doc.auth } : {}),
					model: bareModel,
				};
			}
			writeJsonAtomic(configFile, doc);

			let reloadSession = false;
			const sessFile = sessionConfigFile(engineSessionId);
			if (sessFile && existsSync(sessFile)) {
				const sessCfg = readJsonObject(sessFile);
				for (const key of SESSION_CONN_KEYS) {
					if (nextConnCfg[key] !== undefined && nextConnCfg[key] !== "") sessCfg[key] = nextConnCfg[key];
					else delete sessCfg[key];
				}
				writeJsonAtomic(sessFile, sessCfg);
				reloadSession = true;
			}
			return { ok: true, reloadSession };
		},

		listThinkingLevels(): string[] {
			return [...FREEHAND_THINKING_LEVELS];
		},

		getThinkingLevel(engineSessionId?: string): string | null {
			const sessFile = sessionConfigFile(engineSessionId);
			if (sessFile && existsSync(sessFile)) {
				const sessCfg = readJsonObject(sessFile);
				if (typeof sessCfg.reasoning_effort === "string" && sessCfg.reasoning_effort.trim()) {
					return sessCfg.reasoning_effort.trim();
				}
			}
			const doc = readJsonObject(configFile);
			if (typeof doc.reasoning_effort === "string" && doc.reasoning_effort.trim()) {
				return doc.reasoning_effort.trim();
			}
			return "high";
		},

		setThinkingLevel(level: string, engineSessionId?: string) {
			const normalized = level.trim().toLowerCase();
			if (!(FREEHAND_THINKING_LEVELS as readonly string[]).includes(normalized)) {
				return { ok: false, reloadSession: false, error: `不支持的思考强度：${level}` };
			}
			const doc = readJsonObject(configFile);
			doc.reasoning_effort = normalized;
			if (
				typeof doc.active_connection === "string" &&
				doc.connections &&
				typeof doc.connections === "object" &&
				!Array.isArray(doc.connections)
			) {
				const conns = { ...(doc.connections as Record<string, unknown>) };
				const active = conns[doc.active_connection] as
					| { name?: unknown; models?: unknown; config?: Record<string, unknown> }
					| undefined;
				if (active && typeof active === "object") {
					conns[doc.active_connection] = {
						...active,
						config: { ...active.config, reasoning_effort: normalized },
					};
					doc.connections = conns;
				}
			}
			writeJsonAtomic(configFile, doc);

			let reloadSession = false;
			const sessFile = sessionConfigFile(engineSessionId);
			if (sessFile && existsSync(sessFile)) {
				const sessCfg = readJsonObject(sessFile);
				sessCfg.reasoning_effort = normalized;
				writeJsonAtomic(sessFile, sessCfg);
				reloadSession = true;
			}
			return { ok: true, reloadSession };
		},
	};
}
