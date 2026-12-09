/**
 * 会话分享 HTTP 路由：故意拆成**两个注册函数**，物理隔离在 `authMiddleware` 两侧：
 *   1. `registerPublicShareRoutes`（挂在 `authMiddleware` **之前**）：只暴露 `GET /s/:token`，
 *      免密只读渲染静态快照 HTML，严格 CSP + `no-store`，绝不触碰任何工作台 API 或引擎；
 *   2. `registerShareApiRoutes`（挂在 `authMiddleware` + `express.json()` **之后**）：
 *      创建 / 列出 / 撤销分享链接，以及一键下载单文件 HTML。
 */
import type { Express, Request, Response } from "express";
import { renderShareHtml, renderShareUnavailableHtml } from "./share-html.js";
import { isValidShareToken, toShareMeta, type ShareMeta, type ShareOptions, type ShareSnapshot, type ShareStore } from "./share-store.js";

const SHARE_CSP = [
	"default-src 'none'",
	"style-src 'unsafe-inline'",
	"script-src 'unsafe-inline'",
	"img-src data: https: http:",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const MAX_EXPIRES_HOURS = 24 * 365 * 10; // 上限 10 年
const DEFAULT_EXPIRES_HOURS = 24 * 7; // 默认 7 天

export type CaptureShareResult =
	| { ok: true; snapshot: ShareSnapshot }
	| { ok: false; status: number; code: string; message: string };

export type SharePublicOrigin = {
	/** 对外可访问的前缀（优先公网 Relay，其次局域网地址，不含末尾 `/`）；都不可用时为 null */
	baseUrl: string | null;
	/** true = 公网 Relay 地址；false = 仅局域网或本机地址 */
	isPublicRelay: boolean;
};

function setPublicHtmlHeaders(res: Response): void {
	res.setHeader("Content-Type", "text/html; charset=utf-8");
	res.setHeader("Content-Security-Policy", SHARE_CSP);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Referrer-Policy", "no-referrer");
	// 保证撤销或过期后立刻失效，不被浏览器/中间代理缓存
	res.setHeader("Cache-Control", "no-store");
}

function parseShareOptions(body: Record<string, unknown>): ShareOptions {
	return {
		includeThinking: body.includeThinking === true,
		includeTools: body.includeTools !== false,
		includeCanvas: body.includeCanvas !== false,
	};
}

function parseExpiresAt(raw: unknown, now: number): number | null {
	if (raw === null || raw === 0 || raw === "never") return null;
	if (raw === undefined) return now + DEFAULT_EXPIRES_HOURS * 3600_000;
	const hours = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(hours) || hours <= 0) return null;
	const clamped = Math.min(Math.max(hours, 1), MAX_EXPIRES_HOURS);
	return now + Math.round(clamped * 3600_000);
}

