import { useCallback, useEffect, useMemo, useState } from "react";
import { EngineLogo } from "./EngineLogo.tsx";
import { useAppSelector } from "../store.ts";
import { showToast } from "../toast.ts";
import { useArmed } from "../use-armed.ts";
import { useT } from "../use-language.ts";
import { setEngine, switchConversation } from "../ws.ts";
import {
	cleanupExpiredLocalShares,
	fetchSharesList,
	formatShareDate,
	formatShareShortTime,
	fullShareUrl,
	hostOfShareUrl,
	revokeShareItem,
	saveCloudShareConfig,
	shareItemKey,
	type CloudInfo,
	type ShareItem,
	type ShareListResponse,
} from "../shares.ts";

type StatusFilter = "all" | "active" | "expired" | "local" | "cloud";
type SortMode = "newest" | "oldest" | "views" | "expiring";

const PLAN_LABELS: Record<string, { zh: string; en: string }> = {
	monthly: { zh: "月卡", en: "Monthly" },
	yearly: { zh: "年卡", en: "Yearly" },
	lifetime: { zh: "永久版", en: "Lifetime" },
	custom: { zh: "定制版", en: "Custom" },
};

const EMPTY_PROJECT_VALUE = "__none__";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * 分享管理面板：集中查看与管理所有历史会话分享（本机 / 内网 / 云端公网短链），
 * 展示每条分享的所属 Agent、项目与会话标题，支持按条件筛选、复制链接、打开预览、跳转原会话与单个/批量取消分享。
 */
