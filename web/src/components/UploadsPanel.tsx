import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { openImageViewer } from "../image-viewer.ts";
import { showToast } from "../toast.ts";
import { useArmed } from "../use-armed.ts";
import { useT } from "../use-language.ts";
import {
	cleanupUploads,
	deleteUploads,
	fetchUploadsList,
	fetchUploadTextPreview,
	fileBadgeOf,
	formatBytes,
	formatUploadTime,
	saveUploadSettings,
	uploadRawUrl,
	type UploadItem,
	type UploadListResponse,
	type UploadSettings,
	type UploadTextPreviewResponse,
} from "../uploads.ts";

type FilterKind = "all" | "image" | "file" | "expired";
type SortMode = "newest" | "oldest" | "largest";
type ViewMode = "grid" | "list";

const PAGE_SIZE = 60;

const RETENTION_PRESETS: ReadonlyArray<{ days: number; label: string; labelEn: string; hint: string; hintEn: string }> = [
	{ days: 1, label: "1 天", labelEn: "1 day", hint: "极简占用", hintEn: "Minimal" },
	{ days: 3, label: "3 天", labelEn: "3 days", hint: "短期暂存", hintEn: "Short-term" },
	{ days: 7, label: "7 天", labelEn: "7 days", hint: "默认", hintEn: "Default" },
	{ days: 30, label: "30 天", labelEn: "30 days", hint: "一月内", hintEn: "1 month" },
	{ days: 90, label: "90 天", labelEn: "90 days", hint: "一季内", hintEn: "3 months" },
	{ days: 0, label: "永久", labelEn: "Forever", hint: "不自动清理", hintEn: "No auto-clean" },
];

async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * 上传附件管理面板：管理 `~/.pop-agent/uploads` 中的历史图片与文件，
 * 支持设置保留时长 / 单文件上限、按规则或手动清理，以及图片/文本/PDF 预览。
 */
