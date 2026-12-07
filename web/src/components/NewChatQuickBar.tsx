import { useEffect, useMemo, useState } from "react";
import { basename, normalizeCwd } from "../path-utils.ts";
import type { Skill } from "../skills-view.ts";
import type { PiProject, ProjectPrefs } from "../types.ts";
import { useGitBranch } from "../use-git-branch.ts";
import { useGitStatus } from "../use-git-status.ts";
import { useT } from "../use-language.ts";
import { BranchIcon } from "./BranchIcon.tsx";
import { FolderIcon } from "./FolderIcon.tsx";

type SkillEntry = Pick<Skill, "id" | "name" | "description" | "enabled">;

/** 模块级技能缓存：切会话/多次进新会话页不必反复拉 /api/skills */
let cachedSkills: SkillEntry[] | null = null;
let skillsRequest: Promise<SkillEntry[]> | null = null;

function loadEnabledSkills(): Promise<SkillEntry[]> {
	if (cachedSkills !== null) return Promise.resolve(cachedSkills);
	if (skillsRequest) return skillsRequest;
	skillsRequest = fetch("/api/skills")
		.then((res) => (res.ok ? res.json() : null))
		.then((body: unknown) => {
			const raw = Array.isArray(body)
				? body
				: Array.isArray((body as { skills?: unknown } | null)?.skills)
					? ((body as { skills: unknown[] }).skills as unknown[])
					: [];
			const list: SkillEntry[] = [];
			for (const item of raw) {
				const s = item as Partial<Skill>;
				if (typeof s.id === "string" && typeof s.name === "string" && s.name.trim() !== "" && s.enabled !== false) {
					list.push({
						id: s.id,
						name: s.name.trim(),
						description: typeof s.description === "string" ? s.description.trim() : "",
						enabled: true,
					});
				}
			}
			cachedSkills = list;
			return list;
		})
		.catch(() => [])
		.finally(() => {
			skillsRequest = null;
		});
	return skillsRequest;
}

/**
 * 新会话页底部的「当前项目实用快捷入口」（方案 B）：
 *   1. 当前项目上下文条（项目名 · git 分支 · 未提交改动数）；
 *   2. 一行居中的轻量快捷胶囊：
 *      - Git 快捷动作（有未提交改动 → 审查改动 / 生成提交说明；干净仓库 → 梳理最近提交）；
 *      - 本项目最近会话（最多 2 条，点一下直接续聊）；
 *      - 高频已启用技能（最多 2 个，点一下往输入框填 `/skill:<name> `；没有技能时兜底给「梳理项目结构」）。
 */