export function SharesPanel({ onClose }: { onClose?: () => void }) {
	const t = useT();
	const currentEngine = useAppSelector((state) => state.snapshot?.engine ?? "pi");

	const [data, setData] = useState<ShareListResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// 筛选与排序
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [engineFilter, setEngineFilter] = useState<string>("all");
	const [projectFilter, setProjectFilter] = useState<string>("all");
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<SortMode>("newest");

	// 多选、单条二次确认、复制反馈、跳转中状态
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const [armedRevokeKey, setArmedRevokeKey] = useState<string | null>(null);
	const [revokingKey, setRevokingKey] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [jumpingKey, setJumpingKey] = useState<string | null>(null);

	// 云分享服务配置展开态
	const [configOpen, setConfigOpen] = useState(false);
	const [cfgEmail, setCfgEmail] = useState("");
	const [cfgKey, setCfgKey] = useState("");
	const [cfgEnabled, setCfgEnabled] = useState(true);
	const [savingCfg, setSavingCfg] = useState(false);

	const armBatchRevoke = useArmed();
	const armCleanExpired = useArmed();

	// 单条「取消分享」二次确认 4 秒自动复位
	useEffect(() => {
		if (!armedRevokeKey) return;
		const timer = window.setTimeout(() => setArmedRevokeKey(null), 4000);
		return () => window.clearTimeout(timer);
	}, [armedRevokeKey]);

	const load = useCallback(async () => {
		setError(null);
		try {
			const next = await fetchSharesList();
			setData(next);
			if (next.cloud) {
				setCfgEmail(next.cloud.account?.email || next.cloud.email || "");
				setCfgEnabled(next.cloud.enabled || !next.cloud.hasApiKey);
			}
			setSelected((prev) => {
				if (prev.size === 0) return prev;
				const existing = new Set(next.items.map((item) => shareItemKey(item)));
				const kept = new Set<string>();
				for (const key of prev) {
					if (existing.has(key)) kept.add(key);
				}
				return kept;
			});
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const items = data?.items ?? [];
	const isLan = data?.isLan === true;
	const cloud: CloudInfo = data?.cloud ?? {
		enabled: false,
		baseUrl: "https://s.xs25.cn",
		email: "",
		hasApiKey: false,
		apiKeyPreview: null,
		account: null,
		error: null,
	};
	const cloudReady = cloud.enabled && cloud.hasApiKey && !cloud.error;
	const boundEmail = cloud.account?.email || cloud.email || "";

	const stats = useMemo(() => {
		let active = 0;
		let expired = 0;
		let expiredLocal = 0;
		let local = 0;
		let cloudCount = 0;
		let totalViews = 0;
		for (const item of items) {
			if (item.expired) {
				expired += 1;
				if ((item.scope ?? "local") === "local") expiredLocal += 1;
			} else {
				active += 1;
			}
			if (item.scope === "cloud") cloudCount += 1;
			else local += 1;
			totalViews += item.viewCount || 0;
		}
		return { total: items.length, active, expired, expiredLocal, local, cloudCount, totalViews };
	}, [items]);

	const engineOptions = useMemo(() => {
		const map = new Map<string, string>();
		for (const item of items) {
			const key = item.engine || "unknown";
			if (!map.has(key)) map.set(key, item.engineLabel || key);
		}
		return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
	}, [items]);

	const projectOptions = useMemo(() => {
		const names = new Set<string>();
		let hasEmpty = false;
		for (const item of items) {
			if (item.workspaceName) names.add(item.workspaceName);
			else hasEmpty = true;
		}
		return { names: [...names].sort((a, b) => a.localeCompare(b)), hasEmpty };
	}, [items]);

	const filteredItems = useMemo(() => {
		const kw = query.trim().toLowerCase();
		const list = items.filter((item) => {
			if (statusFilter === "active" && item.expired) return false;
			if (statusFilter === "expired" && !item.expired) return false;
			if (statusFilter === "local" && (item.scope ?? "local") !== "local") return false;
			if (statusFilter === "cloud" && item.scope !== "cloud") return false;
			if (engineFilter !== "all" && (item.engine || "unknown") !== engineFilter) return false;
			if (projectFilter !== "all") {
				if (projectFilter === EMPTY_PROJECT_VALUE) {
					if (item.workspaceName) return false;
				} else if (item.workspaceName !== projectFilter) {
					return false;
				}
			}
			if (kw) {
				const haystack = [
					item.title,
					item.sessionTitle ?? "",
					item.workspaceName ?? "",
					item.workspace ?? "",
					item.engine,
					item.engineLabel,
					item.token,
					item.url,
				]
					.join(" ")
					.toLowerCase();
				if (!haystack.includes(kw)) return false;
			}
			return true;
		});

		const copy = [...list];
		if (sort === "oldest") {
			copy.sort((a, b) => a.createdAt - b.createdAt);
		} else if (sort === "views") {
			copy.sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0) || b.createdAt - a.createdAt);
		} else if (sort === "expiring") {
			copy.sort((a, b) => {
				if (a.expired !== b.expired) return a.expired ? 1 : -1;
				const ae = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
				const be = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
				return ae - be;
			});
		} else {
			copy.sort((a, b) => b.createdAt - a.createdAt);
		}
		return copy;
	}, [items, statusFilter, engineFilter, projectFilter, query, sort]);

	const allFilteredSelected =
		filteredItems.length > 0 && filteredItems.every((item) => selected.has(shareItemKey(item)));

	const toggleSelect = (key: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const toggleSelectAllFiltered = () => {
		if (allFilteredSelected) {
			setSelected((prev) => {
				const next = new Set(prev);
				for (const item of filteredItems) next.delete(shareItemKey(item));
				return next;
			});
		} else {
			setSelected((prev) => {
				const next = new Set(prev);
				for (const item of filteredItems) next.add(shareItemKey(item));
				return next;
			});
		}
	};

	const handleCopy = async (item: ShareItem) => {
		const key = shareItemKey(item);
		const ok = await copyText(fullShareUrl(item));
		if (ok) {
			setCopiedKey(key);
			window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
			showToast({ text: t("已复制分享链接", "Share link copied") });
		} else {
			showToast({ text: t("无法写入剪贴板，请手动复制", "Could not copy to clipboard") });
		}
	};

	const executeRevokeSingle = async (item: ShareItem) => {
		const key = shareItemKey(item);
		const scope = item.scope ?? "local";
		setRevokingKey(key);
		setArmedRevokeKey(null);
		setError(null);
		try {
			const res = await revokeShareItem(item.token, scope);
			setData((prev) => {
				if (!prev) return prev;
				return {
					...prev,
					items: prev.items.filter((x) => shareItemKey(x) !== key),
					cloud: res.account ? { ...prev.cloud, account: res.account } : prev.cloud,
				};
			});
			setSelected((prev) => {
				if (!prev.has(key)) return prev;
				const next = new Set(prev);
				next.delete(key);
				return next;
			});
			showToast({ text: t("已取消分享，链接已失效", "Share revoked") });
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRevokingKey(null);
		}
	};

	const handleRevokeClick = (item: ShareItem) => {
		const key = shareItemKey(item);
		if (armedRevokeKey === key) {
			void executeRevokeSingle(item);
		} else {
			setArmedRevokeKey(key);
		}
	};

	const handleBatchRevoke = async () => {
		const targets = items.filter((item) => selected.has(shareItemKey(item)));
		if (targets.length === 0) return;
		setBusy(true);
		setError(null);
		let succeeded = 0;
		let failed = 0;
		for (const item of targets) {
			try {
				await revokeShareItem(item.token, item.scope ?? "local");
				succeeded += 1;
			} catch {
				failed += 1;
			}
		}
		setSelected(new Set());
		if (succeeded > 0) {
			showToast({
				text:
					failed > 0
						? t(
								`已取消 ${succeeded} 条分享，${failed} 条失败`,
								`Revoked ${succeeded} share(s), ${failed} failed`,
							)
						: t(`已取消 ${succeeded} 条分享`, `Revoked ${succeeded} share(s)`),
			});
		} else if (failed > 0) {
			setError(t("批量取消分享失败，请重试", "Failed to revoke selected shares"));
		}
		await load();
		setBusy(false);
	};

	const handleCleanExpired = async () => {
		setBusy(true);
		setError(null);
		try {
			const res = await cleanupExpiredLocalShares();
			showToast({
				text:
					res.removed > 0
						? t(`已清理 ${res.removed} 条已过期本地分享`, `Removed ${res.removed} expired local share(s)`)
						: t("没有可清理的已过期本地分享", "No expired local shares to remove"),
			});
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const handleJumpToSession = async (item: ShareItem) => {
		const key = shareItemKey(item);
		setJumpingKey(key);
		try {
			if (item.engine && item.engine !== currentEngine) {
				const switched = await setEngine(item.engine);
				if (!switched.ok) {
					showToast({ text: switched.message ?? t("切换 Agent 失败", "Failed to switch agent") });
					return;
				}
			}
			const outcome = await switchConversation(item.conversationId);
			if (!outcome.ok) {
				showToast({ text: outcome.message ?? t("找不到原会话，可能已被删除", "Original session not found") });
				return;
			}
			onClose?.();
		} finally {
			setJumpingKey(null);
		}
	};

	const handleSaveCloudConfig = async (clearApiKey = false) => {
		setError(null);
		const emailVal = cfgEmail.trim().toLowerCase();
		const keyVal = cfgKey.trim();
		if (!clearApiKey && cfgEnabled) {
			if (!cloud.hasApiKey && !keyVal) {
				setError(t("请粘贴云分享 Key", "Please paste your cloud share Key"));
				return;
			}
			if (!boundEmail && !emailVal) {
				setError(t("请填写绑定邮箱（将校验唯一性并与该 Key 绑定）", "Please enter an email address to bind with this Key"));
				return;
			}
			if (emailVal && !EMAIL_RE.test(emailVal)) {
				setError(t("邮箱格式不正确，请重新输入", "Invalid email address"));
				return;
			}
		}
		setSavingCfg(true);
		try {
			const res = await saveCloudShareConfig({
				baseUrl: cloud.baseUrl || "https://s.xs25.cn",
				...(clearApiKey ? { clearApiKey: true } : { email: emailVal }),
				...(keyVal ? { apiKey: keyVal } : {}),
				enabled: clearApiKey ? false : cfgEnabled,
			});
			setData((prev) =>
				prev
					? {
							...prev,
							cloud: {
								...res.config,
								account: res.account ?? null,
								error: res.accountError ?? null,
							},
						}
					: prev,
			);
			if (clearApiKey) {
				setCfgEmail("");
				setCfgKey("");
				setConfigOpen(false);
				showToast({ text: t("已清除云分享 Key", "Cloud share key cleared") });
				return;
			}
			if (res.accountError) {
				setError(res.accountError);
				return;
			}
			setCfgKey("");
			if (res.account?.email) setCfgEmail(res.account.email);
			setConfigOpen(false);
			showToast({
				text: res.activated
					? t(`云分享 Key 已激活并绑定邮箱 ${res.account?.email ?? emailVal}`, `Key activated and bound to ${res.account?.email ?? emailVal}`)
					: t("云分享配置已保存", "Cloud share config saved"),
			});
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSavingCfg(false);
		}
	};

	const planText = cloud.account
		? t(PLAN_LABELS[cloud.account.plan]?.zh ?? cloud.account.plan, PLAN_LABELS[cloud.account.plan]?.en ?? cloud.account.plan)
		: "";

	return (
		<div className="settings-stack shares-panel">
			{error ? (
				<div className="uploads-error" role="alert">
					{error}
				</div>
			) : null}

			{/* 1. 分享概览与云分享状态 */}
			<section className="settings-panel" aria-label={t("分享概览", "Share overview")}>
				<div className="settings-head">
					<span>{t("分享概览", "Share overview")}</span>
					<span className="settings-sub">
						{t("集中管理所有已生成的会话只读快照链接，随时取消立即失效", "Manage all shared session links; revoking invalidates them immediately")}
					</span>
					<span className="topbar-spacer" />
					{stats.expiredLocal > 0 ? (
						<button
							type="button"
							className={`btn btn-tiny${armCleanExpired.armed ? " btn-danger" : ""}`}
							disabled={busy}
							onClick={() => armCleanExpired.run(() => void handleCleanExpired())}
						>
							{armCleanExpired.armed
								? t(`再点一次清理 (${stats.expiredLocal})`, `Click again (${stats.expiredLocal})`)
								: t(`清理已过期 (${stats.expiredLocal})`, `Clean expired (${stats.expiredLocal})`)}
						</button>
					) : null}
					<button
						type="button"
						className="btn btn-tiny"
						disabled={busy}
						onClick={() => {
							setBusy(true);
							void load().finally(() => setBusy(false));
						}}
					>
						{t("刷新", "Refresh")}
					</button>
				</div>

				<div className="uploads-stats">
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("总分享数", "Total shares")}</span>
						<span className="uploads-stat-value">{loading ? "—" : stats.total}</span>
						<span className="uploads-stat-sub">
							{loading ? "" : t(`${stats.active} 有效 · ${stats.expired} 已过期`, `${stats.active} active · ${stats.expired} expired`)}
						</span>
					</div>
					<div className="uploads-stat">
						<span className="uploads-stat-label">{isLan ? t("内网分享", "LAN shares") : t("本机分享", "Local shares")}</span>
						<span className="uploads-stat-value">{loading ? "—" : stats.local}</span>
						<span className="uploads-stat-sub">
							{isLan ? t("同局域网可直接访问", "Accessible on LAN") : t("仅本机预览", "Local preview")}
						</span>
					</div>
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("公网短链", "Cloud links")}</span>
						<span className="uploads-stat-value">{loading ? "—" : stats.cloudCount}</span>
						<span className="uploads-stat-sub">
							{cloudReady && cloud.account
								? t(`额度 ${cloud.account.activeShares}/${cloud.account.maxShares}`, `Quota ${cloud.account.activeShares}/${cloud.account.maxShares}`)
								: cloud.error
									? t("连接异常", "Connection error")
									: t("未启用云分享", "Cloud disabled")}
						</span>
					</div>
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("累计浏览", "Total views")}</span>
						<span className="uploads-stat-value">{loading ? "—" : stats.totalViews}</span>
						<span className="uploads-stat-sub">{t("所有分享访问次数合计", "Across all listed shares")}</span>
					</div>
				</div>

				{/* 云分享配置折叠条 */}
				<div className={`share-cloud-box${cloudReady ? " is-ready" : ""}`}>
					<div className="share-cloud-bar">
						<div className="share-cloud-info">
							{cloudReady && cloud.account ? (
								<>
									<strong>☁️ {hostOfShareUrl(cloud.baseUrl)}</strong>
									<span className="share-pill">{planText}</span>
									{boundEmail ? <span className="share-cloud-stat">{boundEmail} ·</span> : null}
									<span className="share-cloud-stat">
										{t(
											`已用 ${cloud.account.activeShares}/${cloud.account.maxShares}`,
											`${cloud.account.activeShares}/${cloud.account.maxShares} used`,
										)}
										{cloud.account.expiresAt
											? ` · ${t(`至 ${formatShareDate(cloud.account.expiresAt)}`, `until ${formatShareDate(cloud.account.expiresAt)}`)}`
											: ` · ${t("永久有效", "Lifetime")}`}
									</span>
								</>
							) : cloud.error ? (
								<span className="share-cloud-err">☁️ {cloud.error}</span>
							) : (
								<span className="share-cloud-muted">
									{t("☁️ 云端公网短链未激活（填写邮箱与 Key 立即激活 s.xs25.cn 短链）", "☁️ Cloud short link not active (enter email & Key)")}
								</span>
							)}
						</div>
						<button type="button" className="btn btn-tiny" onClick={() => setConfigOpen((v) => !v)}>
							{configOpen ? t("收起", "Hide") : cloud.hasApiKey ? t("配置 Key", "Config Key") : t("绑定 Key", "Bind Key")}
						</button>
					</div>

					{configOpen ? (
						<div className="share-cloud-form">
							<div className="share-cloud-grid">
								<input
									className="share-input"
									type="email"
									autoComplete="email"
									value={cfgEmail}
									onChange={(e) => setCfgEmail(e.target.value)}
									placeholder={
										boundEmail
											? t(`已绑定 ${boundEmail}`, `Bound: ${boundEmail}`)
											: t("绑定邮箱（如 name@example.com）", "Email (e.g. name@example.com)")
									}
									aria-label={t("绑定邮箱", "Email address")}
								/>
								<input
									className="share-input mono"
									type="text"
									autoComplete="off"
									spellCheck={false}
									value={cfgKey}
									onChange={(e) => setCfgKey(e.target.value)}
									placeholder={
										cloud.apiKeyPreview
											? t(`已保存 ${cloud.apiKeyPreview}（留空不变）`, `Saved ${cloud.apiKeyPreview} (leave blank to keep)`)
											: t("粘贴云分享 Key（pop_share_...）", "Paste cloud share Key (pop_share_...)")
									}
									aria-label={t("云分享 Key", "Cloud share Key")}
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
										onClick={() => void handleSaveCloudConfig(true)}
									>
										{t("清除 Key", "Clear Key")}
									</button>
								) : null}
								<button
									type="button"
									className="btn btn-tiny btn-primary"
									disabled={savingCfg}
									onClick={() => void handleSaveCloudConfig(false)}
								>
									{savingCfg ? t("验证中…", "Verifying…") : t("保存并验证", "Save & Verify")}
								</button>
							</div>
						</div>
					) : null}
				</div>
			</section>

			{/* 2. 分享列表与筛选操作 */}
			<section className="settings-panel" aria-label={t("已分享链接列表", "Shared links")}>
				<div className="settings-head">
					<span>{t("已分享记录", "Shared links")}</span>
					<span className="settings-sub">
						{t(`共 ${filteredItems.length} 条`, `${filteredItems.length} item(s)`)}
					</span>
				</div>

				<div className="uploads-toolbar shares-toolbar">
					<div className="uploads-tabs" role="tablist" aria-label={t("状态与范围筛选", "Filter by status or scope")}>
						{(
							[
								["all", t(`全部 (${stats.total})`, `All (${stats.total})`)],
								["active", t(`有效 (${stats.active})`, `Active (${stats.active})`)],
								["expired", t(`已过期 (${stats.expired})`, `Expired (${stats.expired})`)],
								...(stats.cloudCount > 0
									? ([
											["local", t(`本机 (${stats.local})`, `Local (${stats.local})`)],
											["cloud", t(`公网 (${stats.cloudCount})`, `Cloud (${stats.cloudCount})`)],
										] as const)
									: []),
							] as const
						).map(([key, label]) => (
							<button
								key={key}
								type="button"
								role="tab"
								aria-selected={statusFilter === key}
								className={`uploads-tab${statusFilter === key ? " is-active" : ""}`}
								onClick={() => setStatusFilter(key)}
							>
								{label}
							</button>
						))}
					</div>

					<select
						className="uploads-select"
						value={engineFilter}
						aria-label={t("按 Agent 筛选", "Filter by Agent")}
						onChange={(e) => setEngineFilter(e.target.value)}
					>
						<option value="all">{t("全部 Agent", "All Agents")}</option>
						{engineOptions.map(([key, label]) => (
							<option key={key} value={key}>
								{label}
							</option>
						))}
					</select>

					<select
						className="uploads-select"
						value={projectFilter}
						aria-label={t("按项目筛选", "Filter by Project")}
						onChange={(e) => setProjectFilter(e.target.value)}
					>
						<option value="all">{t("全部项目", "All Projects")}</option>
						{projectOptions.names.map((name) => (
							<option key={name} value={name}>
								{name}
							</option>
						))}
						{projectOptions.hasEmpty ? (
							<option value={EMPTY_PROJECT_VALUE}>{t("未关联项目", "No project")}</option>
						) : null}
					</select>

					<input
						type="search"
						className="uploads-search"
						value={query}
						placeholder={t("搜索标题、会话、项目、Agent 或链接…", "Search title, session, project, agent…")}
						onChange={(e) => setQuery(e.target.value)}
					/>

					<select
						className="uploads-select"
						value={sort}
						aria-label={t("排序方式", "Sort order")}
						onChange={(e) => setSort(e.target.value as SortMode)}
					>
						<option value="newest">{t("最新创建优先", "Newest first")}</option>
						<option value="oldest">{t("最早创建优先", "Oldest first")}</option>
						<option value="views">{t("浏览次数最多", "Most viewed")}</option>
						<option value="expiring">{t("即将过期优先", "Expiring soonest")}</option>
					</select>
				</div>

				{filteredItems.length > 0 ? (
					<div className="uploads-batch-bar">
						<label className="settings-toggle">
							<input type="checkbox" checked={allFilteredSelected} onChange={toggleSelectAllFiltered} />
							<span>
								{allFilteredSelected
									? t("取消全选当前筛选", "Deselect filtered")
									: t(`全选当前 (${filteredItems.length})`, `Select all (${filteredItems.length})`)}
							</span>
						</label>
						{selected.size > 0 ? (
							<>
								<span>{t(`已选 ${selected.size} 条`, `${selected.size} selected`)}</span>
								<button type="button" className="btn btn-tiny" onClick={() => setSelected(new Set())}>
									{t("取消选择", "Clear selection")}
								</button>
								<button
									type="button"
									className="btn btn-tiny btn-danger"
									disabled={busy}
									onClick={() => armBatchRevoke.run(() => void handleBatchRevoke())}
								>
									{armBatchRevoke.armed
										? t(`再点一次取消所选 (${selected.size})`, `Click again to revoke (${selected.size})`)
										: t(`批量取消分享 (${selected.size})`, `Revoke selected (${selected.size})`)}
								</button>
							</>
						) : null}
					</div>
				) : null}

				{loading ? (
					<div className="uploads-empty">{t("正在读取分享记录…", "Loading shared links…")}</div>
				) : filteredItems.length === 0 ? (
					<div className="uploads-empty">
						{items.length > 0
							? t("当前筛选条件下没有匹配的分享记录。", "No shared links match the current filter.")
							: t("还没有生成过任何会话分享。在左侧会话菜单里点「分享」即可创建。", "No shared links yet. Open a session menu and choose Share to create one.")}
					</div>
				) : (
					<div className="shares-list">
						{filteredItems.map((item) => {
							const key = shareItemKey(item);
							const isSelected = selected.has(key);
							const isCloud = item.scope === "cloud";
							const url = fullShareUrl(item);
							const revokeArmed = armedRevokeKey === key;
							const isRevoking = revokingKey === key;
							const sessionTitle = item.sessionTitle || item.title;
							const agentName = item.engineLabel || item.engine || t("未知 Agent", "Unknown");
							const projectLabel = item.workspaceName || t("未关联项目", "No project");

							return (
								<div
									key={key}
									className={`shares-item${isSelected ? " is-selected" : ""}${item.expired ? " is-expired" : ""}`}
								>
									<input
										type="checkbox"
										className="shares-item-check"
										checked={isSelected}
										aria-label={t(`选择 ${item.title}`, `Select ${item.title}`)}
										onChange={() => toggleSelect(key)}
									/>

									<div className="shares-item-main">
										{/* 第一行：范围 + 分享页标题 + 有效状态 */}
										<div className="shares-item-head">
											<span className={`share-scope-tag ${isCloud ? "is-cloud" : "is-local"}`}>
												{isCloud ? t("☁️ 公网", "☁️ Cloud") : isLan ? t("💻 内网", "💻 LAN") : t("💻 本机", "💻 Local")}
											</span>
											<span className="shares-item-title" title={item.title}>
												{item.title}
											</span>
											{item.expired ? (
												<span className="share-tag-expired">{t("已过期", "Expired")}</span>
											) : (
												<span className="shares-tag-active">{t("有效中", "Active")}</span>
											)}
										</div>

										{/* 第二行：所属 Agent · 所属项目 · 会话标题 */}
										<div className="shares-item-origin">
											<span className="shares-origin-chip shares-origin-agent" title={t(`所属 Agent：${agentName}`, `Agent: ${agentName}`)}>
												<EngineLogo engine={item.engine} size={13} />
												<span>{agentName}</span>
											</span>
											<span
												className={`shares-origin-chip${item.workspaceName ? "" : " is-muted"}`}
												title={item.workspace || projectLabel}
											>
												<span aria-hidden="true">📁</span>
												<span className="shares-origin-text">{projectLabel}</span>
											</span>
											<span className="shares-origin-session" title={t(`会话标题：${sessionTitle}`, `Session: ${sessionTitle}`)}>
												<span className="shares-origin-label">{t("会话：", "Session: ")}</span>
												<span className="shares-origin-text">{sessionTitle}</span>
											</span>
										</div>

										{/* 第三行：创建时间 · 有效期 · 浏览次数 · 消息数 · 链接 */}
										<div className="shares-item-meta">
											<span>{t(`创建 ${formatShareShortTime(item.createdAt)}`, `Created ${formatShareShortTime(item.createdAt)}`)}</span>
											<span className="shares-meta-dot">·</span>
											<span>
												{item.expiresAt === null
													? t("永不过期", "Never expires")
													: t(`至 ${formatShareShortTime(item.expiresAt)}`, `Until ${formatShareShortTime(item.expiresAt)}`)}
											</span>
											<span className="shares-meta-dot">·</span>
											<span>{t(`已看 ${item.viewCount} 次`, `${item.viewCount} views`)}</span>
											<span className="shares-meta-dot">·</span>
											<span>{t(`${item.messageCount} 条消息`, `${item.messageCount} msgs`)}</span>
											{item.hasCanvas ? (
												<>
													<span className="shares-meta-dot">·</span>
													<span>{t("含画布", "Canvas")}</span>
												</>
											) : null}
											<span className="shares-meta-dot">·</span>
											<code className="shares-item-url" title={url}>
												{url}
											</code>
										</div>
									</div>

									<div className="shares-item-actions">
										{!item.expired ? (
											<>
												<button type="button" className="btn btn-tiny" onClick={() => void handleCopy(item)}>
													{copiedKey === key ? t("已复制", "Copied") : t("复制链接", "Copy")}
												</button>
												<a className="btn btn-tiny" href={url} target="_blank" rel="noopener noreferrer">
													{t("打开", "Open")}
												</a>
											</>
										) : null}
										{item.sessionExists ? (
											<button
												type="button"
												className="btn btn-tiny"
												disabled={jumpingKey === key}
												title={t("跳转到原会话", "Jump to original session")}
												onClick={() => void handleJumpToSession(item)}
											>
												{jumpingKey === key ? "…" : t("原会话", "Session")}
											</button>
										) : null}
										<button
											type="button"
											className={`btn btn-tiny${revokeArmed ? " btn-danger" : ""}`}
											disabled={busy || isRevoking}
											onClick={() => handleRevokeClick(item)}
										>
											{isRevoking
												? t("取消中…", "Revoking…")
												: revokeArmed
													? t("确认取消", "Confirm")
													: t("取消分享", "Revoke")}
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</section>
		</div>
	);
}
