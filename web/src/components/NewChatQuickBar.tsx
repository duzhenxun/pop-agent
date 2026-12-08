import { useEffect, useMemo, useState } from "react";
import { fetchCron } from "../cron.ts";
import { normalizeCwd } from "../path-utils.ts";
import {
	latestFailedCronRun,
	readSkillUsage,
	recordSkillUsage,
	sortSkillsByUsage,
	type FailedCronAlert,
} from "../skill-usage.ts";
import type { Skill } from "../skills-view.ts";
import type { BackgroundTaskView, PiProject } from "../types.ts";
import { useGitStatus } from "../use-git-status.ts";
import { useLanguage, useT } from "../use-language.ts";
import { useNewChatSuggestions } from "../use-new-chat-suggestions.ts";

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
 * 新会话页输入框下方那排「开场胶囊」。
 *
 * 2026-12-07 起**主逻辑交给 AI**（用户：「下面这些，可以 ai 自动出，每次可以不一样，按用户习惯」）：
 * 把该看的线索（最近在这个项目聊了些什么、工作区有没有未提交改动、装了哪些技能）发给服务端，
 * 让模型现写 3–4 颗胶囊，点一下把完整指令填进输入框；行尾那颗「换一批」重新生成。
 * 每次进新会话页都可能不一样，也不再是「审查 N 处改动」这种跟谁都通用的句子。
 *
 * 原来那排写死的胶囊（Git 动作 / 最近会话 / 技能）**保留为兜底**：模型超时、
 * 没配模型、或者解析不出东西时原样显示 —— 新会话页不能因为一次 AI 调用失败就空一块。
 */
