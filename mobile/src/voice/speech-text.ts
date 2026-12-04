/**
 * 移动端语音播报与字幕文案清洗 / 要点提炼（与服务端 `server/tts/speech-text.ts` 口径一致）：
 *   - 过滤 `*`、`#`、`` ` ``、代码块、表格、链接等 Markdown 符号；
 *   - 供界面字幕/全文弹窗显示，以及离线系统 TTS 回退时播报精简要点。
 */

const DEFAULT_SUMMARY_MAX_CHARS = 160;

export function stripMarkdownForDisplay(input: string): string {
	let text = (input ?? "").replace(/\r\n?/g, "\n");
	text = text.replace(/\[{2,}\s*(?:action|suggest)\s*:[^\]]*\]{2,}/gi, "");
	text = text.replace(/```[\s\S]*?(?:```|$)/g, "\n");
	text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
	text = text.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1");
	text = text.replace(/\b(?:https?|file):\/\/\S+/gi, "");
	text = text.replace(/<[^>]+>/g, "");
	text = text.replace(/^\s*[-*_]{3,}\s*$/gm, "");
	text = text.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, "");
	text = text.replace(/\|/g, " ");
	text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
	text = text.replace(/^\s{0,3}>\s?/gm, "");
	text = text.replace(/^\s*[-*+•]\s+\[[ xX]\]\s+/gm, "");
	text = text.replace(/^\s*[-*+•]\s+/gm, "");
	text = text.replace(/`+([^`\n]+)`+/g, "$1");
	text = text.replace(/(\*\*\*|\*\*|__|~~)(.*?)\1/g, "$2");
	text = text.replace(/(\*|_)([^*\n_]+)\1/g, "$2");
	text = text.replace(/[*`~]+/g, "");
	text = text.replace(/(^|\s)#{1,6}(?=\s|$)/g, "$1");
	return text
		.split("\n")
		.map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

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
	const minCut = Math.floor(maxChars * 0.45);
	for (let i = [...head].length - 1; i >= minCut; i -= 1) {
		if (/[。！？!?；;]/.test(chars[i])) {
			return chars.slice(0, i + 1).join("").trim();
		}
	}
	for (let i = [...head].length - 1; i >= minCut; i -= 1) {
		if (/[，,、]/.test(chars[i])) {
			return `${chars.slice(0, i).join("").trim()}。`;
		}
	}
	return `${head.trim()}。`;
}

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

	const lines = display
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !/^\/[\w./-]+$/.test(l) && !/^[A-Za-z]:\\/.test(l));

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

		const conciseLine = line.replace(/(?:\/[\w.-]+){3,}/g, "对应文件").trim();
		if (!conciseLine) continue;

		const firstSentenceMatch = conciseLine.match(/^[^。！？!?；;]{4,}[。！？!?；;]?/);
		const candidate =
			picked.length >= 1 && firstSentenceMatch && [...conciseLine].length > 65
				? firstSentenceMatch[0].trim()
				: conciseLine;

		if (picked.length > 0 && totalLen + [...candidate].length > maxChars) break;
		picked.push(candidate);
		totalLen += [...candidate].length + 1;
		if (totalLen >= Math.floor(maxChars * 0.85)) break;
	}

	const combined = stripMarkdownForSpeech(picked.length > 0 ? picked.join("\n") : display);
	return truncateAtSentence(combined, maxChars);
}
