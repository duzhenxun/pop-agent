import type { PromptTemplate } from "../types.ts";
import { localizeTemplate, newChatTemplates } from "../templates-lib.ts";
import { useLanguage, useT } from "../use-language.ts";

/**
 * 新会话空白页的招呼语 + 提示词长方形卡片（图标块 + 标题 + 单行说明预览）。
 *
 * 与上下两排模式/快捷圆胶囊明确区分视觉层次，更好点击、一眼读清用途：
 *  - 点卡片 = 把模板正文填进输入框（`onFillDraft`，跟模板库一致）；
 *  - 悬停给 `title`（完整说明），编辑统一走输入框上方的「✏️ 提示词」弹窗；
 *  - 只画勾了「新会话显示」的模板；一个都没勾时只留招呼语。
 */
export function NewChatTemplates({
	templates,
	onFillDraft,
	hideGreeting = false,
}: {
	templates: PromptTemplate[];
	/** 命中后把正文填进输入框（App 传进来的 `fillNewChatDraft`） */
	onFillDraft?: (text: string) => void;
	/** 桌面端居中布局里招呼语画在输入框上方，这里只画输入框下方那排卡片 */
	hideGreeting?: boolean;
}) {
	const t = useT();
	// 内置模板存了两份（中文原文 + 英文副本）：界面是英文就取英文那份（见 templates-lib）
	const { language } = useLanguage();
	const shown = newChatTemplates(templates);

	return (
		<>
			{hideGreeting ? null : <p className="newchat-hello">{t("有什么我能帮你的吗？", "What can I help you with?")}</p>}
			{shown.length > 0 ? (
				<div className="newchat-tpls" role="list" aria-label={t("提示词列表", "Prompt list")}>
					{shown.map((template) => {
						// 卡片上画的是**当前语言**那份，填进输入框的也是同一份
						const localized = localizeTemplate(template, language);
						const firstLine =
							localized.text
								.split(/\r?\n/)
								.map((line) => line.trim())
								.find((line) => line !== "") ?? "";
						const desc = localized.description.trim() || firstLine;
						return (
							<button
								type="button"
								role="listitem"
								className="newchat-tpl-card"
								key={template.id}
								onClick={() => onFillDraft?.(localized.text)}
								title={
									desc
										? `${desc} · ${t("点击填入输入框", "Click to fill the input")}`
										: t("点击填入输入框", "Click to fill the input")
								}
							>
								<span className="newchat-tpl-card-head">
									<span className="newchat-tpl-card-icon" aria-hidden="true">
										{template.icon}
									</span>
									<span className="newchat-tpl-card-title">{localized.name}</span>
								</span>
								{desc ? <span className="newchat-tpl-card-desc">{desc}</span> : null}
							</button>
						);
					})}
				</div>
			) : null}
		</>
	);
}