export function NewChatQuickBar({
	workspace,
	projects,
	archivedSessionIds,
	activeConversationId,
	ephemeral = false,
	backgroundTasks = [],
	onFillDraft,
	onOpenSession,
	onOpenBackgroundTasks,
}: {
	workspace: string | null;
	projects: PiProject[];
	archivedSessionIds: readonly string[];
	activeConversationId: string | null;
	ephemeral?: boolean;
	backgroundTasks?: BackgroundTaskView[];
	onFillDraft: (text: string) => void;
	onOpenSession: (sessionId: string) => void;
	onOpenBackgroundTasks?: () => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	const effectiveRoot = ephemeral ? null : workspace;
	const gitStatus = useGitStatus(effectiveRoot, effectiveRoot ?? "", false, Boolean(effectiveRoot));
	const [skills, setSkills] = useState<SkillEntry[]>(() => cachedSkills ?? []);
	const [failedCron, setFailedCron] = useState<FailedCronAlert | null>(null);

	useEffect(() => {
		let cancelled = false;
		void loadEnabledSkills().then((list) => {
			if (!cancelled) setSkills(list);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void fetchCron(controller.signal)
			.then((state) => setFailedCron(latestFailedCronRun(state)))
			.catch(() => {
				/* 定时任务未开启或接口不可用时静默跳过 */
			});
		return () => controller.abort();
	}, []);

	const rankedSkills = useMemo(() => sortSkillsByUsage(skills, readSkillUsage()), [skills]);
	const runningBgTasks = useMemo(
		() => backgroundTasks.filter((task) => task.status === "running"),
		[backgroundTasks],
	);

	const changedCount = useMemo(() => Object.keys(gitStatus.entries).length, [gitStatus.entries]);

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

	const quickSkills = useMemo(() => rankedSkills.slice(0, 2), [rankedSkills]);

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

	/**
	 * 喂给模型的线索（一行一条）：最近在聊什么 / 工作区状态 / 装了哪些技能。
	 *
	 * 这几样正是「按用户习惯」能落地的依据 —— 没有它们，模型只能给通用建议，
	 * 跟原来那排写死的胶囊没区别。临时会话（ephemeral）没有真实工作区，就不带工作区那几条。
	 */
	const hints = useMemo(() => {
		const out: string[] = [];
		const root = effectiveRoot ?? "";
		const projectName = root.split(/[/\\]/).filter(Boolean).pop() ?? "";
		if (projectName !== "") out.push(t(`项目目录名：${projectName}`, `Workspace folder: ${projectName}`));
		// 会话标题里常被糊上图床链接 / markdown 图片（用户直接粘截图），喂给模型前先清掉
		const cleanTitle = (title: string): string =>
			title
				// 会话标题常常被截断，markdown 的右括号可能已经没了：`\)?` 一起收
				.replace(/!\[[^\]]*\]\([^)]*\)?/g, "")
				.replace(/\[[^\]]*\]\([^)]*\)?/g, "")
				.replace(/https?:\/\/\S+/g, "")
				.replace(/\/api\/\S+/g, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 60);
		const titles = recentSessions.map((session) => cleanTitle(session.title)).filter(Boolean);
		if (titles.length > 0) {
			out.push(
				t(`用户最近在这个项目里聊过：${titles.join(" / ")}`, `The user recently worked on: ${titles.join(" / ")}`),
			);
		}
		if (gitStatus.isRepo) {
			out.push(
				changedCount > 0
					? t(`工作区有 ${changedCount} 个未提交改动`, `The workspace has ${changedCount} uncommitted changes`)
					: t("工作区是干净的（没有未提交改动）", "The workspace is clean (no uncommitted changes)"),
			);
			const branch = (gitStatus as { branch?: string | null }).branch;
			if (typeof branch === "string" && branch !== "") out.push(t(`当前分支：${branch}`, `Current branch: ${branch}`));
		}
		const skillNames = rankedSkills.slice(0, 5).map((skill) => skill.name);
		if (skillNames.length > 0) {
			out.push(t(`可用的技能：${skillNames.join("、")}`, `Available skills: ${skillNames.join(", ")}`));
		}
		return out;
	}, [effectiveRoot, recentSessions, gitStatus.isRepo, gitStatus, changedCount, rankedSkills, t]);

	const suggestions = useNewChatSuggestions({
		workspace: effectiveRoot,
		hints,
		language,
		count: 4,
	});

	const priorityChips = (
		<>
			{failedCron ? (
				<button
					type="button"
					className="newchat-chip newchat-chip-alert"
					onClick={() => {
						const errDetail = failedCron.error ? `（最近报错：${failedCron.error.slice(0, 200)}）` : "";
						onFillDraft(
							t(
								`定时任务「${failedCron.jobName}」最近一次执行失败${errDetail}，请帮我排查失败原因并给出修复方案。`,
								`The scheduled job "${failedCron.jobName}" failed on its latest run${failedCron.error ? ` (${failedCron.error.slice(0, 200)})` : ""}. Please investigate the root cause and suggest a fix.`,
							),
						);
					}}
					title={
						failedCron.error
							? t(`定时任务失败：${failedCron.error}`, `Cron job failed: ${failedCron.error}`)
							: t(`点击排查失败的定时任务「${failedCron.jobName}」`, `Investigate failed cron job "${failedCron.jobName}"`)
					}
				>
					<span className="newchat-chip-dot newchat-chip-dot-alert" aria-hidden="true" />
					<span className="newchat-chip-label">
						{t(`定时任务「${failedCron.jobName}」失败 · 排查`, `Cron "${failedCron.jobName}" failed`)}
					</span>
				</button>
			) : null}
			{runningBgTasks.length > 0 && onOpenBackgroundTasks ? (
				<button
					type="button"
					className="newchat-chip newchat-chip-running"
					onClick={onOpenBackgroundTasks}
					title={runningBgTasks.map((task) => task.label || task.command).join(" / ")}
				>
					<span className="newchat-chip-dot newchat-chip-dot-running" aria-hidden="true" />
					<span className="newchat-chip-label">
						{t(`后台任务运行中 (${runningBgTasks.length})`, `Background tasks (${runningBgTasks.length})`)}
					</span>
				</button>
			) : null}
		</>
	);

	const hasAnyChip =
		Boolean(failedCron) ||
		(runningBgTasks.length > 0 && Boolean(onOpenBackgroundTasks)) ||
		gitActions.length > 0 ||
		recentSessions.length > 0 ||
		quickSkills.length > 0 ||
		Boolean(effectiveRoot);
	if (!hasAnyChip) return null;

	// AI 推荐到手：这一排就只画它（+ 换一批）；异常/运行态优先置顶；还没回来 / 失败 → 照旧画兜底那排
	const aiReady = suggestions.items.length > 0;
	const aiLoading = suggestions.loading && !aiReady;

	if (aiReady || aiLoading) {
		return (
			<section className="newchat-quick" aria-label={t("为你推荐的开场", "Suggested openers")}>
				<div className={`newchat-quick-row${aiLoading || suggestions.loading ? " is-refreshing" : ""}`}>
					{priorityChips}
					{aiReady
						? suggestions.items.map((item) => (
								<button
									type="button"
									key={item.label}
									className="newchat-chip newchat-chip-ai"
									onClick={() => onFillDraft(item.prompt)}
									title={item.prompt}
								>
									<span className="newchat-chip-spark" aria-hidden="true">
										✨
									</span>
									<span className="newchat-chip-label">{item.label}</span>
								</button>
							))
						: null}
					{aiLoading ? (
						<span className="newchat-chip newchat-chip-ai newchat-chip-wait" aria-live="polite">
							<span className="newchat-chip-spark" aria-hidden="true">
								✨
							</span>
							<span className="newchat-chip-label">{t("按你的习惯推荐…", "Suggesting from your habits…")}</span>
						</span>
					) : null}
					{/* 换一批：重新生成（每次都不同）。请求在飞时按钮转起来并禁用 —— 点完一定要有反应，
					    否则用户看到的就是「点了没动静」 */}
					{aiReady ? (
						<button
							type="button"
							className={`newchat-chip newchat-chip-refresh${suggestions.loading ? " is-loading" : ""}`}
							disabled={suggestions.loading}
							aria-busy={suggestions.loading}
							onClick={suggestions.refresh}
							title={suggestions.loading ? t("正在换一批…", "Shuffling…") : t("换一批", "Shuffle")}
							aria-label={suggestions.loading ? t("正在换一批", "Shuffling") : t("换一批", "Shuffle")}
						>
							<span aria-hidden="true">↻</span>
						</button>
					) : null}
				</div>
			</section>
		);
	}

	return (
		<section className="newchat-quick" aria-label={t("当前项目快捷入口", "Workspace quick actions")}>
			<div className="newchat-quick-row">
				{priorityChips}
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
						onClick={() => {
							recordSkillUsage(skill.name);
							onFillDraft(`/skill:${skill.name} `);
						}}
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
