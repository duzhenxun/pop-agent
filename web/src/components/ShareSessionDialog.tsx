/**
 * 会话分享对话框（全引擎通用）：
 *   1. ☁️ 云分享公网短链（对接独立 share-service 如 s.xs25.cn，License Key 付费鉴权 + 额度显示 + 原地更新）；
 *   2. 💻 本机/内网临时只读链接（非 agent.xs25.cn 访问时自动生成本机内网 IP，手机同 Wi-Fi 可看）；
 *   3. ⬇️ 下载自包含单文件 HTML（离线可用、手机兼容）。
 */
import { useCallback, useEffect, useState } from "react";
import { useT } from "../use-language.ts";

type ShareScope = "cloud" | "local";

type ShareItem = {
	token: string;
	scope?: ShareScope;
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
	path: string;
	url: string;
};

type CloudAccount = {
	licenseId: string;
	keyPrefix: string;
	label: string;
	plan: string;
	maxShares: number;
	activeShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
};

type CloudInfo = {
	enabled: boolean;
	baseUrl: string;
	hasApiKey: boolean;
	apiKeyPreview: string | null;
	account: CloudAccount | null;
	error: string | null;
};

const EXPIRY_OPTIONS: Array<{ value: string; zh: string; en: string }> = [
	{ value: "24", zh: "1 天", en: "1 day" },
	{ value: "72", zh: "3 天（默认）", en: "3 days (default)" },
	{ value: "168", zh: "7 天", en: "7 days" },
];

const PLAN_LABELS: Record<string, { zh: string; en: string }> = {
	monthly: { zh: "月卡", en: "Monthly" },
	yearly: { zh: "年卡", en: "Yearly" },
	lifetime: { zh: "永久版", en: "Lifetime" },
	custom: { zh: "定制版", en: "Custom" },
};

function formatShortTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDate(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fullUrlOf(item: Pick<ShareItem, "path" | "url">): string {
	if (/^https?:\/\//i.test(item.url)) return item.url;
	const hostPrefix = /^(\/h\/[A-Za-z0-9_-]{12,64})(?:\/|$)/.exec(window.location.pathname)?.[1] ?? "";
	return `${window.location.origin}${hostPrefix}${item.path}`;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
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
						`服务端还没有最新分享接口（HTTP ${res.status}）—— 请重新编译并重启服务`,
						`The server does not have the latest share API yet (HTTP ${res.status}) — rebuild and restart`,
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
	const [replaceExisting, setReplaceExisting] = useState(false);
	const [expiry, setExpiry] = useState("72");

	const [items, setItems] = useState<ShareItem[]>([]);
	const [isLan, setIsLan] = useState(false);
	const [localBaseUrl, setLocalBaseUrl] = useState<string | null>(null);
	const [cloud, setCloud] = useState<CloudInfo>({
		enabled: false,
		baseUrl: "https://s.xs25.cn",
		hasApiKey: false,
		apiKeyPreview: null,
		account: null,
		error: null,
	});
	const [configOpen, setConfigOpen] = useState(false);
	const [cfgUrl, setCfgUrl] = useState("https://s.xs25.cn");
	const [cfgKey, setCfgKey] = useState("");
	const [cfgEnabled, setCfgEnabled] = useState(true);
	const [savingCfg, setSavingCfg] = useState(false);

	const [loading, setLoading] = useState(true);
	const [creatingTarget, setCreatingTarget] = useState<ShareScope | null>(null);
	const [downloading, setDownloading] = useState(false);
	const [revokingKey, setRevokingKey] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [latestShare, setLatestShare] = useState<ShareItem | null>(null);
	const [error, setError] = useState<string | null>(null);

	const cloudReady = cloud.enabled && cloud.hasApiKey && !cloud.error;

	const loadShares = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch(`/api/shares?conversationId=${encodeURIComponent(conversationId)}`);
			const parsed = await readJsonSafe<{
				ok?: boolean;
				items?: ShareItem[];
				publicBaseUrl?: string | null;
				isLan?: boolean;
				cloud?: CloudInfo;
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
			setIsLan(body.isLan === true);
			setLocalBaseUrl(body.publicBaseUrl ?? null);
			if (body.cloud) {
				setCloud(body.cloud);
				setCfgUrl(body.cloud.baseUrl || "https://s.xs25.cn");
				setCfgEnabled(body.cloud.enabled || !body.cloud.hasApiKey);
			}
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

	const itemKey = (item: Pick<ShareItem, "token" | "scope">) => `${item.scope ?? "local"}:${item.token}`;

	const copyUrl = async (item: ShareItem) => {
		const url = fullUrlOf(item);
		const key = itemKey(item);
		try {
			await navigator.clipboard.writeText(url);
			setCopiedKey(key);
			setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1600);
		} catch {
			setError(t("无法写入剪贴板，请手动复制链接", "Could not access clipboard; copy the link manually"));
		}
	};

	const saveCloudConfig = async (clearApiKey = false) => {
		setSavingCfg(true);
		setError(null);
		try {
			const res = await fetch("/api/shares/cloud-config", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					baseUrl: cfgUrl.trim() || "https://s.xs25.cn",
					...(cfgKey.trim() ? { apiKey: cfgKey.trim() } : {}),
					enabled: clearApiKey ? false : cfgEnabled,
					...(clearApiKey ? { clearApiKey: true } : {}),
				}),
			});
			const parsed = await readJsonSafe<{
				ok?: boolean;
				config?: Omit<CloudInfo, "account" | "error">;
				account?: CloudAccount | null;
				accountError?: string | null;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok || !body.config) {
				setError(body.error?.message ?? t("保存云分享配置失败", "Failed to save cloud share settings"));
				return;
			}
			setCloud({
				...body.config,
				account: body.account ?? null,
				error: body.accountError ?? null,
			});
			setCfgKey("");
			if (!body.accountError) {
				setConfigOpen(false);
				void loadShares();
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSavingCfg(false);
		}
	};

	const createLink = async (target: ShareScope) => {
		setCreatingTarget(target);
		setError(null);
		try {
			const expiresInHours = Number(expiry);
			const res = await fetch("/api/shares", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					conversationId,
					target,
					title: title.trim() || undefined,
					includeTools,
					includeCanvas,
					includeThinking,
					expiresInHours,
					replaceExisting: target === "cloud" && replaceExisting,
				}),
			});
			const parsed = await readJsonSafe<{
				ok?: boolean;
				share?: ShareItem;
				account?: CloudAccount | null;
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
			const created = body.share;
			setLatestShare(created);
			if (body.account) {
				setCloud((prev) => ({ ...prev, account: body.account ?? prev.account, error: null }));
			}
			setItems((prev) => [created, ...prev.filter((item) => itemKey(item) !== itemKey(created))]);
			void copyUrl(created);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setCreatingTarget(null);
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

	const revoke = async (item: ShareItem) => {
		const scope = item.scope ?? "local";
		const key = itemKey(item);
		setRevokingKey(key);
		setError(null);
		try {
			const res = await fetch(`/api/shares/${encodeURIComponent(item.token)}?scope=${scope}`, { method: "DELETE" });
			const parsed = await readJsonSafe<{ ok?: boolean; account?: CloudAccount | null; error?: { message?: string } }>(
				res,
				t,
			);
			if (!parsed.ok || !res.ok || !parsed.body.ok) {
				setError((parsed.ok ? parsed.body.error?.message : parsed.message) ?? t("撤销失败，请重试", "Failed to revoke"));
				return;
			}
			if (parsed.body.account) {
				setCloud((prev) => ({ ...prev, account: parsed.body.account ?? prev.account }));
			}
			setItems((prev) => prev.filter((x) => itemKey(x) !== key));
			setLatestShare((prev) => (prev && itemKey(prev) === key ? null : prev));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRevokingKey(null);
		}
	};

	const planText = cloud.account
		? t(PLAN_LABELS[cloud.account.plan]?.zh ?? cloud.account.plan, PLAN_LABELS[cloud.account.plan]?.en ?? cloud.account.plan)
		: "";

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

				{/* 云分享服务（独立域名如 s.xs25.cn + License Key 付费校验） */}
				<div className={`share-cloud-box${cloudReady ? " is-ready" : ""}`}>
					<div className="share-cloud-bar">
						<div className="share-cloud-info">
							{cloudReady && cloud.account ? (
								<>
									<strong>☁️ {hostOf(cloud.baseUrl)}</strong>
									<span className="share-pill">{planText}</span>
									<span className="share-cloud-stat">
										{t(
											`已用 ${cloud.account.activeShares}/${cloud.account.maxShares}`,
											`${cloud.account.activeShares}/${cloud.account.maxShares} used`,
										)}
										{cloud.account.expiresAt
											? ` · ${t(`至 ${formatDate(cloud.account.expiresAt)}`, `until ${formatDate(cloud.account.expiresAt)}`)}`
											: ` · ${t("永久有效", "Lifetime")}`}
									</span>
								</>
							) : cloud.error ? (
								<span className="share-cloud-err">☁️ {cloud.error}</span>
							) : (
								<span className="share-cloud-muted">
									{t("☁️ 云端公网短链未激活（配置付费 License Key 可生成 s.xs25.cn 短链）", "☁️ Cloud short link not active (add License Key)")}
								</span>
							)}
						</div>
						<button type="button" className="btn btn-tiny" onClick={() => setConfigOpen((v) => !v)}>
							{configOpen ? t("收起", "Hide") : cloud.hasApiKey ? t("配置", "Config") : t("配置 Key", "Add Key")}
						</button>
					</div>

					{configOpen ? (
						<div className="share-cloud-form">
							<div className="share-cloud-grid">
								<input
									className="share-input mono"
									value={cfgUrl}
									onChange={(e) => setCfgUrl(e.target.value)}
									placeholder="https://s.xs25.cn"
									aria-label={t("云分享服务地址", "Cloud share URL")}
								/>
								<input
									className="share-input mono"
									type="password"
									value={cfgKey}
									onChange={(e) => setCfgKey(e.target.value)}
									placeholder={
										cloud.apiKeyPreview
											? t(`已保存 ${cloud.apiKeyPreview}（留空不变）`, `Saved ${cloud.apiKeyPreview}`)
											: "pop_share_..."
									}
									aria-label="License Key"
								/>
							</div>
							<div className="share-cloud-foot">
								<label className="share-check">
									<input type="checkbox" checked={cfgEnabled} onChange={(e) => setCfgEnabled(e.target.checked)} />
									<span>{t("启用云分享", "Enable cloud share")}</span>
								</label>
								<span className="topbar-spacer" />
								{cloud.hasApiKey ? (
									<button
										type="button"
										className="btn btn-tiny btn-danger"
										disabled={savingCfg}
										onClick={() => void saveCloudConfig(true)}
									>
										{t("清除 Key", "Clear Key")}
									</button>
								) : null}
								<button
									type="button"
									className="btn btn-tiny btn-send"
									disabled={savingCfg}
									onClick={() => void saveCloudConfig(false)}
								>
									{savingCfg ? t("验证中…", "Verifying…") : t("保存并验证", "Save & Verify")}
								</button>
							</div>
						</div>
					) : null}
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
						<input type="checkbox" checked={includeTools} onChange={(event) => setIncludeTools(event.target.checked)} />
						<span>{t("包含工具调用详情", "Include tool calls")}</span>
					</label>
					<label className="share-check">
						<input type="checkbox" checked={includeCanvas} onChange={(event) => setIncludeCanvas(event.target.checked)} />
						<span>{t("包含右侧画布", "Include canvas")}</span>
					</label>
					<label className="share-check">
						<input type="checkbox" checked={includeThinking} onChange={(event) => setIncludeThinking(event.target.checked)} />
						<span>{t("包含思考过程", "Include thinking")}</span>
					</label>
					{cloudReady ? (
						<label className="share-check" title={t("复用本会话已有的云短链并刷新内容，不消耗新额度", "Update existing cloud link for this session")}>
							<input type="checkbox" checked={replaceExisting} onChange={(event) => setReplaceExisting(event.target.checked)} />
							<span>{t("覆盖更新旧短链", "Update existing link")}</span>
						</label>
					) : null}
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
					{cloudReady ? (
						<button
							type="button"
							className="btn btn-tiny btn-send"
							onClick={() => void createLink("cloud")}
							disabled={creatingTarget !== null || downloading}
						>
							{creatingTarget === "cloud" ? t("发布中…", "Publishing…") : `☁️ ${t("发布公网短链", "Publish link")}`}
						</button>
					) : null}
					<button
						type="button"
						className={`btn btn-tiny${cloudReady ? "" : " btn-send"}`}
						onClick={() => void createLink("local")}
						disabled={creatingTarget !== null || downloading}
						title={
							localBaseUrl
								? t(`生成本地链接（${localBaseUrl}）`, `Create local link (${localBaseUrl})`)
								: undefined
						}
					>
						{creatingTarget === "local"
							? t("生成中…", "Creating…")
							: isLan
								? `💻 ${t("生成内网链接", "Create LAN link")}`
								: `💻 ${t("生成本机链接", "Create local link")}`}
					</button>
					<button
						type="button"
						className="btn btn-tiny"
						onClick={() => void downloadHtml()}
						disabled={creatingTarget !== null || downloading}
						title={t("导出为单个独立 .html 文件，发微信/钉钉离线可看", "Download a standalone offline .html file")}
					>
						{downloading ? t("导出中…", "Exporting…") : `⬇️ ${t("下载 HTML", "Download HTML")}`}
					</button>
				</div>

				{!cloudReady ? (
					<div className="side-panel-hint">
						{isLan
							? t(
									`本机链接使用局域网 IP（${localBaseUrl ?? ""}），同 Wi-Fi 手机或同事可直接打开；外网分享请配置云分享 Key 或点「下载 HTML」。`,
									`Local links use your LAN IP (${localBaseUrl ?? ""}); configure Cloud Share or download HTML for external sharing.`,
								)
							: t(
									"本机链接为 127.0.0.1 仅限本机预览；外网分享请配置云分享 Key 或点「下载 HTML」。",
									"Local links use 127.0.0.1 for local preview; configure Cloud Share or download HTML to send to others.",
								)}
					</div>
				) : null}

				{error ? <div className="side-error">{error}</div> : null}

				{latestShare ? (
					<div className="share-created">
						<div className="share-created-head">
							<span>
								✅{" "}
								{latestShare.scope === "cloud"
									? t("已发布公网短链（已尝试复制）", "Public short link published")
									: t("已生成只读链接（已尝试复制）", "Read-only link created")}
							</span>
						</div>
						<div className="share-created-row">
							<input className="share-input mono" readOnly value={fullUrlOf(latestShare)} onFocus={(e) => e.currentTarget.select()} />
							<button type="button" className="btn btn-tiny" onClick={() => void copyUrl(latestShare)}>
								{copiedKey === itemKey(latestShare) ? t("已复制", "Copied") : t("复制", "Copy")}
							</button>
							<a className="btn btn-tiny" href={fullUrlOf(latestShare)} target="_blank" rel="noopener noreferrer">
								{t("预览", "Open")}
							</a>
						</div>
					</div>
				) : null}

				<div className="share-list-wrap">
					<div className="share-list-head">
						<span>{t("本会话的分享链接", "Share links for this session")}</span>
						<span className="share-list-count">{items.length}</span>
					</div>
					{loading ? (
						<div className="side-panel-hint">{t("读取中…", "Loading…")}</div>
					) : items.length === 0 ? (
						<div className="side-panel-hint">
							{t(
								"还没有生成过分享链接。所有分享均为静态只读快照，不包含你的工作台密码或操作权限。",
								"No share links yet. All shares are static read-only snapshots without exposing workspace access.",
							)}
						</div>
					) : (
						<div className="share-list">
							{items.map((item) => {
								const key = itemKey(item);
								const isCloud = item.scope === "cloud";
								return (
									<div key={key} className={`share-row${item.expired ? " is-expired" : ""}`}>
										<div className="share-row-main">
											<div className="share-row-title" title={fullUrlOf(item)}>
												<span className={`share-scope-tag ${isCloud ? "is-cloud" : "is-local"}`}>
													{isCloud ? t("☁️ 公网", "☁️ Cloud") : isLan ? t("💻 内网", "💻 LAN") : t("💻 本机", "💻 Local")}
												</span>
												<span>{item.title}</span>
												{item.expired ? <span className="share-tag-expired">{t("已过期", "Expired")}</span> : null}
											</div>
											<div className="share-row-meta">
												<span>{formatShortTime(item.createdAt)}</span>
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
														{copiedKey === key ? t("已复制", "Copied") : t("复制", "Copy")}
													</button>
													<a className="btn btn-tiny" href={fullUrlOf(item)} target="_blank" rel="noopener noreferrer">
														{t("打开", "Open")}
													</a>
												</>
											) : null}
											<button
												type="button"
												className="btn btn-tiny btn-danger"
												disabled={revokingKey === key}
												onClick={() => void revoke(item)}
											>
												{revokingKey === key ? "…" : t("撤销", "Revoke")}
											</button>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
