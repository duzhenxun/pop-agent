import type { Express } from "express";
import { listRemoteModels } from "../import-models.js";
import { testModel } from "../model-test.js";
import type { ProviderStore } from "../provider-store.js";
import { normalizeApi, validateProviderInput } from "./helpers.js";
import type { EngineProviderRegistry } from "./registry.js";
import type { PiImportCandidate, PiImportPlan, PiImportSource } from "./types.js";

const STANDARD_IMPORT_APIS = new Set([
	"",
	"openai-completions",
	"openai-responses",
	"responses",
	"anthropic-messages",
	"anthropic",
]);

function isLocalBaseUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname.toLowerCase();
		return (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "::1" ||
			host.startsWith("192.168.") ||
			host.startsWith("10.") ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(host)
		);
	} catch {
		return false;
	}
}

/** 判定 Pi 服务商能否安全一键导入到第三方引擎，并给出如实的不可导入原因或自动端点适配 */
export function classifyPiImportSource(item: {
	id?: string;
	api?: string | null;
	baseUrl: string;
	isOAuth: boolean;
}): PiImportPlan {
	const raw = (item.api ?? "").trim();
	const nonStandardApi = raw !== "" && !STANDARD_IMPORT_APIS.has(raw);
	if (item.isOAuth) {
		return {
			...(nonStandardApi ? { rawApi: raw } : {}),
			importable: false,
			blockedReason: "OAuth 订阅凭据无法导出为静态 API Key，请在目标引擎中单独登录或填写 API Key",
			blockedReasonEn: "OAuth subscription tokens cannot be exported as a static API key; sign in or add an API key directly in this engine.",
		};
	}
	// Google AI Studio 静态 API Key：标准 OpenAI 兼容引擎可自动改写到 Google 官方 OpenAI 兼容端点
	if (raw === "google-generative-ai" || item.id === "google") {
		return {
			importable: true,
			api: "openai-completions",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
			modeBadge: "自动转 Gemini OpenAI 端点",
			modeBadgeEn: "Auto-adapted to Gemini OpenAI endpoint",
		};
	}
	if (/\{[^}]+\}/.test(item.baseUrl)) {
		return {
			...(nonStandardApi ? { rawApi: raw } : {}),
			importable: false,
			blockedReason: "Base URL 含未展开占位符（如 {location}），请切换到「自己输入」填写具体端点",
			blockedReasonEn: "Base URL contains an unresolved placeholder (e.g. {location}); configure the concrete endpoint manually.",
		};
	}
	if (nonStandardApi) {
		return {
			rawApi: raw,
			importable: false,
			blockedReason: `Pi 专用协议（${raw}），无法直接导入到 OpenAI / Anthropic 兼容配置`,
			blockedReasonEn: `Pi-specific protocol (${raw}) cannot be imported directly into an OpenAI / Anthropic compatible config.`,
		};
	}
	return {
		importable: true,
		api: normalizeApi(raw),
		baseUrl: item.baseUrl,
	};
}

