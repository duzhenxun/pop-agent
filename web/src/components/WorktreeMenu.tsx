/**
 * Git Worktree 管理入口（芯片 + 弹出浮层）。
 *
 * 挂载在 `ProjectBranchChips` 与 `NewSessionScope` 的分支芯片右侧：
 * - 非 Git 仓库不渲染（零视觉干扰）；
 * - 当前处于 linked worktree 时高亮展示 `WT` 徽标；多 worktree 时展示数量；仅主仓时显示轻量 `Worktree` 入口；
 * - 浮层支持查看所有 worktree、快速新建并切换、锁定/解锁、无损/强制删除（含脏工作区二次确认与删分支选项）、
 *   以及针对 Bot 隔离 worktree 的「先 dryRun 预览 → 再确认清理」流程。
 */
import { type FormEvent, useCallback, useState } from "react";
import { basename, normalizeCwd } from "../path-utils.ts";
import { setDraft, startNewSession, useAppSelector } from "../store.ts";
import { useT } from "../use-language.ts";
import {
	type CleanupCandidate,
	type WorktreeInfo,
	type WorktreeMergePreviewSuccess,
	useWorktrees,
} from "../use-worktrees.ts";
import { ProjectMenuPopover } from "./ProjectMenuPopover.tsx";

interface DirtyConfirmState {
	path: string;
	branch: string;
	detached: boolean;
	dirtyCount: number;
	dirtySample: string[];
	deleteBranch: boolean;
}

interface MergeConfirmState {
	item: WorktreeInfo;
	preview: WorktreeMergePreviewSuccess;
	deleteBranch: boolean;
}

interface CleanupPreviewState {
	candidates: CleanupCandidate[];
	eligibleCount: number;
	keptCount: number;
}

function MergeIcon({ className }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="4" cy="3.5" r="1.5" />
			<circle cx="4" cy="12.5" r="1.5" />
			<circle cx="12" cy="12.5" r="1.5" />
			<path d="M4 5v6" />
			<path d="M4 5.5c0 3 2.5 4.5 6.5 5.5" />
		</svg>
	);
}

function WorktreeIcon({ className }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="2.2" y="2.2" width="4.4" height="4.4" rx="1" />
			<rect x="9.4" y="2.2" width="4.4" height="4.4" rx="1" />
			<rect x="9.4" y="9.4" width="4.4" height="4.4" rx="1" />
			<path d="M4.4 6.6v3.4c0 1 .7 1.6 1.7 1.6h3.3" />
			<path d="M6.6 4.4h2.8" />
		</svg>
	);
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
	if (!a || !b) return false;
	return a === b || normalizeCwd(a) === normalizeCwd(b);
}

