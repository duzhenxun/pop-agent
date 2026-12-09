/**
 * PopAgent 独立公网分享服务（如 s.xs25.cn）：
 *   - `GET  /health`                   健康检查
 *   - `GET  /:slug` / `GET /s/:slug`   公开免密只读分享页（严格 CSP + no-store + 访问计数）
 *   - `GET  /api/v1/account`           校验 License Key，返回套餐、到期时间与已用/上限额度
 *   - `POST /api/v1/shares`            发布或原地更新 JSON 快照（客户端绝不传原始 HTML，服务端统一渲染防挂马）
 *   - `GET  /api/v1/shares`            列出当前 License 名下分享链接（可按 sessionId 过滤）
 *   - `DELETE /api/v1/shares/:slug`    撤销分享（仅允许归属同一 License 删除）
 *   - `POST /api/admin/licenses`       管理员签发 License（需配置 ADMIN_TOKEN 并带 Bearer 鉴权）
 *   - `GET  /api/admin/licenses`       管理员查看所有 License
 *   - `POST /api/admin/shares/:slug/ban` 管理员一键下架/封禁违规分享页
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createShareServiceDb, SLUG_RE, type LicensePlan, type ShareMetaRow, type ShareServiceDb } from "./db.js";
import { renderShareHtml, renderShareUnavailableHtml } from "./share-html.js";
import type { ShareSnapshot } from "./types.js";

const SHARE_CSP = [
	"default-src 'none'",
	"style-src 'unsafe-inline'",
	"script-src 'unsafe-inline'",
	"img-src data: https: http:",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const MAX_REQUEST_BYTES = 18 * 1024 * 1024; // 允许最大 18 MB JSON 请求体（各套餐再按 maxBytesPerShare 细控）
const DEFAULT_EXPIRES_HOURS = 24 * 3; // 云端默认 3 天
const MAX_EXPIRES_HOURS = 24 * 7; // 上限 7 天（不支持永久分享）

export type ShareServerOptions = {
	dataDir: string;
	/** 公网访问根地址（如 `https://s.xs25.cn`，无末尾 `/`）；缺省时按请求 Host 推算 */
	publicBaseUrl?: string;
	/** 可选管理员 Token（为空时关闭 /api/admin/* HTTP 管理接口，仅用 CLI 管理） */
	adminToken?: string;
	/** 自动清理过期快照的间隔（毫秒，默认 10 分钟；0 = 关闭定时器） */
	cleanupIntervalMs?: number;
	now?: () => number;
	log?: (message: string, meta?: Record<string, unknown>) => void;
};

export type ShareServerHandle = {
	db: ShareServiceDb;
	listen(port: number, host?: string): Promise<AddressInfo>;
	close(): Promise<void>;
};

function setPublicHtmlHeaders(res: ServerResponse): void {
	res.setHeader("Content-Type", "text/html; charset=utf-8");
	res.setHeader("Content-Security-Policy", SHARE_CSP);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify(body));
}

function extractBearer(req: IncomingMessage): string {
	const raw = String(req.headers.authorization ?? "").trim();
	if (raw.toLowerCase().startsWith("bearer ")) return raw.slice(7).trim();
	const alt = String(req.headers["x-pop-share-key"] ?? "").trim();
	return alt;
}

function safeEqual(a: string, b: string): boolean {
	const ba = Buffer.from(a, "utf8");
	const bb = Buffer.from(b, "utf8");
	return ba.length === bb.length && timingSafeEqual(ba, bb);
}

async function readJsonBody(
	req: IncomingMessage,
	limitBytes: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; code: string; message: string }> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > limitBytes) {
			return { ok: false, status: 413, code: "request.too_large", message: "请求体过大" };
		}
		chunks.push(buf);
	}
	try {
		const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, status: 400, code: "request.bad_json", message: "请求体必须是 JSON 对象" };
		}
		return { ok: true, body: parsed as Record<string, unknown> };
	} catch {
		return { ok: false, status: 400, code: "request.bad_json", message: "无法解析 JSON 请求体" };
	}
}