export function registerEngineProviderRoutes(
	app: Express,
	options: {
		registry: EngineProviderRegistry;
		providerStore: ProviderStore;
		engineOf: () => string;
		onReloadEngine?: (engine: string) => Promise<void>;
		log?: (message: string, meta?: Record<string, unknown>) => void;
	},
): void {
	const resolveEngine = (raw: unknown): string => {
		if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
		return options.engineOf();
	};

	app.get("/api/engine-providers", async (request, response) => {
		const engine = resolveEngine(request.query.engine);
		try {
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.read_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	app.post("/api/engine-providers/upsert", async (request, response) => {
		const body = (request.body ?? {}) as { engine?: unknown; payload?: unknown };
		const engine = resolveEngine(body.engine);
		const adapter = options.registry.get(engine);
		if (!adapter || !adapter.editable || !adapter.upsert) {
			response.status(400).json({
				ok: false,
				error: { code: "engine_providers.unsupported", message: `引擎「${engine}」不支持自定义服务商配置` },
			});
			return;
		}
		const parsed = validateProviderInput(body.payload);
		if (!parsed.ok) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.invalid", message: parsed.error } });
			return;
		}
		try {
			await adapter.upsert(parsed.value);
			options.log?.("引擎服务商配置已保存", {
				engine,
				provider: parsed.value.id,
				models: parsed.value.models.length,
			});
			if (engine === "freehand") await options.onReloadEngine?.(engine).catch(() => undefined);
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.write_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	app.delete("/api/engine-providers/:engine/:providerId", async (request, response) => {
		const engine = resolveEngine(request.params.engine);
		const providerId = String(request.params.providerId ?? "").trim();
		const adapter = options.registry.get(engine);
		if (!adapter || !adapter.editable || !adapter.remove) {
			response.status(400).json({
				ok: false,
				error: { code: "engine_providers.unsupported", message: `引擎「${engine}」不支持删除服务商` },
			});
			return;
		}
		try {
			const removed = await adapter.remove(providerId);
			options.log?.("引擎服务商配置已删除", { engine, provider: providerId, removed });
			if (engine === "freehand") await options.onReloadEngine?.(engine).catch(() => undefined);
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, removed, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.delete_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	app.post("/api/engine-providers/default", async (request, response) => {
		const body = (request.body ?? {}) as { engine?: unknown; providerId?: unknown; modelId?: unknown };
		const engine = resolveEngine(body.engine);
		const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
		const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
		if (!providerId || !modelId) {
			response.status(400).json({
				ok: false,
				error: { code: "engine_providers.invalid", message: "缺少 providerId 或 modelId" },
			});
			return;
		}
		const adapter = options.registry.get(engine);
		if (!adapter || !adapter.editable || !adapter.setDefaultModel) {
			response.status(400).json({
				ok: false,
				error: { code: "engine_providers.unsupported", message: `引擎「${engine}」不支持设置默认模型` },
			});
			return;
		}
		try {
			await adapter.setDefaultModel(providerId, modelId);
			if (engine === "freehand") await options.onReloadEngine?.(engine).catch(() => undefined);
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.default_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	/** 读取 Pi 里已经配置好的服务商摘要（绝不返回密钥原文），按目标引擎原生集成情况返回导入方案 */
	app.get("/api/engine-providers/pi-sources", async (request, response) => {
		try {
			const engine = resolveEngine(request.query.engine);
			const adapter = options.registry.get(engine);
			const list = await options.providerStore.list();
			const sources: PiImportSource[] = [];
			for (const item of list) {
				const baseUrl = (item.baseUrl ?? "").trim();
				if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue;
				if (item.models.length === 0) continue;
				const isOAuth = item.credential === "oauth";
				const models = item.models.map((m) => (m.name && m.name !== m.id ? { id: m.id, name: m.name } : { id: m.id }));
				const candidate: PiImportCandidate = {
					id: item.provider,
					api: item.api ?? undefined,
					baseUrl,
					models,
					isOAuth,
					hasKey: item.hasKey,
				};
				const plan = adapter?.resolvePiImport
					? adapter.resolvePiImport(candidate)
					: classifyPiImportSource({ id: item.provider, api: item.api, baseUrl, isOAuth });
				if (plan.importable) {
					sources.push({
						id: item.provider,
						name: item.provider,
						api: plan.api,
						...(item.api && !STANDARD_IMPORT_APIS.has(item.api.trim()) ? { rawApi: item.api.trim() } : {}),
						baseUrl: plan.baseUrl || baseUrl,
						hasKey: item.hasKey,
						keyHint: item.keyHint ?? undefined,
						models,
						isOAuth,
						importable: true,
						...(plan.useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
						...(plan.modeBadge ? { modeBadge: plan.modeBadge } : {}),
						...(plan.modeBadgeEn ? { modeBadgeEn: plan.modeBadgeEn } : {}),
					});
				} else {
					sources.push({
						id: item.provider,
						name: item.provider,
						api: normalizeApi(item.api),
						...(plan.rawApi ? { rawApi: plan.rawApi } : {}),
						baseUrl,
						hasKey: item.hasKey,
						keyHint: item.keyHint ?? undefined,
						models,
						isOAuth,
						importable: false,
						blockedReason: plan.blockedReason,
						blockedReasonEn: plan.blockedReasonEn,
					});
				}
			}
			// 可直接导入且有 Key 的排最前，不可导入（OAuth / 专用协议）沉底
			sources.sort((a, b) => {
				const rank = (s: PiImportSource) => (s.importable ? (s.hasKey ? 0 : 1) : 2);
				return rank(a) - rank(b);
			});
			response.json({ ok: true, sources });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.pi_sources_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	/** 服务端内部完成「从 Pi 同步到目标引擎」：密钥全程不出服务端 */
	app.post("/api/engine-providers/import-from-pi", async (request, response) => {
		const body = (request.body ?? {}) as {
			engine?: unknown;
			providerId?: unknown;
			targetId?: unknown;
			setAsDefault?: unknown;
			defaultModelId?: unknown;
		};
		const engine = resolveEngine(body.engine);
		const sourceId = typeof body.providerId === "string" ? body.providerId.trim() : "";
		const targetId = typeof body.targetId === "string" && body.targetId.trim() !== "" ? body.targetId.trim() : sourceId;
		const adapter = options.registry.get(engine);
		if (!adapter || !adapter.editable || !adapter.upsert) {
			response.status(400).json({
				ok: false,
				error: { code: "engine_providers.unsupported", message: `引擎「${engine}」不支持导入自定义服务商` },
			});
			return;
		}
		if (!sourceId) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.invalid", message: "请选择要导入的 Pi 服务商" } });
			return;
		}
		try {
			const piList = await options.providerStore.list();
			const source = piList.find((item) => item.provider === sourceId);
			if (!source || !source.baseUrl) {
				response.status(404).json({
					ok: false,
					error: { code: "engine_providers.pi_not_found", message: `在 Pi 配置里找不到服务商「${sourceId}」` },
				});
				return;
			}
			const cred = await options.providerStore.readCredential(sourceId);
			const models = source.models.map((m) => ({ id: m.id, name: m.name }));
			const candidate: PiImportCandidate = {
				id: source.provider,
				api: source.api ?? undefined,
				baseUrl: source.baseUrl,
				models,
				isOAuth: cred.kind === "oauth" || source.credential === "oauth",
				hasKey: cred.kind === "apiKey",
			};
			const plan = adapter.resolvePiImport
				? adapter.resolvePiImport(candidate)
				: classifyPiImportSource({
						id: source.provider,
						api: source.api,
						baseUrl: source.baseUrl,
						isOAuth: candidate.isOAuth,
					});
			if (!plan.importable) {
				response.status(400).json({
					ok: false,
					error: {
						code: "engine_providers.not_importable",
						message: plan.blockedReason ?? `「${sourceId}」不支持直接导入`,
					},
				});
				return;
			}
			const effectiveTargetId =
				typeof body.targetId === "string" && body.targetId.trim() !== ""
					? body.targetId.trim()
					: (plan.targetId ?? targetId);
			const apiKey = cred.kind === "apiKey" ? cred.key : undefined;
			const parsed = validateProviderInput({
				id: effectiveTargetId,
				name: source.provider,
				api: plan.api,
				baseUrl: plan.baseUrl,
				apiKey,
				models,
				setAsDefault: body.setAsDefault === true,
				defaultModelId: typeof body.defaultModelId === "string" ? body.defaultModelId : undefined,
				...(plan.useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
			});
			if (!parsed.ok) {
				response.status(400).json({ ok: false, error: { code: "engine_providers.invalid", message: parsed.error } });
				return;
			}
			await adapter.upsert(parsed.value);
			options.log?.("已从 Pi 同步服务商到目标引擎", {
				from: sourceId,
				engine,
				targetId: parsed.value.id,
				hasKey: Boolean(apiKey),
				useBuiltinCatalog: Boolean(plan.useBuiltinCatalog),
			});
			if (engine === "freehand") await options.onReloadEngine?.(engine).catch(() => undefined);
			const summary = await options.registry.summary(engine);
			const warning =
				!apiKey && !isLocalBaseUrl(plan.baseUrl || source.baseUrl)
					? `已导入「${parsed.value.id}」的配置，但 Pi 中没有保存静态 API Key，请手动补填后再使用。`
					: undefined;
			response.json({ ok: true, summary, ...(warning ? { warning } : {}) });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.import_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	/** 从远端服务商拉取 `/models` 模型列表（复用 Pi 的 listRemoteModels，未填 key 时在服务端自动读已存原生 key） */
	app.post("/api/engine-providers/remote-models", async (request, response) => {
		const body = (request.body ?? {}) as {
			engine?: unknown;
			providerId?: unknown;
			baseUrl?: unknown;
			api?: unknown;
			apiKey?: unknown;
		};
		const engine = resolveEngine(body.engine);
		const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
		if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.invalid", message: "请先填写有效的 Base URL" } });
			return;
		}
		const api = normalizeApi(body.api);
		let apiKey = typeof body.apiKey === "string" && body.apiKey.trim() !== "" ? body.apiKey.trim() : undefined;
		if (!apiKey && typeof body.providerId === "string" && body.providerId.trim() !== "") {
			apiKey = await options.registry.get(engine)?.readSecretKey?.(body.providerId.trim());
		}
		if (!apiKey && !isLocalBaseUrl(baseUrl)) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.no_key", message: "请先填写或保存 API Key（本地服务地址可留空）" } });
			return;
		}
		const result = await listRemoteModels({ baseUrl, api, apiKey: apiKey ?? "" });
		if (!result.ok) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.remote_failed", message: result.message } });
			return;
		}
		response.json({ ok: true, models: result.models });
	});

	/** 单模型连通性与首字测速（复用 Pi 的 testModel，密钥在服务端内部解析） */
	app.post("/api/engine-providers/test-model", async (request, response) => {
		const body = (request.body ?? {}) as {
			engine?: unknown;
			providerId?: unknown;
			baseUrl?: unknown;
			api?: unknown;
			apiKey?: unknown;
			modelId?: unknown;
		};
		const engine = resolveEngine(body.engine);
		const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
		const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
		if (!baseUrl || !modelId) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.invalid", message: "缺少 Base URL 或模型 ID" } });
			return;
		}
		const api = normalizeApi(body.api);
		let apiKey = typeof body.apiKey === "string" && body.apiKey.trim() !== "" ? body.apiKey.trim() : undefined;
		if (!apiKey && typeof body.providerId === "string" && body.providerId.trim() !== "") {
			apiKey = await options.registry.get(engine)?.readSecretKey?.(body.providerId.trim());
		}
		if (!apiKey && !isLocalBaseUrl(baseUrl)) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.no_key", message: "缺少 API Key（本地服务地址可留空）" } });
			return;
		}
		const result = await testModel({ baseUrl, api, apiKey: apiKey ?? "", modelId });
		response.json(result);
	});

	/** 重载目标引擎子进程并刷新模型列表 */
	app.post("/api/engine-providers/reload", async (request, response) => {
		const body = (request.body ?? {}) as { engine?: unknown };
		const engine = resolveEngine(body.engine);
		try {
			await options.onReloadEngine?.(engine);
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.reload_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});
}