function safeDownloadFilename(title: string): string {
	const cleaned = title
		.replace(/[\\/:*?"<>|\r\n]+/g, "-")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
	return `${cleaned || "pop-agent-session"}.html`;
}

function formatShareItem(meta: ShareMeta, origin: SharePublicOrigin) {
	const path = `/s/${meta.token}`;
	const base = origin.baseUrl ? origin.baseUrl.replace(/\/+$/, "") : null;
	return {
		...meta,
		path,
		url: base ? `${base}${path}` : path,
	};
}

/** 公开免密只读路由：必须挂在 `authMiddleware` 之前 */
export function registerPublicShareRoutes(
	app: Express,
	deps: {
		store: ShareStore;
		now?: () => number;
	},
): void {
	const now = deps.now ?? (() => Date.now());

	app.get("/s/:token", (req: Request, res: Response) => {
		setPublicHtmlHeaders(res);
		const token = String(req.params.token ?? "");
		if (!isValidShareToken(token)) {
			res.status(404).send(renderShareUnavailableHtml("not_found"));
			return;
		}
		const found = deps.store.get(token, now());
		if (found.status === "not_found") {
			res.status(404).send(renderShareUnavailableHtml("not_found"));
			return;
		}
		if (found.status === "expired") {
			res.status(410).send(renderShareUnavailableHtml("expired"));
			return;
		}
		deps.store.recordView(token, now());
		res.status(200).send(renderShareHtml(found.record));
	});
}

/** 管理与下载路由：必须挂在 `authMiddleware` + `express.json()` 之后 */
export function registerShareApiRoutes(
	app: Express,
	deps: {
		store: ShareStore;
		captureSnapshot: (input: {
			conversationId: string;
			options: ShareOptions;
			expiresAt: number | null;
			titleOverride?: string;
		}) => Promise<CaptureShareResult>;
		publicOrigin: () => SharePublicOrigin;
		now?: () => number;
	},
): void {
	const now = deps.now ?? (() => Date.now());

	app.get("/api/shares", (req: Request, res: Response) => {
		const conversationId =
			typeof req.query.conversationId === "string" && req.query.conversationId.trim() !== ""
				? req.query.conversationId.trim()
				: undefined;
		const origin = deps.publicOrigin();
		const items = deps.store.list(conversationId, now()).map((meta) => formatShareItem(meta, origin));
		res.json({ ok: true, items, publicBaseUrl: origin.baseUrl, isPublicRelay: origin.isPublicRelay });
	});

	app.post("/api/shares", async (req: Request, res: Response) => {
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
		if (!conversationId) {
			res.status(400).json({ ok: false, error: { code: "share.bad_request", message: "缺少会话 id" } });
			return;
		}
		const options = parseShareOptions(body);
		const expiresAt = parseExpiresAt(body.expiresInHours, now());
		const titleOverride = typeof body.title === "string" && body.title.trim() !== "" ? body.title.trim() : undefined;

		const captured = await deps.captureSnapshot({ conversationId, options, expiresAt, titleOverride });
		if (!captured.ok) {
			res.status(captured.status).json({ ok: false, error: { code: captured.code, message: captured.message } });
			return;
		}
		const record = deps.store.create({ conversationId, snapshot: captured.snapshot });
		const origin = deps.publicOrigin();
		const share = formatShareItem(toShareMeta(record, now()), origin);
		res.status(201).json({ ok: true, share, publicBaseUrl: origin.baseUrl, isPublicRelay: origin.isPublicRelay });
	});

	app.delete("/api/shares/:token", (req: Request, res: Response) => {
		const token = String(req.params.token ?? "");
		if (!isValidShareToken(token)) {
			res.status(404).json({ ok: false, error: { code: "share.not_found", message: "分享链接不存在" } });
			return;
		}
		const revoked = deps.store.revoke(token);
		if (!revoked) {
			res.status(404).json({ ok: false, error: { code: "share.not_found", message: "分享链接不存在或已撤销" } });
			return;
		}
		res.json({ ok: true, revoked: true });
	});

	app.post("/api/shares/export-html", async (req: Request, res: Response) => {
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
		if (!conversationId) {
			res.status(400).json({ ok: false, error: { code: "share.bad_request", message: "缺少会话 id" } });
			return;
		}
		const options = parseShareOptions(body);
		const titleOverride = typeof body.title === "string" && body.title.trim() !== "" ? body.title.trim() : undefined;

		const captured = await deps.captureSnapshot({ conversationId, options, expiresAt: null, titleOverride });
		if (!captured.ok) {
			res.status(captured.status).json({ ok: false, error: { code: captured.code, message: captured.message } });
			return;
		}
		const html = renderShareHtml(captured.snapshot, { offlineDownload: true });
		const filename = safeDownloadFilename(captured.snapshot.title);
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.setHeader(
			"Content-Disposition",
			`attachment; filename="pop-agent-share.html"; filename*=UTF-8''${encodeURIComponent(filename)}`,
		);
		res.setHeader("Cache-Control", "no-store");
		res.status(200).send(html);
	});
}