export function NewChatQuickBar({
	workspace,
	projects,
	projectPrefs,
	archivedSessionIds,
	activeConversationId,
	ephemeral = false,
	onFillDraft,
	onOpenSession,
}: {
	workspace: string | null;
	projects: PiProject[];
	projectPrefs?: ProjectPrefs;
	archivedSessionIds: readonly string[];
	activeConversationId: string | null;
	ephemeral?: boolean;
	onFillDraft: (text: string) => void;
	onOpenSession: (sessionId: string) => void;
}) {
	const t = useT();
	const effectiveRoot = ephemeral ? null : workspace;
	const gitBranch = useGitBranch(effectiveRoot);
	const gitStatus = useGitStatus(effectiveRoot, effectiveRoot ?? "", false, Boolean(effectiveRoot));
	const [skills, setSkills] = useState<SkillEntry[]>(() => cachedSkills ?? []);

	useEffect(() => {
		let cancelled = false;
		void loadEnabledSkills().then((list) => {
			if (!cancelled) setSkills(list);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	const changedCount = useMemo(() => Object.keys(gitStatus.entries).length, [gitStatus.entries]);

	const projectLabel = useMemo(() => {
		if (!effectiveRoot) return null;
		const key = normalizeCwd(effectiveRoot);
		const matched = projects.find((project) => normalizeCwd(project.cwd) === key);
		return (
			projectPrefs?.aliases[effectiveRoot] ||
			(matched ? projectPrefs?.aliases[matched.cwd] || matched.name : "") ||
			basename(effectiveRoot) ||
			effectiveRoot
		);
	}, [effectiveRoot, projects, projectPrefs]);

	const recentSessions = useMemo(() => {
		if (!effectiveRoot) return [];
		const key = normalizeCwd(effectiveRoot);
		const archived = new Set(archivedSessionIds);
		const matched = projects.find((project) => normalizeCwd(project.cwd) === key);
		if (!matched) return [];
		return [...matched.sessions]
			.filter(
				(session) =>
					session.id !== activeConversationId &&
					!archived.has(session.id) &&
					typeof session.title === "string" &&
					session.title.trim() !== "" &&
					session.title.trim() !== "新对话",
			)
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.slice(0, 2);
	}, [effectiveRoot, projects, archivedSessionIds, activeConversationId]);

	const quickSkills = useMemo(() => skills.slice(0, 2), [skills]);

	const gitActions = useMemo(() => {
		if (!gitStatus.isRepo) return [];
		if (changedCount > 0) {
			return [
				{
					key: "git-review",
					label: t(`审查 ${changedCount} 处改动`, `Review ${changedCount} changes`),
					tooltip: t("检查当前工作区未提交的改动，排查问题与边界", "Review uncommitted workspace changes"),
					prompt: t(
						"请帮我审查当前工作区的 git 改动（查看 git status 和 git diff），指出潜在 bug、边界情况和可优化点。",
						"Please review the current git changes in this workspace (git status & git diff) and highlight potential bugs, edge cases, or improvements.",
					),
				},
				{
					key: "git-commit",
					label: t("整理提交说明", "Draft commit message"),
					tooltip: t("按当前工作区 diff 生成简洁规范的 commit 信息", "Summarize git diff into a commit message"),
					prompt: t(
						"请结合当前工作区的 git diff，帮我整理一份简洁规范的提交信息与改动摘要。",
						"Based on the current git diff, please draft a clear commit message and brief change summary.",
					),
				},
			];
		}
		return [
			{
				key: "git-log",
				label: t("梳理最近提交", "Summarize recent commits"),
				tooltip: t("查看当前分支最近提交，快速进入上下文", "Inspect recent commits on the current branch"),
				prompt: t(
					"请查看当前分支最近的几次 git 提交记录，帮我简要总结近期改动与当前状态。",
					"Please check the recent git commits on this branch and briefly summarize what changed recently.",
				),
			},
		];
	}, [gitStatus.isRepo, changedCount, t]);

	const hasAnyChip = gitActions.length > 0 || recentSessions.length > 0 || quickSkills.length > 0 || Boolean(effectiveRoot);
	if (!hasAnyChip) return null;

	return (
		<section className="newchat-quick" aria-label={t("当前项目快捷入口", "Workspace quick actions")}>
			{projectLabel ? (
				<div className="newchat-quick-head">
					<span className="newchat-quick-ctx">
						<FolderIcon open={false} className="newchat-quick-ctx-icon" />
						<span className="newchat-quick-project">{projectLabel}</span>
						{gitBranch.isRepo && gitBranch.branch ? (
							<span className="newchat-quick-branch mono">
								<BranchIcon className="newchat-quick-branch-icon" />
								{gitBranch.branch}
							</span>
						) : null}
						{gitStatus.isRepo && changedCount > 0 ? (
							<span className="newchat-quick-dirty">
								{t(`${changedCount} 处未提交`, `${changedCount} dirty`)}
							</span>
						) : null}
					</span>
				</div>
			) : null}

			<div className="newchat-quick-row">
				{gitActions.map((action) => (
					<button
						type="button"
						key={action.key}
						className="newchat-chip newchat-chip-git"
						onClick={() => onFillDraft(action.prompt)}
						title={action.tooltip}
					>
						<span className="newchat-chip-dot newchat-chip-dot-git" aria-hidden="true" />
						<span className="newchat-chip-label">{action.label}</span>
					</button>
				))}

				{recentSessions.map((session) => (
					<button
						type="button"
						key={session.id}
						className="newchat-chip newchat-chip-session"
						onClick={() => onOpenSession(session.id)}
						title={t(`继续会话：${session.title}`, `Resume: ${session.title}`)}
					>
						<span className="newchat-chip-tag">{t("继续", "Resume")}</span>
						<span className="newchat-chip-label">{session.title}</span>
					</button>
				))}

				{quickSkills.map((skill) => (
					<button
						type="button"
						key={skill.id}
						className="newchat-chip newchat-chip-skill"
						onClick={() => onFillDraft(`/skill:${skill.name} `)}
						title={skill.description || `/skill:${skill.name}`}
					>
						<span className="newchat-chip-tag mono">/skill</span>
						<span className="newchat-chip-label">{skill.name}</span>
					</button>
				))}

				{gitActions.length === 0 && recentSessions.length === 0 && quickSkills.length === 0 && effectiveRoot ? (
					<button
						type="button"
						className="newchat-chip"
						onClick={() =>
							onFillDraft(
								t(
									"请先帮我快速梳理当前项目的目录结构、核心入口和运行方式。",
									"Please quickly map out this project's directory structure, main entry points, and how to run it.",
								),
							)
						}
					>
						<span className="newchat-chip-label">{t("梳理项目结构", "Map project structure")}</span>
					</button>
				) : null}
			</div>
		</section>
	);
}
