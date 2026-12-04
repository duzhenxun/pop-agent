/**
 * 语音播报文案清洗与核心要点提炼：
 *   1. 彻底过滤 `*`、`#`、`` ` ``、`~~`、代码块、表格、图片、链接地址等 Markdown 符号；
 *   2. 长回复自动提炼「结论 / 摘要 / 关键动作」，只播报最重要的内容（默认 ≤ 220 字），
 *      完整清洗文案另行保留供屏幕滑动或点开查看。
 */

const DEFAULT_SUMMARY_MAX_CHARS = 160;

/** 剥离 Markdown 语法，保留自然段落换行（供界面全文阅读 & 后续摘要提炼） */
export function stripMarkdownForDisplay(input: string): string {
	let text = (input ?? "").replace(/\r\n?/g, "\n");
	// 1. 去掉建议按钮标记（防御漏网）
	text = text.replace(/\[{2,}\s*(?:action|suggest)\s*:[^\]]*\]{2,}/gi, "");
	// 2. 去掉围栏代码块（含未闭合代码块）
	text = text.replace(/```[\s\S]*?(?:```|$)/g, "\n");
	// 3. 去掉 Markdown 图片
	text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
	// 4. Markdown 链接只留可读标签（若标签本身就是路径/URL 则顺手精简）
	text = text.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1");
	// 5. 去掉裸露 URL（长链接念出来和看字幕都很吵）
	text = text.replace(/\b(?:https?|file):\/\/\S+/gi, "");
	// 6. 去掉 HTML 标签
	text = text.replace(/<[^>]+>/g, "");
	// 7. 去掉水平分隔线与表格分隔行
	text = text.replace(/^\s*[-*_]{3,}\s*$/gm, "");
	text = text.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, "");
	// 8. 表格竖线改为空格
	text = text.replace(/\|/g, " ");
	// 9. 行首标题、引用、无序/任务列表符号
	text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
	text = text.replace(/^\s{0,3}>\s?/gm, "");
	text = text.replace(/^\s*[-*+•]\s+\[[ xX]\]\s+/gm, "");
	text = text.replace(/^\s*[-*+•]\s+/gm, "");
	// 10. 行内代码、加粗、斜体、删除线
	text = text.replace(/`+([^`\n]+)`+/g, "$1");
	text = text.replace(/(\*\*\*|\*\*|__|~~)(.*?)\1/g, "$2");
	text = text.replace(/(\*|_)([^*\n_]+)\1/g, "$2");
	// 11. 清理残留的孤立 Markdown 符号（防止模型未闭合的 `*`、`` ` ``、`~`、`#` 漏进播报或字幕）
	text = text.replace(/[*`~]+/g, "");
	text = text.replace(/(^|\s)#{1,6}(?=\s|$)/g, "$1");
	// 12. 规整空白与连续空行
	text = text
		.split("\n")
		.map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return text;
}

/** 剥离 Markdown 并压成适合语音连续朗读的单段纯文本 */
export function stripMarkdownForSpeech(input: string): string {
	const cleaned = stripMarkdownForDisplay(input);
	if (!cleaned) return "";
	return cleaned
		.replace(/\n+/g, "。")
		.replace(/([。！？!?；;，,：:])\s*。+/g, "$1")
		.replace(/。{2,}/g, "。")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
}

const SUMMARY_HEADING_RE =
	/^(?:结论|总结|摘要|核心结论|核心要点|要点|结果|已完成|已修复|处理结果|建议|tl;dr|summary|conclusion|result|key points?)[:：]?$/i;
const LOW_PRIORITY_HEADING_RE =
	/^(?:详细|细节|修改文件|修改内容|改动明细|变更清单|代码|日志|输出|验证|验证步骤|参考|附录|details?|diff|logs?|files?\s+changed|verification)/i;

/** 去掉 Markdown 表格行（朗读表格表头和单元格非常生硬，屏幕看更合适） */
function stripMarkdownTables(raw: string): string {
	return raw
		.replace(/\r\n?/g, "\n")
		.replace(/^\s*\|.*\|\s*$/gm, "")
		.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, "");
}

function truncateAtSentence(text: string, maxChars: number): string {
	const chars = [...text];
	if (chars.length <= maxChars) return text;
	const head = chars.slice(0, maxChars).join("");
	// 优先在句末标点处收尾
	const minCut = Math.floor(maxChars * 0.45);
	for (let i = [...head].length - 1; i >= minCut; i -= 1) {
		const ch = chars[i];
		if (/[。！？!?；;]/.test(ch)) {
			return chars.slice(0, i + 1).join("").trim();
		}
	}
	// 次选逗号/顿号
	for (let i = [...head].length - 1; i >= minCut; i -= 1) {
		const ch = chars[i];
		if (/[，,、]/.test(ch)) {
			return `${chars.slice(0, i).join("").trim()}。`;
		}
	}
	return `${head.trim()}。`;
}

/**
 * 提炼最核心的播报内容：
 *   - 剔除代码块、表格、长路径与「修改文件/验证步骤/细节」等次要小节；
 *   - 若有明确「结论/总结/结果」小节，优先只播报结论段；
 *   - 否则取开篇核心结论 + 高信号要点，控制在自然可听长度（默认 ≤ 160 字）。
 */
export function extractKeyPointsForSpeech(input: string, maxChars = DEFAULT_SUMMARY_MAX_CHARS): string {
	const raw = input ?? "";
	const hadCode = /```[\s\S]*?```/.test(raw);
	const withoutTables = stripMarkdownTables(raw);
	const display = stripMarkdownForDisplay(withoutTables);
	if (!display) {
		const fallbackDisplay = stripMarkdownForDisplay(raw);
		if (fallbackDisplay) return truncateAtSentence(stripMarkdownForSpeech(fallbackDisplay), maxChars);
		return hadCode ? "代码已经生成好了，详情请看屏幕。" : "";
	}

	// 拆分成非空行/段落，去掉纯文件路径、纯命令行、过噪细节
	const lines = display
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !/^\/[\w./-]+$/.test(l) && !/^[A-Za-z]:\\/.test(l));

	// 1. 若有明确的「结论 / 总结 / 结果」小节，优先播报该小节内容
	const summaryIdx = lines.findIndex((line) => SUMMARY_HEADING_RE.test(line));
	if (summaryIdx >= 0) {
		const picked: string[] = [];
		let len = 0;
		for (let i = summaryIdx + 1; i < lines.length; i += 1) {
			const line = lines[i];
			if (LOW_PRIORITY_HEADING_RE.test(line)) break;
			if (picked.length > 0 && len + [...line].length > maxChars) break;
			picked.push(line);
			len += [...line].length + 1;
		}
		if (picked.length > 0) {
			const joined = stripMarkdownForSpeech(picked.join("\n"));
			if (joined) return truncateAtSentence(joined, maxChars);
		}
	}

	// 2. 否则按段落重要性抽取：开篇核心句 + 高信号要点（跳过「修改文件/验证/细节」等次要段）
	const picked: string[] = [];
	let totalLen = 0;
	let skipSection = false;

	for (const line of lines) {
		if (LOW_PRIORITY_HEADING_RE.test(line)) {
			skipSection = true;
			continue;
		}
		if (SUMMARY_HEADING_RE.test(line)) {
			skipSection = false;
			continue;
		}
		if (skipSection) continue;

		// 去掉单行里过长的本地路径片段，听感更干净
		const conciseLine = line.replace(/(?:\/[\w.-]+){3,}/g, "对应文件").trim();
		if (!conciseLine) continue;

		// 编号/要点行只取第一句
		const firstSentenceMatch = conciseLine.match(/^[^。！？!?；;]{4,}[。！？!?；;]?/);
		const candidate =
			picked.length >= 1 && firstSentenceMatch && [...conciseLine].length > 65
				? firstSentenceMatch[0].trim()
				: conciseLine;

		if (picked.length > 0 && totalLen + [...candidate].length > maxChars) {
			break;
		}
		picked.push(candidate);
		totalLen += [...candidate].length + 1;
		if (totalLen >= Math.floor(maxChars * 0.85)) break;
	}

	const combined = stripMarkdownForSpeech(picked.length > 0 ? picked.join("\n") : display);
	return truncateAtSentence(combined, maxChars);
}
