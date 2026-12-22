/**
 * 子代理模板的编辑表单（从 AgentsPanel 拆出：那个文件只负责模板列表与开关，运行记录在对话下方）。
 *
 * 字段与 md 文件一一对应：id / 显示名 / 描述 / 系统指令 / 工具白名单 / 模型 / 思考级别 / 最大轮次。
 * 保存走上行请求，落 `~/.pop-agent/agents/<id>.md`（见 server/subagents/profile-store.ts）。
 */
import { useEffect, useMemo, useState } from "react";
import { BotFace } from "../botface/BotFace.tsx";
import { hueForBotIdentity } from "../botface/agent.ts";
import { BOT_SHAPE_OPTIONS, shapeForBotIdentity } from "../botface/shapes.ts";
import { useAppSelector } from "../store.ts";
import { saveSubagentProfile } from "../ws.ts";
import { selectVisibleEngines } from "../engine-order.ts";
import { filterEnabledModels } from "../model-groups.ts";
import type { BotAvatar, BotWorkspaceMode, ModelOption, SubagentProfileView } from "../types.ts";
import { useLanguage, useT } from "../use-language.ts";
import { generateBotProfile } from "../bots/generate-profile.ts";
import { fetchEngineModels, getCachedEngineModels } from "../bots/engine-models.ts";

const TOOL_CHOICES = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const EMOJI_PRESETS = ["🤖", "📝", "🔍", "🛡️", "⚡", "🎨", "📊", "🧠"];
const ROLE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
type WorkspaceModeChoice = BotWorkspaceMode | "worktree";

function makeAutoRoleId(label: string, fallbackSuffix: string): string {
	const ascii = label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+|-+$/g, "")
		.slice(0, 48);
	if (ascii && ROLE_ID_RE.test(ascii)) return ascii;
	return `bot-${fallbackSuffix}`;
}

