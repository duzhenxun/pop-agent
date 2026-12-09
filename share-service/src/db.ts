/**
 * SQLite 存储层（基于 Node 22 内置 `node:sqlite`，零原生 C++ 编译依赖）：
 *   - `licenses` 表：付费 License Key 只存 SHA-256 哈希，不落明文；含套餐、到期时间、最大在线分享数、单条大小上限、吊销状态；
 *   - `shares` 表：短码 `slug`（纯随机 14 位 base62，不可猜且不泄露用户身份）+ `(license_id, session_id)` 归属索引 + 过期与封禁状态；
 *   - 快照正文 JSON 存 `<dataDir>/blobs/<slug>.json`（原子写），保持 SQLite 文件轻小易备份。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ShareSnapshot } from "./types.js";

const SLUG_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SLUG_LENGTH = 14; // 62^14 ≈ 1.24e25 (≈ 83 bit 熵)
export const SLUG_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type LicensePlan = "monthly" | "yearly" | "lifetime" | "custom";

export type LicenseRow = {
	id: string;
	keyPrefix: string;
	label: string;
	plan: LicensePlan;
	maxShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
	revoked: boolean;
	createdAt: number;
};

export type AccountStatus = {
	licenseId: string;
	keyPrefix: string;
	label: string;
	plan: LicensePlan;
	maxShares: number;
	activeShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
	createdAt: number;
};

export type ShareMetaRow = {
	slug: string;
	licenseId: string;
	sessionId: string;
	title: string;
	engine: string;
	engineLabel: string;
	messageCount: number;
	hasCanvas: boolean;
	sizeBytes: number;
	createdAt: number;
	updatedAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	banned: boolean;
};

export type PlanPreset = {
	plan: LicensePlan;
	days: number | null;
	maxShares: number;
	maxBytesPerShare: number;
};

export const PLAN_PRESETS: Record<Exclude<LicensePlan, "custom">, PlanPreset> = {
	monthly: { plan: "monthly", days: 31, maxShares: 50, maxBytesPerShare: 8 * 1024 * 1024 },
	yearly: { plan: "yearly", days: 366, maxShares: 500, maxBytesPerShare: 12 * 1024 * 1024 },
	lifetime: { plan: "lifetime", days: null, maxShares: 1000, maxBytesPerShare: 16 * 1024 * 1024 },
};

export function hashApiKey(rawKey: string): string {
	return createHash("sha256").update(rawKey.trim()).digest("hex");
}

function generateSlug(): string {
	const bytes = randomBytes(SLUG_LENGTH);
	let out = "";
	for (let i = 0; i < SLUG_LENGTH; i += 1) {
		out += SLUG_ALPHABET[bytes[i]! % SLUG_ALPHABET.length];
	}
	return out;
}

function generateApiKey(): string {
	return `pop_share_${randomBytes(18).toString("base64url")}`;
}

function generateLicenseId(): string {
	return `lic_${randomBytes(6).toString("hex")}`;
}

export type ShareServiceDb = {
	close(): void;
	// License 管理
	createLicense(input: {
		label: string;
		plan?: LicensePlan;
		days?: number | null;
		maxShares?: number;
		maxBytesPerShare?: number;
		now?: number;
	}): { apiKey: string; license: LicenseRow };
	verifyApiKey(
		apiKey: string,
		now?: number,
	):
		| { ok: true; license: LicenseRow }
		| { ok: false; status: number; code: string; message: string };
	listLicenses(): LicenseRow[];
	revokeLicense(licenseId: string): boolean;
	extendLicense(licenseId: string, addDays: number, now?: number): LicenseRow | null;
	accountStatus(license: LicenseRow, now?: number): AccountStatus;

	// Share CRUD
	publishShare(input: {
		license: LicenseRow;
		sessionId: string;
		snapshot: ShareSnapshot;
		replaceExisting?: boolean;
		now?: number;
	}):
		| { ok: true; share: ShareMetaRow; replaced: boolean }
		| { ok: false; status: number; code: string; message: string };
	getPublicShare(
		slug: string,
		now?: number,
	):
		| { status: "ok"; meta: ShareMetaRow; snapshot: ShareSnapshot }
		| { status: "not_found" }
		| { status: "expired" }
		| { status: "banned" };
	recordView(slug: string, now?: number): void;
	listSharesByLicense(licenseId: string, sessionId?: string, now?: number): ShareMetaRow[];
	deleteShare(slug: string, licenseId: string): boolean;
	banShare(slug: string, banned?: boolean): boolean;
	cleanupExpired(now?: number): number;
};

export function createShareServiceDb(dataDir: string): ShareServiceDb {
	mkdirSync(dataDir, { recursive: true });
	const blobsDir = join(dataDir, "blobs");
	mkdirSync(blobsDir, { recursive: true });

	const db = new DatabaseSync(join(dataDir, "share-service.db"));
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA foreign_keys = ON;");

	db.exec(`
		CREATE TABLE IF NOT EXISTS licenses (
			id TEXT PRIMARY KEY,
			key_hash TEXT NOT NULL UNIQUE,
			key_prefix TEXT NOT NULL,
			label TEXT NOT NULL,
			plan TEXT NOT NULL,
			max_shares INTEGER NOT NULL,
			max_bytes_per_share INTEGER NOT NULL,
			expires_at INTEGER,
			revoked INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS shares (
			slug TEXT PRIMARY KEY,
			license_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			title TEXT NOT NULL,
			engine TEXT NOT NULL,
			engine_label TEXT NOT NULL,
			message_count INTEGER NOT NULL,
			has_canvas INTEGER NOT NULL DEFAULT 0,
			size_bytes INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			expires_at INTEGER,
			view_count INTEGER NOT NULL DEFAULT 0,
			last_viewed_at INTEGER,
			banned INTEGER NOT NULL DEFAULT 0,
			FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE CASCADE
		);

		CREATE INDEX IF NOT EXISTS idx_shares_license ON shares(license_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_shares_license_session ON shares(license_id, session_id);
		CREATE INDEX IF NOT EXISTS idx_shares_expires ON shares(expires_at);
	`);

	const blobPath = (slug: string): string => join(blobsDir, `${slug}.json`);

	const writeBlob = (slug: string, jsonText: string): void => {
		const target = blobPath(slug);
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, jsonText, "utf8");
		renameSync(tmp, target);
	};

	const removeBlob = (slug: string): void => {
		rmSync(blobPath(slug), { force: true });
	};

	const mapLicense = (row: Record<string, unknown>): LicenseRow => ({
		id: String(row.id),
		keyPrefix: String(row.key_prefix),
		label: String(row.label),
		plan: String(row.plan) as LicensePlan,
		maxShares: Number(row.max_shares),
		maxBytesPerShare: Number(row.max_bytes_per_share),
		expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
		revoked: Number(row.revoked) === 1,
		createdAt: Number(row.created_at),
	});

	const mapShare = (row: Record<string, unknown>, now: number): ShareMetaRow => {
		const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
		return {
			slug: String(row.slug),
			licenseId: String(row.license_id),
			sessionId: String(row.session_id),
			title: String(row.title),
			engine: String(row.engine),
			engineLabel: String(row.engine_label),
			messageCount: Number(row.message_count),
			hasCanvas: Number(row.has_canvas) === 1,
			sizeBytes: Number(row.size_bytes),
			createdAt: Number(row.created_at),
			updatedAt: Number(row.updated_at),
			expiresAt,
			expired: expiresAt !== null && now >= expiresAt,
			viewCount: Number(row.view_count),
			lastViewedAt: row.last_viewed_at === null || row.last_viewed_at === undefined ? null : Number(row.last_viewed_at),
			banned: Number(row.banned) === 1,
		};
	};

	const countActiveShares = (licenseId: string, now: number): number => {
		const row = db
			.prepare(
				`SELECT COUNT(*) AS cnt FROM shares
				 WHERE license_id = ? AND banned = 0 AND (expires_at IS NULL OR expires_at > ?)`,
			)
			.get(licenseId, now) as { cnt?: number } | undefined;
		return Number(row?.cnt ?? 0);
	};

	return {
		close() {
			db.close();
		},

		createLicense(input) {
			const now = input.now ?? Date.now();
			const plan: LicensePlan = input.plan ?? "monthly";
			const preset = plan === "custom" ? PLAN_PRESETS.monthly : PLAN_PRESETS[plan];
			const days = input.days !== undefined ? input.days : preset.days;
			const maxShares = input.maxShares ?? preset.maxShares;
			const maxBytesPerShare = input.maxBytesPerShare ?? preset.maxBytesPerShare;
			const expiresAt = days === null ? null : now + Math.round(days * 86_400_000);

			const id = generateLicenseId();
			const apiKey = generateApiKey();
			const keyHash = hashApiKey(apiKey);
			const keyPrefix = apiKey.slice(0, 14);
			const label = input.label.trim() || "PopAgent 用户";

			db.prepare(
				`INSERT INTO licenses (id, key_hash, key_prefix, label, plan, max_shares, max_bytes_per_share, expires_at, revoked, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
			).run(id, keyHash, keyPrefix, label, plan, maxShares, maxBytesPerShare, expiresAt, now);

			return {
				apiKey,
				license: {
					id,
					keyPrefix,
					label,
					plan,
					maxShares,
					maxBytesPerShare,
					expiresAt,
					revoked: false,
					createdAt: now,
				},
			};
		},

		verifyApiKey(apiKey, now = Date.now()) {
			const trimmed = apiKey.trim();
			if (!trimmed) {
				return { ok: false, status: 401, code: "auth.missing_key", message: "缺少分享服务 License Key，请先购买并配置" };
			}
			const row = db
				.prepare("SELECT * FROM licenses WHERE key_hash = ?")
				.get(hashApiKey(trimmed)) as Record<string, unknown> | undefined;
			if (!row) {
				return { ok: false, status: 401, code: "auth.invalid_key", message: "License Key 无效，请检查是否填写正确" };
			}
			const license = mapLicense(row);
			if (license.revoked) {
				return { ok: false, status: 403, code: "auth.revoked", message: "该 License Key 已被停用" };
			}
			if (license.expiresAt !== null && now >= license.expiresAt) {
				return { ok: false, status: 403, code: "auth.expired", message: "分享服务订阅已到期，续费后可继续发布" };
			}
			return { ok: true, license };
		},

		listLicenses() {
			const rows = db.prepare("SELECT * FROM licenses ORDER BY created_at DESC").all() as Record<string, unknown>[];
			return rows.map(mapLicense);
		},

		revokeLicense(licenseId) {
			const res = db.prepare("UPDATE licenses SET revoked = 1 WHERE id = ? AND revoked = 0").run(licenseId);
			return Number(res.changes) > 0;
		},

		extendLicense(licenseId, addDays, now = Date.now()) {
			const row = db.prepare("SELECT * FROM licenses WHERE id = ?").get(licenseId) as Record<string, unknown> | undefined;
			if (!row) return null;
			const current = mapLicense(row);
			const base = current.expiresAt !== null && current.expiresAt > now ? current.expiresAt : now;
			const nextExpires = base + Math.round(addDays * 86_400_000);
			db.prepare("UPDATE licenses SET expires_at = ?, revoked = 0 WHERE id = ?").run(nextExpires, licenseId);
			return { ...current, expiresAt: nextExpires, revoked: false };
		},

		accountStatus(license, now = Date.now()) {
			return {
				licenseId: license.id,
				keyPrefix: license.keyPrefix,
				label: license.label,
				plan: license.plan,
				maxShares: license.maxShares,
				activeShares: countActiveShares(license.id, now),
				maxBytesPerShare: license.maxBytesPerShare,
				expiresAt: license.expiresAt,
				createdAt: license.createdAt,
			};
		},

		publishShare({ license, sessionId, snapshot, replaceExisting = false, now = Date.now() }) {
			const serialized = JSON.stringify(snapshot);
			const sizeBytes = Buffer.byteLength(serialized, "utf8");
			if (sizeBytes > license.maxBytesPerShare) {
				const maxMb = (license.maxBytesPerShare / (1024 * 1024)).toFixed(1);
				return {
					ok: false,
					status: 413,
					code: "share.too_large",
					message: `当前会话快照体积超出套餐上限（上限 ${maxMb} MB，可尝试取消勾选「工具调用详情」或「思考过程」）`,
				};
			}

			// 可选原地更新：按 (license_id, session_id) 找到最近一条未封禁的分享，保留原短链接 slug
			if (replaceExisting && sessionId) {
				const existingRow = db
					.prepare(
						`SELECT * FROM shares
						 WHERE license_id = ? AND session_id = ? AND banned = 0
						 ORDER BY created_at DESC LIMIT 1`,
					)
					.get(license.id, sessionId) as Record<string, unknown> | undefined;
				if (existingRow) {
					const slug = String(existingRow.slug);
					writeBlob(slug, serialized);
					db.prepare(
						`UPDATE shares
						 SET title = ?, engine = ?, engine_label = ?, message_count = ?, has_canvas = ?,
						     size_bytes = ?, updated_at = ?, expires_at = ?
						 WHERE slug = ?`,
					).run(
						snapshot.title,
						snapshot.engine,
						snapshot.engineLabel,
						snapshot.messages.length,
						snapshot.canvas && snapshot.canvas.nodes.length > 0 ? 1 : 0,
						sizeBytes,
						now,
						snapshot.expiresAt,
						slug,
					);
					const updated = db.prepare("SELECT * FROM shares WHERE slug = ?").get(slug) as Record<string, unknown>;
					return { ok: true, share: mapShare(updated, now), replaced: true };
				}
			}

			const activeCount = countActiveShares(license.id, now);
			if (activeCount >= license.maxShares) {
				return {
					ok: false,
					status: 429,
					code: "share.quota_exceeded",
					message: `在线分享数量已达当前套餐上限（${activeCount}/${license.maxShares}），请先撤销旧链接或升级套餐`,
				};
			}

			let slug = generateSlug();
			const existsStmt = db.prepare("SELECT 1 FROM shares WHERE slug = ?");
			while (existsStmt.get(slug)) {
				slug = generateSlug();
			}

			writeBlob(slug, serialized);
			db.prepare(
				`INSERT INTO shares (
					slug, license_id, session_id, title, engine, engine_label,
					message_count, has_canvas, size_bytes, created_at, updated_at, expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				slug,
				license.id,
				sessionId,
				snapshot.title,
				snapshot.engine,
				snapshot.engineLabel,
				snapshot.messages.length,
				snapshot.canvas && snapshot.canvas.nodes.length > 0 ? 1 : 0,
				sizeBytes,
				now,
				now,
				snapshot.expiresAt,
			);

			const inserted = db.prepare("SELECT * FROM shares WHERE slug = ?").get(slug) as Record<string, unknown>;
			return { ok: true, share: mapShare(inserted, now), replaced: false };
		},

		getPublicShare(slug, now = Date.now()) {
			if (!SLUG_RE.test(slug)) return { status: "not_found" };
			const row = db.prepare("SELECT * FROM shares WHERE slug = ?").get(slug) as Record<string, unknown> | undefined;
			if (!row) return { status: "not_found" };
			const meta = mapShare(row, now);
			if (meta.banned) return { status: "banned" };
			if (meta.expired) return { status: "expired" };
			const file = blobPath(slug);
			if (!existsSync(file)) return { status: "not_found" };
			try {
				const snapshot = JSON.parse(readFileSync(file, "utf8")) as ShareSnapshot;
				return { status: "ok", meta, snapshot };
			} catch {
				return { status: "not_found" };
			}
		},

		recordView(slug, now = Date.now()) {
			if (!SLUG_RE.test(slug)) return;
			db.prepare("UPDATE shares SET view_count = view_count + 1, last_viewed_at = ? WHERE slug = ?").run(now, slug);
		},

		listSharesByLicense(licenseId, sessionId, now = Date.now()) {
			const rows = sessionId
				? (db
						.prepare("SELECT * FROM shares WHERE license_id = ? AND session_id = ? ORDER BY created_at DESC")
						.all(licenseId, sessionId) as Record<string, unknown>[])
				: (db
						.prepare("SELECT * FROM shares WHERE license_id = ? ORDER BY created_at DESC")
						.all(licenseId) as Record<string, unknown>[]);
			return rows.map((row) => mapShare(row, now));
		},

		deleteShare(slug, licenseId) {
			if (!SLUG_RE.test(slug)) return false;
			const res = db.prepare("DELETE FROM shares WHERE slug = ? AND license_id = ?").run(slug, licenseId);
			if (Number(res.changes) > 0) {
				removeBlob(slug);
				return true;
			}
			return false;
		},

		banShare(slug, banned = true) {
			if (!SLUG_RE.test(slug)) return false;
			const res = db.prepare("UPDATE shares SET banned = ? WHERE slug = ?").run(banned ? 1 : 0, slug);
			return Number(res.changes) > 0;
		},

		cleanupExpired(now = Date.now()) {
			const expiredRows = db
				.prepare("SELECT slug FROM shares WHERE expires_at IS NOT NULL AND expires_at <= ?")
				.all(now) as Array<{ slug: string }>;
			if (expiredRows.length === 0) return 0;
			const del = db.prepare("DELETE FROM shares WHERE slug = ?");
			for (const row of expiredRows) {
				del.run(row.slug);
				removeBlob(row.slug);
			}
			return expiredRows.length;
		},
	};
}
