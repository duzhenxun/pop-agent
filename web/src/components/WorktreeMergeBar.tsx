/**
 * 隔离 Worktree 状态与一键合入条。
 *
 * 挂载在 `ProjectBranchChips` 右侧：
 * - 仅在 linked worktree（非主仓、非 bare）下显示，主仓零视觉干扰；
 * - 挂载、worktree 状态变化（path / dirtyCount / head）或当前会话从 running → idle 时
 *   自动防抖触发 `previewMerge`（零工作区副作用的 `git merge-tree` 预检）；
 * - 可直接无冲突合入目标分支并清理（含脏工作区一次确认自动提交），
 *   遇冲突时一键把冲突文件清单交给主仓新会话的 Agent 处理。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { setDraft, startNewSession, useAppSelector } from "../store.ts";
import { useT } from "../use-language.ts";
import { type WorktreeMergePreviewSuccess, type WorktreeMergeResult, useWorktrees } from "../use-worktrees.ts";

type MergeSuccessState = Extract<WorktreeMergeResult, { ok: true }>;

interface ConflictFallbackState {
	repoRoot: string;
	sourceBranch: string;
	targetBranch: string;
	conflictFiles: string[];
}

function buildConflictPrompt(
	sourceBranch: string,
	targetBranch: string,
	conflictFiles: string[],
	t: (zh: string, en: string) => string,
): string {
	const fileList = conflictFiles.map((file) => `- ${file}`).join("\n");
	return t(
		`请帮我把分支 ${sourceBranch} 合并到当前分支 ${targetBranch}，解决以下冲突文件并跑一遍相关测试：\n${fileList}`,
		`Please merge branch ${sourceBranch} into ${targetBranch}, resolve the following conflict files, and run the relevant tests:\n${fileList}`,
	);
}

export function WorktreeMergeBar({ root }: { root: string }) {
	const t = useT();
	const wt = useWorktrees(root);
	const deleteMergedBranch = useAppSelector(
		(state) => state.snapshot?.settings.worktreePrefs?.deleteMergedBranch ?? true,
	);
	const activeRunning = useAppSelector((state) => {
		const snap = state.snapshot;
		if (!snap) return false;
		return snap.running.status !== "idle" && snap.running.conversationId === snap.active.conversationId;
	});

	const [preview, setPreview] = useState<WorktreeMergePreviewSuccess | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [merging, setMerging] = useState(false);
	const [confirmAutoCommit, setConfirmAutoCommit] = useState(false);
	const [mergeSuccess, setMergeSuccess] = useState<(MergeSuccessState & { repoRoot: string }) | null>(null);
	const [mergeError, setMergeError] = useState<string | null>(null);
	const [conflictFallback, setConflictFallback] = useState<ConflictFallbackState | null>(null);

	const reqSeqRef = useRef(0);
	const prevRunningRef = useRef(activeRunning);
	const prevWtPathRef = useRef<string | null>(null);

	const currentWt = wt.currentWorktree;
	const wtPath = wt.isLinkedWorktree && currentWt && !currentWt.bare ? currentWt.path : null;
	const wtDirtyCount = currentWt?.dirtyCount ?? 0;
	const wtHead = currentWt?.head ?? "";
	const repoRootForHandoff = preview?.repoRoot ?? wt.repoRoot ?? root;

	const runPreview = useCallback(
		async (targetPath: string) => {
			const seq = ++reqSeqRef.current;
			setPreviewing(true);
			setPreviewError(null);
			const result = await wt.previewMerge(targetPath);
			if (reqSeqRef.current !== seq) return;
			setPreviewing(false);
			if (result.ok) {
				setPreview(result);
				setPreviewError(null);
				setConflictFallback(null);
			} else {
				setPreviewError(result.error);
			}
		},
		[wt.previewMerge],
	);

	// 切换 worktree 时清理上一份状态
	useEffect(() => {
		if (prevWtPathRef.current === wtPath) return;
		prevWtPathRef.current = wtPath;
		setPreview(null);
		setPreviewError(null);
		setConfirmAutoCommit(false);
		setMergeError(null);
		setConflictFallback(null);
		if (wtPath) {
			setMergeSuccess(null);
		}
	}, [wtPath]);

	// 挂载及 worktree 的 path / dirtyCount / head 变化时防抖预检
	useEffect(() => {
		if (!wtPath || mergeSuccess) return;
		const timer = window.setTimeout(() => {
			void runPreview(wtPath);
		}, 300);
		return () => window.clearTimeout(timer);
	}, [wtPath, wtDirtyCount, wtHead, mergeSuccess, runPreview]);

	// 会话回合从 running → idle 时自动刷新列表与合并预检
	useEffect(() => {
		const wasRunning = prevRunningRef.current;
		prevRunningRef.current = activeRunning;
		if (!wasRunning || activeRunning || !wtPath || mergeSuccess) return;
		const timer = window.setTimeout(() => {
			void wt.refresh();
			void runPreview(wtPath);
		}, 300);
		return () => window.clearTimeout(timer);
	}, [activeRunning, wtPath, mergeSuccess, wt.refresh, runPreview]);

	const handleHandoffConflict = useCallback(
		(target: ConflictFallbackState) => {
			startNewSession(target.repoRoot);
			setDraft(buildConflictPrompt(target.sourceBranch, target.targetBranch, target.conflictFiles, t));
		},
		[t],
	);

	const executeMerge = useCallback(
		async (withAutoCommit: boolean) => {
			if (!wtPath || !preview || merging) return;
			setMerging(true);
			setMergeError(null);
			setConflictFallback(null);
			const result = await wt.mergeWorktree({
				worktreePath: wtPath,
				targetBranch: preview.targetBranch,
				...(withAutoCommit ? { autoCommit: true } : {}),
				cleanup: true,
				deleteBranch: deleteMergedBranch,
			});
			setMerging(false);
			setConfirmAutoCommit(false);

			if (result.ok) {
				setMergeSuccess({ ...result, repoRoot: preview.repoRoot });
				return;
			}

			if (result.code === "merge_conflict" && result.conflictFiles && result.conflictFiles.length > 0) {
				setConflictFallback({
					repoRoot: preview.repoRoot,
					sourceBranch: preview.sourceBranch ?? currentWt?.branch ?? "HEAD",
					targetBranch: result.targetBranch ?? preview.targetBranch,
					conflictFiles: result.conflictFiles,
				});
				setMergeError(result.error);
				return;
			}

			setMergeError(result.error);
			void runPreview(wtPath);
		},
		[wtPath, preview, merging, wt.mergeWorktree, deleteMergedBranch, currentWt?.branch, runPreview],
	);

	// 合并成功条优先保留展示，避免 worktree 被移除后状态条瞬间消失
	if (mergeSuccess) {
		const shortCommit = mergeSuccess.mergeCommit ? mergeSuccess.mergeCommit.slice(0, 7) : "";
		const warningText = mergeSuccess.warnings?.join("；") ?? "";
		return (
			<div className="wt-merge-bar is-success" role="status" aria-live="polite">
				<span className="wt-merge-success">
					✓{" "}
					{t(
						`已合入 ${mergeSuccess.targetBranch}${shortCommit ? ` (${shortCommit})` : ""}`,
						`Merged into ${mergeSuccess.targetBranch}${shortCommit ? ` (${shortCommit})` : ""}`,
					)}
				</span>
				{!mergeSuccess.removed && warningText ? (
					<span className="wt-merge-hint" title={warningText}>
						{t("目录未移除", "Dir kept")}
					</span>
				) : null}
				<button
					type="button"
					className="wt-merge-btn wt-merge-btn-primary"
					onClick={() => startNewSession(mergeSuccess.repoRoot)}
				>
					{t("回到主仓", "Back to main")}
				</button>
			</div>
		);
	}

	// 主仓 / 非 git 仓库 / bare worktree：零渲染
	if (!wtPath || !currentWt) return null;

	const branchLabel = currentWt.detached || !currentWt.branch ? t("detached", "detached") : currentWt.branch;
	const ownerBadge =
		currentWt.ownerType === "bot"
			? t("Bot", "Bot")
			: currentWt.ownerType === "session"
				? t("自动", "Auto")
				: null;
	const effectiveDirty = preview?.dirtyCount ?? currentWt.dirtyCount;
	const effectiveAhead = preview?.aheadCount ?? currentWt.ahead ?? 0;

	const activeConflict: ConflictFallbackState | null =
		conflictFallback ??
		(preview?.hasConflicts
			? {
					repoRoot: repoRootForHandoff,
					sourceBranch: preview.sourceBranch ?? branchLabel,
					targetBranch: preview.targetBranch,
					conflictFiles: preview.conflictFiles,
				}
			: null);

	const blockedHint =
		preview &&
		(preview.reason === "main_dirty" ||
			preview.reason === "main_branch_mismatch" ||
			preview.reason === "worktree_locked")
			? preview.reasonMessage ||
				(preview.reason === "main_dirty"
					? t("主仓有未提交改动", "Main checkout is dirty")
					: preview.reason === "main_branch_mismatch"
						? t("主仓不在目标分支", "Main checkout is on another branch")
						: t("Worktree 已锁定", "Worktree is locked"))
			: null;

	return (
		<div className={`wt-merge-bar${activeConflict ? " is-conflict" : blockedHint ? " is-warn" : ""}`}>
			<span className="wt-merge-badge" title={currentWt.path}>
				⎇ {t("已隔离 Worktree", "Isolated Worktree")}
			</span>
			{ownerBadge ? (
				<span
					className={`wt-merge-owner${currentWt.ownerType === "bot" ? " is-bot" : " is-session"}`}
					title={
						currentWt.ownerType === "bot"
							? t("由 Bot 自动创建", "Created by Bot")
							: t("由会话自动隔离创建", "Auto-isolated for session")
					}
				>
					{ownerBadge}
				</span>
			) : null}
			<span className="wt-merge-branch" title={branchLabel}>
				{branchLabel}
			</span>
			{effectiveAhead > 0 ? (
				<span
					className="wt-merge-stat is-ahead"
					title={t(`领先目标分支 ${effectiveAhead} 个提交`, `${effectiveAhead} commit(s) ahead`)}
				>
					↑{effectiveAhead}
				</span>
			) : null}
			{effectiveDirty > 0 ? (
				<span
					className="wt-merge-stat is-dirty"
					title={t(`${effectiveDirty} 处未提交改动`, `${effectiveDirty} uncommitted change(s)`)}
				>
					● {effectiveDirty}
				</span>
			) : null}

			<span className="wt-merge-divider" aria-hidden="true" />

			<button
				type="button"
				className={`wt-merge-refresh${previewing ? " is-spinning" : ""}`}
				title={t("刷新合并预检", "Refresh merge preview")}
				aria-label={t("刷新合并预检", "Refresh merge preview")}
				disabled={previewing || merging}
				onClick={() => {
					setMergeError(null);
					void wt.refresh();
					void runPreview(wtPath);
				}}
			>
				⟳
			</button>

			{confirmAutoCommit && preview?.canAutoMerge ? (
				<>
					<span className="wt-merge-hint">
						{t(`自动提交 ${effectiveDirty} 处改动并合入？`, `Auto-commit ${effectiveDirty} change(s) & merge?`)}
					</span>
					<button
						type="button"
						className="wt-merge-btn wt-merge-btn-primary"
						disabled={merging}
						onClick={() => void executeMerge(true)}
					>
						{merging ? t("合入中…", "Merging…") : t("确认合入", "Confirm")}
					</button>
					<button
						type="button"
						className="wt-merge-btn"
						disabled={merging}
						onClick={() => setConfirmAutoCommit(false)}
					>
						{t("取消", "Cancel")}
					</button>
				</>
			) : preview?.canAutoMerge && !activeConflict ? (
				<button
					type="button"
					className="wt-merge-btn wt-merge-btn-primary"
					disabled={merging}
					title={
						effectiveDirty > 0
							? t("含未提交改动，点击确认自动提交后合入", "Contains uncommitted changes; auto-commits on confirm")
							: deleteMergedBranch
								? t(
										`合入 ${preview.targetBranch} 并清理 Worktree 及已合并分支`,
										`Merge into ${preview.targetBranch}, remove worktree and delete merged branch`,
									)
								: t(
										`合入 ${preview.targetBranch} 并清理 Worktree`,
										`Merge into ${preview.targetBranch} and remove worktree`,
									)
					}
					onClick={() => {
						if (effectiveDirty > 0) {
							setConfirmAutoCommit(true);
							return;
						}
						void executeMerge(false);
					}}
				>
					{merging
						? t("合入中…", "Merging…")
						: t(`合入 ${preview.targetBranch} 并清理`, `Merge into ${preview.targetBranch} & clean`)}
				</button>
			) : activeConflict ? (
				<>
					<span
						className="wt-merge-hint is-conflict"
						title={activeConflict.conflictFiles.join("\n")}
					>
						{t(`冲突 ${activeConflict.conflictFiles.length} 个文件`, `${activeConflict.conflictFiles.length} conflict(s)`)}
					</span>
					<button
						type="button"
						className="wt-merge-btn wt-merge-btn-warn"
						onClick={() => handleHandoffConflict(activeConflict)}
					>
						{t("交给 Agent 解冲突", "Ask Agent to resolve")}
					</button>
				</>
			) : blockedHint ? (
				<span className="wt-merge-hint" title={blockedHint}>
					{blockedHint}
				</span>
			) : preview?.reason === "detached_head" ? (
				<span className="wt-merge-hint" title={preview.reasonMessage}>
					{t("分离头指针，暂不可自动合入", "Detached HEAD")}
				</span>
			) : mergeError || previewError ? (
				<span className="wt-merge-error" title={mergeError ?? previewError ?? undefined}>
					{mergeError ?? previewError}
				</span>
			) : null}
		</div>
	);
}
