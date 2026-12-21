/**
 * Git Worktree HTTP REST 路由（与 `files-routes.ts` 同属文件/仓库能力层）。
 *
 *   - `GET    /api/worktrees?root=<path>` → 列出当前仓库所有 worktree（非 git 仓返回 200 `{ ok: false }` 避免浏览器控制台 404 噪声）
 *   - `POST   /api/worktrees`             → 创建新 worktree（支持新建分支 / 检出已有分支 / sparse-checkout / Bot 归属）
 *   - `DELETE /api/worktrees`             → 安全删除 worktree（活跃会话 / 脏工作区 / 锁定拦截返回 409）
 *   - `POST   /api/worktrees/lock`          → 锁定 / 解锁 linked worktree
 *   - `POST   /api/worktrees/cleanup`       → Fail-closed 托管 worktree 清理（支持 `dryRun` 与 `scope: bot | auto | all`）
 *   - `GET/POST /api/worktrees/merge-preview` → 零风险 `git merge-tree` 冲突预检
 *   - `POST   /api/worktrees/merge`         → 安全合并回目标分支（可选自动提交与清理）
 *   - `GET    /api/worktrees/gc-status`     → 后台定时自动 GC 状态
 */
import type { Express } from "express";
import { canonicalCwd } from "../util/canonical-cwd.js";
import { createWorktree, listWorktrees, removeWorktree, setWorktreeLock } from "./worktree.js";
import {
	cleanupManagedWorktrees,
	mergeWorktreeIntoTarget,
	previewWorktreeMerge,
	type CleanupScope,
} from "./worktree-merge.js";
import type { WorktreeGcStatus } from "./worktree-gc.js";
import type { WorktreeOwnerType } from "./worktree-store.js";

export type WorktreeRoutesOptions = {
	/** 当前活跃工作区目录（当请求未显式传 `root` 时回落） */
	workspaceOf: () => string | null;
	/** 当前运行中或打开着的会话工作区集合（用于删除与清理的活跃保护） */
	activeWorkspaces?: () => ReadonlySet<string>;
	/** 可选：读取后台自动 GC 调度器状态 */
	getGcStatus?: () => WorktreeGcStatus;
	log?: (message: string, meta?: Record<string, unknown>) => void;
};

