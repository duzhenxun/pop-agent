/**
 * 跨引擎模型规格（上下文窗口 / 最大输出 / 每百万 token 单价）的查询与手动覆写接口。
 *
 * 主要服务非 `pi` 引擎（agy / codex / claude / opencode / dsh）的模型面板：
 *   - `GET    /api/model-specs/lookup?model=<id>`：查 models.dev（优先）或内置目录，给编辑器一键回填；
 *   - `PUT    /api/model-specs`：保存单条覆写到 `<dataDir>/model-specs.json` 并立即刷新快照；
 *   - `DELETE /api/model-specs?model=<id>`：删掉覆写，恢复自动匹配。
 */
import type { Express } from "express";
import type { EngineQuotaView } from "../engine/agy-usage.js";
import {
	deleteModelSpecOverride,
	modelLookupCandidates,
	resolveAutoModelSpec,
	saveModelSpecOverride,
	validateModelSpecOverride,
} from "../util/model-specs.js";

type CatalogSpecResult = {
	name: string;
	contextWindow: number | null;
	maxTokens: number | null;
	reasoning: boolean;
	imageInput: boolean;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
};

export function registerModelSpecRoutes(
	app: Express,
	options: {
		catalog: (modelId: string) => Promise<CatalogSpecResult | null>;
		onChange: () => void | Promise<void>;
		/** 查询当前引擎的账户剩余额度（如 agy 的 `agy usage --json`）；返回 null 表示当前引擎不支持 */
		engineQuota?: (options: { force: boolean }) => Promise<EngineQuotaView | null>;
	},
): void {
	app.get("/api/engine/quota", async (request, response) => {
		if (!options.engineQuota) {
			response.json({ ok: true, supported: false, quota: null });
			return;
		}
		const force = request.query.refresh === "1" || request.query.refresh === "true";
		try {
			const quota = await options.engineQuota({ force });
			response.json({ ok: true, supported: quota !== null, quota });
		} catch (error) {
			response.status(502).json({
				error: {
					code: "engine_quota.failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	});
	app.get("/api/model-specs/lookup", async (request, response) => {
		const modelId = typeof request.query.model === "string" ? request.query.model.trim() : "";
		if (!modelId) {
			response.status(400).json({ error: { code: "model_spec.no_model", message: "缺少 model 参数" } });
			return;
		}
		const candidates = modelLookupCandidates(modelId);
		for (const candidate of candidates) {
			const hit = await options.catalog(candidate).catch(() => null);
			if (hit && (hit.contextWindow !== null || hit.maxTokens !== null || hit.cost !== null)) {
				response.json({
					ok: true,
					spec: {
						contextWindow: hit.contextWindow,
						maxTokens: hit.maxTokens,
						cost: hit.cost,
						source: "models.dev" as const,
					},
				});
				return;
			}
		}
		const auto = resolveAutoModelSpec(modelId);
		if (auto) {
			response.json({
				ok: true,
				spec: {
					contextWindow: auto.contextWindow ?? null,
					maxTokens: auto.maxTokens ?? null,
					cost: auto.cost ?? null,
					source: "builtin" as const,
				},
			});
			return;
		}
		response.status(404).json({
			error: {
				code: "model_spec.not_found",
				message: "models.dev 与内置目录里都没有这个模型，请手动填写",
			},
		});
	});

	app.put("/api/model-specs", async (request, response) => {
		const checked = validateModelSpecOverride(request.body);
		if (!checked.ok) {
			response.status(400).json({ error: { code: "model_spec.invalid", message: checked.errors.join("；") } });
			return;
		}
		try {
			const spec = await saveModelSpecOverride(checked.value.modelId, checked.value.spec);
			await options.onChange();
			response.json({ ok: true, spec });
		} catch (error) {
			response.status(500).json({
				error: {
					code: "model_spec.save_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	});

	app.delete("/api/model-specs", async (request, response) => {
		const modelId = typeof request.query.model === "string" ? request.query.model.trim() : "";
		if (!modelId) {
			response.status(400).json({ error: { code: "model_spec.no_model", message: "缺少 model 参数" } });
			return;
		}
		try {
			const spec = await deleteModelSpecOverride(modelId);
			await options.onChange();
			response.json({ ok: true, spec });
		} catch (error) {
			response.status(500).json({
				error: {
					code: "model_spec.delete_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	});
}
