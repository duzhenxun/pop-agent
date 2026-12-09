/**
 * 附件上传与管理的 HTTP 路由（ADR-0020 §P3）——从 index.ts 抽出（400 行护栏）。
 *
 * 管理与上传路由：
 *   `GET    /api/uploads`              列出 ~/.pop-agent/uploads 文件、统计与当前设置
 *   `GET    /api/uploads/settings`     读取保留时长与单文件上限设置
 *   `PUT    /api/uploads/settings`     更新设置（写入 `<dataDir>/upload-settings.json`）
 *   `POST   /api/uploads/cleanup`      按模式清理（expired / older_than / all）
 *   `POST   /api/uploads/delete`       按 id 批量删除
 *   `POST   /api/uploads/resolve-local` 本机拖放原路径反查
 *   `POST   /api/uploads`              原始字节上传（文件名走 `x-file-name` 头）→ 返回 AttachmentRef
 *   `GET    /api/uploads/:id/preview`  文本文件安全预览
 *   `DELETE /api/uploads/:id`          删除单个附件
 *   `GET    /api/uploads/:id`          回显或下载（`?download=1` 强制附件下载）
 *
 * 刻意用 `express.raw` 而不是 multipart：少一个依赖，而且我们只需要「一堆字节 + 一个文件名」。
 */
import express, { type Express } from "express";
import { isImageMime, type UploadStore } from "./upload-store.js";
import { HARD_MAX_UPLOAD_BYTES } from "./upload-settings.js";
import { resolveLocalDirectory, resolveLocalFile } from "./resolve-local.js";
import { applyFileResponseHeaders, attachmentHeader } from "../http/file-headers.js";
import { isLoopback } from "../http/auth.js";
import { isViaRelayRequest } from "../relay/tunnel-client.js";
import { isLoopbackHostHeader } from "../util/origin.js";

export type Logger = {
	info: (message: string, ctx?: Record<string, unknown>) => void;
	warn: (message: string, ctx?: Record<string, unknown>) => void;
};

/**
 * 纯函数：解出上传文件名。
 *
 * 两种客户端都要伺候（真实踩过：中文名变成 `æªå¾.png`）：
 *   - 百分号编码（我们的前端）→ decodeURIComponent；
 *   - 原样 UTF-8（curl / 其它工具）→ Node 按 **latin1** 解了请求头，得转回 UTF-8。
 */
function decodeFileName(header: string): string {
	const trimmed = header.trim();
	if (trimmed === "") return "粘贴的图片";
	if (/%[0-9a-f]{2}/i.test(trimmed)) {
		try {
			return decodeURIComponent(trimmed);
		} catch {
			// 落回下面的 latin1 → UTF-8 转换
		}
	}
	const recovered = Buffer.from(trimmed, "latin1").toString("utf8");
	return recovered.includes("\uFFFD") ? trimmed : recovered;
}

