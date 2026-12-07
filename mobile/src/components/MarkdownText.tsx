/**
 * 轻量原生 Markdown 渲染器：
 *   支持标题、粗体/斜体/删除线/行内代码/链接、围栏代码块（可横滑）、
 *   无序与有序列表、引用块、分割线与表格，自动适配亮色/深色主题。
 */
import type { ReactNode } from "react";
import { Linking, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import type { AppTheme } from "../theme";

type Block =
	| { type: "code"; lang: string; content: string }
	| { type: "heading"; level: number; text: string }
	| { type: "hr" }
	| { type: "quote"; lines: string[] }
	| { type: "list"; items: { marker: string; text: string }[] }
	| { type: "table"; headers: string[]; rows: string[][] }
	| { type: "paragraph"; text: string };

function stripActionMarkers(raw: string): string {
	return raw
		.split("\n")
		.filter((line) => !/^\s*\[\[action:suggest:[^\]]+\]\]\s*$/.test(line))
		.join("\n")
		.trimEnd();
}

function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
	return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function parseBlocks(raw: string): Block[] {
	const text = stripActionMarkers(raw).replace(/\r\n/g, "\n");
	const lines = text.split("\n");
	const blocks: Block[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		if (line.trim() === "") {
			i += 1;
			continue;
		}

		// 围栏代码块
		const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line.trim());
		if (fenceMatch) {
			const fence = fenceMatch[1];
			const lang = fenceMatch[2] ?? "";
			const codeLines: string[] = [];
			i += 1;
			while (i < lines.length && !lines[i].trim().startsWith(fence[0].repeat(fence.length))) {
				codeLines.push(lines[i]);
				i += 1;
			}
			if (i < lines.length) i += 1;
			blocks.push({ type: "code", lang, content: codeLines.join("\n") });
			continue;
		}

		// 分割线
		if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
			blocks.push({ type: "hr" });
			i += 1;
			continue;
		}

		// 标题
		const headMatch = /^(#{1,6})\s+(.+)$/.exec(line.trim());
		if (headMatch) {
			blocks.push({ type: "heading", level: headMatch[1].length, text: headMatch[2].trim() });
			i += 1;
			continue;
		}

		// 表格
		if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
			const headers = splitTableRow(line);
			i += 2;
			const rows: string[][] = [];
			while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
				rows.push(splitTableRow(lines[i]));
				i += 1;
			}
			blocks.push({ type: "table", headers, rows });
			continue;
		}

		// 引用块
		if (/^\s*>\s?/.test(line)) {
			const qLines: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
				qLines.push(lines[i].replace(/^\s*>\s?/, ""));
				i += 1;
			}
			blocks.push({ type: "quote", lines: qLines });
			continue;
		}

		// 无序/有序列表
		const listMatch = /^(\s*)([-*+•]|\d+\.)\s+(.+)$/.exec(line);
		if (listMatch) {
			const items: { marker: string; text: string }[] = [];
			while (i < lines.length) {
				const m = /^(\s*)([-*+•]|\d+\.)\s+(.+)$/.exec(lines[i]);
				if (!m) break;
				const marker = /^\d+\.$/.test(m[2]) ? m[2] : "•";
				items.push({ marker, text: m[3] });
				i += 1;
			}
			blocks.push({ type: "list", items });
			continue;
		}

		// 普通段落（合并连续非空普通行）
		const pLines: string[] = [line];
		i += 1;
		while (
			i < lines.length &&
			lines[i].trim() !== "" &&
			!/^(`{3,}|~{3,})/.test(lines[i].trim()) &&
			!/^#{1,6}\s+/.test(lines[i].trim()) &&
			!/^\s*>\s?/.test(lines[i]) &&
			!/^\s*([-*+•]|\d+\.)\s+/.test(lines[i]) &&
			!/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(lines[i])
		) {
			if (lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
			pLines.push(lines[i]);
			i += 1;
		}
		blocks.push({ type: "paragraph", text: pLines.join("\n") });
	}

	return blocks;
}

const INLINE_RE =
	/(`[^`\n]+`)|(\[([^\]]+)\]\((https?:\/\/[^)\s]+|file:\/\/[^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)/g;

function isPlainInlineCode(raw: string): boolean {
	const s = raw.trim();
	if (s === "" || s.length > 36) return true;
	if (/[\u4e00-\u9fff]/.test(s)) return true;
	if (/^[A-Za-z0-9]+$/.test(s)) return true;
	return false;
}

function renderInline(
	text: string,
	theme: AppTheme,
	baseColor: string,
	keyPrefix: string,
	inTable = false,
): ReactNode[] {
	const nodes: ReactNode[] = [];
	let lastIndex = 0;
	let seq = 0;

	INLINE_RE.lastIndex = 0;
	let match: RegExpExecArray | null = INLINE_RE.exec(text);
	while (match !== null) {
		if (match.index > lastIndex) {
			nodes.push(text.slice(lastIndex, match.index));
		}
		const key = `${keyPrefix}-${seq++}`;
		if (match[1]) {
			const code = match[1].slice(1, -1);
			const plain = inTable || isPlainInlineCode(code);
			nodes.push(
				<Text
					key={key}
					style={
						plain
							? [styles.inlineCode, { color: baseColor }]
							: [styles.inlineCode, { backgroundColor: theme.inlineCodeBg, color: theme.inlineCodeText }]
					}
				>
					{plain ? code : `\u2009${code}\u2009`}
				</Text>,
			);
		} else if (match[2]) {
			const label = match[3] ?? match[2];
			const href = match[4] ?? "";
			nodes.push(
				<Text
					key={key}
					style={[styles.link, { color: theme.linkText }]}
					onPress={() => {
						if (href.startsWith("http://") || href.startsWith("https://")) {
							void Linking.openURL(href);
						}
					}}
				>
					{label}
				</Text>,
			);
		} else if (match[5] || match[7]) {
			const boldText = match[6] ?? match[8] ?? "";
			nodes.push(
				<Text key={key} style={[styles.bold, { color: baseColor }]}>
					{boldText}
				</Text>,
			);
		} else if (match[9]) {
			nodes.push(
				<Text key={key} style={[styles.strike, { color: theme.textFaint }]}>
					{match[10]}
				</Text>,
			);
		} else if (match[11]) {
			nodes.push(
				<Text key={key} style={[styles.italic, { color: baseColor }]}>
					{match[12]}
				</Text>,
			);
		}
		lastIndex = INLINE_RE.lastIndex;
		match = INLINE_RE.exec(text);
	}

	if (lastIndex < text.length) {
		nodes.push(text.slice(lastIndex));
	}
	return nodes;
}

export function MarkdownText({ text, theme, color }: { text: string; theme: AppTheme; color?: string }) {
	const baseColor = color ?? theme.text;
	const blocks = parseBlocks(text);

	return (
		<View style={styles.container}>
			{blocks.map((block, idx) => {
				const key = `md-${idx}`;
				if (block.type === "hr") {
					return <View key={key} style={[styles.hr, { backgroundColor: theme.border }]} />;
				}
				if (block.type === "heading") {
					const fontSize = block.level === 1 ? 19 : block.level === 2 ? 17 : 15.5;
					return (
						<Text key={key} style={[styles.heading, { fontSize, color: baseColor }]}>
							{renderInline(block.text, theme, baseColor, key)}
						</Text>
					);
				}
				if (block.type === "code") {
					return (
						<View key={key} style={[styles.codeBox, { backgroundColor: theme.codeBg, borderColor: theme.codeBorder }]}>
							{block.lang ? (
								<View style={[styles.codeLangBar, { borderBottomColor: theme.codeBorder }]}>
									<Text style={[styles.codeLangText, { color: theme.textFaint }]}>{block.lang}</Text>
								</View>
							) : null}
							<ScrollView horizontal showsHorizontalScrollIndicator={false}>
								<Text style={[styles.codeBody, { color: theme.codeText }]} selectable>
									{block.content}
								</Text>
							</ScrollView>
						</View>
					);
				}
				if (block.type === "quote") {
					return (
						<View
							key={key}
							style={[styles.quoteBox, { backgroundColor: theme.quoteBg, borderLeftColor: theme.accentBorder }]}
						>
							<Text style={[styles.paragraph, { color: theme.textDim }]} selectable>
								{renderInline(block.lines.join("\n"), theme, theme.textDim, key)}
							</Text>
						</View>
					);
				}
				if (block.type === "list") {
					return (
						<View key={key} style={styles.list}>
							{block.items.map((item, i) => (
								<View key={`${key}-li-${i}`} style={styles.listRow}>
									<Text style={[styles.listMarker, { color: theme.textFaint }]}>{item.marker}</Text>
									<Text style={[styles.paragraph, styles.listText, { color: baseColor }]} selectable>
										{renderInline(item.text, theme, baseColor, `${key}-li-${i}`)}
									</Text>
								</View>
							))}
						</View>
					);
				}
				if (block.type === "table") {
					return (
						<ScrollView key={key} horizontal showsHorizontalScrollIndicator={false}>
							<View style={[styles.table, { borderColor: theme.border }]}>
								<View style={[styles.tableRow, { backgroundColor: theme.bgElev, borderBottomColor: theme.border }]}>
									{block.headers.map((h, ci) => (
										<Text key={`${key}-th-${ci}`} style={[styles.tableCell, styles.tableHeader, { color: baseColor }]}>
											{renderInline(h, theme, baseColor, `${key}-th-${ci}`, true)}
										</Text>
									))}
								</View>
								{block.rows.map((row, ri) => (
									<View
										key={`${key}-tr-${ri}`}
										style={[
											styles.tableRow,
											{ borderBottomColor: ri === block.rows.length - 1 ? "transparent" : theme.border },
										]}
									>
										{block.headers.map((_, ci) => (
											<Text key={`${key}-td-${ri}-${ci}`} style={[styles.tableCell, { color: baseColor }]}>
												{renderInline(row[ci] ?? "", theme, baseColor, `${key}-td-${ri}-${ci}`, true)}
											</Text>
										))}
									</View>
								))}
							</View>
						</ScrollView>
					);
				}
				return (
					<Text key={key} style={[styles.paragraph, { color: baseColor }]} selectable>
						{renderInline(block.text, theme, baseColor, key)}
					</Text>
				);
			})}
		</View>
	);
}

const monoFont = Platform.OS === "ios" ? "Menlo" : "monospace";

const styles = StyleSheet.create({
	container: { gap: 8 },
	/** 正文：与 web `.md` 一致 —— 14px / 1.68 行高（chat.css:84-89） */
	paragraph: { fontSize: 14, lineHeight: 23.5 },
	heading: { fontWeight: "700", lineHeight: 24, marginTop: 4 },
	bold: { fontWeight: "700" },
	italic: { fontStyle: "italic" },
	strike: { textDecorationLine: "line-through" },
	link: { textDecorationLine: "underline" },
	inlineCode: {
		fontFamily: monoFont,
		fontSize: 13.5,
		fontWeight: "400",
		borderRadius: 4,
	},
	codeBox: {
		borderWidth: 1,
		borderRadius: 8,
		overflow: "hidden",
	},
	codeLangBar: {
		paddingHorizontal: 10,
		paddingVertical: 4,
		borderBottomWidth: 1,
	},
	codeLangText: { fontSize: 11, fontFamily: monoFont, fontWeight: "600" },
	codeBody: {
		fontFamily: monoFont,
		fontSize: 12.5,
		lineHeight: 19,
		padding: 10,
	},
	quoteBox: {
		borderLeftWidth: 3,
		borderRadius: 4,
		paddingHorizontal: 10,
		paddingVertical: 6,
	},
	list: { gap: 5 },
	listRow: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
	listMarker: { width: 18, fontSize: 14, lineHeight: 23, textAlign: "right" },
	listText: { flex: 1 },
	hr: { height: 1, marginVertical: 4 },
	table: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
	tableRow: { flexDirection: "row", borderBottomWidth: 1 },
	tableCell: { minWidth: 92, maxWidth: 200, paddingHorizontal: 10, paddingVertical: 6, fontSize: 13, lineHeight: 19 },
	tableHeader: { fontWeight: "700" },
});
