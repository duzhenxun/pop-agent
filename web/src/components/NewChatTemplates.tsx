import { useState } from "react";
import type { PromptTemplate } from "../types.ts";
import { localizeTemplate, newChatTemplates } from "../templates-lib.ts";
import { useLanguage, useT } from "../use-language.ts";
import { TemplateEditor } from "./TemplateModals.tsx";

/**
 * 新会话空白页的提示词列表：替换原来的招呼语。
 * 每张卡片就是一个模板，**点击直接进入编辑**（不是填入）。
 *
 * 2026-12-05 起两条规矩（用户当天两次点名）：
 *  1. 只画**勾了「新会话显示」**的模板（勾选在提示词弹窗里，默认全勾）—— 模板库越攒越多，
 *     十几张卡铺满整页反而没人看；
 *  2. 一个都没勾时这里不画卡片，改画一句大字「有什么我能帮你的吗？」
 *     （用户原话：「放在 logo 下面」，位置天然对：本组件就排在 `NewChatMeta` 下面）。
 *  3. **有卡片时这句招呼语也画**，落在卡片下面那条空白里（用户 2026-12-05 圈的就是这块），
 *     样式用 `.newchat-hello-under` 加一段上留白 —— 卡片墙本身就是「能干什么」，
 *     下面接一句「有什么我能帮你的吗？」正好把这一问交回给输入框。
 *
 * 「＋新建模板」那张卡**也去掉了**（用户：「这个不要」）—— 它不是模板，却占着模板墙里的一个格子，
 * 勾掉一堆模板之后它就孤零零杵在那儿。新建模板的主入口是输入框上方那颗「✏️ 提示词」，
 * 弹窗里那张「＋新建模板」一直都在（那也是唯一能让新模板被勾选的地方）。
 */
export function NewChatTemplates({
	templates,
	conversationId,
}: {
	templates: PromptTemplate[];
	conversationId?: string | null;
}) {
	const t = useT();
	// 内置模板存了两份（中文原文 + 英文副本）：界面是英文就画英文那份（见 templates-lib）
	const { language } = useLanguage();
	const [editing, setEditing] = useState<PromptTemplate | null>(null);
	const shown = newChatTemplates(templates);

	/**
	 * 招呼语：两种摆法共用一句文案。
	 *  - 没有卡片：它就是这块唯一的内容（`.newchat-hello`，大字居中）；
	 *  - 有卡片：接在卡片墙下面，靠 `.newchat-hello-under` 的上留白落进卡片与输入框之间的空白。
	 */
	const greeting = (
		<p className={`newchat-hello${shown.length > 0 ? " newchat-hello-under" : ""}`}>
			{t("有什么我能帮你的吗？", "What can I help you with?")}
		</p>
	);

	// 一个模板都没勾（或模板库是空的）：只有这一句大字
	if (shown.length === 0) return greeting;

	return (
		<>
			<div className="newchat-tpls" role="list" aria-label={t("提示词列表", "Prompt list")}>
				{shown.map((template) => {
					// 卡片上画的是**当前语言**那一份，但点进去编辑的仍是原始对象（编辑器自己再取一次）
					const localized = localizeTemplate(template, language);
					return (
						<button
							type="button"
							role="listitem"
							className="tpl-card newchat-tpl"
							key={template.id}
							onClick={() => setEditing(template)}
							title={t("点击编辑", "Click to edit")}
						>
							<span className="tpl-icon" aria-hidden="true">
								{template.icon}
							</span>
							<span className="tpl-name">{localized.name}</span>
							<span className="tpl-desc">{localized.description}</span>
						</button>
					);
				})}
			</div>
			{greeting}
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
