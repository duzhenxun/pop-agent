import { useState } from "react";
import type { PromptTemplate } from "../types.ts";
import { localizeTemplate, newChatTemplates } from "../templates-lib.ts";
import { useLanguage, useT } from "../use-language.ts";
import { TemplateEditor } from "./TemplateModals.tsx";

/**
 * 新会话空白页的招呼语 + 提示词卡片区（方案 B）：
 *  1. 招呼语「有什么我能帮你的吗？」紧跟在 Logo 下方居中，形成稳固的视觉锚点；
 *  2. 只画勾了「新会话显示」的模板，并按数量自适应居中（1 张单卡居中、2 张双卡对称、
 *     3 张及以上居中折行），彻底消除 1–2 张卡孤零零偏左的问题；
 *  3. 点击卡片直接填入输入框（与模板库一致），悬停右上角 ✏️ 进入编辑。
 */
export function NewChatTemplates({
	templates,
	conversationId,
	onFillDraft,
	hideGreeting = false,
}: {
	templates: PromptTemplate[];
	conversationId?: string | null;
	onFillDraft?: (text: string) => void;
	/** 桌面端「方案 C + B」居中布局里，招呼语画在输入框上方，这里只画输入框下方的模板卡片 */
	hideGreeting?: boolean;
}) {
	const t = useT();
	// 内置模板存了两份（中文原文 + 英文副本）：界面是英文就画英文那份（见 templates-lib）
	const { language } = useLanguage();
	const [editing, setEditing] = useState<PromptTemplate | null>(null);
	const shown = newChatTemplates(templates);
	const countMode = shown.length === 1 ? "single" : shown.length === 2 ? "pair" : "many";

	return (
		<>
			{hideGreeting ? null : (
				<p className="newchat-hello">{t("有什么我能帮你的吗？", "What can I help you with?")}</p>
			)}
			{shown.length > 0 ? (
				<div
					className="newchat-tpls"
					data-count={countMode}
					role="list"
					aria-label={t("提示词列表", "Prompt list")}
				>
					{shown.map((template) => {
						// 卡片上画的是**当前语言**那一份，但点进去编辑的仍是原始对象（编辑器自己再取一次）
						const localized = localizeTemplate(template, language);
						return (
							<div className="tpl-card newchat-tpl" role="listitem" key={template.id}>
								<button
									type="button"
									className="newchat-tpl-main"
									onClick={() => {
										if (onFillDraft) onFillDraft(localized.text);
										else setEditing(template);
									}}
									title={
										onFillDraft
											? t("点击填入输入框", "Click to fill input")
											: t("点击编辑", "Click to edit")
									}
								>
									<span className="tpl-icon" aria-hidden="true">
										{template.icon}
									</span>
									<span className="tpl-name">{localized.name}</span>
									<span className="tpl-desc">{localized.description}</span>
								</button>
								<button
									type="button"
									className="newchat-tpl-edit"
									onClick={(event) => {
										event.stopPropagation();
										setEditing(template);
									}}
									title={t("编辑模板", "Edit template")}
									aria-label={t(`编辑模板：${localized.name}`, `Edit template: ${localized.name}`)}
								>
									✏️
								</button>
							</div>
						);
					})}
				</div>
			) : null}
			{editing ? (
				<TemplateEditor
					template={editing}
					library={templates}
					conversationId={conversationId ?? null}
					onClose={() => setEditing(null)}
				/>
			) : null}
		</>
	);
}