const VALID_OWNER_TYPES = new Set<WorktreeOwnerType>(["user", "bot", "session"]);
const VALID_CLEANUP_SCOPES = new Set<CleanupScope>(["bot", "auto", "all"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function resolveRootParam(raw: unknown, fallback: string | null): string | null {
	const explicit = nonEmptyTrimmed(raw);
	if (explicit) return explicit;
	const fb = nonEmptyTrimmed(fallback);
	return fb ?? null;
}

function parseBoolFlag(bodyVal: unknown, queryVal: unknown): boolean {
	if (typeof bodyVal === "boolean") return bodyVal;
	if (typeof queryVal === "string") {
		const normalized = queryVal.trim().toLowerCase();
		return normalized === "1" || normalized === "true";
	}
	return false;
}

function normalizeActiveWorkspaces(raw: ReadonlySet<string> | undefined): Set<string> {
	const normalized = new Set<string>();
	if (!raw) return normalized;
	for (const entry of raw) {
		const canon = canonicalCwd(entry);
		if (canon !== "") normalized.add(canon);
	}
	return normalized;
}

export function registerWorktreeRoutes(app: Express, options: WorktreeRoutesOptions): void {
	/** 列出当前仓库下所有 worktree */
	app.get("/api/worktrees", async (request, response) => {
		try {
			const root = resolveRootParam(request.query.root, options.workspaceOf());
			if (!root) {
				response.status(200).json({
					ok: false,
					code: "no_workspace",
					error: "当前没有可用的工作区目录",
				});
				return;
			}
			const listed = await listWorktrees(root);
			if (!listed.isRepo || !listed.repoRoot) {
				response.status(200).json({
					ok: false,
					code: "not_a_repo",
					error: listed.error ?? "当前目录不是 Git 仓库",
				});
				return;
			}
			if (listed.error) {
				response.status(200).json({
					ok: false,
					code: "git_error",
					error: listed.error,
				});
				return;
			}
			response.status(200).json({
				ok: true,
				repoRoot: listed.repoRoot,
				currentPath: canonicalCwd(root) || root,
				worktrees: listed.worktrees,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("列出 worktree 异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 创建新的 linked worktree */
	app.post("/api/worktrees", async (request, response) => {
		try {
			const body = isRecord(request.body) ? request.body : {};
			const root = resolveRootParam(body.root ?? body.repoPath, options.workspaceOf());
			if (!root) {
				response.status(400).json({
					ok: false,
					code: "no_workspace",
					error: "当前没有可用的工作区目录",
				});
				return;
			}

			let ownerType: WorktreeOwnerType | undefined;
			if (body.ownerType !== undefined) {
				if (typeof body.ownerType !== "string" || !VALID_OWNER_TYPES.has(body.ownerType as WorktreeOwnerType)) {
					response.status(400).json({
						ok: false,
						code: "invalid_owner_type",
						error: "无效的 ownerType 参数（仅支持 user / bot / session）",
					});
					return;
				}
				ownerType = body.ownerType as WorktreeOwnerType;
			}

			let sparseDirs: string[] | undefined;
			if (body.sparseDirs !== undefined) {
				if (!Array.isArray(body.sparseDirs)) {
					response.status(400).json({
						ok: false,
						code: "invalid_sparse_dirs",
						error: "sparseDirs 必须是字符串数组",
					});
					return;
				}
				sparseDirs = body.sparseDirs
					.filter((item): item is string => typeof item === "string")
					.map((item) => item.trim())
					.filter((item) => item !== "");
			}

			const slug = nonEmptyTrimmed(body.name) ?? nonEmptyTrimmed(body.slug);
			const branch = nonEmptyTrimmed(body.branch);
			const baseRef = nonEmptyTrimmed(body.baseRef);
			const ownerBotId = nonEmptyTrimmed(body.ownerBotId);
			const ownerConversationId = nonEmptyTrimmed(body.ownerConversationId);
			const preserveBranchOnDelete =
				typeof body.preserveBranchOnDelete === "boolean" ? body.preserveBranchOnDelete : undefined;

			const result = await createWorktree({
				repoPath: root,
				...(slug !== undefined ? { slug } : {}),
				...(branch !== undefined ? { branch } : {}),
				...(baseRef !== undefined ? { baseRef } : {}),
				...(body.existingBranch === true ? { existingBranch: true } : {}),
				...(sparseDirs && sparseDirs.length > 0 ? { sparseDirs } : {}),
				...(ownerType !== undefined ? { ownerType } : {}),
				...(ownerBotId !== undefined ? { ownerBotId } : {}),
				...(ownerConversationId !== undefined ? { ownerConversationId } : {}),
				...(preserveBranchOnDelete !== undefined ? { preserveBranchOnDelete } : {}),
			});

			if (!result.ok) {
				const status =
					result.code === "branch_already_checked_out" ||
					result.code === "branch_already_exists" ||
					result.code === "path_already_exists"
						? 409
						: 400;
				response.status(status).json({
					ok: false,
					code: result.code,
					error: result.message,
				});
				return;
			}

			response.status(200).json({
				ok: true,
				worktree: result.worktree,
				warnings: result.skippedIncludes,
				...(result.copiedIncludes.length > 0 ? { copiedIncludes: result.copiedIncludes } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("创建 worktree 异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 安全删除 linked worktree（支持 JSON body 或 query 参数回落） */
	app.delete("/api/worktrees", async (request, response) => {
		try {
			const body = isRecord(request.body) ? request.body : {};
			const root = resolveRootParam(body.root ?? request.query.root, options.workspaceOf());
			const worktreePath = nonEmptyTrimmed(body.worktreePath) ?? nonEmptyTrimmed(request.query.worktreePath);
			if (!worktreePath) {
				response.status(400).json({
					ok: false,
					code: "invalid_path",
					error: "缺少 worktreePath 参数",
				});
				return;
			}

			const force = parseBoolFlag(body.force, request.query.force);
			const deleteBranch = parseBoolFlag(body.deleteBranch, request.query.deleteBranch);
			const activeWorkspaces = normalizeActiveWorkspaces(options.activeWorkspaces?.());

			const result = await removeWorktree({
				worktreePath,
				...(root ? { repoPath: root } : {}),
				force,
				deleteBranch,
				activeWorkspaces,
			});

			if (!result.ok) {
				const status =
					result.code === "worktree_dirty" ||
					result.code === "worktree_locked" ||
					result.code === "worktree_active" ||
					result.code === "has_nested_worktree"
						? 409
						: result.code === "not_found"
							? 404
							: 400;
				response.status(status).json({
					ok: false,
					code: result.code,
					error: result.message,
					...(result.dirtyCount !== undefined ? { dirtyCount: result.dirtyCount } : {}),
					...(result.dirtySample !== undefined ? { dirtySample: result.dirtySample } : {}),
					...(result.lockReason !== undefined ? { lockReason: result.lockReason } : {}),
				});
				return;
			}

			response.status(200).json({
				ok: true,
				removedPath: result.removedPath,
				branchDeleted: result.branchDeleted,
				...(result.branchDeleteSkippedReason !== undefined
					? { branchDeleteSkippedReason: result.branchDeleteSkippedReason }
					: {}),
				...(result.preservedBranch !== undefined ? { preservedBranch: result.preservedBranch } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("删除 worktree 异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 锁定或解锁指定 linked worktree */
	app.post("/api/worktrees/lock", async (request, response) => {
		try {
			const body = isRecord(request.body) ? request.body : {};
			const root = resolveRootParam(body.root, options.workspaceOf());
			const worktreePath = nonEmptyTrimmed(body.worktreePath);
			if (!worktreePath) {
				response.status(400).json({
					ok: false,
					code: "invalid_path",
					error: "缺少 worktreePath 参数",
				});
				return;
			}
			const locked = typeof body.lock === "boolean" ? body.lock : typeof body.locked === "boolean" ? body.locked : null;
			if (locked === null) {
				response.status(400).json({
					ok: false,
					code: "invalid_payload",
					error: "缺少布尔参数 lock",
				});
				return;
			}
			const reason = nonEmptyTrimmed(body.reason);

			const result = await setWorktreeLock({
				worktreePath,
				...(root ? { repoPath: root } : {}),
				locked,
				...(reason !== undefined ? { reason } : {}),
			});

			if (!result.ok) {
				const status = result.code === "is_main_worktree" ? 409 : 400;
				response.status(status).json({
					ok: false,
					code: result.code,
					error: result.message,
				});
				return;
			}

			response.status(200).json({
				ok: true,
				path: result.path,
				locked: result.locked,
				...(result.lockReason !== undefined ? { lockReason: result.lockReason } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("更新 worktree 锁状态异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 清理空闲的托管 worktree（默认 `scope: "bot"` 兼容 V1，支持 `auto` / `all` 与 `dryRun` 预览） */
	app.post("/api/worktrees/cleanup", async (request, response) => {
		try {
			const body = isRecord(request.body) ? request.body : {};
			const root = resolveRootParam(body.root, options.workspaceOf());
			if (!root) {
				response.status(400).json({
					ok: false,
					code: "no_workspace",
					error: "当前没有可用的工作区目录",
				});
				return;
			}

			let scope: CleanupScope = "bot";
			if (body.scope !== undefined) {
				if (typeof body.scope !== "string" || !VALID_CLEANUP_SCOPES.has(body.scope as CleanupScope)) {
					response.status(400).json({
						ok: false,
						code: "invalid_payload",
						error: "无效的 scope 参数（仅支持 bot / auto / all）",
					});
					return;
				}
				scope = body.scope as CleanupScope;
			}

			let mergedGraceMs: number | undefined;
			if (body.mergedGraceMs !== undefined) {
				if (typeof body.mergedGraceMs !== "number" || !Number.isFinite(body.mergedGraceMs) || body.mergedGraceMs < 0) {
					response.status(400).json({
						ok: false,
						code: "invalid_payload",
						error: "mergedGraceMs 必须为非负数字",
					});
					return;
				}
				mergedGraceMs = body.mergedGraceMs;
			}

			let unmergedIdleMs: number | undefined;
			if (body.unmergedIdleMs !== undefined) {
				if (
					typeof body.unmergedIdleMs !== "number" ||
					!Number.isFinite(body.unmergedIdleMs) ||
					body.unmergedIdleMs < 0
				) {
					response.status(400).json({
						ok: false,
						code: "invalid_payload",
						error: "unmergedIdleMs 必须为非负数字",
					});
					return;
				}
				unmergedIdleMs = body.unmergedIdleMs;
			}

			const dryRun = body.dryRun === true;
			const activeWorkspaces = normalizeActiveWorkspaces(options.activeWorkspaces?.());

			const result = await cleanupManagedWorktrees({
				repoPath: root,
				scope,
				dryRun,
				...(mergedGraceMs !== undefined ? { mergedGraceMs } : {}),
				...(unmergedIdleMs !== undefined ? { unmergedIdleMs } : {}),
				activeWorkspaces,
			});

			if (!result.ok) {
				response.status(400).json({
					ok: false,
					code: result.repoRoot ? "git_error" : "not_a_repo",
					error: result.error ?? "清理 worktree 失败",
				});
				return;
			}

			const candidates = result.candidates.map((item) => ({
				...item,
				eligible: item.action === "remove" || item.action === "removed",
			}));
			const removed = result.candidates.filter((item) => item.action === "removed").map((item) => item.path);

			response.status(200).json({
				ok: true,
				repoRoot: result.repoRoot,
				scope,
				dryRun: result.dryRun,
				candidates,
				removed,
				removedCount: result.removedCount,
				keptCount: result.keptCount,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("清理 worktree 异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 零风险合并冲突预检（同时支持 GET 查询与 POST 请求体） */
	const handleMergePreview = async (
		params: { root?: unknown; worktreePath?: unknown; targetBranch?: unknown },
		response: import("express").Response,
	) => {
		try {
			const root = resolveRootParam(params.root, options.workspaceOf());
			const worktreePath = nonEmptyTrimmed(params.worktreePath);
			if (!worktreePath) {
				response.status(400).json({
					ok: false,
					code: "invalid_path",
					error: "缺少 worktreePath 参数",
				});
				return;
			}
			const targetBranch = nonEmptyTrimmed(params.targetBranch);

			const result = await previewWorktreeMerge({
				worktreePath,
				...(root ? { repoPath: root } : {}),
				...(targetBranch !== undefined ? { targetBranch } : {}),
			});

			if (!result.ok) {
				const status = result.code === "not_found" ? 404 : result.code === "is_main_worktree" ? 409 : 400;
				response.status(status).json(result);
				return;
			}

			response.status(200).json(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("worktree 合并预检异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	};

	app.post("/api/worktrees/merge-preview", async (request, response) => {
		const body = isRecord(request.body) ? request.body : {};
		await handleMergePreview(
			{
				root: body.root ?? body.repoPath,
				worktreePath: body.worktreePath,
				targetBranch: body.targetBranch,
			},
			response,
		);
	});

	app.get("/api/worktrees/merge-preview", async (request, response) => {
		await handleMergePreview(
			{
				root: request.query.root ?? request.query.repoPath,
				worktreePath: request.query.worktreePath,
				targetBranch: request.query.targetBranch,
			},
			response,
		);
	});

	/** 安全合并 worktree 分支回目标分支，并可选自动提交与清理 */
	app.post("/api/worktrees/merge", async (request, response) => {
		try {
			const body = isRecord(request.body) ? request.body : {};
			const root = resolveRootParam(body.root ?? body.repoPath, options.workspaceOf());
			const worktreePath = nonEmptyTrimmed(body.worktreePath);
			if (!worktreePath) {
				response.status(400).json({
					ok: false,
					code: "invalid_path",
					error: "缺少 worktreePath 参数",
				});
				return;
			}

			const targetBranch = nonEmptyTrimmed(body.targetBranch);
			const commitMessage = nonEmptyTrimmed(body.commitMessage);
			const autoCommit = body.autoCommit === true;
			const cleanup = typeof body.cleanup === "boolean" ? body.cleanup : undefined;
			const deleteBranch = typeof body.deleteBranch === "boolean" ? body.deleteBranch : undefined;
			const activeWorkspaces = normalizeActiveWorkspaces(options.activeWorkspaces?.());

			const result = await mergeWorktreeIntoTarget({
				worktreePath,
				...(root ? { repoPath: root } : {}),
				...(targetBranch !== undefined ? { targetBranch } : {}),
				autoCommit,
				...(commitMessage !== undefined ? { commitMessage } : {}),
				...(cleanup !== undefined ? { cleanup } : {}),
				...(deleteBranch !== undefined ? { deleteBranch } : {}),
				activeWorkspaces,
			});

			if (!result.ok) {
				const status =
					result.code === "worktree_dirty" ||
					result.code === "worktree_locked" ||
					result.code === "merge_conflict" ||
					result.code === "main_dirty" ||
					result.code === "main_branch_mismatch"
						? 409
						: result.code === "not_found"
							? 404
							: 400;
				response.status(status).json(result);
				return;
			}

			response.status(200).json(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log?.("合并 worktree 异常", { message });
			response.status(500).json({ ok: false, code: "internal_error", error: message });
		}
	});

	/** 后台自动 GC 状态（仅当注入 `getGcStatus` 时注册，避免遮蔽外层直接挂载的同名端点） */
	if (options.getGcStatus) {
		const readGcStatus = options.getGcStatus;
		app.get("/api/worktrees/gc-status", (_request, response) => {
			response.status(200).json({
				ok: true,
				...readGcStatus(),
			});
		});
	}
}
