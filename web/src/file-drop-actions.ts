/**
 * 新会话全页拖放文件后的智能动作推荐（纯函数，可单测）。
 *
 * 按文件类型（截图图片 / 报错日志 / 源码配置 / 文档资料）自动给出 3 条最贴合场景的快捷动作，
 * 点击后把指令填进输入框（保留草稿中已插入的 `@路径`）。
 */
import type { Language } from "./language.ts";

export type DroppedFileHint = {
	name: string;
	mime?: string;
};

export type FileDropKind = "image" | "log" | "code" | "doc" | "other";

export type FileDropAction = {
	id: string;
	label: string;
	prompt: string;
};

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|svg|heic|avif)$/i;
const LOG_EXT = /\.(log|out|err|trace|stack|crash)$/i;
const LOG_NAME = /(?:^|[-_.])(log|error|err|crash|trace|stderr|stack)(?:$|[-_.])/i;
const CODE_EXT =
	/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|sql|css|scss|less|html|vue|svelte|json|ya?ml|toml|xml|dockerfile|makefile)$/i;
const DOC_EXT = /\.(pdf|md|mdx|txt|docx?|xlsx?|csv|pptx?|rtf)$/i;

export function classifyFile(file: DroppedFileHint): FileDropKind {
	const name = file.name.trim();
	const mime = (file.mime ?? "").toLowerCase();
	if (mime.startsWith("image/") || IMAGE_EXT.test(name)) return "image";
	if (LOG_EXT.test(name) || (name.endsWith(".txt") && LOG_NAME.test(name))) return "log";
	if (CODE_EXT.test(name)) return "code";
	if (mime === "application/pdf" || DOC_EXT.test(name)) return "doc";
	return "other";
}

/** 多文件混合时按「图片 > 日志 > 代码 > 文档」取主导类型 */
export function classifyDroppedFiles(files: readonly DroppedFileHint[]): FileDropKind {
	if (files.length === 0) return "other";
	const kinds = new Set(files.map(classifyFile));
	if (kinds.has("image")) return "image";
	if (kinds.has("log")) return "log";
	if (kinds.has("code")) return "code";
	if (kinds.has("doc")) return "doc";
	return "other";
}

export function suggestActionsForFiles(files: readonly DroppedFileHint[], language: Language): FileDropAction[] {
	if (files.length === 0) return [];
	const kind = classifyDroppedFiles(files);
	const en = language === "en";

	switch (kind) {
		case "image":
			return [
				{
					id: "img-ui-debug",
					label: en ? "Diagnose UI issue" : "排查界面问题",
					prompt: en
						? "Please inspect this screenshot for layout, styling, or UX bugs and propose a concrete fix."
						: "请帮我分析这张截图中的界面布局、样式或交互问题，指出根因并给出具体修复方案。",
				},
				{
					id: "img-rebuild",
					label: en ? "Rebuild UI from screenshot" : "照图还原页面",
					prompt: en
						? "Please recreate this layout and visual style accurately using this project's existing stack and design tokens."
						: "请参考这张截图，按当前项目的技术栈与样式体系高保真还原出页面结构和视觉细节。",
				},
				{
					id: "img-extract",
					label: en ? "Extract text & details" : "提取文字与报错",
					prompt: en
						? "Please accurately extract all text, error messages, and structured data from this image."
						: "请准确提取这张图片里的全部文字、报错信息或关键数据，并按结构清晰整理出来。",
				},
			];
		case "log":
			return [
				{
					id: "log-root-cause",
					label: en ? "Find root cause" : "定位报错根因",
					prompt: en
						? "Please analyze the error stack and log entries in these files, pinpoint the root cause, and suggest a fix."
						: "请分析这份日志里的报错堆栈与上下文，定位根本原因并给出修复步骤。",
				},
				{
					id: "log-summary",
					label: en ? "Summarize anomalies" : "汇总关键异常",
					prompt: en
						? "Please summarize the key error patterns, timeline, and impact shown in this log."
						: "请提炼这份日志中的主要异常类型、时间线与影响范围。",
				},
				{
					id: "log-next-cmd",
					label: en ? "Suggest debug commands" : "给出排查命令",
					prompt: en
						? "Based on this log, list the most useful next diagnostic commands or code checks to run."
						: "结合这份日志信息，列出下一步最值得执行的排查命令和代码检查点。",
				},
			];
		case "code":
			return [
				{
					id: "code-review",
					label: en ? "Review bugs & edge cases" : "审查代码与隐患",
					prompt: en
						? "Please review the logic in these files and highlight potential bugs, edge cases, or performance issues."
						: "请审查这些文件中的核心逻辑，指出潜在 bug、边界条件和性能隐患。",
				},
				{
					id: "code-explain",
					label: en ? "Explain flow & architecture" : "解释结构与流程",
					prompt: en
						? "Please explain the responsibilities, data flow, and key entry points of these files concisely."
						: "请帮我快速梳理这些代码文件的职责分工、数据流和关键入口。",
				},
				{
					id: "code-tests",
					label: en ? "Write unit tests" : "补充单元测试",
					prompt: en
						? "Please design and write focused unit tests covering core behavior and edge cases for these files."
						: "请为这些文件中的核心逻辑和边界场景设计并编写单元测试。",
				},
			];
		case "doc":
			return [
				{
					id: "doc-summary",
					label: en ? "Extract key takeaways" : "提炼核心要点",
					prompt: en
						? "Please read this document and summarize the key conclusions, action items, and open risks."
						: "请通读这份资料，提炼核心结论、待办事项和潜在风险。",
				},
				{
					id: "doc-outline",
					label: en ? "Turn into structured table" : "整理结构化大纲",
					prompt: en
						? "Please reorganize this material into a concise structured outline or comparison table."
						: "请把这份内容整理成清晰的层级大纲或结构化对比表。",
				},
				{
					id: "doc-critique",
					label: en ? "Spot gaps & issues" : "找出遗漏与矛盾",
					prompt: en
						? "Please review this material critically and point out unclear logic, contradictions, or missing details."
						: "请审阅这份内容，指出逻辑不清、信息矛盾或遗漏的关键细节。",
				},
			];
		default:
			return [
				{
					id: "file-analyze",
					label: en ? "Analyze these files" : "分析文件内容",
					prompt: en
						? "Please inspect these attached files and summarize what they contain and how we should proceed."
						: "请帮我查看这些文件的内容，总结核心信息并给出下一步处理建议。",
				},
				{
					id: "file-issues",
					label: en ? "Check for issues" : "排查其中问题",
					prompt: en
						? "Please check these files for errors, anomalies, or anything that needs attention."
						: "请帮我检查这些文件里是否存在报错、异常或需要修改的地方。",
				},
			];
	}
}