/** 编辑表单：一个模板的完整字段（保存后写 `~/.pop-agent/agents/<id>.md`） */
export function AgentsProfileForm({ profile, onClose }: { profile: SubagentProfileView; onClose: () => void }) {
	const t = useT();
	const { language } = useLanguage();
	const isNewProfile = profile.id.trim() === "";
	const [fallbackSuffix] = useState(() => `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`);
	const [idTouched, setIdTouched] = useState(!isNewProfile);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [aiIdea, setAiIdea] = useState("");
	const [generating, setGenerating] = useState(false);
	const [draft, setDraft] = useState<SubagentProfileView>(profile);
	const snapshot = useAppSelector((state) => state.snapshot);
	const selectedEngine = (draft.engine?.trim().toLowerCase() || "pi");
	const engineChoices = useMemo(() => {
		const visible = selectVisibleEngines(snapshot?.engines, {
			enabledEngines: snapshot?.settings.enabledEngines,
			engineOrder: snapshot?.settings.engineOrder,
			alwaysInclude: ["pi", selectedEngine],
		});
		if (visible.length === 0) {
			return [{ name: "pi", label: "Pi", badge: "Pi" }];
		}
		return visible;
	}, [snapshot?.engines, snapshot?.settings.enabledEngines, snapshot?.settings.engineOrder, selectedEngine]);

	const [fetchedModelsByEngine, setFetchedModelsByEngine] = useState<
		Record<string, { models: ModelOption[]; thinkingLevels: string[]; error?: string }>
	>(() => {
		const cached = getCachedEngineModels(selectedEngine);
		return cached ? { [selectedEngine]: cached } : {};
	});
	const [loadingModels, setLoadingModels] = useState(false);

	useEffect(() => {
		const alreadyHasInline =
			(selectedEngine === "pi" && (snapshot?.botModels?.length ?? 0) > 0) ||
			(selectedEngine === snapshot?.engine && (snapshot?.models?.length ?? 0) > 0);
		if (alreadyHasInline) return;
		const cached = getCachedEngineModels(selectedEngine);
		if (cached && cached.models.length > 0) {
			setFetchedModelsByEngine((prev) => ({ ...prev, [selectedEngine]: cached }));
			return;
		}
		let cancelled = false;
		setLoadingModels(true);
		void fetchEngineModels(selectedEngine, false).then((result) => {
			if (cancelled) return;
			setLoadingModels(false);
			setFetchedModelsByEngine((prev) => ({ ...prev, [selectedEngine]: result }));
		});
		return () => {
			cancelled = true;
		};
	}, [selectedEngine, snapshot?.engine, snapshot?.models?.length, snapshot?.botModels?.length]);

	const reloadSelectedEngineModels = () => {
		setLoadingModels(true);
		void fetchEngineModels(selectedEngine, true).then((result) => {
			setLoadingModels(false);
			setFetchedModelsByEngine((prev) => ({ ...prev, [selectedEngine]: result }));
		});
	};

	// 按所选 Agent 引擎展示其对应的可用模型列表（Pi 优先用 botModels，其他引擎用实时/缓存查询结果）
	const models = useMemo(() => {
		const fetched = fetchedModelsByEngine[selectedEngine]?.models ?? [];
		let rawList: ModelOption[] = [];
		if (selectedEngine === "pi") {
			rawList =
				fetched.length > 0
					? fetched
					: (snapshot?.botModels?.length ?? 0) > 0
						? (snapshot?.botModels ?? [])
						: snapshot?.engine === "pi"
							? (snapshot?.models ?? [])
							: [];
			return filterEnabledModels(rawList, snapshot?.enabledModels ?? []);
		}
		if (fetched.length > 0) {
			rawList = fetched;
		} else if (selectedEngine === snapshot?.engine) {
			rawList = snapshot?.models ?? [];
		}
		return rawList;
	}, [selectedEngine, fetchedModelsByEngine, snapshot?.botModels, snapshot?.models, snapshot?.engine, snapshot?.enabledModels]);

	const thinkingChoices = useMemo(() => {
		const fetched = fetchedModelsByEngine[selectedEngine]?.thinkingLevels ?? [];
		if (fetched.length > 0) return fetched;
		if (selectedEngine === snapshot?.engine && (snapshot?.thinkingLevels?.length ?? 0) > 0) {
			return snapshot?.thinkingLevels ?? [];
		}
		return ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	}, [selectedEngine, fetchedModelsByEngine, snapshot?.engine, snapshot?.thinkingLevels]);
	const engineModelError = fetchedModelsByEngine[selectedEngine]?.error;
	const knownProjects = useMemo(() => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const project of snapshot?.piProjects ?? []) {
			if (project.cwd && !seen.has(project.cwd)) {
				seen.add(project.cwd);
				out.push(project.cwd);
			}
		}
		if (snapshot?.files?.root && !seen.has(snapshot.files.root)) {
			out.unshift(snapshot.files.root);
		}
		return out;
	}, [snapshot?.piProjects, snapshot?.files?.root]);
	const [startersText, setStartersText] = useState(() => (profile.starterPrompts ?? []).join("\n"));
	const [skillsText, setSkillsText] = useState(() => (profile.skills ?? []).join(", "));
	const avatarKind: "botface" | "emoji" = draft.avatar?.kind === "emoji" ? "emoji" : "botface";
	const workspaceMode: WorkspaceModeChoice = (draft.workspaceMode as WorkspaceModeChoice | undefined) ?? "follow_active";
	const patch = (value: Partial<SubagentProfileView>) => setDraft((current) => ({ ...current, ...value }));
	const setAvatar = (next: BotAvatar) => {
		if (next.kind === "botface") {
			patch({ avatar: next, shape: next.shape });
		} else {
			patch({ avatar: next });
		}
	};
	const toggleTool = (tool: string) =>
		patch({
			tools: draft.tools.includes(tool) ? draft.tools.filter((item) => item !== tool) : [...draft.tools, tool],
		});
	const previewIdentity = draft.id.trim() || draft.label.trim() || "preview";
	const previewHue = hueForBotIdentity(previewIdentity);
	const previewShape = shapeForBotIdentity(draft.id.trim() || "preview", draft.label.trim(), draft.shape);
	const previewSigilSeed = draft.label.trim() || draft.id.trim() || "preview";
	const effectiveId = draft.id.trim() || (draft.label.trim() ? makeAutoRoleId(draft.label, fallbackSuffix) : "");
	const idInvalid = draft.id.trim() !== "" && !ROLE_ID_RE.test(draft.id.trim());
	const canAiGenerate =
		!generating &&
		!saving &&
		(aiIdea.trim() !== "" ||
			draft.label.trim() !== "" ||
			draft.description.trim() !== "" ||
			draft.systemPrompt.trim() !== "");

	const handleAiGenerate = async () => {
		if (!canAiGenerate) return;
		setGenerating(true);
		setSaveError(null);
		const result = await generateBotProfile({
			idea: aiIdea.trim(),
			label: draft.label.trim(),
			description: draft.description.trim(),
			soul: draft.soul?.trim() ?? "",
			systemPrompt: draft.systemPrompt.trim(),
			lang: language,
			conversationId: snapshot?.active.conversationId ?? null,
		});
		setGenerating(false);
		if (!result.ok) {
			setSaveError(result.message);
			return;
		}
		const gen = result.profile;
		setDraft((current) => {
			const nextLabel = current.label.trim() || gen.label || current.id;
			const nextId =
				!idTouched && !current.builtin
					? (gen.id && ROLE_ID_RE.test(gen.id) ? gen.id : makeAutoRoleId(nextLabel, fallbackSuffix))
					: current.id;
			return {
				...current,
				label: nextLabel,
				id: nextId,
				description: gen.description || current.description,
				soul: gen.soul || current.soul,
				systemPrompt: gen.systemPrompt || current.systemPrompt,
				starterPrompts: gen.starterPrompts.length > 0 ? gen.starterPrompts : current.starterPrompts,
			};
		});
		if (gen.starterPrompts.length > 0) {
			setStartersText(gen.starterPrompts.join("\n"));
		}
	};

	return (
		<div className="agents-form">
			<div className="bot-ai-gen-bar">
				<input
					className="bot-ai-gen-input"
					value={aiIdea}
					disabled={generating}
					onChange={(event) => {
						setAiIdea(event.target.value);
						setSaveError(null);
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							void handleAiGenerate();
						}
					}}
					placeholder={t(
						"输入一句话想法（或先填下面名称），AI 自动补全简介、SOUL、系统指令与开场白…",
						"Describe this role in one line (or fill name below) to auto-generate persona, instructions & starters…",
					)}
				/>
				<button
					type="button"
					className="btn btn-tiny bot-ai-gen-btn"
					disabled={!canAiGenerate}
					title={t(
						"根据上方想法或已填名称/草稿，一键补全简介、SOUL、系统指令与快捷开场白",
						"Auto-fill description, SOUL, system instructions, and starter prompts from your idea or name",
					)}
					onClick={() => void handleAiGenerate()}
				>
					{generating ? t("✨ 生成中…", "✨ Generating…") : t("✨ AI 生成", "✨ AI Generate")}
				</button>
			</div>

			<div className="agents-form-row">
				<label className="agents-field">
					<span>{t("显示名称（支持中文）", "Display name")}</span>
					<input
						value={draft.label}
						onChange={(event) => {
							const nextLabel = event.target.value;
							setSaveError(null);
							setDraft((current) => ({
								...current,
								label: nextLabel,
								...(!idTouched && !current.builtin
									? { id: nextLabel.trim() ? makeAutoRoleId(nextLabel, fallbackSuffix) : "" }
									: {}),
							}));
						}}
						placeholder={t("日报助手 / 后端架构师 / 审校专家", "Daily Assistant / Architect / Reviewer")}
					/>
				</label>
				<label className="agents-field">
					<span>{t("英文标识 ID（自动生成，可改）", "Role ID (auto-generated, ASCII)")}</span>
					<input
						value={draft.id}
						disabled={draft.builtin}
						onChange={(event) => {
							setIdTouched(true);
							setSaveError(null);
							patch({ id: event.target.value });
						}}
						placeholder={`bot-${fallbackSuffix}`}
					/>
					{idInvalid ? (
						<span className="agents-field-error">
							{t(
								"ID 仅支持英文字母、数字与 . _ -（不能含中文或空格）；留空将自动生成",
								"ID must start with a letter/digit and only use a-z, 0-9, . _ - (leave empty to auto-generate)",
							)}
						</span>
					) : null}
				</label>
			</div>

			<div className="agents-role-switches">
				<label
					className={`agents-switch-pill${draft.showInSidebar === true ? " is-checked" : ""}`}
					title={t(
						"勾选后出现在左侧直聊区块，可直接常驻对话，且不受顶栏切换引擎影响",
						"Show in the left sidebar for direct chat (unaffected by switching top-bar engine)",
					)}
				>
					<input
						type="checkbox"
						checked={draft.showInSidebar === true}
						onChange={(event) => patch({ showInSidebar: event.target.checked })}
					/>
					<span>{t("显示在左侧直聊", "Show in sidebar")}</span>
				</label>
				<label
					className={`agents-switch-pill${draft.allowAsSubagent !== false ? " is-checked" : ""}`}
					title={t(
						"勾选后主对话的总指挥可将其委派为子代理执行任务",
						"Allow the main conversation orchestrator to delegate tasks to this role as a subagent",
					)}
				>
					<input
						type="checkbox"
						checked={draft.allowAsSubagent !== false}
						onChange={(event) => patch({ allowAsSubagent: event.target.checked })}
					/>
					<span>{t("允许作为子代理委派", "Allow as subagent")}</span>
				</label>
			</div>

			<div className="agents-field">
				<span>{t("外观头像", "Avatar")}</span>
				<div className="agents-avatar-card">
					{avatarKind === "botface" ? (
						<div className="agents-shape-preview agents-avatar-preview" aria-hidden="true">
							<BotFace
								state="idle"
								hue={previewHue}
								shape={previewShape}
								sigilSeed={previewSigilSeed}
								size={42}
								trackPointer={false}
								clickable
							/>
						</div>
					) : (
						<input
							className="agents-emoji-input agents-avatar-preview"
							value={draft.avatar?.kind === "emoji" ? draft.avatar.value : "🤖"}
							maxLength={4}
							aria-label={t("自定义 Emoji 头像", "Custom emoji avatar")}
							onChange={(event) => setAvatar({ kind: "emoji", value: event.target.value })}
							placeholder="🤖"
						/>
					)}
					<div className="agents-avatar-mode" role="tablist" aria-label={t("头像类型", "Avatar type")}>
						<button
							type="button"
							role="tab"
							aria-selected={avatarKind === "botface"}
							className={`agents-avatar-mode-btn${avatarKind === "botface" ? " is-selected" : ""}`}
							onClick={() => setAvatar({ kind: "botface", shape: previewShape })}
						>
							{t("星核几何", "BotFace")}
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={avatarKind === "emoji"}
							className={`agents-avatar-mode-btn${avatarKind === "emoji" ? " is-selected" : ""}`}
							onClick={() =>
								setAvatar({
									kind: "emoji",
									value: draft.avatar?.kind === "emoji" ? draft.avatar.value : "🤖",
								})
							}
						>
							Emoji
						</button>
					</div>
					{avatarKind === "botface" ? (
						<div className="agents-shape-pills agents-avatar-options" role="radiogroup" aria-label={t("核心几何轮廓", "Core geometric shape")}>
							{BOT_SHAPE_OPTIONS.map((opt) => {
								const selected = previewShape === opt.id;
								return (
									<button
										key={opt.id}
										type="button"
										role="radio"
										aria-checked={selected}
										className={`agents-shape-pill${selected ? " is-selected" : ""}`}
										onClick={() => setAvatar({ kind: "botface", shape: opt.id })}
									>
										{t(opt.zh, opt.en)}
									</button>
								);
							})}
						</div>
					) : (
						<div className="agents-shape-pills agents-avatar-options" role="radiogroup" aria-label={t("预设 Emoji", "Preset emojis")}>
							{EMOJI_PRESETS.map((em) => (
								<button
									key={em}
									type="button"
									role="radio"
									aria-checked={draft.avatar?.kind === "emoji" && draft.avatar.value === em}
									className={`agents-shape-pill agents-emoji-pill${draft.avatar?.kind === "emoji" && draft.avatar.value === em ? " is-selected" : ""}`}
									onClick={() => setAvatar({ kind: "emoji", value: em })}
								>
									{em}
								</button>
							))}
						</div>
					)}
				</div>
			</div>

			<label className="agents-field">
				<span>
					{t("描述（模型靠它决定什么时候用谁）", "Description (the model uses it to decide when to use which)")}
				</span>
				<input
					value={draft.description}
					onChange={(event) => patch({ description: event.target.value })}
					placeholder={t(
						"竞品调研 / 方案评审 / 数据核验：给出有依据的发现与明确结论",
						"Research / plan review / data verification: evidence-backed findings and clear conclusions",
					)}
				/>
			</label>

			<label className="agents-field">
				<span>{t("独立人设与风格（SOUL.md，可选）", "Persona & style (SOUL.md, optional)")}</span>
				<span className="agents-field-sub">
					{t(
						"独立保存于 ~/.pop-agent/agents/<id>/SOUL.md，定义性格、表达姿态与工作原则，与具体任务指令解耦",
						"Saved separately at ~/.pop-agent/agents/<id>/SOUL.md — defines personality, voice, and working principles, decoupled from task instructions",
					)}
				</span>
				<textarea
					value={draft.soul ?? ""}
					onChange={(event) => patch({ soul: event.target.value })}
					rows={4}
					placeholder={t(
						"例：冷静克制、先给结论再列证据；质疑未经核实的假设；行文简明直白，不堆砌套话…",
						"e.g. Calm and concise, lead with conclusions then evidence; challenge unverified assumptions; avoid fluff…",
					)}
				/>
			</label>

			<label className="agents-field">
				<span>{t("系统指令", "System instructions")}</span>
				<textarea
					value={draft.systemPrompt}
					onChange={(event) => patch({ systemPrompt: event.target.value })}
					rows={8}
					placeholder={t(
						"定义这个角色的视角、产出格式与约束边界（如：只读分析、引用具体来源、给出可执行建议…）",
						"Define this role's perspective, deliverable format, and boundaries (e.g. read-only analysis, cite concrete evidence, give actionable recommendations…)",
					)}
				/>
			</label>

			<div className="agents-field">
				<span>{t("工具", "Tools")}</span>
				<div className="agents-tools">
					{TOOL_CHOICES.map((tool) => {
						const checked = draft.tools.includes(tool);
						return (
							<label key={tool} className={`agents-tool${checked ? " is-checked" : ""}`}>
								<input type="checkbox" checked={checked} onChange={() => toggleTool(tool)} />
								<span>{tool}</span>
							</label>
						);
					})}
				</div>
				{selectedEngine !== "pi" ? (
					<span className="agents-hint">
						{t(
							"注：非 Pi 外部引擎由各自沙箱与审批机制控制，上述逐工具白名单仅对 Pi 引擎硬拦截生效",
							"Note: External engines use their own sandbox/approval policies; per-tool allowlists strictly apply to Pi.",
						)}
					</span>
				) : null}
			</div>

			<div className="agents-form-row agents-engine-model-row">
				<label className="agents-field">
					<span>{t("执行引擎", "Engine")}</span>
					<select
						value={selectedEngine}
						onChange={(event) => {
							const nextEngine = event.target.value.trim().toLowerCase() || "pi";
							// 切换引擎时清空旧模型（避免跨引擎携带无效 model id）
							patch({ engine: nextEngine, model: undefined });
						}}
					>
						{engineChoices.map((eng) => (
							<option key={eng.name} value={eng.name}>
								{eng.label} ({eng.badge || eng.name})
							</option>
						))}
					</select>
				</label>
				<div className="agents-field">
					<span>{t("模型（留空 = 跟随引擎默认）", "Model (empty = engine default)")}</span>
					<div className="agents-model-select-row">
						<select
							value={draft.model ?? ""}
							disabled={loadingModels && models.length === 0}
							onChange={(event) => patch({ model: event.target.value || undefined })}
						>
							<option value="">
								{loadingModels && models.length === 0
									? t("正在拉取该引擎模型…", "Loading models…")
									: t("跟随该引擎默认模型", "Follow engine default")}
							</option>
							{draft.model && !models.some((m) => m.id === draft.model) ? (
								<option value={draft.model}>{draft.model}</option>
							) : null}
							{models.map((model) => (
								<option key={model.id} value={model.id}>
									{model.label}
								</option>
							))}
						</select>
						<button
							type="button"
							className="btn agents-model-refresh-btn"
							disabled={loadingModels}
							title={t("刷新当前所选引擎的模型列表", "Refresh models for selected engine")}
							aria-label={t("刷新模型列表", "Refresh models")}
							onClick={reloadSelectedEngineModels}
						>
							{loadingModels ? "…" : "↻"}
						</button>
					</div>
					{engineModelError && models.length === 0 ? (
						<span className="agents-field-error">
							{t(`未取到模型列表（${engineModelError}），保存后仍将按引擎默认模型运行`, `Failed to load models (${engineModelError}); engine default will be used.`)}
						</span>
					) : null}
				</div>
			</div>

			<div className="agents-form-row">
				<label className="agents-field">
					<span>{t("思考级别", "Thinking level")}</span>
					<select
						value={draft.thinking ?? ""}
						onChange={(event) => patch({ thinking: event.target.value || undefined })}
					>
						<option value="">{t("跟随默认", "Follow the default")}</option>
						{thinkingChoices.map((level) => (
							<option key={level} value={level}>
								{level}
							</option>
						))}
					</select>
				</label>
				<label className="agents-field agents-field-narrow">
					<span>{t("最大轮次", "Max turns")}</span>
					<input
						type="number"
						min={1}
						max={200}
						value={draft.maxTurns ?? ""}
						onChange={(event) => patch({ maxTurns: Number(event.target.value) || undefined })}
					/>
				</label>
			</div>

			<div className="agents-form-row">
				<label className="agents-field">
					<span>{t("工作目录策略", "Working folder policy")}</span>
					<select
						value={workspaceMode}
						onChange={(event) => {
							const nextMode = event.target.value as WorkspaceModeChoice;
							patch({
								workspaceMode: nextMode as BotWorkspaceMode,
								...(nextMode === "fixed" && !draft.workspace && knownProjects[0] ? { workspace: knownProjects[0] } : {}),
							});
						}}
					>
						<option value="follow_active">{t("跟随当前活跃项目", "Follow active project")}</option>
						<option value="fixed">{t("绑定固定目录", "Bind fixed folder")}</option>
						<option value="worktree">{t("独立 Worktree", "Isolated Worktree")}</option>
						<option value="none">{t("不绑定项目（通用角色）", "No project folder (general role)")}</option>
					</select>
				</label>
				{workspaceMode === "fixed" || workspaceMode === "worktree" ? (
					<label className="agents-field">
						<span>
							{workspaceMode === "worktree"
								? t("基础仓库目录（可选）", "Base repository folder (optional)")
								: t("固定工作目录", "Fixed folder path")}
						</span>
						<input
							list="bot-workspace-options"
							value={draft.workspace ?? ""}
							onChange={(event) => patch({ workspace: event.target.value })}
							placeholder={
								workspaceMode === "worktree"
									? t("/path/to/repo（留空则基于当前活跃仓库）", "/path/to/repo (empty = active repo)")
									: "/path/to/project"
							}
						/>
						<datalist id="bot-workspace-options">
							{knownProjects.map((cwd) => (
								<option key={cwd} value={cwd} />
							))}
						</datalist>
						{workspaceMode === "worktree" ? (
							<span className="agents-hint">
								{t(
									"每次新对话自动从此 Git 仓库创建隔离 Worktree（留空则基于当前活跃仓库）。",
									"Each new conversation auto-creates an isolated git worktree from this repo (or from the active repo if empty).",
								)}
							</span>
						) : null}
					</label>
				) : null}
			</div>

			<div className="agents-form-row">
				<label className="agents-field">
					<span>{t("优先技能（逗号分隔，可选）", "Preferred skills (comma-separated, optional)")}</span>
					<input
						value={skillsText}
						onChange={(event) => setSkillsText(event.target.value)}
						placeholder="inke-act-daily-report, dingtalk-chat"
					/>
				</label>
			</div>

			{draft.showInSidebar ? (
				<label className="agents-field">
					<span>{t("快捷开场白（每行一条，最多 4 条，可选）", "Starter prompts (one per line, up to 4, optional)")}</span>
					<textarea
						value={startersText}
						onChange={(event) => setStartersText(event.target.value)}
						rows={3}
						placeholder={t(
							"帮我整理今天的项目进展与风险\n帮我审查当前分支的代码改动",
							"Summarize today's progress and risks\nReview changes on the current branch",
						)}
					/>
				</label>
			) : null}

			{saveError ? <div className="agents-form-error">{saveError}</div> : null}

			<div className="agents-form-actions">
				<span className="agents-hint">
					{draft.builtin
						? t(
								"内置角色：保存会生成一个同名用户文件（可再改回来）",
								"Built-in role: saving creates a user file with the same name (you can revert later)",
							)
						: t(
								"保存落盘到 ~/.pop-agent/agents/<id>.md，新对话及下轮回复自动生效",
								"Saved to ~/.pop-agent/agents/<id>.md; applies automatically to new & next turns",
							)}
				</span>
				<div className="agents-form-action-btns">
					<button type="button" className="btn btn-tiny" disabled={saving} onClick={onClose}>
						{t("取消", "Cancel")}
					</button>
					<button
						type="button"
						className="btn btn-tiny btn-primary"
						disabled={saving || effectiveId === "" || idInvalid || draft.systemPrompt.trim() === ""}
						onClick={async () => {
							const finalId = draft.id.trim() || makeAutoRoleId(draft.label, fallbackSuffix);
							if (!ROLE_ID_RE.test(finalId)) {
								setSaveError(
									t(
										"英文标识 ID 格式不合法：只能用英文字母、数字与 . _ -（≤64 字符）",
										"Invalid ID: use letters, digits, and . _ - only (<=64 chars)",
									),
								);
								return;
							}
							setSaving(true);
							setSaveError(null);
							const parsedSkills = skillsText
								.split(/[,，]/)
								.map((s) => s.trim())
								.filter(Boolean);
							const parsedStarters = startersText
								.split(/\r?\n/)
								.map((s) => s.trim())
								.filter(Boolean)
								.slice(0, 4);
							const reply = await saveSubagentProfile({
								...draft,
								id: finalId,
								label: draft.label.trim() || finalId,
								engine: selectedEngine,
								soul: draft.soul ?? "",
								shape: draft.shape || undefined,
								workspaceMode: workspaceMode as BotWorkspaceMode,
								...((workspaceMode === "fixed" || workspaceMode === "worktree") && draft.workspace?.trim()
									? { workspace: draft.workspace.trim() }
									: { workspace: undefined }),
								skills: parsedSkills,
								starterPrompts: parsedStarters,
							});
							setSaving(false);
							if (!reply.ok) {
								setSaveError(reply.message || t("保存失败，请检查输入", "Failed to save"));
								return;
							}
							onClose();
						}}
					>
						{saving ? t("保存中…", "Saving…") : t("保存", "Save")}
					</button>
				</div>
			</div>
		</div>
	);
}