function parseExpiresAt(raw: unknown, now: number): number {
	const hours = raw === undefined || raw === null ? DEFAULT_EXPIRES_HOURS : typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(hours) || hours <= 0) return now + DEFAULT_EXPIRES_HOURS * 3600_000;
	const clamped = Math.min(Math.max(hours, 1), MAX_EXPIRES_HOURS);
	return now + Math.round(clamped * 3600_000);
}

/** 严格校验客户端传入的 JSON 快照结构（绝不信任原始 HTML） */
function validateSnapshot(raw: unknown, now: number, expiresAt: number | null): ShareSnapshot | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	if (typeof s.title !== "string" || typeof s.engine !== "string" || typeof s.engineLabel !== "string") return null;
	if (!Array.isArray(s.messages)) return null;

	const messages = s.messages.filter(
		(m): m is ShareSnapshot["messages"][number] =>
			Boolean(m) &&
			typeof m === "object" &&
			((m as { role?: unknown }).role === "user" || (m as { role?: unknown }).role === "assistant") &&
			Array.isArray((m as { blocks?: unknown }).blocks),
	);

	const rawCanvas = s.canvas;
	const canvas =
		rawCanvas &&
		typeof rawCanvas === "object" &&
		typeof (rawCanvas as { goal?: unknown }).goal === "string" &&
		Array.isArray((rawCanvas as { nodes?: unknown }).nodes) &&
		Array.isArray((rawCanvas as { edges?: unknown }).edges)
			? (rawCanvas as ShareSnapshot["canvas"])
			: null;

	if (messages.length === 0 && (!canvas || canvas.nodes.length === 0)) return null;

	const opt = (s.options && typeof s.options === "object" ? s.options : {}) as Record<string, unknown>;
	return {
		title: s.title.trim().slice(0, 120) || "会话分享",
		engine: s.engine.trim().slice(0, 32) || "pop-agent",
		engineLabel: s.engineLabel.trim().slice(0, 48) || s.engine.trim().slice(0, 32) || "PopAgent",
		...(typeof s.workspaceName === "string" && s.workspaceName.trim() !== ""
			? { workspaceName: s.workspaceName.trim().slice(0, 80) }
			: {}),
		createdAt: typeof s.createdAt === "number" && Number.isFinite(s.createdAt) ? s.createdAt : now,
		expiresAt,
		options: {
			includeThinking: opt.includeThinking === true,
			includeTools: opt.includeTools !== false,
			includeCanvas: opt.includeCanvas !== false,
		},
		messages,
		canvas,
	};
}

function resolvePublicBase(req: IncomingMessage, configured?: string): string {
	if (configured) return configured.replace(/\/+$/, "");
	const proto = String(req.headers["x-forwarded-proto"] ?? "http")
		.split(",")[0]
		?.trim() || "http";
	const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "127.0.0.1").trim();
	return `${proto}://${host}`;
}

function formatShareOutput(meta: ShareMetaRow, baseUrl: string) {
	return {
		...meta,
		token: meta.slug,
		path: `/${meta.slug}`,
		url: `${baseUrl}/${meta.slug}`,
	};
}

