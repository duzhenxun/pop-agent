/**
 * 会话分享 HTTP 路由：故意拆成**两个注册函数**，物理隔离在 `authMiddleware` 两侧：
 *   1. `registerPublicShareRoutes`（挂在 `authMiddleware` **之前**）：只暴露 `GET /s/:token`，
 *      免密只读渲染静态快照 HTML，严格 CSP + `no-store`，绝不触碰任何工作台 API 或引擎；
 *   2. `registerShareApiRoutes`（挂在 `authMiddleware` + `express.json()` **之后**）：
 *      创建 / 列出 / 撤销分享链接，以及一键下载单文件 HTML。
 */
import type { Express, Request, Response } from "express";
import type { CloudShareClient } from "./cloud-share.js";
import { renderShareHtml, renderShareUnavailableHtml } from "./share-html.js";
import {
	normalizeCustomRedactTerms,
	redactShareSnapshot,
	type RedactReport,
} from "./share-redact.js";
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

const MAX_EXPIRES_HOURS = 24 * 7; // 上限 7 天（不支持永久分享）
const DEFAULT_EXPIRES_HOURS = 24 * 3; // 默认 3 天

export type CaptureShareResult =
	| { ok: true; snapshot: ShareSnapshot }
	| { ok: false; status: number; code: string; message: string };

export type ResolvedConversationMeta = {
	sessionTitle?: string;
	workspace?: string;
	workspaceName?: string;
	engine?: string;
	engineLabel?: string;
	exists?: boolean;
};

export type SharePublicOrigin = {
	/** 对外可访问的前缀（不含末尾 `/`）；都不可用时为 null */
	baseUrl: string | null;
	/** true = 公网 Relay 地址；false = 局域网或本机地址 */
	isPublicRelay: boolean;
	/** true = 本机内网 IP 地址（同 Wi-Fi / 局域网可直接打开） */
	isLan?: boolean;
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
	const customRedactTerms = normalizeCustomRedactTerms(body.customRedactTerms);
	return {
		includeThinking: body.includeThinking === true,
		includeTools: body.includeTools !== false,
		includeCanvas: body.includeCanvas !== false,
		redactSecrets: body.redactSecrets !== false,
		redactPii: body.redactPii === true,
		...(customRedactTerms.length > 0 ? { customRedactTerms } : {}),
	};
}

function applySnapshotRedaction(
	snapshot: ShareSnapshot,
	options: ShareOptions,
): { snapshot: ShareSnapshot; applied: boolean; report: RedactReport } {
	const redactSecrets = options.redactSecrets !== false;
	const redactPii = options.redactPii === true;
	const customTerms = normalizeCustomRedactTerms(options.customRedactTerms);
	if (!redactSecrets && !redactPii && customTerms.length === 0) {
		return { snapshot, applied: false, report: { total: 0, byCategory: [] } };
	}
	const { snapshot: redacted, report } = redactShareSnapshot(snapshot, {
		redactSecrets,
		redactPii,
		customTerms,
	});
	return { snapshot: redacted, applied: true, report };
}

function parseExpiresAt(raw: unknown, now: number): number {
	const hours = raw === undefined || raw === null ? DEFAULT_EXPIRES_HOURS : typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(hours) || hours <= 0) return now + DEFAULT_EXPIRES_HOURS * 3600_000;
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
		scope: "local" as const,
		path,
		url: base ? `${base}${path}` : path,
	};
}

function enrichShareItem<
	T extends {
		conversationId: string;
		title: string;
		engine?: string;
		engineLabel?: string;
		workspace?: string;
		workspaceName?: string;
		sessionTitle?: string;
	},
