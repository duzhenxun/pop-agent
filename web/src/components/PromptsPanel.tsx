import { useState } from "react";
import { focusComposer } from "../composer-focus.ts";
import { interruptSpeechForSend } from "../speech-control.ts";
import { setDraft, useAppSelector } from "../store.ts";
import {
	isBuiltin,
	localizePhrase,
	localizeTemplate,
	removeTemplate,
	setNewChatShown,
	visibleTemplates,
} from "../templates-lib.ts";
import type { PromptTemplate, QuickPhrase } from "../types.ts";
import { COMPOSER_ITEM_KEY, COMPOSER_TOGGLES, composerItemDefault } from "../ui-prefs.ts";
import { useLanguage, useT } from "../use-language.ts";
import { usePrefFlags } from "../use-pref-flags.ts";
import { createSessionAndSend, generateTemplatePrompt, sendMessage, setSettings } from "../ws.ts";

/**
 * 提示词整页视图：与「设置 / 模型 / 技能 / 定时任务 / MCP」同级。
 * 包含提示词模板库、页内新建/编辑模板以及快捷指令管理，不再使用独立弹窗。
 */
export function PromptsPanel({ onClose }: { onClose: () => void }) {
	const t = useT();
	const { language } = useLanguage();
	const snapshot = useAppSelector((state) => state.snapshot);
	const newSession = useAppSelector((state) => state.newSession);
	const templates = snapshot?.settings.templates ?? [];
	const phrases = snapshot?.settings.quickPhrases ?? [];
	const running = snapshot?.running !== null && snapshot?.running !== undefined;
	const conversationId = snapshot?.active.conversationId ?? null;

	const [editing, setEditing] = useState<{ template: PromptTemplate | null } | null>(null);
	const [composerShown, setComposerShown] = usePrefFlags(COMPOSER_TOGGLES, COMPOSER_ITEM_KEY, composerItemDefault);
	const [newPhrase, setNewPhrase] = useState("");

	const fillAndClose = (text: string) => {
		setDraft(text);
		onClose();
		requestAnimationFrame(() => focusComposer());
	};

	const insertTemplate = (template: PromptTemplate) => {
		const { text } = localizeTemplate(template, language);
		fillAndClose(`${text}${text.endsWith("\n") ? "" : "\n"}`);
	};

	const handleQuickPhrase = (phrase: string, mode: "send" | "fill") => {
		if (mode === "fill") {
			fillAndClose(phrase);
			return;
		}
		if (running) return;
		interruptSpeechForSend("now");
		if (newSession) {
			createSessionAndSend(phrase, undefined, "now", newSession.workspace ?? undefined, {
				ephemeral:
					!newSession.botId &&
					!newSession.groupId &&
					newSession.ephemeral &&
					snapshot?.engineCapabilities.ephemeralChat === true,
				...(newSession.model ? { model: newSession.model } : {}),
				...(newSession.botId ? { botId: newSession.botId } : {}),
				...(!newSession.botId && newSession.groupId ? { groupId: newSession.groupId } : {}),
				...((newSession.botId || newSession.groupId) && newSession.setAsPrimary ? { setAsPrimary: true } : {}),
			});
		} else {
			sendMessage(phrase, undefined, "now");
		}
		onClose();
	};

	const addPhrase = () => {
		const value = newPhrase.trim();
		if (value === "") return;
		const entry: QuickPhrase = language === "en" ? { text: value, textEn: value } : { text: value };
		setSettings({ quickPhrases: [...phrases, entry] });
		setNewPhrase("");
	};

	const removePhrase = (index: number) => {
		setSettings({ quickPhrases: phrases.filter((_, i) => i !== index) });
	};

	if (editing) {
		return (
			<InlineTemplateEditor
				template={editing.template}
				library={templates}
				conversationId={conversationId}
				onBack={() => setEditing(null)}
				onFill={(filledText) => {
					setEditing(null);
					fillAndClose(`${filledText}\n`);
				}}
			/>
		);
	}

	return (
		<div className="settings-stack prompts-page">
			<section className="settings-panel">
				<div className="settings-head prompts-page-head">
					<span>{t("提示词模板", "Prompt templates")}</span>
					<span className="settings-sub">{t(`共 ${visibleTemplates(templates).length} 个`, `${visibleTemplates(templates).length} templates`)}</span>
					<div className="prompts-page-actions">
						<button type="button" className="btn btn-tiny btn-primary" onClick={() => setEditing({ template: null })}>
							＋ {t("新建模板", "New template")}
						</button>
						<button type="button" className="btn btn-tiny" onClick={() => setSettings({ templates: null })}>
							↺ {t("恢复默认模板", "Restore defaults")}
						</button>
					</div>
				</div>
				<div className="settings-hint">
					{t(
						"点击卡片直接填入输入框，✏️ 可编辑或删除，也能新增自己的模板；勾选「新会话显示」的卡片才会出现在新会话空白页",
						"Click a card to put it in the input; ✏️ to edit or delete, and you can add your own. Only checked cards show on a new session page",
					)}
				</div>

				<div className="tpl-grid prompts-page-grid">
					{visibleTemplates(templates).map((template) => {
						const shown = localizeTemplate(template, language);
						return (
							<div className="tpl-card" key={template.id}>
								<button
									type="button"
									className="tpl-card-main"
									onClick={() => insertTemplate(template)}
									title={shown.description || shown.name}
								>
									<span className="tpl-icon" aria-hidden="true">
										{template.icon}
									</span>
									<span className="tpl-name">{shown.name}</span>
									<span className="tpl-desc">{shown.description}</span>
								</button>
								<button
									type="button"
									className="tpl-edit"
									onClick={() => setEditing({ template })}
									title={t("编辑", "Edit")}
								>
									✏️
								</button>
								<label
									className="tpl-card-show"
									title={t(
										"勾上：新会话空白页会出现这张卡（不勾也还在提示词页里）",
										"Checked: this card shows on a new session page (unchecked, it stays in the prompts page)",
									)}
								>
									<input
										type="checkbox"
										checked={template.showInNewChat !== false}
										onChange={(event) =>
											setSettings({ templates: setNewChatShown(templates, template.id, event.target.checked) })
										}
									/>
									{t("新会话显示", "On new session")}
								</label>
							</div>
						);
					})}
				</div>
			</section>

			<section className="settings-panel">
				<div className="settings-head">
					<span>{t("快捷指令", "Quick commands")}</span>
					<label
						className="tpl-check"
						title={t(
							"勾上：输入框上方多出一排快捷指令，点一下直接发送（等同设置 → 对话窗口里的同一项）",
							"Checked: a row of quick commands appears above the input; click one to send it (same switch as Settings → Chat)",
						)}
					>
						<input
							type="checkbox"
							checked={composerShown.quick}
							onChange={(event) => setComposerShown("quick", event.target.checked)}
						/>
						{t("在会话中显示", "Show in the conversation")}
					</label>
					<span className="topbar-spacer" />
					<span className="settings-sub">{t("改完自动保存", "Saved automatically")}</span>
				</div>

				<div className="tpl-quick-chips">
					{phrases.map((phrase, index) => {
						const shownPhrase = localizePhrase(phrase, language);
						if (!shownPhrase) return null;
						return (
							<span className="quick-chip tpl-quick-chip" key={phrase.text + index}>
								<button
									type="button"
									className="tpl-quick-send"
									disabled={running}
									title={t(
										`${shownPhrase}（点击直接发送 · Shift+点击只填入）`,
										`${shownPhrase} (click to send · Shift+click to fill in)`,
									)}
									onClick={(event) => handleQuickPhrase(shownPhrase, event.shiftKey ? "fill" : "send")}
								>
									{shownPhrase}
								</button>
								<button
									type="button"
									className="tpl-quick-x"
									title={t("删除这条", "Delete this one")}
									aria-label={t("删除这条", "Delete this one")}
									onClick={() => removePhrase(index)}
								>
									×
								</button>
							</span>
						);
					})}
					<span className="tpl-quick-add">
						<input
							className="settings-input tpl-quick-input"
							value={newPhrase}
							placeholder={t("添加一条快捷指令…", "Add a quick command…")}
							maxLength={200}
							onChange={(event) => setNewPhrase(event.target.value)}
							onKeyDown={(event) => {
								if (event.key !== "Enter") return;
								event.preventDefault();
								addPhrase();
							}}
						/>
						<button type="button" className="btn btn-tiny" onClick={addPhrase} disabled={newPhrase.trim() === ""}>
							{t("添加", "Add")}
						</button>
					</span>
				</div>
			</section>
		</div>
	);
}

