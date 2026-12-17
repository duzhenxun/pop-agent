import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	filterPaletteGroups,
	highlightRange,
	type PaletteCategory,
	type PaletteItem,
	type PaletteScope,
} from "../command-palette.ts";
import { engineLogoSrc } from "../brand.ts";
import { orderEngines } from "../engine-order.ts";
import { basename, normalizeCwd } from "../path-utils.ts";
import { sortProjects } from "../project-sort.ts";
import { formatCombo, isMacPlatform, type ShortcutMap } from "../shortcuts.ts";
import type { Skill } from "../skills-view.ts";
import type { Snapshot } from "../types.ts";
import { useT } from "../use-language.ts";
import { ConversationIcon } from "./ConversationIcon.tsx";
import { FolderIcon } from "./FolderIcon.tsx";
import type { Panel as MenuPanel } from "./SidebarMenu.tsx";

type SkillEntry = Pick<Skill, "id" | "name" | "description" | "enabled">;

let cachedPaletteSkills: SkillEntry[] | null = null;
let paletteSkillsPromise: Promise<SkillEntry[]> | null = null;

function loadPaletteSkills(): Promise<SkillEntry[]> {
	if (cachedPaletteSkills !== null) return Promise.resolve(cachedPaletteSkills);
	if (paletteSkillsPromise) return paletteSkillsPromise;
	paletteSkillsPromise = fetch("/api/skills")
		.then((res) => (res.ok ? res.json() : null))
		.then((body: unknown) => {
			const raw = Array.isArray(body)
				? body
				: Array.isArray((body as { skills?: unknown } | null)?.skills)
					? ((body as { skills: unknown[] }).skills as unknown[])
					: [];
			const list: SkillEntry[] = [];
			for (const item of raw) {
				const skill = item as Partial<Skill>;
				if (typeof skill.id === "string" && typeof skill.name === "string" && skill.name.trim() !== "") {
					list.push({
						id: skill.id,
						name: skill.name.trim(),
						description: typeof skill.description === "string" ? skill.description.trim() : "",
						enabled: skill.enabled !== false,
					});
				}
			}
			cachedPaletteSkills = list;
			return list;
		})
		.catch(() => [])
		.finally(() => {
			paletteSkillsPromise = null;
		});
	return paletteSkillsPromise;
}

const SCOPES: readonly { id: PaletteScope; label: string; labelEn: string }[] = [
	{ id: "all", label: "全部", labelEn: "All" },
	{ id: "session", label: "会话", labelEn: "Sessions" },
	{ id: "project", label: "项目", labelEn: "Projects" },
	{ id: "engine_model", label: "引擎与模型", labelEn: "Engines & Models" },
	{ id: "skill", label: "技能", labelEn: "Skills" },
	{ id: "action", label: "动作", labelEn: "Actions" },
];

const CATEGORY_LABELS: Record<PaletteCategory, { zh: string; en: string }> = {
	session: { zh: "历史会话", en: "Sessions" },
	project: { zh: "项目", en: "Projects" },
	engine: { zh: "切换引擎", en: "Engines" },
	model: { zh: "切换模型", en: "Models" },
	skill: { zh: "技能", en: "Skills" },
	action: { zh: "工作台动作", en: "Workbench Actions" },
};

function HighlightText({ text, term }: { text: string; term: string }) {
	const range = highlightRange(text, term);
	if (!range) return <>{text}</>;
	return (
		<>
			{text.slice(0, range.start)}
			<mark className="cmdp-mark">{text.slice(range.start, range.end)}</mark>
			{text.slice(range.end)}
		</>
	);
}

/**
 * 全局 ⌘K（Windows/Linux 为 Ctrl+K）命令面板：
 * 一键模糊检索并切换历史会话、项目、引擎、模型、技能和工作台动作。
 */