export function createShareServer(options: ShareServerOptions): ShareServerHandle {
	const db = createShareServiceDb(options.dataDir);
	const now = options.now ?? (() => Date.now());
	const startedAt = now();
	const adminToken = options.adminToken?.trim() || "";

	const cleanupMs = options.cleanupIntervalMs ?? 10 * 60_000;
	let cleanupTimer: ReturnType<typeof setInterval> | null = null;
	if (cleanupMs > 0) {
		cleanupTimer = setInterval(() => {
			const removed = db.cleanupExpired(now());
			if (removed > 0) options.log?.("已清理过期分享快照", { removed });
		}, cleanupMs);
		cleanupTimer.unref();
	}

	const server = createServer(async (req, res) => {
		const rawUrl = req.url ?? "/";
		const parsed = new URL(rawUrl, "http://share.local");
		const pathname = parsed.pathname;
		const method = (req.method ?? "GET").toUpperCase();

		// 1. 健康检查
		if (method === "GET" && pathname === "/health") {
			sendJson(res, 200, { ok: true, uptimeSec: Math.floor((now() - startedAt) / 1000) });
			return;
		}

		// 2. 管理员接口（仅当配置了 ADMIN_TOKEN）
		if (pathname.startsWith("/api/admin/")) {
			if (!adminToken) {
				sendJson(res, 404, { ok: false, error: { code: "admin.disabled", message: "未启用管理接口" } });
				return;
			}
			const token = extractBearer(req);
			if (!token || !safeEqual(token, adminToken)) {
				sendJson(res, 401, { ok: false, error: { code: "admin.unauthorized", message: "管理员鉴权失败" } });
				return;
			}

			if (method === "GET" && pathname === "/api/admin/licenses") {
				sendJson(res, 200, { ok: true, licenses: db.listLicenses() });
				return;
			}

			if (method === "POST" && pathname === "/api/admin/licenses") {
				const read = await readJsonBody(req, 32 * 1024);
				if (!read.ok) {
					sendJson(res, read.status, { ok: false, error: { code: read.code, message: read.message } });
					return;
				}
				const b = read.body;
				const plan = (["monthly", "yearly", "lifetime", "custom"].includes(String(b.plan))
					? String(b.plan)
					: "monthly") as LicensePlan;
				const created = db.createLicense({
					label: typeof b.label === "string" ? b.label : "PopAgent 用户",
					plan,
					...(b.days !== undefined ? { days: b.days === null ? null : Number(b.days) } : {}),
					...(typeof b.maxShares === "number" ? { maxShares: b.maxShares } : {}),
					...(typeof b.maxBytesPerShare === "number" ? { maxBytesPerShare: b.maxBytesPerShare } : {}),
					now: now(),
				});
				sendJson(res, 201, { ok: true, apiKey: created.apiKey, license: created.license });
				return;
			}

			const banMatch = /^\/api\/admin\/shares\/([^/]+)\/ban$/.exec(pathname);
			if (method === "POST" && banMatch) {
				const slug = decodeURIComponent(banMatch[1]!);
				const read = await readJsonBody(req, 8 * 1024);
				const banned = read.ok ? read.body.banned !== false : true;
				const updated = db.banShare(slug, banned);
				if (!updated) {
					sendJson(res, 404, { ok: false, error: { code: "share.not_found", message: "分享不存在" } });
					return;
				}
				sendJson(res, 200, { ok: true, slug, banned });
				return;
			}

			sendJson(res, 404, { ok: false, error: { code: "not_found", message: "Not Found" } });
			return;
		}

		// 3. 付费用户 API（/api/v1/*）：全部要求有效 License Key
		if (pathname.startsWith("/api/v1/")) {
			const auth = db.verifyApiKey(extractBearer(req), now());
			if (!auth.ok) {
				sendJson(res, auth.status, { ok: false, error: { code: auth.code, message: auth.message } });
				return;
			}
			const { license } = auth;
			const baseUrl = resolvePublicBase(req, options.publicBaseUrl);

			if (method === "GET" && pathname === "/api/v1/account") {
				sendJson(res, 200, { ok: true, account: db.accountStatus(license, now()), publicBaseUrl: baseUrl });
				return;
			}

			if (method === "GET" && pathname === "/api/v1/shares") {
				const sessionId = parsed.searchParams.get("sessionId")?.trim() || undefined;
				const items = db
					.listSharesByLicense(license.id, sessionId, now())
					.map((meta) => formatShareOutput(meta, baseUrl));
				sendJson(res, 200, {
					ok: true,
					items,
					account: db.accountStatus(license, now()),
					publicBaseUrl: baseUrl,
				});
				return;
			}

			if (method === "POST" && pathname === "/api/v1/shares") {
				const read = await readJsonBody(req, MAX_REQUEST_BYTES);
				if (!read.ok) {
					sendJson(res, read.status, { ok: false, error: { code: read.code, message: read.message } });
					return;
				}
				const b = read.body;
				const sessionId = typeof b.sessionId === "string" ? b.sessionId.trim().slice(0, 128) : "";
				const expiresAt = parseExpiresAt(b.expiresInHours, now());
				const snapshot = validateSnapshot(b.snapshot, now(), expiresAt);
				if (!snapshot) {
					sendJson(res, 400, {
						ok: false,
						error: { code: "share.invalid_snapshot", message: "无效的会话快照或没有可分享的内容" },
					});
					return;
				}
				const published = db.publishShare({
					license,
					sessionId,
					snapshot,
					replaceExisting: b.replaceExisting === true,
					now: now(),
				});
				if (!published.ok) {
					sendJson(res, published.status, {
						ok: false,
						error: { code: published.code, message: published.message },
					});
					return;
				}
				options.log?.("云分享已发布", {
					slug: published.share.slug,
					licenseId: license.id,
					replaced: published.replaced,
					sizeBytes: published.share.sizeBytes,
				});
				sendJson(res, published.replaced ? 200 : 201, {
					ok: true,
					replaced: published.replaced,
					share: formatShareOutput(published.share, baseUrl),
					account: db.accountStatus(license, now()),
				});
				return;
			}

			const delMatch = /^\/api\/v1\/shares\/([^/]+)$/.exec(pathname);
			if (method === "DELETE" && delMatch) {
				const slug = decodeURIComponent(delMatch[1]!);
				const deleted = db.deleteShare(slug, license.id);
				if (!deleted) {
					sendJson(res, 404, { ok: false, error: { code: "share.not_found", message: "分享链接不存在或无权撤销" } });
					return;
				}
				sendJson(res, 200, { ok: true, revoked: true, account: db.accountStatus(license, now()) });
				return;
			}

			sendJson(res, 404, { ok: false, error: { code: "not_found", message: "Not Found" } });
			return;
		}

		// 4. 公开免密只读分享页：GET /:slug 或 GET /s/:slug
		if (method === "GET" || method === "HEAD") {
			const slugMatch = /^\/(?:s\/)?([A-Za-z0-9_-]{8,64})\/?$/.exec(pathname);
			if (slugMatch) {
				const slug = slugMatch[1]!;
				setPublicHtmlHeaders(res);
				if (!SLUG_RE.test(slug)) {
					res.writeHead(404);
					res.end(method === "HEAD" ? undefined : renderShareUnavailableHtml("not_found"));
					return;
				}
				const found = db.getPublicShare(slug, now());
				if (found.status === "not_found" || found.status === "banned") {
					res.writeHead(404);
					res.end(method === "HEAD" ? undefined : renderShareUnavailableHtml("not_found"));
					return;
				}
				if (found.status === "expired") {
					res.writeHead(410);
					res.end(method === "HEAD" ? undefined : renderShareUnavailableHtml("expired"));
					return;
				}
				if (method === "GET") db.recordView(slug, now());
				const html = renderShareHtml(found.snapshot);
				res.writeHead(200);
				res.end(method === "HEAD" ? undefined : html);
				return;
			}
		}

		// 根路径简短说明（避免爬虫与扫描器困惑）
		if (method === "GET" && pathname === "/") {
			setPublicHtmlHeaders(res);
			res.writeHead(200);
			res.end(
				`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>PopAgent Share</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f8fb;color:#0f172a;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;padding:20px}.box{max-width:420px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 24px;text-align:center}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#475569;font-size:14px}</style></head><body><div class="box"><h1>🔗 PopAgent 会话分享服务</h1><p>请通过具体的分享链接访问只读会话快照。</p></div></body></html>`,
			);
			return;
		}

		setPublicHtmlHeaders(res);
		res.writeHead(404);
		res.end(renderShareUnavailableHtml("not_found"));
	});

	return {
		db,
		listen(port, host = "0.0.0.0") {
			return new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.off("error", reject);
					resolve(server.address() as AddressInfo);
				});
			});
		},
		close() {
			if (cleanupTimer) {
				clearInterval(cleanupTimer);
				cleanupTimer = null;
			}
			return new Promise((resolve) => {
				server.close(() => {
					db.close();
					resolve();
				});
			});
		},
	};
}