export function UploadsPanel() {
	const t = useT();
	const [data, setData] = useState<UploadListResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// 设置表单草稿
	const [retentionDraft, setRetentionDraft] = useState("7");
	const [maxSizeDraft, setMaxSizeDraft] = useState("10");
	// 按天数手动清理输入
	const [olderDaysDraft, setOlderDaysDraft] = useState("7");

	// 列表筛选、排序、视图、多选与分页
	const [filter, setFilter] = useState<FilterKind>("all");
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<SortMode>("newest");
	const [viewMode, setViewMode] = useState<ViewMode>("grid");
	const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const [failedImages, setFailedImages] = useState<Set<string>>(() => new Set());
	const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);

	// 非图片文件预览弹窗状态
	const [previewItem, setPreviewItem] = useState<UploadItem | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [previewData, setPreviewData] = useState<UploadTextPreviewResponse | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);

	const armCleanExpired = useArmed();
	const armCleanOlder = useArmed();
	const armCleanAll = useArmed();
	const armDeleteSelected = useArmed();

	// 单个删除两步确认 4 秒自动复位
	useEffect(() => {
		if (!armedDeleteId) return;
		const timer = window.setTimeout(() => setArmedDeleteId(null), 4000);
		return () => window.clearTimeout(timer);
	}, [armedDeleteId]);

	const load = useCallback(async () => {
		setError(null);
		try {
			const next = await fetchUploadsList();
			setData(next);
			setRetentionDraft(String(next.settings.retentionDays));
			setMaxSizeDraft(String(next.settings.maxFileSizeMb));
			setSelected((prev) => {
				if (prev.size === 0) return prev;
				const existing = new Set(next.items.map((item) => item.id));
				const kept = new Set<string>();
				for (const id of prev) {
					if (existing.has(id)) kept.add(id);
				}
				return kept;
			});
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await action();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const applySettings = (patch: Partial<UploadSettings>) =>
		run(async () => {
			const result = await saveUploadSettings(patch);
			setRetentionDraft(String(result.settings.retentionDays));
			setMaxSizeDraft(String(result.settings.maxFileSizeMb));
			showToast({
				text:
					result.settings.retentionDays === 0
						? t("已保存：上传附件将永久保留", "Saved: uploaded files kept forever")
						: t(
								`已保存：保留 ${result.settings.retentionDays} 天，单文件上限 ${result.settings.maxFileSizeMb} MB`,
								`Saved: keep ${result.settings.retentionDays} days, max ${result.settings.maxFileSizeMb} MB`,
							),
			});
			await load();
		});

	const commitCustomSettings = () => {
		const retentionDays = Number(retentionDraft);
		const maxFileSizeMb = Number(maxSizeDraft);
		if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
			setError(t("保留时长必须是 0（永久）或 1–3650 之间的整数天", "Retention days must be 0 (forever) or 1–3650"));
			return;
		}
		if (!Number.isInteger(maxFileSizeMb) || maxFileSizeMb < 1 || maxFileSizeMb > 100) {
			setError(t("单文件上限必须是 1–100 MB 之间的整数", "Max file size must be an integer between 1 and 100 MB"));
			return;
		}
		void applySettings({ retentionDays, maxFileSizeMb });
	};

	const runCleanup = (mode: "expired" | "older_than" | "all", days?: number) =>
		run(async () => {
			const res = await cleanupUploads({ mode, days });
			if (res.removed === 0) {
				showToast({ text: t("没有符合条件的可清理文件", "No matching files to clean up") });
			} else {
				showToast({
					text: t(
						`已清理 ${res.removed} 个附件，释放 ${formatBytes(res.freedBytes)}`,
						`Removed ${res.removed} file(s), freed ${formatBytes(res.freedBytes)}`,
					),
				});
			}
			setSelected(new Set());
			await load();
		});

	const runDeleteIds = (ids: readonly string[]) =>
		run(async () => {
			const res = await deleteUploads(ids);
			if (res.removed > 0) {
				showToast({
					text: t(
						`已删除 ${res.removed} 个附件，释放 ${formatBytes(res.freedBytes)}`,
						`Deleted ${res.removed} file(s), freed ${formatBytes(res.freedBytes)}`,
					),
				});
			}
			setArmedDeleteId(null);
			setSelected((prev) => {
				const next = new Set(prev);
				for (const id of ids) next.delete(id);
				return next;
			});
			if (previewItem && ids.includes(previewItem.id)) {
				setPreviewItem(null);
			}
			await load();
		});

	const handleSingleDelete = (id: string) => {
		if (armedDeleteId === id) {
			void runDeleteIds([id]);
		} else {
			setArmedDeleteId(id);
		}
	};

	const handleCopyPath = async (path: string) => {
		const ok = await copyText(path);
		showToast({
			text: ok ? t("已复制路径", "Path copied") : t("复制失败，请手动复制", "Copy failed"),
		});
	};

	const openPreview = async (item: UploadItem) => {
		if (item.renderableImage && !failedImages.has(item.id)) {
			openImageViewer(uploadRawUrl(item.id), item.name);
			return;
		}
		setPreviewItem(item);
		setPreviewData(null);
		setPreviewError(null);
		const isEmbeddedMedia =
			item.mime === "application/pdf" || item.mime.startsWith("audio/") || item.mime.startsWith("video/");
		if (isEmbeddedMedia) {
			setPreviewLoading(false);
			return;
		}
		setPreviewLoading(true);
		try {
			const res = await fetchUploadTextPreview(item.id);
			setPreviewData(res);
		} catch (e) {
			setPreviewError(e instanceof Error ? e.message : String(e));
		} finally {
			setPreviewLoading(false);
		}
	};

	// 文件预览弹窗按 Esc 关闭
	useEffect(() => {
		if (!previewItem) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setPreviewItem(null);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [previewItem]);

	const filteredItems = useMemo(() => {
		const items = data?.items ?? [];
		const kw = query.trim().toLowerCase();
		const list = items.filter((item) => {
			if (filter === "image" && item.kind !== "image") return false;
			if (filter === "file" && item.kind !== "file") return false;
			if (filter === "expired" && !item.expired) return false;
			if (kw && !item.name.toLowerCase().includes(kw) && !item.id.toLowerCase().includes(kw)) return false;
			return true;
		});
		if (sort === "oldest") return [...list].sort((a, b) => a.mtimeMs - b.mtimeMs);
		if (sort === "largest") return [...list].sort((a, b) => b.bytes - a.bytes);
		return list;
	}, [data?.items, filter, query, sort]);

	const visibleItems = useMemo(() => filteredItems.slice(0, visibleLimit), [filteredItems, visibleLimit]);

	const toggleSelect = (id: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const allFilteredSelected =
		filteredItems.length > 0 && filteredItems.every((item) => selected.has(item.id));

	const toggleSelectAllFiltered = () => {
		if (allFilteredSelected) {
			setSelected((prev) => {
				const next = new Set(prev);
				for (const item of filteredItems) next.delete(item.id);
				return next;
			});
		} else {
			setSelected((prev) => {
				const next = new Set(prev);
				for (const item of filteredItems) next.add(item.id);
				return next;
			});
		}
	};

	const selectedBytes = useMemo(() => {
		if (!data || selected.size === 0) return 0;
		let sum = 0;
		for (const item of data.items) {
			if (selected.has(item.id)) sum += item.bytes;
		}
		return sum;
	}, [data, selected]);

	const stats = data?.stats;
	const settings = data?.settings;
	const olderDaysNum = Number(olderDaysDraft);
	const olderDaysValid = Number.isInteger(olderDaysNum) && olderDaysNum >= 1 && olderDaysNum <= 3650;

	return (
		<div className="settings-stack uploads-panel">
			{error ? (
				<div className="uploads-error" role="alert">
					{error}
				</div>
			) : null}

			{/* 1. 存储概览与目录 */}
			<section className="settings-panel" aria-label={t("存储概览", "Storage overview")}>
				<div className="settings-head">
					<span>{t("存储目录与占用", "Storage directory & usage")}</span>
					<span className="settings-sub">{t("对话粘贴的图片与拖入的文件", "Pasted images and uploaded files")}</span>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={() => void run(load)} disabled={busy}>
						{t("刷新", "Refresh")}
					</button>
				</div>
				<div className="uploads-dir-bar">
					<code className="uploads-dir-code">{data?.dir ?? "~/.pop-agent/uploads"}</code>
					{data?.dir ? (
						<button type="button" className="btn btn-tiny" onClick={() => void handleCopyPath(data.dir)}>
							{t("复制路径", "Copy path")}
						</button>
					) : null}
				</div>
				<div className="uploads-stats">
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("总文件数", "Total files")}</span>
						<span className="uploads-stat-value">{stats ? stats.totalCount : "—"}</span>
						<span className="uploads-stat-sub">
							{stats
								? t(`${stats.imageCount} 张图片 · ${stats.fileCount} 个文件`, `${stats.imageCount} img · ${stats.fileCount} file`)
								: ""}
						</span>
					</div>
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("占用空间", "Disk usage")}</span>
						<span className="uploads-stat-value">{stats ? formatBytes(stats.totalBytes) : "—"}</span>
						<span className="uploads-stat-sub">{t("默认 ~/.pop-agent/uploads", "Default uploads folder")}</span>
					</div>
					<div className="uploads-stat">
						<span className="uploads-stat-label">{t("自动保留时长", "Retention")}</span>
						<span className="uploads-stat-value">
							{settings
								? settings.retentionDays === 0
									? t("永久", "Forever")
									: t(`${settings.retentionDays} 天`, `${settings.retentionDays}d`)
								: "—"}
						</span>
						<span className="uploads-stat-sub">
							{settings
								? t(`单文件上限 ${settings.maxFileSizeMb} MB`, `Max ${settings.maxFileSizeMb} MB / file`)
								: ""}
						</span>
					</div>
					<div className={`uploads-stat${stats && stats.expiredCount > 0 ? " uploads-stat-warn" : ""}`}>
						<span className="uploads-stat-label">{t("已过期可清理", "Expired")}</span>
						<span className="uploads-stat-value">{stats ? stats.expiredCount : "—"}</span>
						<span className="uploads-stat-sub">
							{stats ? formatBytes(stats.expiredBytes) : ""}
						</span>
					</div>
				</div>
			</section>

			{/* 2. 保留时长与上传限制 */}
			<section className="settings-panel" aria-label={t("保留时长与限制", "Retention & limits")}>
				<div className="settings-head">
					<span>{t("保留时长与上传限制", "Retention & upload limits")}</span>
					<span className="settings-sub">{t("超过保留期的附件会自动清理", "Files older than this are auto-cleaned")}</span>
				</div>
				<div className="uploads-presets">
					{RETENTION_PRESETS.map((preset) => {
						const active = settings?.retentionDays === preset.days;
						return (
							<label
								key={preset.days}
								className={`settings-lang${active ? " settings-lang-on" : ""}`}
								title={t(preset.hint, preset.hintEn)}
							>
								<input
									type="radio"
									name="uploads-retention-preset"
									checked={active}
									disabled={busy}
									onChange={() => void applySettings({ retentionDays: preset.days })}
								/>
								<span className="settings-lang-name">{t(preset.label, preset.labelEn)}</span>
								<span className="settings-lang-hint">{t(preset.hint, preset.hintEn)}</span>
							</label>
						);
					})}
				</div>
				<div className="uploads-custom-row">
					<label className="settings-field">
						<span>{t("自定义保留", "Custom retention")}</span>
						<input
							type="number"
							inputMode="numeric"
							className="settings-number uploads-num-input"
							min={0}
							max={3650}
							step={1}
							value={retentionDraft}
							disabled={busy}
							onChange={(e) => setRetentionDraft(e.target.value)}
							onKeyDown={(e) => e.key === "Enter" && commitCustomSettings()}
						/>
						<span>{t("天（0 = 永久）", "days (0 = forever)")}</span>
					</label>
					<label className="settings-field">
						<span>{t("单文件上限", "Max file size")}</span>
						<input
							type="number"
							inputMode="numeric"
							className="settings-number uploads-num-input"
							min={1}
							max={100}
							step={1}
							value={maxSizeDraft}
							disabled={busy}
							onChange={(e) => setMaxSizeDraft(e.target.value)}
							onKeyDown={(e) => e.key === "Enter" && commitCustomSettings()}
						/>
						<span>MB</span>
					</label>
					<button type="button" className="btn btn-tiny btn-primary" disabled={busy} onClick={commitCustomSettings}>
						{t("保存设置", "Save settings")}
					</button>
				</div>
				<div className="settings-hint">
					{t(
						"服务启动和每次新上传时会按上面的保留时长自动清理过期文件；设为 0（永久）则不会自动删除。注意：删除附件后，旧会话里引用的对应图片将无法再显示。",
						"Expired files are automatically cleaned on startup and on new uploads. Set to 0 (forever) to disable auto-cleanup. Note: deleting files breaks image previews in older messages that reference them.",
					)}
				</div>
			</section>

			{/* 3. 快速清理 */}
			<section className="settings-panel" aria-label={t("清理操作", "Cleanup")}>
				<div className="settings-head">
					<span>{t("清理附件", "Clean up uploads")}</span>
					<span className="settings-sub">{t("按保留期、指定天数或一键清空", "Clean expired, older than N days, or all")}</span>
				</div>
				<div className="uploads-cleanup-bar">
					<button
						type="button"
						className={`btn btn-tiny${armCleanExpired.armed ? " btn-danger" : ""}`}
						disabled={busy || !stats || stats.expiredCount === 0}
						onClick={() => armCleanExpired.run(() => void runCleanup("expired"))}
					>
						{armCleanExpired.armed
							? t(`再点一次清理 ${stats?.expiredCount ?? 0} 个过期文件`, `Click again to remove ${stats?.expiredCount ?? 0} expired`)
							: t(
									`清理已过期 (${stats?.expiredCount ?? 0})`,
									`Clean expired (${stats?.expiredCount ?? 0})`,
								)}
					</button>

					<span className="uploads-cleanup-inline">
						<span>{t("清理超过", "Older than")}</span>
						<input
							type="number"
							inputMode="numeric"
							className="uploads-cleanup-days"
							min={1}
							max={3650}
							value={olderDaysDraft}
							disabled={busy}
							onChange={(e) => setOlderDaysDraft(e.target.value)}
						/>
						<span>{t("天前的附件", "days")}</span>
						<button
							type="button"
							className={`btn btn-tiny${armCleanOlder.armed ? " btn-danger" : ""}`}
							disabled={busy || !olderDaysValid || !stats || stats.totalCount === 0}
							onClick={() => armCleanOlder.run(() => void runCleanup("older_than", olderDaysNum))}
						>
							{armCleanOlder.armed ? t("再点一次确认", "Click again") : t("执行清理", "Clean")}
						</button>
					</span>

					<span className="topbar-spacer" />

					<button
						type="button"
						className="btn btn-tiny btn-danger"
						disabled={busy || !stats || stats.totalCount === 0}
						onClick={() => armCleanAll.run(() => void runCleanup("all"))}
					>
						{armCleanAll.armed
							? t(`再点一次清空全部 (${stats?.totalCount ?? 0})`, `Click again to delete all (${stats?.totalCount ?? 0})`)
							: t("清空全部附件", "Clear all")}
					</button>
				</div>
			</section>

			{/* 4. 历史上传预览与浏览 */}
			<section className="settings-panel" aria-label={t("已上传附件", "Uploaded files")}>
				<div className="settings-head">
					<span>{t("历史上传预览", "Uploaded history")}</span>
					<span className="settings-sub">
						{t(
							`共 ${filteredItems.length} 项 · 点图片查看大图，点文件查看内容`,
							`${filteredItems.length} item(s) · click images or files to preview`,
						)}
					</span>
				</div>

				<div className="uploads-toolbar">
					<div className="uploads-tabs" role="tablist" aria-label={t("类型筛选", "Filter by type")}>
						{(
							[
								["all", t(`全部 (${stats?.totalCount ?? 0})`, `All (${stats?.totalCount ?? 0})`)],
								["image", t(`图片 (${stats?.imageCount ?? 0})`, `Images (${stats?.imageCount ?? 0})`)],
								["file", t(`文件 (${stats?.fileCount ?? 0})`, `Files (${stats?.fileCount ?? 0})`)],
								["expired", t(`已过期 (${stats?.expiredCount ?? 0})`, `Expired (${stats?.expiredCount ?? 0})`)],
							] as const
						).map(([key, label]) => (
							<button
								key={key}
								type="button"
								role="tab"
								aria-selected={filter === key}
								className={`uploads-tab${filter === key ? " is-active" : ""}`}
								onClick={() => {
									setFilter(key);
									setVisibleLimit(PAGE_SIZE);
								}}
							>
								{label}
							</button>
						))}
					</div>

					<input
						type="search"
						className="uploads-search"
						value={query}
						placeholder={t("按文件名或 ID 搜索…", "Search by file name or ID…")}
						onChange={(e) => {
							setQuery(e.target.value);
							setVisibleLimit(PAGE_SIZE);
						}}
					/>

					<select
						className="uploads-select"
						value={sort}
						aria-label={t("排序方式", "Sort order")}
						onChange={(e) => setSort(e.target.value as SortMode)}
					>
						<option value="newest">{t("最新上传优先", "Newest first")}</option>
						<option value="oldest">{t("最早上传优先", "Oldest first")}</option>
						<option value="largest">{t("体积从大到小", "Largest first")}</option>
					</select>

					<div className="uploads-tabs" role="group" aria-label={t("视图切换", "View mode")}>
						<button
							type="button"
							className={`uploads-tab${viewMode === "grid" ? " is-active" : ""}`}
							onClick={() => setViewMode("grid")}
						>
							{t("网格", "Grid")}
						</button>
						<button
							type="button"
							className={`uploads-tab${viewMode === "list" ? " is-active" : ""}`}
							onClick={() => setViewMode("list")}
						>
							{t("列表", "List")}
						</button>
					</div>
				</div>

				{filteredItems.length > 0 ? (
					<div className="uploads-batch-bar">
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={allFilteredSelected}
								onChange={toggleSelectAllFiltered}
							/>
							<span>
								{allFilteredSelected
									? t("取消全选当前筛选", "Deselect filtered")
									: t(`全选当前 (${filteredItems.length})`, `Select all (${filteredItems.length})`)}
							</span>
						</label>
						{selected.size > 0 ? (
							<>
								<span>
									{t(
										`已选 ${selected.size} 项（${formatBytes(selectedBytes)}）`,
										`${selected.size} selected (${formatBytes(selectedBytes)})`,
									)}
								</span>
								<button type="button" className="btn btn-tiny" onClick={() => setSelected(new Set())}>
									{t("取消选择", "Clear selection")}
								</button>
								<button
									type="button"
									className="btn btn-tiny btn-danger"
									disabled={busy}
									onClick={() => armDeleteSelected.run(() => void runDeleteIds([...selected]))}
								>
									{armDeleteSelected.armed
										? t(`再点一次删除所选 (${selected.size})`, `Click again to delete (${selected.size})`)
										: t(`删除所选 (${selected.size})`, `Delete selected (${selected.size})`)}
								</button>
							</>
						) : null}
					</div>
				) : null}

				{loading ? (
					<div className="uploads-empty">{t("正在读取上传附件…", "Loading uploaded files…")}</div>
				) : filteredItems.length === 0 ? (
					<div className="uploads-empty">
						{data && data.items.length > 0
							? t("当前筛选条件下没有匹配的附件。", "No files match the current filter.")
							: t("~/.pop-agent/uploads 目录下还没有上传过任何图片或文件。", "No uploaded images or files yet.")}
					</div>
				) : viewMode === "grid" ? (
					<div className="uploads-grid">
						{visibleItems.map((item) => {
							const isSelected = selected.has(item.id);
							const canShowImg = item.renderableImage && !failedImages.has(item.id);
							const deleteArmed = armedDeleteId === item.id;
							return (
								<div key={item.id} className={`uploads-card${isSelected ? " is-selected" : ""}`}>
									<input
										type="checkbox"
										className="uploads-card-check"
										checked={isSelected}
										aria-label={t(`选择 ${item.name}`, `Select ${item.name}`)}
										onChange={() => toggleSelect(item.id)}
									/>
									{item.expired ? (
										<span className="uploads-card-expired">{t("已过期", "Expired")}</span>
									) : null}
									<button
										type="button"
										className="uploads-thumb-btn"
										title={canShowImg ? t("点击查看大图", "Click to view image") : t("点击预览文件", "Click to preview file")}
										onClick={() => void openPreview(item)}
									>
										{canShowImg ? (
											<img
												className="uploads-thumb-img"
												src={uploadRawUrl(item.id)}
												alt={item.name}
												loading="lazy"
												onError={() =>
													setFailedImages((prev) => {
														const next = new Set(prev);
														next.add(item.id);
														return next;
													})
												}
											/>
										) : (
											<div className="uploads-file-tile">
												<span className="uploads-file-badge">{fileBadgeOf(item.name, item.mime)}</span>
												<span className="uploads-file-sub">{formatBytes(item.bytes)}</span>
											</div>
										)}
									</button>
									<div className="uploads-card-meta">
										<div className="uploads-card-name" title={item.name}>
											{item.name}
										</div>
										<div className="uploads-card-info">
											<span>{formatBytes(item.bytes)}</span>
											<span>{formatUploadTime(item.mtimeMs)}</span>
										</div>
									</div>
									<div className="uploads-card-actions">
										<button type="button" className="btn btn-tiny" onClick={() => void openPreview(item)}>
											{t("预览", "Preview")}
										</button>
										<a className="btn btn-tiny" href={uploadRawUrl(item.id, true)} download={item.name}>
											{t("下载", "Download")}
										</a>
										<button
											type="button"
											className="btn btn-tiny"
											title={item.path}
											onClick={() => void handleCopyPath(item.path)}
										>
											{t("路径", "Path")}
										</button>
										<button
											type="button"
											className={`btn btn-tiny${deleteArmed ? " btn-danger" : ""}`}
											disabled={busy}
											onClick={() => handleSingleDelete(item.id)}
										>
											{deleteArmed ? t("确认", "Sure?") : t("删除", "Del")}
										</button>
									</div>
								</div>
							);
						})}
					</div>
				) : (
					<div className="uploads-list">
						{visibleItems.map((item) => {
							const isSelected = selected.has(item.id);
							const canShowImg = item.renderableImage && !failedImages.has(item.id);
							const deleteArmed = armedDeleteId === item.id;
							return (
								<div key={item.id} className={`uploads-list-row${isSelected ? " is-selected" : ""}`}>
									<input
										type="checkbox"
										checked={isSelected}
										aria-label={t(`选择 ${item.name}`, `Select ${item.name}`)}
										onChange={() => toggleSelect(item.id)}
									/>
									<button
										type="button"
										className="uploads-list-thumb"
										onClick={() => void openPreview(item)}
										title={t("预览", "Preview")}
									>
										{canShowImg ? (
											<img
												src={uploadRawUrl(item.id)}
												alt={item.name}
												loading="lazy"
												onError={() =>
													setFailedImages((prev) => {
														const next = new Set(prev);
														next.add(item.id);
														return next;
													})
												}
											/>
										) : (
											<span className="uploads-list-badge">{fileBadgeOf(item.name, item.mime)}</span>
										)}
									</button>
									<div className="uploads-list-main">
										<div className="uploads-list-title">
											<span className="uploads-list-name" title={item.name}>
												{item.name}
											</span>
											{item.expired ? (
												<span className="uploads-card-expired" style={{ position: "static" }}>
													{t("已过期", "Expired")}
												</span>
											) : null}
										</div>
										<div className="uploads-list-sub">
											<span>{formatBytes(item.bytes)}</span>
											<span>{formatUploadTime(item.mtimeMs)}</span>
											<span>{item.mime.split(";")[0]}</span>
										</div>
									</div>
									<div className="uploads-list-actions">
										<button type="button" className="btn btn-tiny" onClick={() => void openPreview(item)}>
											{t("预览", "Preview")}
										</button>
										<a className="btn btn-tiny" href={uploadRawUrl(item.id, true)} download={item.name}>
											{t("下载", "Download")}
										</a>
										<button type="button" className="btn btn-tiny" onClick={() => void handleCopyPath(item.path)}>
											{t("复制路径", "Copy path")}
										</button>
										<button
											type="button"
											className={`btn btn-tiny${deleteArmed ? " btn-danger" : ""}`}
											disabled={busy}
											onClick={() => handleSingleDelete(item.id)}
										>
											{deleteArmed ? t("确认删除", "Confirm") : t("删除", "Delete")}
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}

				{filteredItems.length > visibleLimit ? (
					<div className="uploads-more">
						<button
							type="button"
							className="btn btn-tiny"
							onClick={() => setVisibleLimit((limit) => limit + PAGE_SIZE)}
						>
							{t(
								`加载更多（还有 ${filteredItems.length - visibleLimit} 项）`,
								`Load more (${filteredItems.length - visibleLimit} remaining)`,
							)}
						</button>
					</div>
				) : null}
			</section>

			{/* 非图片文件预览弹窗 */}
			{previewItem
				? createPortal(
						<div
							className="modal-backdrop uploads-preview-backdrop"
							role="dialog"
							aria-modal="true"
							aria-label={previewItem.name}
							onClick={(e) => {
								if (e.target === e.currentTarget) setPreviewItem(null);
							}}
						>
							<div className="modal uploads-preview-modal">
								<div className="uploads-preview-head">
									<span className="uploads-preview-title" title={previewItem.name}>
										{previewItem.name}
									</span>
									<span className="uploads-preview-meta">
										{formatBytes(previewItem.bytes)} · {formatUploadTime(previewItem.mtimeMs)}
									</span>
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => setPreviewItem(null)}
										aria-label={t("关闭", "Close")}
									>
										✕
									</button>
								</div>
								<div className="uploads-preview-body">
									{previewItem.mime === "application/pdf" ? (
										<iframe
											className="uploads-preview-pdf"
											title={previewItem.name}
											src={uploadRawUrl(previewItem.id)}
										/>
									) : previewItem.mime.startsWith("audio/") ? (
										<div className="uploads-preview-notice">
											<audio controls src={uploadRawUrl(previewItem.id)} />
										</div>
									) : previewItem.mime.startsWith("video/") ? (
										<div className="uploads-preview-notice">
											<video controls style={{ maxWidth: "100%", maxHeight: "56vh" }} src={uploadRawUrl(previewItem.id)} />
										</div>
									) : previewLoading ? (
										<div className="uploads-preview-notice">{t("正在读取文件内容…", "Loading preview…")}</div>
									) : previewError ? (
										<div className="uploads-error" role="alert">
											{previewError}
										</div>
									) : previewData?.ok ? (
										<>
											{previewData.truncated ? (
												<div className="settings-hint" style={{ marginBottom: 8 }}>
													{t(
														"文件较大，此处仅展示前 128 KB 文本内容，完整内容请点下方「下载」。",
														"Large file: showing the first 128 KB only. Click Download for the full file.",
													)}
												</div>
											) : null}
											<pre className="uploads-preview-pre">{previewData.text}</pre>
										</>
									) : (
										<div className="uploads-preview-notice">
											<div>
												{t(
													`该格式（${previewItem.mime.split(";")[0]}）暂不支持在线预览，可以直接下载或复制本机路径使用。`,
													`Inline preview is unavailable for ${previewItem.mime.split(";")[0]}. Download it or copy its path instead.`,
												)}
											</div>
											<a className="btn btn-tiny btn-primary" href={uploadRawUrl(previewItem.id, true)} download={previewItem.name}>
												{t("下载文件", "Download file")}
											</a>
										</div>
									)}
								</div>
								<div className="uploads-preview-foot">
									<code className="uploads-dir-code" style={{ fontSize: 11.5 }}>
										{previewItem.path}
									</code>
									<div style={{ display: "flex", gap: 6 }}>
										<button type="button" className="btn btn-tiny" onClick={() => void handleCopyPath(previewItem.path)}>
											{t("复制路径", "Copy path")}
										</button>
										<a className="btn btn-tiny btn-primary" href={uploadRawUrl(previewItem.id, true)} download={previewItem.name}>
											{t("下载", "Download")}
										</a>
									</div>
								</div>
							</div>
						</div>,
						document.body,
					)
				: null}
		</div>
	);
}
