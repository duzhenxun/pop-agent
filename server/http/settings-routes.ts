/**
 * 工作台全量设置的 HTTP REST API（给外部 AI / 脚本 / 客户端直接读写全部 7 个设置页签）：
 *   - `GET  /api/settings`        读取当前设置、可用引擎与默认值（支持 `?section=...`）
 *   - `GET  /api/settings/schema` 返回机器可读的字段契约、枚举与 AI 提示词
 *   - `PATCH /api/settings`       部分更新任意设置项（落盘 `settings.json` 并实时广播到浏览器）
 *   - `POST /api/settings/reset`  按分组（或 `all`）恢复默认设置
 *
 * 与 `app_settings` 工具共用 `server/session/settings-tool.ts` 同一套归一化与校验规则，
 * 挂在宿主鉴权中间件之后（遵循既有的本机/远端登录态保护）。
 */
import express, { type Express } from "express";
import {
	executeSettingsAction,
	SETTINGS_AGENT_GUIDANCE,
	SETTINGS_SCHEMA_META,
	SETTINGS_TOOL_DESCRIPTION,
	SETTINGS_TOOL_JSON_SCHEMA,
	SETTINGS_TOOL_NAME,
	type SettingsToolPort,
} from "../session/settings-tool.js";

export function registerSettingsRoutes(
	app: Express,
	options: {
		port: () => SettingsToolPort | null;
	},
): void {
	app.get("/api/settings/schema", (_req, res) => {
		res.json({
			ok: true,
			tool: {
				name: SETTINGS_TOOL_NAME,
				description: SETTINGS_TOOL_DESCRIPTION,
				inputSchema: SETTINGS_TOOL_JSON_SCHEMA,
			},
			guidance: SETTINGS_AGENT_GUIDANCE,
			schema: SETTINGS_SCHEMA_META,
		});
	});

	app.get("/api/settings", async (req, res) => {
		const section = typeof req.query.section === "string" ? req.query.section : "all";
		const result = await executeSettingsAction(options.port(), { action: "read", section });
		if (!result.ok) {
			res.status(503).json({ ok: false, error: result.text });
			return;
		}
		res.json({
			ok: true,
			summary: result.text,
			...(result.data ?? {}),
			schema: SETTINGS_SCHEMA_META,
		});
	});

	app.patch("/api/settings", express.json({ limit: "256kb" }), async (req, res) => {
		const body =
			req.body !== null && typeof req.body === "object" && !Array.isArray(req.body)
				? (req.body as Record<string, unknown>)
				: {};
		const params = "patch" in body ? { action: "set", patch: body.patch } : { action: "set", patch: body };
		const result = await executeSettingsAction(options.port(), params);
		if (!result.ok) {
			res.status(400).json({ ok: false, error: result.text });
			return;
		}
		res.json({
			ok: true,
			message: result.text,
			...(result.data ?? {}),
		});
	});

	app.post("/api/settings/reset", express.json({ limit: "64kb" }), async (req, res) => {
		const body =
			req.body !== null && typeof req.body === "object" && !Array.isArray(req.body)
				? (req.body as Record<string, unknown>)
				: {};
		const section = typeof body.section === "string" ? body.section : "all";
		const result = await executeSettingsAction(options.port(), { action: "reset", section });
		if (!result.ok) {
			res.status(400).json({ ok: false, error: result.text });
			return;
		}
		res.json({
			ok: true,
			message: result.text,
			...(result.data ?? {}),
		});
	});
}