export function WorktreeMenu({
	root,
	onSelectWorktree,
	align = "center",
}: {
	root: string | null | undefined;
	onSelectWorktree: (worktreePath: string) => void;
	align?: "end" | "center";
}) {
	const t = useT();
	const wt = useWorktrees(root);
	const defaultDeleteBranch = useAppSelector(
		(state) => state.snapshot?.settings.worktreePrefs?.deleteMergedBranch ?? true,
	);
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const [open, setOpen] = useState(false);

	// 新建表单
	const [createOpen, setCreateOpen] = useState(false);
	const [newBranch, setNewBranch] = useState("");
	const [newBaseRef, setNewBaseRef] = useState("");
	const [creating, setCreating] = useState(false);

	// 行级操作与确认态
	const [busyPath, setBusyPath] = useState<string | null>(null);
	const [dirtyConfirm, setDirtyConfirm] = useState<DirtyConfirmState | null>(null);
	const [mergeConfirm, setMergeConfirm] = useState<MergeConfirmState | null>(null);
	const [cleanupPreview, setCleanupPreview] = useState<CleanupPreviewState | null>(null);
	const [cleaning, setCleaning] = useState(false);
	const [inlineError, setInlineError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const resetTransient = useCallback(() => {
		setInlineError(null);
		setNotice(null);
		setDirtyConfirm(null);
		setMergeConfirm(null);
		setCleanupPreview(null);
	}, []);

	const closeMenu = useCallback(() => {
		setOpen(false);
		setCreateOpen(false);
		resetTransient();
	}, [resetTransient]);

	// 非 git 仓库不渲染，保持非仓库目录界面零噪音
	if (!root || !wt.isGitRepo) return null;

	const repoLabel = basename(wt.repoRoot || root) || wt.repoRoot || root;
	const hasAutoWorktrees = wt.worktrees.some(
		(item) => item.ownerType === "bot" || item.ownerType === "session",
	);
	const currentBranchLabel =
		wt.currentWorktree?.detached || !wt.currentWorktree?.branch
			? t("detached", "detached")
			: wt.currentWorktree.branch;

	const chipTitle = wt.isLinkedWorktree
		? t(
				`当前处于 Worktree：${currentBranchLabel}（共 ${wt.worktrees.length} 个，点击管理或新建）`,
				`Linked worktree: ${currentBranchLabel} (${wt.worktrees.length} total, click to manage or create)`,
			)
		: wt.worktrees.length > 1
			? t(
					`Git Worktrees（共 ${wt.worktrees.length} 个，点击切换或新建）`,
					`Git Worktrees (${wt.worktrees.length} total, click to switch or create)`,
				)
			: t("管理或新建 Git Worktree", "Manage or create a Git worktree");

	const handleCreate = async (event: FormEvent) => {
		event.preventDefault();
		if (creating) return;
		setCreating(true);
		setInlineError(null);
		setNotice(null);
		const branchName = newBranch.trim();
		const baseRef = newBaseRef.trim();
		const result = await wt.createWorktree({
			...(branchName ? { branch: branchName, name: branchName } : {}),
			...(baseRef ? { baseRef } : {}),
			ownerType: "user",
		});
		setCreating(false);
		if (!result.ok) {
			setInlineError(result.error);
			return;
		}
		setNewBranch("");
		setNewBaseRef("");
		setCreateOpen(false);
		closeMenu();
		onSelectWorktree(result.worktree.path);
	};

	const handleToggleLock = async (item: WorktreeInfo) => {
		if (busyPath) return;
		setBusyPath(item.path);
		setInlineError(null);
		setNotice(null);
		const result = await wt.toggleLock(item.path, !item.locked);
		setBusyPath(null);
		if (!result.ok) {
			setInlineError(result.error);
		}
	};

	const handleDelete = async (item: WorktreeInfo) => {
		if (busyPath) return;
		setBusyPath(item.path);
		setInlineError(null);
		setNotice(null);
		setDirtyConfirm(null);
		const result = await wt.removeWorktree({ worktreePath: item.path });
		setBusyPath(null);
		if (result.ok) {
			if (samePath(item.path, wt.currentPath)) {
				const mainWt = wt.worktrees.find((entry) => entry.isMain);
				if (mainWt) {
					closeMenu();
					onSelectWorktree(mainWt.path);
				}
			}
			return;
		}
		if (result.code === "worktree_dirty") {
			setDirtyConfirm({
				path: item.path,
				branch: item.branch,
				detached: item.detached,
				dirtyCount: result.dirtyCount ?? item.dirtyCount,
				dirtySample: result.dirtySample ?? [],
				deleteBranch: false,
			});
			return;
		}
		if (result.code === "worktree_locked") {
			setInlineError(t("已锁定，请先解锁后再删除", "Worktree is locked — unlock it first"));
			return;
		}
		setInlineError(result.error);
	};

	const handleForceDelete = async () => {
		if (!dirtyConfirm || busyPath) return;
		const target = dirtyConfirm;
		setBusyPath(target.path);
		setInlineError(null);
		const result = await wt.removeWorktree({
			worktreePath: target.path,
			force: true,
			deleteBranch: target.deleteBranch,
		});
		setBusyPath(null);
		if (!result.ok) {
			if (result.code === "worktree_locked") {
				setDirtyConfirm(null);
				setInlineError(t("已锁定，请先解锁后再删除", "Worktree is locked — unlock it first"));
				return;
			}
			setInlineError(result.error);
			return;
		}
		setDirtyConfirm(null);
		if (samePath(target.path, wt.currentPath)) {
			const mainWt = wt.worktrees.find((entry) => entry.isMain);
			if (mainWt) {
				closeMenu();
				onSelectWorktree(mainWt.path);
			}
		}
	};

	const handleMergePreview = async (item: WorktreeInfo) => {
		if (busyPath) return;
		setBusyPath(item.path);
		setInlineError(null);
		setNotice(null);
		setDirtyConfirm(null);
		setCleanupPreview(null);
		const result = await wt.previewMerge(item.path);
		setBusyPath(null);
		if (!result.ok) {
			setInlineError(result.error);
			return;
		}
		setMergeConfirm({
			item,
			preview: result,
			deleteBranch: defaultDeleteBranch,
		});
	};

	const handleMergeExecute = async () => {
		if (!mergeConfirm || busyPath) return;
		const { item, preview, deleteBranch } = mergeConfirm;
		setBusyPath(item.path);
		setInlineError(null);
		const result = await wt.mergeWorktree({
			worktreePath: item.path,
			targetBranch: preview.targetBranch,
			...(preview.dirtyCount > 0 ? { autoCommit: true } : {}),
			cleanup: true,
			deleteBranch,
		});
		setBusyPath(null);
		if (!result.ok) {
			if (result.code === "merge_conflict" && result.conflictFiles && result.conflictFiles.length > 0) {
				setMergeConfirm({
					item,
					deleteBranch,
					preview: {
						...preview,
						canAutoMerge: false,
						hasConflicts: true,
						conflictFiles: result.conflictFiles,
						reason: "conflict",
						reasonMessage: result.error,
					},
				});
				return;
			}
			setInlineError(result.error);
			return;
		}
		setMergeConfirm(null);
		const shortCommit = result.mergeCommit ? result.mergeCommit.slice(0, 7) : "";
		if (samePath(item.path, wt.currentPath) && result.removed) {
			const mainWt = wt.worktrees.find((entry) => entry.isMain);
			if (mainWt) {
				closeMenu();
				onSelectWorktree(mainWt.path);
				return;
			}
		}
		setNotice(
			t(
				`已合入 ${result.targetBranch}${shortCommit ? ` (${shortCommit})` : ""}${result.removed ? " 并清理" : ""}`,
				`Merged into ${result.targetBranch}${shortCommit ? ` (${shortCommit})` : ""}${result.removed ? " & cleaned" : ""}`,
			),
		);
	};

	const handleHandoffConflict = (preview: WorktreeMergePreviewSuccess, item: WorktreeInfo) => {
		const sourceBranch = preview.sourceBranch ?? (item.detached || !item.branch ? "HEAD" : item.branch);
		const fileList = preview.conflictFiles.map((file) => `- ${file}`).join("\n");
		const prompt = t(
			`请帮我把分支 ${sourceBranch} 合并到当前分支 ${preview.targetBranch}，解决以下冲突文件并跑一遍相关测试：\n${fileList}`,
			`Please merge branch ${sourceBranch} into ${preview.targetBranch}, resolve the following conflict files, and run the relevant tests:\n${fileList}`,
		);
		closeMenu();
		startNewSession(preview.repoRoot);
		setDraft(prompt);
	};

	const handleCleanupPreview = async () => {
		if (cleaning) return;
		setCleaning(true);
		setInlineError(null);
		setNotice(null);
		setMergeConfirm(null);
		const result = await wt.cleanupBotWorktrees(true, "all");
		setCleaning(false);
		if (!result.ok) {
			setInlineError(result.error);
			return;
		}
		const eligibleCount = result.candidates.filter((c) => c.eligible).length;
		const keptCount = result.candidates.length - eligibleCount;
		setCleanupPreview({
			candidates: result.candidates,
			eligibleCount,
			keptCount,
		});
	};

	const handleCleanupExecute = async () => {
		if (cleaning) return;
		setCleaning(true);
		setInlineError(null);
		const result = await wt.cleanupBotWorktrees(false, "all");
		setCleaning(false);
		if (!result.ok) {
			setInlineError(result.error);
			return;
		}
		setCleanupPreview(null);
		setNotice(
			t(
				`已清理 ${result.removed.length} 个空闲自动 Worktree`,
				`Cleaned ${result.removed.length} idle auto worktree(s)`,
			),
		);
	};

	return (
		<>
			<button
				type="button"
				ref={setAnchor}
				className={`new-scope-chip wt-chip${wt.isLinkedWorktree ? " wt-chip-linked" : ""}`}
				title={chipTitle}
				aria-haspopup="menu"
				aria-expanded={open}
				onClick={() => {
					if (!open) {
						resetTransient();
						void wt.refresh();
					}
					setOpen((prev) => !prev);
				}}
			>
				<WorktreeIcon className="new-scope-icon wt-chip-icon" />
				{wt.isLinkedWorktree ? (
					<>
						<span className="wt-chip-badge">WT</span>
						{wt.worktrees.length > 1 ? <span className="wt-chip-count">{wt.worktrees.length}</span> : null}
					</>
				) : wt.worktrees.length > 1 ? (
					<>
						<span className="new-scope-label">Worktree</span>
						<span className="wt-chip-count">{wt.worktrees.length}</span>
					</>
				) : (
					<span className="new-scope-label wt-chip-subtle">Worktree</span>
				)}
				{wt.currentWorktree?.ownerType === "bot" ? (
					<span
						className="wt-chip-bot"
						title={t(
							`Bot 隔离 Worktree${wt.currentWorktree.ownerBotId ? `（${wt.currentWorktree.ownerBotId}）` : ""}`,
							`Bot-owned worktree${wt.currentWorktree.ownerBotId ? ` (${wt.currentWorktree.ownerBotId})` : ""}`,
						)}
					>
						🤖
					</span>
				) : null}
			</button>

			{open && anchor ? (
				<ProjectMenuPopover anchor={anchor} className="proj-menu wt-menu" align={align} onClose={closeMenu}>
					<div className="wt-menu-head">
						<div className="wt-menu-title-wrap" title={wt.repoRoot ?? root}>
							<span className="wt-menu-repo">{repoLabel}</span>
							<span className="wt-menu-sub">Worktrees</span>
						</div>
						<div className="wt-menu-head-actions">
							<button
								type="button"
								className={`wt-head-btn${wt.loading ? " is-spinning" : ""}`}
								title={t("刷新 Worktree 列表", "Refresh worktree list")}
								aria-label={t("刷新 Worktree 列表", "Refresh worktree list")}
								disabled={wt.loading}
								onClick={() => {
									setInlineError(null);
									setNotice(null);
									void wt.refresh();
								}}
							>
								⟳
							</button>
							<button
								type="button"
								className={`wt-head-new-btn${createOpen ? " is-active" : ""}`}
								aria-expanded={createOpen}
								onClick={() => {
									setInlineError(null);
									setNotice(null);
									setDirtyConfirm(null);
									setMergeConfirm(null);
									setCleanupPreview(null);
									setCreateOpen((prev) => !prev);
								}}
							>
								{createOpen ? t("收起", "Close") : t("+ 新建", "+ New")}
							</button>
						</div>
					</div>

					{createOpen ? (
						<form
							className="wt-create-form"
							onSubmit={(event) => void handleCreate(event)}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									setCreateOpen(false);
									return;
								}
								event.stopPropagation();
							}}
						>
							<input
								className="wt-input"
								value={newBranch}
								autoFocus
								disabled={creating}
								onChange={(event) => setNewBranch(event.target.value)}
								placeholder={t("分支名或名称（可选，留空自动生成）", "Branch or name (optional, auto-named)")}
								aria-label={t("新 Worktree 分支名或名称", "New worktree branch or name")}
							/>
							<input
								className="wt-input"
								value={newBaseRef}
								disabled={creating}
								onChange={(event) => setNewBaseRef(event.target.value)}
								placeholder={t("基于分支/提交（可选，默认 HEAD）", "Base ref (optional, default HEAD)")}
								aria-label={t("基于分支或提交", "Base ref")}
							/>
							<div className="wt-form-actions">
								<button type="submit" className="wt-btn wt-btn-accent" disabled={creating}>
									{creating ? t("创建中…", "Creating…") : t("创建并打开", "Create & open")}
								</button>
								<button
									type="button"
									className="wt-btn"
									disabled={creating}
									onClick={() => setCreateOpen(false)}
								>
									{t("取消", "Cancel")}
								</button>
							</div>
						</form>
					) : null}

					{dirtyConfirm ? (
						<div className="wt-confirm-box" role="alert">
							<div className="wt-confirm-text">
								⚠️ {t("该 Worktree 有", "This worktree has")} <b>{dirtyConfirm.dirtyCount}</b>{" "}
								{t("处未提交改动，确认强制删除？", "uncommitted change(s). Force remove?")}
							</div>
							{dirtyConfirm.dirtySample.length > 0 ? (
								<ul className="wt-confirm-files">
									{dirtyConfirm.dirtySample.slice(0, 4).map((file) => (
										<li key={file} title={file}>
											{file}
										</li>
									))}
								</ul>
							) : null}
							{dirtyConfirm.branch && !dirtyConfirm.detached ? (
								<label className="wt-confirm-check">
									<input
										type="checkbox"
										checked={dirtyConfirm.deleteBranch}
										disabled={busyPath !== null}
										onChange={(event) =>
											setDirtyConfirm((prev) =>
												prev ? { ...prev, deleteBranch: event.target.checked } : null,
											)
										}
									/>
									<span>{t("同时删除已合并分支", "Delete merged branch")}</span>
								</label>
							) : null}
							<div className="wt-confirm-actions">
								<button
									type="button"
									className="wt-btn wt-btn-danger"
									disabled={busyPath !== null}
									onClick={() => void handleForceDelete()}
								>
									{busyPath === dirtyConfirm.path ? t("删除中…", "Removing…") : t("强制删除", "Force remove")}
								</button>
								<button
									type="button"
									className="wt-btn"
									disabled={busyPath !== null}
									onClick={() => setDirtyConfirm(null)}
								>
									{t("取消", "Cancel")}
								</button>
							</div>
						</div>
					) : null}

					{mergeConfirm ? (
						<div
							className={`wt-confirm-box wt-merge-confirm-box${mergeConfirm.preview.canAutoMerge ? " is-ready" : ""}`}
							role={mergeConfirm.preview.hasConflicts ? "alert" : "status"}
						>
							{mergeConfirm.preview.canAutoMerge ? (
								<>
									<div className="wt-confirm-text">
										{t(
											`确认将 ${mergeConfirm.preview.sourceBranch ?? basename(mergeConfirm.item.path)} 合入 `,
											`Merge ${mergeConfirm.preview.sourceBranch ?? basename(mergeConfirm.item.path)} into `,
										)}
										<b>{mergeConfirm.preview.targetBranch}</b>
										{mergeConfirm.preview.aheadCount > 0 ? ` (↑${mergeConfirm.preview.aheadCount})` : ""}
										{t(" 并清理该 Worktree？", " and remove this worktree?")}
									</div>
									{mergeConfirm.preview.dirtyCount > 0 ? (
										<div className="wt-confirm-note">
											{t(
												`含 ${mergeConfirm.preview.dirtyCount} 处未提交改动，将自动提交后合入。`,
												`Includes ${mergeConfirm.preview.dirtyCount} uncommitted change(s); will auto-commit before merging.`,
											)}
										</div>
									) : null}
									<label className="wt-confirm-check">
										<input
											type="checkbox"
											checked={mergeConfirm.deleteBranch}
											disabled={busyPath !== null}
											onChange={(event) =>
												setMergeConfirm((prev) =>
													prev ? { ...prev, deleteBranch: event.target.checked } : null,
												)
											}
										/>
										<span>{t("同时删除已合并分支", "Delete merged branch")}</span>
									</label>
									<div className="wt-confirm-actions">
										<button
											type="button"
											className="wt-btn wt-btn-accent"
											disabled={busyPath !== null}
											onClick={() => void handleMergeExecute()}
										>
											{busyPath === mergeConfirm.item.path
												? t("合入中…", "Merging…")
												: t("确认合入并清理", "Merge & clean")}
										</button>
										<button
											type="button"
											className="wt-btn"
											disabled={busyPath !== null}
											onClick={() => setMergeConfirm(null)}
										>
											{t("取消", "Cancel")}
										</button>
									</div>
								</>
							) : mergeConfirm.preview.hasConflicts ? (
								<>
									<div className="wt-confirm-text">
										⚠️ {t("合入存在", "Merge has")} <b>{mergeConfirm.preview.conflictFiles.length}</b>{" "}
										{t("个冲突文件：", "conflict file(s):")}
									</div>
									{mergeConfirm.preview.conflictFiles.length > 0 ? (
										<ul className="wt-confirm-files">
											{mergeConfirm.preview.conflictFiles.slice(0, 5).map((file) => (
												<li key={file} title={file}>
													{file}
												</li>
											))}
										</ul>
									) : null}
									<div className="wt-confirm-actions">
										<button
											type="button"
											className="wt-btn wt-btn-accent"
											onClick={() => handleHandoffConflict(mergeConfirm.preview, mergeConfirm.item)}
										>
											{t("交给 Agent 解冲突", "Ask Agent to resolve")}
										</button>
										<button type="button" className="wt-btn" onClick={() => setMergeConfirm(null)}>
											{t("关闭", "Dismiss")}
										</button>
									</div>
								</>
							) : (
								<>
									<div className="wt-confirm-text">
										{mergeConfirm.preview.reasonMessage ||
											t("当前暂不可自动合入该 Worktree。", "This worktree cannot be auto-merged right now.")}
									</div>
									<div className="wt-confirm-actions">
										<button type="button" className="wt-btn" onClick={() => setMergeConfirm(null)}>
											{t("知道了", "Dismiss")}
										</button>
									</div>
								</>
							)}
						</div>
					) : null}

					{cleanupPreview ? (
						<div className="wt-confirm-box">
							{cleanupPreview.eligibleCount === 0 ? (
								<>
									<div className="wt-confirm-text">
										{t(
											`暂无可清理的空闲自动 Worktree（保留 ${cleanupPreview.keptCount} 个活跃或有改动的副本）。`,
											`No idle auto worktrees eligible for cleanup (${cleanupPreview.keptCount} active or dirty kept).`,
										)}
									</div>
									<div className="wt-confirm-actions">
										<button type="button" className="wt-btn" onClick={() => setCleanupPreview(null)}>
											{t("知道了", "Dismiss")}
										</button>
									</div>
								</>
							) : (
								<>
									<div className="wt-confirm-text">
										🧹 {t("将清理", "Will remove")} <b>{cleanupPreview.eligibleCount}</b>{" "}
										{t("个空闲自动 Worktree", "idle auto worktree(s)")}
										{cleanupPreview.keptCount > 0
											? t(`（保留 ${cleanupPreview.keptCount} 个）`, ` (${cleanupPreview.keptCount} kept)`)
											: ""}
									</div>
									<ul className="wt-confirm-files">
										{cleanupPreview.candidates
											.filter((item) => item.eligible)
											.slice(0, 5)
											.map((item) => (
												<li key={item.path} title={item.path}>
													{item.branch || basename(item.path)}
												</li>
											))}
									</ul>
									<div className="wt-confirm-actions">
										<button
											type="button"
											className="wt-btn wt-btn-danger"
											disabled={cleaning}
											onClick={() => void handleCleanupExecute()}
										>
											{cleaning
												? t("清理中…", "Cleaning…")
												: t(`确认清理 (${cleanupPreview.eligibleCount})`, `Confirm (${cleanupPreview.eligibleCount})`)}
										</button>
										<button
											type="button"
											className="wt-btn"
											disabled={cleaning}
											onClick={() => setCleanupPreview(null)}
										>
											{t("取消", "Cancel")}
										</button>
									</div>
								</>
							)}
						</div>
					) : null}

					<div className="wt-list">
						{wt.worktrees.map((item) => {
							const isActive = samePath(item.path, wt.currentPath);
							const branchLabel = item.detached || !item.branch ? t("detached", "detached") : item.branch;
							const folderName = basename(item.path) || item.path;
							const rowBusy = busyPath === item.path;
							return (
								<div key={item.path} className={`wt-row${isActive ? " is-active" : ""}`}>
									<button
										type="button"
										role="menuitemradio"
										aria-checked={isActive}
										className="wt-row-main"
										title={`${item.path}${item.head ? ` (${item.head.slice(0, 7)})` : ""}`}
										disabled={rowBusy}
										onClick={() => {
											if (!isActive) onSelectWorktree(item.path);
											closeMenu();
										}}
									>
										<span className="wt-tick" aria-hidden="true">
											{isActive ? "✓" : ""}
										</span>
										<span className="wt-row-body">
											<span className="wt-row-top">
												<span className={`wt-branch-name${item.detached || !item.branch ? " is-detached" : ""}`}>
													{branchLabel}
												</span>
												<span className={`wt-kind-tag ${item.isMain ? "is-main" : "is-linked"}`}>
													{item.isMain ? t("主仓", "Main") : "WT"}
												</span>
											</span>
											<span className="wt-row-meta">
												<span className="wt-folder-name">{folderName}</span>
												{item.dirtyCount > 0 ? (
													<span
														className="wt-pill wt-pill-dirty"
														title={t(`${item.dirtyCount} 处未提交改动`, `${item.dirtyCount} uncommitted change(s)`)}
													>
														● {item.dirtyCount}
													</span>
												) : null}
												{item.locked ? (
													<span
														className="wt-pill wt-pill-locked"
														title={item.lockReason || t("已锁定", "Locked")}
													>
														🔒
													</span>
												) : null}
												{item.ownerType === "bot" ? (
													<span
														className="wt-pill wt-pill-bot"
														title={t(
															`由 Bot 创建${item.ownerBotId ? `：${item.ownerBotId}` : ""}`,
															`Owned by Bot${item.ownerBotId ? `: ${item.ownerBotId}` : ""}`,
														)}
													>
														🤖 {item.ownerBotId || "bot"}
													</span>
												) : item.ownerType === "session" ? (
													<span
														className="wt-pill wt-pill-session"
														title={t("由会话自动隔离创建", "Auto-isolated for session")}
													>
														{t("自动", "auto")}
													</span>
												) : null}
												{item.prunable ? (
													<span
														className="wt-pill wt-pill-prunable"
														title={item.prunableReason || t("目录已缺失", "Missing directory")}
													>
														{t("失效", "prunable")}
													</span>
												) : null}
											</span>
										</span>
									</button>

									{!item.isMain ? (
										<div className="wt-row-actions">
											{!item.prunable && !item.detached && (item.dirtyCount === 0 || (item.ahead ?? 0) > 0) ? (
												<button
													type="button"
													className="wt-act-btn wt-act-merge"
													title={t("预检并合入主分支", "Preview & merge into target branch")}
													aria-label={t("合入主分支", "Merge into main branch")}
													disabled={busyPath !== null}
													onClick={(event) => {
														event.stopPropagation();
														void handleMergePreview(item);
													}}
												>
													<MergeIcon className="wt-act-icon" />
												</button>
											) : null}
											<button
												type="button"
												className={`wt-act-btn${item.locked ? " is-locked" : ""}`}
												title={
													item.locked
														? t("解锁 Worktree", "Unlock worktree")
														: t("锁定 Worktree（防误删）", "Lock worktree (protect from removal)")
												}
												aria-label={
													item.locked ? t("解锁 Worktree", "Unlock worktree") : t("锁定 Worktree", "Lock worktree")
												}
												disabled={busyPath !== null}
												onClick={(event) => {
													event.stopPropagation();
													void handleToggleLock(item);
												}}
											>
												{item.locked ? "🔒" : "🔓"}
											</button>
											<button
												type="button"
												className="wt-act-btn wt-act-del"
												title={
													item.locked
														? t("已锁定，请先解锁", "Locked — unlock first")
														: t("删除 Worktree", "Remove worktree")
												}
												aria-label={t("删除 Worktree", "Remove worktree")}
												disabled={busyPath !== null}
												onClick={(event) => {
													event.stopPropagation();
													void handleDelete(item);
												}}
											>
												{rowBusy ? "…" : "✕"}
											</button>
										</div>
									) : null}
								</div>
							);
						})}
					</div>

					{notice ? <div className="wt-notice">{notice}</div> : null}
					{inlineError || wt.error ? <div className="wt-error">{inlineError ?? wt.error}</div> : null}

					{hasAutoWorktrees ? (
						<div className="wt-footer">
							<button
								type="button"
								className="wt-cleanup-btn"
								disabled={cleaning || busyPath !== null}
								onClick={() => void handleCleanupPreview()}
							>
								🧹 {cleaning ? t("检查中…", "Checking…") : t("清理空闲自动 Worktree", "Clean idle auto worktrees")}
							</button>
						</div>
					) : null}
				</ProjectMenuPopover>
			) : null}
		</>
	);
}
