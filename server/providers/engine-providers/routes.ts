import type { Express } from "express";
import { listRemoteModels } from "../import-models.js";
import { testModel } from "../model-test.js";
import type { ProviderStore } from "../provider-store.js";
import { normalizeApi, validateProviderInput } from "./helpers.js";
import type { EngineProviderRegistry } from "./registry.js";
import type { PiImportSource } from "./types.js";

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
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
		} catch (error) {
			response.status(500).json({
				ok: false,
				error: { code: "engine_providers.default_failed", message: error instanceof Error ? error.message : String(error) },
			});
		}
	});

	/** 读取 Pi 里已经配置好的服务商摘要（绝不返回密钥原文），供「从 Pi 一键导入」使用 */
	app.get("/api/engine-providers/pi-sources", async (_request, response) => {
		try {
			const list = await options.providerStore.list();
			const sources: PiImportSource[] = [];
			for (const item of list) {
				const baseUrl = (item.baseUrl ?? "").trim();
				if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue;
				if (item.models.length === 0) continue;
				sources.push({
					id: item.provider,
					name: item.provider,
					api: normalizeApi(item.api),
					baseUrl,
					hasKey: item.hasKey,
					keyHint: item.keyHint ?? undefined,
					models: item.models.map((m) => (m.name && m.name !== m.id ? { id: m.id, name: m.name } : { id: m.id })),
					isOAuth: item.credential === "oauth",
				});
			}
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
			const apiKey = cred.kind === "apiKey" ? cred.key : undefined;
			const parsed = validateProviderInput({
				id: targetId,
				name: source.provider,
				api: normalizeApi(source.api),
				baseUrl: source.baseUrl,
				apiKey,
				models: source.models.map((m) => ({ id: m.id, name: m.name })),
				setAsDefault: body.setAsDefault === true,
				defaultModelId: typeof body.defaultModelId === "string" ? body.defaultModelId : undefined,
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
			});
			const summary = await options.registry.summary(engine);
			response.json({ ok: true, summary });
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
		if (!apiKey) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.no_key", message: "请先填写或保存 API Key" } });
			return;
		}
		const result = await listRemoteModels({ baseUrl, api, apiKey });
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
		if (!apiKey) {
			response.status(400).json({ ok: false, error: { code: "engine_providers.no_key", message: "缺少 API Key" } });
			return;
		}
		const result = await testModel({ baseUrl, api, apiKey, modelId });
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