/** 页内新建 / 编辑提示词模板，直接在当前页面切换，不叠第二层弹窗 */
function InlineTemplateEditor({
	template,
	library,
	conversationId,
	onBack,
	onFill,
}: {
	template: PromptTemplate | null;
	library: PromptTemplate[];
	conversationId: string | null;
	onBack: () => void;
	onFill: (text: string) => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	const shownTemplate = template ? localizeTemplate(template, language) : null;
	const [name, setName] = useState(shownTemplate?.name ?? "");
	const [description, setDescription] = useState(shownTemplate?.description ?? "");
	const [text, setText] = useState(shownTemplate?.text ?? "");
	const [error, setError] = useState<string | null>(null);
	const [generating, setGenerating] = useState(false);
	const [previous, setPrevious] = useState<string | null>(null);

	const generate = async () => {
		setError(null);
		setGenerating(true);
		const result = await generateTemplatePrompt({ name, description, text, conversationId });
		setGenerating(false);
		if (!result.ok) {
			setError(result.message);
			return;
		}
		setPrevious(text);
		setText(result.text);
	};

	const buildNext = (): PromptTemplate[] | null => {
		if (name.trim() === "" || text.trim() === "") {
			setError(t("标题和提示词都要填", "Both the title and the prompt are required"));
			return null;
		}
		const draft: PromptTemplate = {
			id: template?.id ?? `tpl-${Date.now().toString(36)}`,
			name: name.trim(),
			description: description.trim(),
			icon: template?.icon ?? "✳️",
			text: text.trim(),
			...(template?.showInNewChat === false ? { showInNewChat: false } : {}),
		};
		return template ? library.map((item) => (item.id === template.id ? draft : item)) : [...library, draft];
	};

	return (
		<div className="settings-stack prompts-editor-stack">
			<section className="settings-panel prompts-editor">
				<div className="tpl-head">
					<button type="button" className="btn btn-tiny" onClick={onBack}>
						← {t("返回列表", "Back to list")}
					</button>
					<span className="tpl-icon" aria-hidden="true">
						{template?.icon ?? "✳️"}
					</span>
					{template && isBuiltin(template) ? <span className="tpl-badge">{t("内置", "Built-in")}</span> : null}
					<strong className="tpl-title">
						{template ? t("编辑提示词模板", "Edit a prompt template") : t("新建提示词模板", "New prompt template")}
					</strong>
				</div>

				<label className="tpl-field">
					<span className="tpl-label">{t("标题", "Title")}</span>
					<input
						className="settings-input tpl-input"
						value={name}
						onChange={(event) => setName(event.target.value)}
						placeholder={t("例：仓库初始化", "e.g. bootstrapping a repo")}
					/>
				</label>

				<label className="tpl-field">
					<span className="tpl-label">{t("说明", "Description")}</span>
					<input
						className="settings-input tpl-input"
						value={description}
						onChange={(event) => setDescription(event.target.value)}
						placeholder={t("一句话：这个模板用来做什么", "One line: what this template is for")}
					/>
				</label>

				<div className="tpl-field tpl-field-grow">
					<div className="tpl-label-row">
						<label className="tpl-label" htmlFor="prompts-editor-text">
							{t("提示词", "Prompt")}
						</label>
						<span className="topbar-spacer" />
						{previous !== null ? (
							<button
								type="button"
								className="btn btn-tiny"
								onClick={() => {
									setText(previous);
									setPrevious(null);
								}}
							>
								↶ {t("撤销", "Undo")}
							</button>
						) : null}
						<button
							type="button"
							className="btn btn-tiny"
							disabled={generating}
							onClick={() => void generate()}
							title={t(
								"根据标题、说明和已有草稿，写一份标准提示词（会覆盖当前正文，可撤销）",
								"Write a standard prompt from the title, description and draft (replaces the prompt; undo available)",
							)}
						>
							✨ {generating ? t("生成中…", "Generating…") : t("AI 生成", "Generate with AI")}
						</button>
					</div>
					<textarea
						id="prompts-editor-text"
						className="settings-input tpl-textarea"
						value={text}
						onChange={(event) => {
							setText(event.target.value);
							setPrevious(null);
						}}
						placeholder={t(
							"写清楚要 agent 做什么、输出什么、不做什么",
							"Be explicit about what the agent should do, output, and not do",
						)}
					/>
				</div>

				{error ? <div className="tpl-error">{error}</div> : null}

				<div className="tpl-foot tpl-foot-editor">
					{template ? (
						<button
							type="button"
							className="btn btn-tiny btn-danger"
							title={
								isBuiltin(template)
									? t(
											"内置模板只是隐藏，点「恢复默认模板」就能复原",
											"A built-in template is only hidden; use “Restore defaults” to bring it back",
										)
									: t("自建模板会被彻底删除", "A template you created is deleted permanently")
							}
							onClick={() => {
								setSettings({ templates: removeTemplate(library, template.id) });
								onBack();
							}}
						>
							🗑 {t("移出模板库", "Remove from library")}
							{isBuiltin(template) ? t("（可恢复）", " (recoverable)") : ""}
						</button>
					) : null}
					<span className="topbar-spacer" />
					<button
						type="button"
						className="btn btn-tiny"
						onClick={() => {
							const next = buildNext();
							if (!next) return;
							setSettings({ templates: next });
							onBack();
						}}
					>
						{t("保存修改", "Save changes")}
					</button>
					<button
						type="button"
						className="btn btn-tiny btn-primary"
						onClick={() => {
							const next = buildNext();
							if (!next) return;
							setSettings({ templates: next });
							onFill(text.trim());
						}}
					>
						{t("填入输入框", "Fill the input")}
					</button>
				</div>
			</section>
		</div>
	);
}