export function CommandPalette({
	open,
	snapshot,
	shortcuts,
	activeConversationId,
	onClose,
	onSwitchSession,
	onStartSessionInProject,
	onSwitchEngine,
	onSwitchModel,
	onInsertSkill,
	onNewChat,
	onNewProject,
	onOpenTempChat,
	onToggleCanvas,
	onToggleTerminal,
	onToggleFiles,
	onOpenContentSearch,
	onToggleLeft,
	onToggleRight,
	onOpenMenuPanel,
	onToggleCheatSheet,
}: {
	open: boolean;
	snapshot: Snapshot | null;
	shortcuts: ShortcutMap;
	activeConversationId: string | null;
	onClose: () => void;
	onSwitchSession: (sessionId: string) => void;
	onStartSessionInProject: (cwd: string) => void;
	onSwitchEngine: (engineName: string) => void;
	onSwitchModel: (modelId: string) => void;
	onInsertSkill: (skillName: string) => void;
	onNewChat: () => void;
	onNewProject: () => void;
	onOpenTempChat: () => void;
	onToggleCanvas: () => void;
	onToggleTerminal: () => void;
	onToggleFiles: () => void;
	onOpenContentSearch: () => void;
	onToggleLeft: () => void;
	onToggleRight: () => void;
	onOpenMenuPanel: (panel: Exclude<MenuPanel, null>) => void;
	onToggleCheatSheet: () => void;
}) {
	const t = useT();
	const mac = isMacPlatform();
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<PaletteScope>("all");
	const [cursor, setCursor] = useState(0);
	const [skills, setSkills] = useState<SkillEntry[]>(() => cachedPaletteSkills ?? []);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);
	const composingRef = useRef(false);

	useEffect(() => {
		if (!open) return;
		setQuery("");
		setScope("all");
		setCursor(0);
		void loadPaletteSkills().then((loaded) => setSkills(loaded));
		requestAnimationFrame(() => inputRef.current?.focus());
	}, [open]);

	const allItems = useMemo<PaletteItem[]>(() => {
		const items: PaletteItem[] = [];
		const projectPrefs = snapshot?.settings.projectPrefs ?? {
			order: [],
			pinned: [],
			aliases: {},
			hidden: [],
		};
		const archivedSet = new Set(snapshot?.settings.sessionPrefs.archived ?? []);
		const hiddenProjects = new Set(projectPrefs.hidden.map(normalizeCwd));
		const sortedProjects = sortProjects(snapshot?.piProjects ?? [], projectPrefs);
		const projectLabelByCwd = new Map<string, string>();
		for (const project of sortedProjects) {
			const label = projectPrefs.aliases[project.cwd] || project.name || basename(project.cwd) || project.cwd;
			projectLabelByCwd.set(normalizeCwd(project.cwd), label);
		}

		// 1. 历史会话（按更新时间倒序，跨项目聚合去重）
		const seenSessionIds = new Set<string>();
		const allSessions: Array<{
			id: string;
			title: string;
			projectName: string;
			cwd: string;
			updatedAt: number;
		}> = [];
		for (const project of sortedProjects) {
			const projectName = projectLabelByCwd.get(normalizeCwd(project.cwd)) ?? basename(project.cwd);
			for (const session of project.sessions) {
				if (seenSessionIds.has(session.id) || archivedSet.has(session.id)) continue;
				seenSessionIds.add(session.id);
				allSessions.push({
					id: session.id,
					title: session.title.trim() || session.id,
					projectName,
					cwd: session.cwd || project.cwd,
					updatedAt: session.updatedAt,
				});
			}
		}
		allSessions.sort((left, right) => right.updatedAt - left.updatedAt);
		for (const session of allSessions) {
			const active = session.id === activeConversationId;
			items.push({
				id: `session:${session.id}`,
				category: "session",
				title: session.title,
				subtitle: session.projectName,
				keywords: `${session.cwd} ${session.id}`,
				recency: session.updatedAt,
				active,
				...(active ? { badge: t("当前", "Active") } : {}),
				run: () => onSwitchSession(session.id),
			});
		}

		// 2. 项目（点击在该目录下开新会话）
		for (const project of sortedProjects) {
			if (hiddenProjects.has(normalizeCwd(project.cwd))) continue;
			const label = projectLabelByCwd.get(normalizeCwd(project.cwd)) ?? basename(project.cwd);
			const latestAt = project.sessions[0]?.updatedAt ?? 0;
			items.push({
				id: `project:${project.cwd}`,
				category: "project",
				title: label,
				subtitle: project.cwd,
				keywords: `${project.name} ${project.cwd}`,
				recency: latestAt,
				run: () => onStartSessionInProject(project.cwd),
			});
		}

		// 3. 引擎切换（遵循用户在「设置 → 引擎」中排好的顺序）
		const orderedEngines = orderEngines(
			snapshot?.engines,
			snapshot?.settings.engineOrder,
			snapshot?.settings.enabledEngines,
		);
		for (const engine of orderedEngines) {
			const active = engine.name === snapshot?.engine;
			items.push({
				id: `engine:${engine.name}`,
				category: "engine",
				title: engine.label || engine.name,
				subtitle: engine.version ? `v${engine.version}` : engine.description || engine.name,
				keywords: `${engine.name} ${engine.label} ${engine.badge} engine 引擎`,
				iconSrc: engineLogoSrc(engine.name) ?? undefined,
				active,
				...(active ? { badge: t("当前", "Active") } : {}),
				run: () => {
					if (!active) onSwitchEngine(engine.name);
				},
			});
		}

		// 4. 当前引擎可用模型
		for (const model of snapshot?.models ?? []) {
			const active = model.id === snapshot?.model;
			const slash = model.id.indexOf("/");
			const provider = slash > 0 ? model.id.slice(0, slash) : "";
			items.push({
				id: `model:${model.id}`,
				category: "model",
				title: model.label || model.id,
				subtitle: provider || model.id,
				keywords: `${model.id} ${provider} model 模型`,
				active,
				...(active ? { badge: t("当前", "Active") } : {}),
				run: () => {
					if (!active) onSwitchModel(model.id);
				},
			});
		}

		// 5. 已启用技能（点击填入 `/skill:<name> ` 并聚焦输入框）
		for (const skill of skills) {
			if (!skill.enabled) continue;
			items.push({
				id: `skill:${skill.id}`,
				category: "skill",
				title: skill.name,
				subtitle: skill.description || `/skill:${skill.name}`,
				keywords: `${skill.id} ${skill.name} /skill 技能`,
				run: () => onInsertSkill(skill.name),
			});
		}

		// 6. 常用工作台动作
		const actions: Array<{
			id: string;
			title: string;
			subtitle?: string;
			keywords: string;
			shortcut?: string | null;
			run: () => void;
		}> = [
			{
				id: "new-chat",
				title: t("新建会话", "New session"),
				subtitle: t("开启一条全新的主对话", "Start a fresh conversation"),
				keywords: "new chat session 新建 对话",
				shortcut: shortcuts.newChat,
				run: onNewChat,
			},
			{
				id: "canvas",
				title: t("切换右侧无限画布", "Toggle infinite canvas"),
				subtitle: t("规划步骤与结构依赖图", "Plan steps and visual task graph"),
				keywords: "canvas 画布 规划 脑图",
				shortcut: shortcuts.canvas,
				run: onToggleCanvas,
			},
			{
				id: "terminal",
				title: t("切换底部终端", "Toggle bottom terminal"),
				subtitle: t("显示或隐藏对话框下方的集成终端", "Show or hide integrated terminal"),
				keywords: "terminal shell 终端 命令行",
				shortcut: shortcuts.terminal,
				run: onToggleTerminal,
			},
			{
				id: "files",
				title: t("切换文件管理", "Toggle files panel"),
				subtitle: t("查看工作区文件树与 Git 改动", "Browse workspace files and git diff"),
				keywords: "files tree diff 文件 代码",
				shortcut: shortcuts.files,
				run: onToggleFiles,
			},
			{
				id: "content-search",
				title: t("搜索文件内容", "Search file contents"),
				subtitle: t("在当前工作区全文检索代码", "Grep across workspace files"),
				keywords: "search grep find 全文 搜索 代码",
				shortcut: shortcuts.contentSearch,
				run: onOpenContentSearch,
			},
			{
				id: "temp-chat",
				title: t("打开右侧临时会话", "Open temp side chat"),
				subtitle: t("不落盘的快速临时讨论", "Ephemeral side conversation"),
				keywords: "temp side chat 临时 会话",
				shortcut: shortcuts.tempChat,
				run: onOpenTempChat,
			},
			{
				id: "new-project",
				title: t("新建 / 打开项目目录", "Open project folder"),
				subtitle: t("选择本地目录加入工作台", "Add a local workspace folder"),
				keywords: "project folder workspace 新建 项目 目录",
				shortcut: shortcuts.newProject,
				run: onNewProject,
			},
			{
				id: "panel-models",
				title: t("打开模型配置面板", "Open Models panel"),
				keywords: "models providers api key 模型 服务商",
				run: () => onOpenMenuPanel("models"),
			},
			{
				id: "panel-skills",
				title: t("打开技能管理面板", "Open Skills panel"),
				keywords: "skills hub 技能 市场",
				run: () => onOpenMenuPanel("skills"),
			},
			{
				id: "panel-prompts",
				title: t("打开提示词模板库", "Open Prompt Templates"),
				keywords: "prompts templates 提示词 模板",
				run: () => onOpenMenuPanel("prompts"),
			},
			{
				id: "panel-cron",
				title: t("打开定时任务面板", "Open Cron jobs panel"),
				keywords: "cron schedule 定时 任务",
				run: () => onOpenMenuPanel("cron"),
			},
			{
				id: "panel-mcp",
				title: t("打开 MCP 服务面板", "Open MCP servers panel"),
				keywords: "mcp tools servers 服务",
				run: () => onOpenMenuPanel("mcp"),
			},
			{
				id: "panel-agents",
				title: t("打开角色面板", "Open Roles panel"),
				keywords: "agents roles subagents 角色 子代理",
				run: () => onOpenMenuPanel("agents"),
			},
			{
				id: "panel-voice",
				title: t("打开语音设置面板", "Open Voice panel"),
				keywords: "voice tts stt 语音 朗读",
				run: () => onOpenMenuPanel("voice"),
			},
			{
				id: "panel-uploads",
				title: t("打开附件面板", "Open Attachments"),
				keywords: "uploads files images attachments cleanup 上传 附件 图片 文件 清理",
				run: () => onOpenMenuPanel("uploads"),
			},
			{
				id: "panel-shares",
				title: t("打开分享面板", "Open Shares"),
				keywords: "shares links revoke snapshot 分享 链接 撤销 管理",
				run: () => onOpenMenuPanel("shares"),
			},
			{
				id: "panel-settings",
				title: t("打开工作台设置", "Open Settings"),
				keywords: "settings preferences theme shortcuts 设置 主题 快捷键",
				shortcut: shortcuts.settings,
				run: () => onOpenMenuPanel("settings"),
			},
			{
				id: "toggle-left",
				title: t("收起 / 展开左侧栏", "Toggle left sidebar"),
				keywords: "sidebar left 左侧栏 侧边栏",
				shortcut: shortcuts.toggleLeft,
				run: onToggleLeft,
			},
			{
				id: "toggle-right",
				title: t("收起 / 展开右侧栏", "Toggle right panel"),
				keywords: "panel right split 右侧栏 分栏",
				shortcut: shortcuts.toggleRight,
				run: onToggleRight,
			},
			{
				id: "cheat-sheet",
				title: t("查看快捷键速查表", "Show keyboard shortcuts"),
				keywords: "shortcuts keys help 快捷键 帮助",
				shortcut: shortcuts.cheatSheet,
				run: onToggleCheatSheet,
			},
		];

		for (const action of actions) {
			items.push({
				id: `action:${action.id}`,
				category: "action",
				title: action.title,
				subtitle: action.subtitle,
				keywords: action.keywords,
				shortcut: action.shortcut,
				run: action.run,
			});
		}

		return items;
	}, [
		snapshot,
		skills,
		shortcuts,
		activeConversationId,
		t,
		onSwitchSession,
		onStartSessionInProject,
		onSwitchEngine,
		onSwitchModel,
		onInsertSkill,
		onNewChat,
		onNewProject,
		onOpenTempChat,
		onToggleCanvas,
		onToggleTerminal,
		onToggleFiles,
		onOpenContentSearch,
		onToggleLeft,
		onToggleRight,
		onOpenMenuPanel,
		onToggleCheatSheet,
	]);

	const { groups, effectiveScope, term } = useMemo(
		() => filterPaletteGroups(allItems, query, scope),
		[allItems, query, scope],
	);

	const flatItems = useMemo(() => groups.flatMap((group) => group.items), [groups]);

	useEffect(() => {
		setCursor(0);
	}, [query, scope]);

	useEffect(() => {
		if (cursor >= flatItems.length && flatItems.length > 0) {
			setCursor(flatItems.length - 1);
		}
	}, [cursor, flatItems.length]);

	useEffect(() => {
		if (!open) return;
		const row = listRef.current?.querySelector<HTMLElement>(`[data-cmdp-index="${cursor}"]`);
		row?.scrollIntoView({ block: "nearest" });
	}, [cursor, open]);

	const executeItem = (item: PaletteItem | undefined) => {
		if (!item || item.disabled) return;
		onClose();
		item.run();
	};

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (composingRef.current || event.isComposing) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
				return;
			}
			if (event.key === "ArrowDown" || (event.ctrlKey && event.key.toLowerCase() === "n")) {
				if (flatItems.length === 0) return;
				event.preventDefault();
				event.stopPropagation();
				setCursor((prev) => (prev + 1) % flatItems.length);
				return;
			}
			if (event.key === "ArrowUp" || (event.ctrlKey && event.key.toLowerCase() === "p")) {
				if (flatItems.length === 0) return;
				event.preventDefault();
				event.stopPropagation();
				setCursor((prev) => (prev - 1 + flatItems.length) % flatItems.length);
				return;
			}
			if (event.key === "Tab") {
				event.preventDefault();
				event.stopPropagation();
				const currentIndex = SCOPES.findIndex((item) => item.id === scope);
				const delta = event.shiftKey ? -1 : 1;
				const next = SCOPES[(currentIndex + delta + SCOPES.length) % SCOPES.length];
				if (next) setScope(next.id);
				return;
			}
			if (event.key === "Enter") {
				const selected = flatItems[cursor];
				if (!selected) return;
				event.preventDefault();
				event.stopPropagation();
				executeItem(selected);
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [open, flatItems, cursor, scope, onClose]);

	if (!open) return null;

	const renderIcon = (item: PaletteItem) => {
		if (item.category === "engine" && item.iconSrc) {
			return <img className="cmdp-item-img" src={item.iconSrc} alt="" aria-hidden="true" />;
		}
		if (item.category === "project") {
			return <FolderIcon open={false} className="cmdp-item-svg" />;
		}
		if (item.category === "session") {
			return <ConversationIcon className="cmdp-item-svg" />;
		}
		if (item.category === "skill") {
			return <span className="cmdp-item-glyph mono">/</span>;
		}
		if (item.category === "model") {
			return <span className="cmdp-item-glyph">◆</span>;
		}
		return <span className="cmdp-item-glyph">›</span>;
	};

	let runningIndex = 0;

	return createPortal(
		<div
			className="cmdp-backdrop"
			role="presentation"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div
				className="cmdp-dialog"
				role="dialog"
				aria-modal="true"
				aria-label={t("命令面板", "Command palette")}
			>
				<div className="cmdp-head">
					<svg
						className="cmdp-search-icon"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						strokeWidth={1.6}
						strokeLinecap="round"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						<circle cx="7.2" cy="7.2" r="4.8" />
						<path d="m11 11 3.2 3.2" />
					</svg>
					<input
						ref={inputRef}
						type="text"
						className="cmdp-input"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						onCompositionStart={() => {
							composingRef.current = true;
						}}
						onCompositionEnd={() => {
							composingRef.current = false;
						}}
						placeholder={t(
							"搜索会话、项目、引擎、模型、技能或动作…（支持 > # @ / 前缀）",
							"Search sessions, projects, engines, models, skills, or actions… (> # @ /)",
						)}
						aria-label={t("搜索命令或目标", "Search commands or targets")}
					/>
					{query !== "" ? (
						<button
							type="button"
							className="cmdp-clear"
							onClick={() => {
								setQuery("");
								inputRef.current?.focus();
							}}
							title={t("清空", "Clear")}
							aria-label={t("清空搜索", "Clear search")}
						>
							✕
						</button>
					) : null}
					<kbd className="cmdp-esc mono">ESC</kbd>
				</div>

				<div className="cmdp-scopes" role="tablist" aria-label={t("按分类筛选", "Filter by category")}>
					{SCOPES.map((item) => {
						const active = effectiveScope === item.id;
						return (
							<button
								type="button"
								role="tab"
								aria-selected={active}
								key={item.id}
								className={`cmdp-scope${active ? " cmdp-scope-active" : ""}`}
								onClick={() => {
									setScope(item.id);
									inputRef.current?.focus();
								}}
							>
								{t(item.label, item.labelEn)}
							</button>
						);
					})}
				</div>

				<div className="cmdp-list" ref={listRef} role="listbox">
					{groups.length === 0 ? (
						<div className="cmdp-empty">
							{t("没有匹配项，试试换个关键词或切换分类", "No matches found — try another keyword or category")}
						</div>
					) : (
						groups.map((group) => {
							const groupLabel = CATEGORY_LABELS[group.category];
							return (
								<div className="cmdp-group" key={group.category}>
									<div className="cmdp-group-head">
										<span>{t(groupLabel.zh, groupLabel.en)}</span>
										<span className="cmdp-group-count mono">{group.items.length}</span>
									</div>
									{group.items.map((item) => {
										const index = runningIndex++;
										const selected = index === cursor;
										const comboLabel = item.shortcut ? formatCombo(item.shortcut, mac) : null;
										return (
											<button
												type="button"
												role="option"
												aria-selected={selected}
												disabled={item.disabled}
												key={item.id}
												data-cmdp-index={index}
												className={`cmdp-item${selected ? " cmdp-item-selected" : ""}${item.disabled ? " cmdp-item-disabled" : ""}`}
												onMouseMove={() => {
													if (cursor !== index) setCursor(index);
												}}
												onClick={() => executeItem(item)}
											>
												<span className="cmdp-item-icon" aria-hidden="true">
													{renderIcon(item)}
												</span>
												<span className="cmdp-item-body">
													<span className="cmdp-item-title">
														<HighlightText text={item.title} term={term} />
													</span>
													{item.subtitle ? (
														<span className="cmdp-item-sub">
															<HighlightText text={item.subtitle} term={term} />
														</span>
													) : null}
												</span>
												{item.badge ? (
													<span className={`cmdp-badge${item.active ? " cmdp-badge-active" : ""}`}>
														{item.badge}
													</span>
												) : null}
												{comboLabel ? <kbd className="cmdp-kbd mono">{comboLabel}</kbd> : null}
											</button>
										);
									})}
								</div>
							);
						})
					)}
				</div>

				<div className="cmdp-foot">
					<span>
						<kbd className="cmdp-foot-kbd mono">↑↓</kbd> {t("选择", "Navigate")}
					</span>
					<span>
						<kbd className="cmdp-foot-kbd mono">↵</kbd> {t("打开", "Run")}
					</span>
					<span>
						<kbd className="cmdp-foot-kbd mono">Tab</kbd> {t("切分类", "Filter")}
					</span>
					<span className="cmdp-foot-spacer" />
					<span className="cmdp-foot-prefixes mono">
						&gt; {t("动作", "Actions")} · # {t("会话", "Sessions")} · @ {t("项目", "Projects")} · / {t("技能", "Skills")}
					</span>
				</div>
			</div>
		</div>,
		document.body,
	);
}
