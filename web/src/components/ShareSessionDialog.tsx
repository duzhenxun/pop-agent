/**
 * 会话分享对话框（全引擎通用）：
 *   1. 生成免密只读分享链接 `/s/<token>`（静态快照，支持有效期与随时撤销、查看访问次数）；
 *   2. 一键下载自包含单文件 HTML（离线可用、不依赖服务在线）。
 */
import { useCallback, useEffect, useState } from "react";
import { useT } from "../use-language.ts";

type ShareItem = {
	token: string;
	conversationId: string;
	title: string;
	engine: string;
	engineLabel: string;
	createdAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	messageCount: number;
	hasCanvas: boolean;
	options: { includeThinking: boolean; includeTools: boolean; includeCanvas: boolean };
	path: string;
	url: string;
};

const EXPIRY_OPTIONS: Array<{ value: string; zh: string; en: string }> = [
	{ value: "24", zh: "24 小时", en: "24 hours" },
	{ value: "168", zh: "7 天（默认）", en: "7 days (default)" },
	{ value: "720", zh: "30 天", en: "30 days" },
	{ value: "never", zh: "永不过期", en: "Never expires" },
];

function formatShortTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fullUrlOf(item: Pick<ShareItem, "path" | "url">): string {
	if (/^https?:\/\//i.test(item.url)) return item.url;
	// 兜底：通过中继 `/h/<hostId>/` 访问工作台时保留前缀，避免跳到根路径 `/s/<token>` 报 404
	const hostPrefix = /^(\/h\/[A-Za-z0-9_-]{12,64})(?:\/|$)/.exec(window.location.pathname)?.[1] ?? "";
	return `${window.location.origin}${hostPrefix}${item.path}`;
}

async function readJsonSafe<T>(
	res: Response,
	t: (zh: string, en?: string) => string,
): Promise<{ ok: true; body: T } | { ok: false; message: string }> {
	const text = await res.text();
	try {
		return { ok: true, body: JSON.parse(text) as T };
	} catch {
		const looksLikeHtml = text.trimStart().startsWith("<");
		return {
			ok: false,
			message: looksLikeHtml
				? t(
						`服务端还没有 /api/shares 接口（HTTP ${res.status}）—— 正在运行旧构建，重新编译并重启服务后即可使用`,
						`The server does not have /api/shares yet (HTTP ${res.status}) — rebuild and restart the server`,
					)
				: t(`服务端返回的不是 JSON（HTTP ${res.status}）`, `Server did not return JSON (HTTP ${res.status})`),
		};
	}
}

export function ShareSessionDialog({
	conversationId,
	initialTitle,
	onClose,
}: {
	conversationId: string;
	initialTitle: string;
	onClose: () => void;
}) {
	const t = useT();
	const [title, setTitle] = useState(initialTitle);
	const [includeTools, setIncludeTools] = useState(true);
	const [includeCanvas, setIncludeCanvas] = useState(true);
	const [includeThinking, setIncludeThinking] = useState(false);
	const [expiry, setExpiry] = useState("168");

	const [items, setItems] = useState<ShareItem[]>([]);
	const [isPublicRelay, setIsPublicRelay] = useState(false);
	const [loading, setLoading] = useState(true);
	const [creating, setCreating] = useState(false);
	const [downloading, setDownloading] = useState(false);
	const [revokingToken, setRevokingToken] = useState<string | null>(null);
	const [copiedToken, setCopiedToken] = useState<string | null>(null);
	const [latestShare, setLatestShare] = useState<ShareItem | null>(null);
	const [error, setError] = useState<string | null>(null);

	const loadShares = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch(`/api/shares?conversationId=${encodeURIComponent(conversationId)}`);
			const parsed = await readJsonSafe<{
				ok?: boolean;
				items?: ShareItem[];
				isPublicRelay?: boolean;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok) {
				setError(body.error?.message ?? t("读取分享列表失败", "Failed to load share links"));
				return;
			}
			setItems(body.items ?? []);
			setIsPublicRelay(body.isPublicRelay === true);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, [conversationId, t]);

	useEffect(() => {
		void loadShares();
	}, [loadShares]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const copyUrl = async (item: ShareItem) => {
		const url = fullUrlOf(item);
		try {
			await navigator.clipboard.writeText(url);
			setCopiedToken(item.token);
			setTimeout(() => setCopiedToken((current) => (current === item.token ? null : current)), 1600);
		} catch {
			setError(t("无法写入剪贴板，请手动复制链接", "Could not access clipboard; copy the link manually"));
		}
	};

	const createLink = async () => {
		setCreating(true);
		setError(null);
		try {
			const expiresInHours = expiry === "never" ? null : Number(expiry);
			const res = await fetch("/api/shares", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					conversationId,
					title: title.trim() || undefined,
					includeTools,
					includeCanvas,
					includeThinking,
					expiresInHours,
				}),
			});
			const parsed = await readJsonSafe<{
				ok?: boolean;
				share?: ShareItem;
				isPublicRelay?: boolean;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok || !body.share) {
				setError(body.error?.message ?? t("生成分享链接失败", "Failed to create share link"));
				return;
			}
			setLatestShare(body.share);
			setIsPublicRelay(body.isPublicRelay === true);
			setItems((prev) => [body.share as ShareItem, ...prev.filter((item) => item.token !== body.share?.token)]);
			void copyUrl(body.share);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setCreating(false);
		}
	};

	const downloadHtml = async () => {
		setDownloading(true);
		setError(null);
		try {
			const res = await fetch("/api/shares/export-html", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					conversationId,
					title: title.trim() || undefined,
					includeTools,
					includeCanvas,
					includeThinking,
				}),
			});
			const contentDisposition = res.headers.get("content-disposition") ?? "";
			if (!res.ok || !contentDisposition.includes("attachment")) {
				const text = await res.text();
				try {
					const parsed = JSON.parse(text) as { error?: { message?: string } };
					setError(parsed.error?.message ?? t("导出 HTML 失败", "Failed to export HTML"));
				} catch {
					setError(
						text.trimStart().startsWith("<")
							? t("服务端还没有导出接口，请重启服务后再试", "Export endpoint unavailable — restart the server first")
							: t("导出 HTML 失败", "Failed to export HTML"),
					);
				}
				return;
			}
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const safeName = (title.trim() || "pop-agent-session").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 60);
			const a = document.createElement("a");
			a.href = url;
			a.download = `${safeName}.html`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			URL.revokeObjectURL(url);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDownloading(false);
		}
	};

	const revoke = async (token: string) => {
		setRevokingToken(token);
		setError(null);
		try {
			const res = await fetch(`/api/shares/${encodeURIComponent(token)}`, { method: "DELETE" });
			if (!res.ok) {
				setError(t("撤销失败，请重试", "Failed to revoke share link"));
				return;
			}
			setItems((prev) => prev.filter((item) => item.token !== token));
			setLatestShare((prev) => (prev?.token === token ? null : prev));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRevokingToken(null);
		}
	};

	return (
		<div
			className="modal-backdrop share-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={t("分享会话", "Share session")}
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="modal share-dialog">
				<div className="share-dialog-head">
					<strong>🔗 {t("分享会话", "Share session")}</strong>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={onClose} title={t("关闭", "Close")}>
						✕
					</button>
				</div>

				<div className="share-field">
					<label className="share-label" htmlFor="share-title-input">
						{t("分享页标题", "Page title")}
					</label>
					<input
						id="share-title-input"
						className="share-input"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						placeholder={t("输入分享页标题", "Enter share title")}
					/>
				</div>

				<div className="share-checks">
					<label className="share-check">
						<input
							type="checkbox"
							checked={includeTools}
							onChange={(event) => setIncludeTools(event.target.checked)}
						/>
						<span>{t("包含工具调用详情", "Include tool calls")}</span>
					</label>
					<label className="share-check">
						<input
							type="checkbox"
							checked={includeCanvas}
							onChange={(event) => setIncludeCanvas(event.target.checked)}
						/>
						<span>{t("包含右侧画布", "Include canvas")}</span>
					</label>
					<label className="share-check">
						<input
							type="checkbox"
							checked={includeThinking}
							onChange={(event) => setIncludeThinking(event.target.checked)}
						/>
						<span>{t("包含思考过程", "Include thinking")}</span>
					</label>
				</div>

				<div className="share-actions-bar">
					<label className="share-expiry">
						<span>{t("有效期", "Expires")}</span>
						<select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
							{EXPIRY_OPTIONS.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{t(opt.zh, opt.en)}
								</option>
							))}
						</select>
					</label>
					<button
						type="button"
						className="btn btn-tiny btn-send"
						onClick={() => void createLink()}
						disabled={creating || downloading}
					>
						{creating ? t("生成中…", "Creating…") : `🔗 ${t("生成只读链接", "Create share link")}`}
					</button>
					<button
						type="button"
						className="btn btn-tiny"
						onClick={() => void downloadHtml()}
						disabled={creating || downloading}
						title={t(
							"导出为单个独立 .html 文件，发到微信/钉钉后别人双击浏览器就能离线查看",
							"Download a standalone .html file anyone can open offline in a browser",
						)}
					>
						{downloading ? t("导出中…", "Exporting…") : `⬇️ ${t("下载单文件 HTML", "Download HTML")}`}
					</button>
				</div>

				{!isPublicRelay ? (
					<div className="side-panel-hint">
						{t(
							"提示：生成的链接为本机地址（127.0.0.1），适合本机快速预览；发给别人看请直接点「下载单文件 HTML」。",
							"Note: share links use localhost (127.0.0.1) for quick local preview; use Download HTML to send to others.",
						)}
					</div>
				) : null}

				{error ? <div className="side-error">{error}</div> : null}

				{latestShare ? (
					<div className="share-created">
						<div className="share-created-head">
							<span>✅ {t("已生成只读分享链接（已尝试复制）", "Read-only share link created")}</span>
						</div>
						<div className="share-created-row">
							<input className="share-input mono" readOnly value={fullUrlOf(latestShare)} onFocus={(e) => e.currentTarget.select()} />
							<button type="button" className="btn btn-tiny" onClick={() => void copyUrl(latestShare)}>
								{copiedToken === latestShare.token ? t("已复制", "Copied") : t("复制", "Copy")}
							</button>
							<a className="btn btn-tiny" href={fullUrlOf(latestShare)} target="_blank" rel="noopener noreferrer">
								{t("预览", "Open")}
							</a>
						</div>
					</div>
				) : null}

				<div className="share-list-wrap">
					<div className="share-list-head">
						<span>{t("本会话的只读分享链接", "Share links for this session")}</span>
						<span className="share-list-count">{items.length}</span>
					</div>
					{loading ? (
						<div className="side-panel-hint">{t("读取中…", "Loading…")}</div>
					) : items.length === 0 ? (
						<div className="side-panel-hint">
							{t(
								"还没有生成过分享链接。点上方「生成只读链接」会拍一份静态快照，不包含你的工作台密码或操作权限。",
								"No share links yet. Creating one saves a static read-only snapshot without exposing workspace access.",
							)}
						</div>
					) : (
						<div className="share-list">
							{items.map((item) => (
								<div key={item.token} className={`share-row${item.expired ? " is-expired" : ""}`}>
									<div className="share-row-main">
										<div className="share-row-title" title={fullUrlOf(item)}>
											<span>{item.title}</span>
											{item.expired ? <span className="share-tag-expired">{t("已过期", "Expired")}</span> : null}
										</div>
										<div className="share-row-meta">
											<span>{t(`创建 ${formatShortTime(item.createdAt)}`, `Created ${formatShortTime(item.createdAt)}`)}</span>
											<span>·</span>
											<span>
												{item.expiresAt === null
													? t("永不过期", "Never expires")
													: t(`至 ${formatShortTime(item.expiresAt)}`, `Until ${formatShortTime(item.expiresAt)}`)}
											</span>
											<span>·</span>
											<span>{t(`已看 ${item.viewCount} 次`, `${item.viewCount} views`)}</span>
										</div>
									</div>
									<div className="share-row-ops">
										{!item.expired ? (
											<>
												<button type="button" className="btn btn-tiny" onClick={() => void copyUrl(item)}>
													{copiedToken === item.token ? t("已复制", "Copied") : t("复制", "Copy")}
												</button>
												<a className="btn btn-tiny" href={fullUrlOf(item)} target="_blank" rel="noopener noreferrer">
													{t("打开", "Open")}
												</a>
											</>
										) : null}
										<button
											type="button"
											className="btn btn-tiny btn-danger"
											disabled={revokingToken === item.token}
											onClick={() => void revoke(item.token)}
										>
											{revokingToken === item.token ? "…" : t("撤销", "Revoke")}
										</button>
									</div>
								</div>
							))}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