export function registerUploadRoutes(
	app: Express,
	options: { uploadStore: UploadStore; logger: Logger; dataDir?: string },
): void {
	const jsonParser = express.json({ limit: "64kb" });

	// 注意：静态管理路由必须注册在 `GET /api/uploads/:id` 之前，防止被 `:id` 参数路由吃掉。
	app.get("/api/uploads", async (_request, response) => {
		try {
			const result = await options.uploadStore.list();
			response.json(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.logger.warn("读取上传附件列表失败", { message });
			response.status(500).json({ error: { code: "upload.list_failed", message } });
		}
	});

	app.get("/api/uploads/settings", (_request, response) => {
		response.json({
			dir: options.uploadStore.dir(),
			settings: options.uploadStore.getSettings(),
		});
	});

	app.put("/api/uploads/settings", jsonParser, (request, response) => {
		try {
			const settings = options.uploadStore.updateSettings(request.body);
			options.logger.info("已更新上传附件设置", {
				retentionDays: settings.retentionDays,
				maxFileSizeMb: settings.maxFileSizeMb,
			});
			response.json({ dir: options.uploadStore.dir(), settings });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			response.status(400).json({ error: { code: "upload.invalid_settings", message } });
		}
	});

	app.post("/api/uploads/cleanup", jsonParser, async (request, response) => {
		try {
			const body = (request.body ?? {}) as Record<string, unknown>;
			const mode = body.mode === "all" || body.mode === "older_than" ? body.mode : "expired";
			const days = typeof body.days === "number" ? body.days : undefined;
			const result = await options.uploadStore.cleanupDetailed({ mode, days });
			options.logger.info("执行上传附件清理", { mode, days, removed: result.removed, freedBytes: result.freedBytes });
			response.json(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			response.status(400).json({ error: { code: "upload.cleanup_failed", message } });
		}
	});

	app.post("/api/uploads/delete", jsonParser, async (request, response) => {
		const body = (request.body ?? {}) as Record<string, unknown>;
		if (!Array.isArray(body.ids)) {
			response.status(400).json({ error: { code: "upload.invalid_ids", message: "ids 必须是数组" } });
			return;
		}
		const ids = body.ids.filter((item): item is string => typeof item === "string");
		const result = await options.uploadStore.remove(ids);
		options.logger.info("批量删除上传附件", { requested: ids.length, removed: result.removed, freedBytes: result.freedBytes });
		response.json(result);
	});

	app.post("/api/uploads/resolve-local", express.json({ limit: "16kb" }), async (request, response) => {
		// 严格仅限本机直连回环（拒绝远程 IP、公网 Relay 转发及非回环 Host 头）
		const localOnly =
			isLoopback(request.socket.remoteAddress) &&
			!isViaRelayRequest(request) &&
			isLoopbackHostHeader(request.headers.host);
		if (!localOnly) {
			response.json({ path: null, reason: "remote" });
			return;
		}
		const body = (request.body ?? {}) as Record<string, unknown>;
		const result =
			body.kind === "directory"
				? await resolveLocalDirectory(
						{
							name: typeof body.name === "string" ? body.name : "",
							childNames: Array.isArray(body.childNames)
								? body.childNames.filter((item): item is string => typeof item === "string")
								: [],
							workspace: typeof body.workspace === "string" ? body.workspace : undefined,
						},
						{ dataDir: options.dataDir },
					)
				: await resolveLocalFile(
						{
							name: typeof body.name === "string" ? body.name : "",
							size: typeof body.size === "number" ? body.size : 0,
							headSha256: typeof body.headSha256 === "string" ? body.headSha256 : "",
							lastModified: typeof body.lastModified === "number" ? body.lastModified : undefined,
							workspace: typeof body.workspace === "string" ? body.workspace : undefined,
						},
						{ dataDir: options.dataDir },
					);
		if (result.path !== null) {
			options.logger.info("浏览器拖放命中本机原路径", { source: result.source, name: body.name });
		}
		response.json(result);
	});

	app.post("/api/uploads", express.raw({ type: () => true, limit: HARD_MAX_UPLOAD_BYTES }), async (request, response) => {
		try {
			const bytes = request.body instanceof Uint8Array ? request.body : new Uint8Array();
			const header = request.headers["x-file-name"];
			const name = decodeFileName(typeof header === "string" ? header : "");
			const saved = await options.uploadStore.save({ bytes, declaredMime: request.headers["content-type"], name });
			options.logger.info("收到上传", { id: saved.id, mime: saved.mime, bytes: saved.bytes });
			response.json({
				id: saved.id,
				kind: isImageMime(saved.mime) ? "image" : "file",
				name: saved.name,
				mime: saved.mime,
				bytes: saved.bytes,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.logger.warn("上传被拒", { message });
			response.status(400).json({ error: { code: "upload.rejected", message } });
		}
	});

	app.get("/api/uploads/:id/preview", async (request, response) => {
		const preview = await options.uploadStore.readTextPreview(request.params.id);
		if (!preview) {
			response.status(404).json({ error: { code: "upload.not_found", message: "附件不存在或已过期" } });
			return;
		}
		response.json(preview);
	});

	app.delete("/api/uploads/:id", async (request, response) => {
		const result = await options.uploadStore.remove([request.params.id]);
		if (result.removed === 0) {
			response.status(404).json({ error: { code: "upload.not_found", message: "附件不存在或已删除" } });
			return;
		}
		options.logger.info("删除上传附件", { id: request.params.id, freedBytes: result.freedBytes });
		response.json(result);
	});

	app.get("/api/uploads/:id", async (request, response) => {
		const found = await options.uploadStore.read(request.params.id);
		if (!found) {
			response.status(404).json({ error: { code: "upload.not_found", message: "附件不存在或已过期" } });
			return;
		}
		const download = request.query.download === "1" || request.query.download === "true";
		if (download) {
			response.setHeader("X-Content-Type-Options", "nosniff");
			response.setHeader("Content-Disposition", attachmentHeader(found.name || `upload-${request.params.id}`));
			response.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
			response.type(found.mime).send(found.bytes);
			return;
		}
		// 附件也走同一套规则（ADR-0042）：上传的 .svg/.html 不能被当成同源页面执行
		applyFileResponseHeaders(request.headers, response, {
			mime: found.mime,
			filename: found.name || `upload-${request.params.id}`,
		});
		response.type(found.mime).send(found.bytes);
	});
}