>(
	item: T,
	resolve?: (conversationId: string) => ResolvedConversationMeta | null,
): T & {
	sessionTitle: string;
	workspace?: string;
	workspaceName?: string;
	engineLabel: string;
	sessionExists: boolean;
} {
	const resolved = resolve?.(item.conversationId) ?? null;
	const workspace = item.workspace || resolved?.workspace;
	const workspaceName = item.workspaceName || resolved?.workspaceName;
	const sessionTitle = item.sessionTitle || resolved?.sessionTitle || item.title;
	const engineLabel = item.engineLabel || resolved?.engineLabel || item.engine || "";
	return {
		...item,
		sessionTitle,
		engineLabel,
		...(workspace ? { workspace } : {}),
		...(workspaceName ? { workspaceName } : {}),
		sessionExists: resolved?.exists === true,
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
		cloud?: CloudShareClient;
		captureSnapshot: (input: {
			conversationId: string;
			options: ShareOptions;
			expiresAt: number | null;
			titleOverride?: string;
		}) => Promise<CaptureShareResult>;
		publicOrigin: (req: Request) => SharePublicOrigin;
		resolveConversationMeta?: (conversationId: string) => ResolvedConversationMeta | null;
		now?: () => number;
	},
): void {
	const now = deps.now ?? (() => Date.now());

	app.get("/api/shares/cloud-config", async (_req: Request, res: Response) => {
		if (!deps.cloud) {
			res.json({ ok: true, config: { enabled: false, baseUrl: "", email: "", hasApiKey: false, apiKeyPreview: null }, account: null });
			return;
		}
		const view = deps.cloud.getView();
		let account = null;
		let accountError: string | null = null;
		let accountErrorCode: string | null = null;
		if (deps.cloud.isReady()) {
			const acc = await deps.cloud.fetchAccount();
			if (acc.ok) account = acc.account;
			else {
				accountError = acc.message;
				accountErrorCode = acc.code;
			}
		}
		res.json({ ok: true, config: deps.cloud.getView() ?? view, account, accountError, accountErrorCode });
	});

	app.put("/api/shares/cloud-config", async (req: Request, res: Response) => {
		if (!deps.cloud) {
			res.status(501).json({ ok: false, error: { code: "cloud.unsupported", message: "未启用云分享模块" } });
			return;
		}
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
		const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : undefined;

		try {
			deps.cloud.updateConfig({
				...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
				...(typeof body.baseUrl === "string" && body.baseUrl.trim() !== "" ? { baseUrl: body.baseUrl } : {}),
				...(rawKey ? { apiKey: rawKey } : {}),
				...(rawEmail !== undefined ? { email: rawEmail } : {}),
				...(body.clearApiKey === true ? { clearApiKey: true } : {}),
			});
		} catch (error) {
			res.status(400).json({
				ok: false,
				error: { code: "cloud.bad_config", message: error instanceof Error ? error.message : String(error) },
			});
			return;
		}
		let account = null;
		let accountError: string | null = null;
		let accountErrorCode: string | null = null;
		let activated = false;
		if (deps.cloud.isReady()) {
			const acc = await deps.cloud.fetchAccount({ verify: true, ...(rawEmail !== undefined ? { email: rawEmail } : {}) });
			if (acc.ok) {
				account = acc.account;
				activated = acc.activated === true;
			} else {
				accountError = acc.message;
				accountErrorCode = acc.code;
			}
		}
		res.json({ ok: true, config: deps.cloud.getView(), account, accountError, accountErrorCode, activated });
	});

	app.get("/api/shares", async (req: Request, res: Response) => {
		const conversationId =
			typeof req.query.conversationId === "string" && req.query.conversationId.trim() !== ""
				? req.query.conversationId.trim()
				: undefined;
		const origin = deps.publicOrigin(req);
		const localItems = deps.store
			.list(conversationId, now())
			.map((meta) => enrichShareItem(formatShareItem(meta, origin), deps.resolveConversationMeta));

		let cloudItems: Array<Record<string, unknown>> = [];
		let cloudAccount = null;
		let cloudError: string | null = null;
		if (deps.cloud?.isReady()) {
			const remote = await deps.cloud.list(conversationId);
			if (remote.ok) {
				cloudAccount = remote.account ?? null;
				cloudItems = remote.items.map((item) =>
					enrichShareItem(
						{
							...item,
							conversationId: item.sessionId,
							scope: "cloud" as const,
						},
						deps.resolveConversationMeta,
					),
				);
			} else {
				cloudError = remote.message;
			}
		}
		const items = [...cloudItems, ...localItems].sort(
			(a, b) => Number((b as { createdAt?: number }).createdAt ?? 0) - Number((a as { createdAt?: number }).createdAt ?? 0),
		);
		res.json({
			ok: true,
			items,
			publicBaseUrl: origin.baseUrl,
			isPublicRelay: origin.isPublicRelay,
			isLan: origin.isLan === true,
			cloud: deps.cloud
				? { ...deps.cloud.getView(), account: cloudAccount, error: cloudError }
				: { enabled: false, baseUrl: "", hasApiKey: false, apiKeyPreview: null, account: null, error: null },
		});
	});

	/** 分享前敏感信息扫描与脱敏预览（不创建分享，不落盘，不上传） */
	app.post("/api/shares/scan", async (req: Request, res: Response) => {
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
		// 扫描接口始终开启密钥检测，即便前端勾选关闭脱敏也能给出风险告警
		const { snapshot: redacted, report } = redactShareSnapshot(captured.snapshot, {
			redactSecrets: true,
			redactPii: options.redactPii === true,
			customTerms: options.customRedactTerms,
		});
		res.json({
			ok: true,
			originalTitle: captured.snapshot.title,
			redactedTitle: redacted.title,
			titleChanged: redacted.title !== captured.snapshot.title,
			report,
		});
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
		const rawTarget = body.target === "cloud" || body.target === "local" ? body.target : undefined;
		const useCloud = rawTarget === "cloud" || (rawTarget === undefined && Boolean(deps.cloud?.isReady()));

		const captured = await deps.captureSnapshot({ conversationId, options, expiresAt, titleOverride });
		if (!captured.ok) {
			res.status(captured.status).json({ ok: false, error: { code: captured.code, message: captured.message } });
			return;
		}
		const redaction = applySnapshotRedaction(captured.snapshot, options);
		const finalSnapshot = redaction.snapshot;

		if (useCloud) {
			if (!deps.cloud?.isReady()) {
				res.status(400).json({
					ok: false,
					error: { code: "cloud.not_configured", message: "请先在弹窗上方配置有效的云分享 License Key" },
				});
				return;
			}
			const rawHours = body.expiresInHours === undefined || body.expiresInHours === null ? DEFAULT_EXPIRES_HOURS : Number(body.expiresInHours);
			const expiresInHours =
				Number.isFinite(rawHours) && rawHours > 0
					? Math.min(Math.max(rawHours, 1), MAX_EXPIRES_HOURS)
					: DEFAULT_EXPIRES_HOURS;
			const published = await deps.cloud.publish({
				sessionId: conversationId,
				snapshot: finalSnapshot,
				expiresInHours,
				replaceExisting: body.replaceExisting === true,
			});
			if (!published.ok) {
				res.status(published.status).json({ ok: false, error: { code: published.code, message: published.message } });
				return;
			}
			res.status(published.replaced ? 200 : 201).json({
				ok: true,
				replaced: published.replaced,
				redaction: { applied: redaction.applied, ...redaction.report },
				share: enrichShareItem(
					{
						...published.share,
						conversationId,
						scope: "cloud" as const,
						...(finalSnapshot.workspace ? { workspace: finalSnapshot.workspace } : {}),
						...(finalSnapshot.workspaceName ? { workspaceName: finalSnapshot.workspaceName } : {}),
						...(finalSnapshot.sessionTitle ? { sessionTitle: finalSnapshot.sessionTitle } : {}),
					},
					deps.resolveConversationMeta,
				),
				account: published.account ?? null,
			});
			return;
		}

		const record = deps.store.create({ conversationId, snapshot: finalSnapshot });
		const origin = deps.publicOrigin(req);
		const share = enrichShareItem(formatShareItem(toShareMeta(record, now()), origin), deps.resolveConversationMeta);
		res.status(201).json({
			ok: true,
			redaction: { applied: redaction.applied, ...redaction.report },
			share,
			publicBaseUrl: origin.baseUrl,
			isPublicRelay: origin.isPublicRelay,
			isLan: origin.isLan === true,
		});
	});

	app.delete("/api/shares/:token", async (req: Request, res: Response) => {
		const token = String(req.params.token ?? "");
		const scope = req.query.scope === "cloud" ? "cloud" : "local";
		if (scope === "cloud") {
			if (!deps.cloud?.isReady()) {
				res.status(400).json({ ok: false, error: { code: "cloud.not_configured", message: "未配置云分享服务" } });
				return;
			}
			const revoked = await deps.cloud.revoke(token);
			if (!revoked.ok) {
				res.status(revoked.status).json({ ok: false, error: { code: revoked.code, message: revoked.message } });
				return;
			}
			res.json({ ok: true, revoked: true, account: revoked.account ?? null });
			return;
		}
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

	app.post("/api/shares/cleanup-expired", (_req: Request, res: Response) => {
		const expired = deps.store.list(undefined, now()).filter((item) => item.expired);
		let removed = 0;
		for (const item of expired) {
			if (deps.store.revoke(item.token)) removed += 1;
		}
		res.json({ ok: true, removed });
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
		const { snapshot: finalSnapshot } = applySnapshotRedaction(captured.snapshot, options);
		const html = renderShareHtml(finalSnapshot, { offlineDownload: true });
		const filename = safeDownloadFilename(finalSnapshot.title);
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.setHeader(
			"Content-Disposition",
			`attachment; filename="pop-agent-share.html"; filename*=UTF-8''${encodeURIComponent(filename)}`,
		);
		res.setHeader("Cache-Control", "no-store");
		res.status(200).send(html);
	});
}
