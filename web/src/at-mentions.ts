/**
 * 输入框里的「@ 提及」：识别 / 补全 / 把路径转成引用串（纯函数，不碰 DOM、不发请求）。
 *
 * 形状对齐仓库里已有的 `@path` 引用：文件树悬浮的「@ 提及」和文件预览的「添加到对话」
 * 写进草稿的都是 `file-preview.ts` 的 `referenceFor()`（`@路径` 或 `@路径:10-20`）。
 * 所以这里也只产生 `@路径`，模型收到的就是一条普通的自然语言 + 路径引用，不需要新的协议。
 *
 * 三条规则值得记一下：
 *   1. `@` 只有在**词首**才触发（前面是行首或空白），所以 `foo@bar.com` 不会弹面板；
 *   2. 光标往前扫到空白就停 —— `@` 与光标之间不允许有空格，这样打完路径按回车就不会误触发；
 *   3. 工作区里的文件写**相对路径**（和文件树一致、也更好读），工作区外的写绝对路径。
 */
import { basename, normalizeCwd } from "./path-utils.ts";

/** 跟着 `@` 一起被替换掉的那一段：`@` 的位置 + 光标（从 `start` 到 `end` 就是用户敲的关键字） */
export type MentionInput = { start: number; end: number; term: string };

/** 搜索关键字太长时不再弹面板（那更像用户在正文里写地址，而不是在挑文件） */
const MAX_TERM_LENGTH = 160;

/** 触发 `@` 时允许出现在它前面的字符：行首 / 空白 / 常见的中文与英文起头及分句标点（不含 `.` 等邮箱合法字符） */
const ALLOWED_BEFORE = new Set([
	"",
	" ",
	"\t",
	"\n",
	"（",
	"(",
	"【",
	"[",
	"「",
	"《",
	'"',
	"'",
	"`",
	"：",
	":",
	"，",
	",",
	"、",
	"；",
	";",
	"。",
]);

/**
 * 当前光标处是不是一个「正在输入的 @ 提及」。
 *
 * 返回 `null` = 不在提及里（面板该关掉）。`end` 取光标位置，不是整段文字的末尾 ——
 * 用户可以在 `@js|` 中间补字，替换时也只该吃掉 `@` 到光标这一段。
 */
export function parseMentionInput(text: string, caret: number): MentionInput | null {
	const position = Math.min(Math.max(caret, 0), text.length);
	let at = -1;
	for (let index = position - 1; index >= 0; index -= 1) {
		const character = text[index] ?? "";
		if (character === "@") {
			at = index;
			break;
		}
		// 空白 = 这个 `@` 已经是很久以前打的字了（或者压根不是一个提及）
		if (/\s/.test(character)) return null;
	}
	if (at < 0) return null;
	const before = at === 0 ? "" : (text[at - 1] ?? "");
	if (!ALLOWED_BEFORE.has(before)) return null;
	const term = text.slice(at + 1, position);
	if (term.length > MAX_TERM_LENGTH) return null;
	return { start: at, end: position, term };
}

/**
 * 把选中的文件/目录填进草稿：`@js` + `web-push/server.js` → `@web-push/server.js |`。
 *
 * 末尾补一个空格（后面通常紧接着写要求），光标停在空格之后；如果原文那儿本来就有空白，
 * 就不重复补 —— 否则会出现两个空格，看着像手滑。
 */
export function applyMention(text: string, mention: MentionInput, path: string): { text: string; caret: number } {
	return spliceReference(text, mention.start, mention.end, path);
}

/**
 * 光标处没有 `@关键字` 时（按 Esc 关过面板、或原生选择框回来后 token 已不在）就纯插入。
 * 不替换任何已有文字 —— 用户已经写好的句子不能因为点了一个文件就少一段。
 */
export function insertReference(text: string, caret: number, path: string): { text: string; caret: number } {
	const at = Math.min(Math.max(caret, 0), text.length);
	return spliceReference(text, at, at, path);
}

/**
 * 把一条 `@路径` **接在草稿末尾**（文件树的「@ 提及」与右键「添加到对话」）。
 *
 * 以前这两个入口是直接 `setDraft("@path ")` 的 —— 等于把用户已经写了一半的句子
 * **整段冲掉**（用户 2026-11-29：「不要清掉输入框中已有文案，需要在后面追加」）。
 */
export function appendReference(draft: string, path: string): string {
	return appendReferenceText(draft, `@${path}`);
}

/**
 * 同上的通用版：`reference` 已经是完整的引用串（`@path`、`@path:3-7`）。
 *
 * 分隔符只补一个空格，不是引用块那种空行：`@path` 是夹在句子里说的
 * （「看看 @src/app.ts 这段」），空行会把它和这句话断开。
 * 末尾是换行时不补空格 —— 用户已经在另起一行，引用就该落在行首
 * （行首的 `@` 才能被输入框识别成提及，见本文件开头第 1 条规则）。
 */
export function appendReferenceText(draft: string, reference: string): string {
	// 只剪行尾的**空格 / 制表符**，不碰换行：那是用户排版的一部分
	const body = draft.replace(/[ \t]+$/, "");
	const head = body === "" || body.endsWith("\n") ? body : `${body} `;
	// 末尾补空格、后面已有空白不重复补 —— 这套规则只在 `spliceReference` 里写一份
	return insertReference(head, head.length, reference.replace(/^@/, "")).text;
}

/** 把 `[start, end)` 换成 `@路径 `，返回新文本与应当落下的光标位置 */
function spliceReference(text: string, start: number, end: number, path: string): { text: string; caret: number } {
	const reference = `@${path}`;
	const tail = text.slice(end);
	const startsWithSpace = /^\s/.test(tail);
	// 后面本来就跟着空白就不重复补空格；但光标要**跨过**那一个，
	// 否则用户接着敲的字会粘在路径后面（`@a/b.ts这个`）
	const gap = tail === "" || !startsWithSpace ? " " : "";
	const next = text.slice(0, start) + reference + gap + tail;
	return { text: next, caret: start + reference.length + (gap === "" && startsWithSpace ? 1 : gap.length) };
}

/** 像不像一条绝对路径（`/a/b`、`C:\a\b`、`\\server\share`）—— 只做字符串判断，不碰文件系统 */
export function isAbsolutePath(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** 纯函数：`target` 在 `root` 里面时给出相对路径（`/` 分隔），不在里面（或比的不出来）给 `null` */
export function relativeInside(root: string, target: string): string | null {
	const base = normalizeCwd(root);
	const full = normalizeCwd(target);
	if (base === "" || full === "") return null;
	// Windows 盘符大小写不敏感；路径分隔符两边都可能混着来，按段比
	const windows = /^[A-Za-z]:/.test(base);
	const baseParts = base.split(/[\\/]+/).filter((part) => part !== "");
	const fullParts = full.split(/[\\/]+/).filter((part) => part !== "");
	if (baseParts.length === 0 || baseParts.length > fullParts.length) return null;
	for (let index = 0; index < baseParts.length; index += 1) {
		const left = baseParts[index] ?? "";
		const right = fullParts[index] ?? "";
		if (windows ? left.toLowerCase() !== right.toLowerCase() : left !== right) return null;
	}
	return fullParts.slice(baseParts.length).join("/");
}

/**
 * 写进草稿的路径形态：能落回工作区就写相对路径，否则原样写绝对路径。
 *
 * 为什么相对优先：文件树、预览、`referenceFor()` 给的都是相对路径，同一个文件在对话里
 * 应该只有一种写法（否则模型看到两种写法、人也分不清是不是两个文件）。
 */
export function mentionPathFor(path: string, root: string | null): string {
	const value = path.trim();
	if (value === "" || !isAbsolutePath(value)) return value;
	if (root) {
		const relative = relativeInside(root, value);
		if (relative !== null) return relative === "" ? "." : relative;
	}
	return value;
}

/** 可被 `@` 提及的引擎（交叉验证目标，包含当前正在用的引擎以支持独立无上下文自检） */
export type MentionEngine = {
	name: string;
	label: string;
	badge: string;
	description?: string;
	isCurrent?: boolean;
};

/** 写进草稿与面板右侧胶囊的 `@引擎` token：直接使用完整引擎名（去空格），不再用简写 */
export function engineMentionToken(engine: Pick<MentionEngine, "name" | "label" | "badge">): string {
	const compactLabel = engine.label.replace(/\s+/g, "").trim();
	if (compactLabel !== "") return compactLabel;
	const badge = engine.badge.trim();
	return badge !== "" && !/\s/.test(badge) ? badge : engine.name;
}

/** 搜索命中的文件（相对路径）/ 挑过的文件（可能是绝对路径）/ 其它引擎 —— 面板里的一行 */
export type MentionRow =
	| {
			kind: "engine";
			name: string;
			label: string;
			badge: string;
			token: string;
			description?: string;
			isCurrent?: boolean;
			group: "engine";
	  }
	| { kind: "browse"; target: "file" | "dir"; group: "browse" }
	| { kind: "file"; name: string; path: string; isDir: boolean; group: "recent" | "result" };

/** 一个「挑过的路径」：跟着项目根存，换项目就不会拿上一个项目的相对路径去引用 */
export type MentionRecent = { path: string; isDir: boolean };

/** 面板最多列多少条：再多也翻不动，滚轮比键盘还慢 */
export const MENTION_MAX_ROWS = 40;

function matchEngine(engine: MentionEngine, needle: string): boolean {
	if (needle === "") return true;
	const lower = needle.toLowerCase();
	const compactLabel = engine.label.replace(/\s+/g, "").toLowerCase();
	return (
		engine.name.toLowerCase().includes(lower) ||
		engine.badge.toLowerCase().includes(lower) ||
		engine.label.toLowerCase().includes(lower) ||
		compactLabel.includes(lower)
	);
}

function toEngineRow(engine: MentionEngine): Extract<MentionRow, { kind: "engine" }> {
	return {
		kind: "engine",
		name: engine.name,
		label: engine.label,
		badge: engine.badge,
		token: engineMentionToken(engine),
		...(engine.description ? { description: engine.description } : {}),
		...(engine.isCurrent ? { isCurrent: true } : {}),
		group: "engine",
	};
}

/**
 * 面板要显示的行（顺序 = ↑↓ 顺序）。
 *
 * 关键是一个「空关键字」的分岔（用户 2026-10-29 定的）：
 *   - 只打了 `@`：若存在其它已开启引擎，最上面先给「交叉验证 · 其他引擎」，再给「文件和文件夹」与「最近用过」；
 *   - 打了 `@cod` / `@js`：优先列名称匹配的引擎，下面跟搜索命中的文件。
 */
export function buildMentionRows(options: {
	term: string;
	results: readonly MentionRecent[];
	recent: readonly MentionRecent[];
	engines?: readonly MentionEngine[];
}): MentionRow[] {
	const rows: MentionRow[] = [];
	const trimmed = options.term.trim();
	const engines = options.engines ?? [];

	if (trimmed === "") {
		for (const engine of engines) {
			rows.push(toEngineRow(engine));
		}
		rows.push({ kind: "browse", target: "file", group: "browse" });
		rows.push({ kind: "browse", target: "dir", group: "browse" });
		for (const item of options.recent.slice(0, Math.max(0, MENTION_MAX_ROWS - rows.length)))
			rows.push({ kind: "file", name: basename(item.path), path: item.path, isDir: item.isDir, group: "recent" });
		return rows;
	}

	for (const engine of engines) {
		if (matchEngine(engine, trimmed)) rows.push(toEngineRow(engine));
	}
	for (const item of options.results.slice(0, Math.max(0, MENTION_MAX_ROWS - rows.length)))
		rows.push({ kind: "file", name: basename(item.path), path: item.path, isDir: item.isDir, group: "result" });
	return rows;
}

/** 单个被 `@` 委派引擎的任务拆分结果 */
export type EngineMentionTask = {
	engine: string;
	/** 发给该引擎的完整任务指令（若首条 `@` 前有公共前置背景，会合并进来） */
	instruction: string;
	/** 仅属于该引擎的短任务文本（供卡片标题展示，避免混入前置背景或其它引擎的任务） */
	titleHint?: string;
};

/** 两个 `@引擎` 之间若只有空白、标点或并列连词，视为「同题并行」而非「各自独立任务」 */
const MENTION_CONNECTOR_RE = /^[\s,，、;&/+和与及]*$/;

function cleanSegmentText(raw: string): string {
	return raw
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^[，,、；;：:\s]+/, "")
		.replace(/[，,、；;\s]+$/, "")
		.trim();
}

/**
 * 从发送文本中提取所有命中的 `@引擎` 提及，支持两种写法：
 *   1. 连续 `@`（如 `@Codex @Claude 对比这两个方案`）→ 共享同一条指令，并行执行；
 *   2. 分段 `@`（如 `@Codex 出一份技术架构 @Claude 验证并发风险`）→ 按引擎各自认领紧随其后的任务；
 *      若第一个 `@` 之前还有公共背景句，会自动拼入每个引擎的完整指令，但 `titleHint` 仅保留各自任务。
 *
 * 纪律：
 *   - 与 `parseMentionInput` 共用 `ALLOWED_BEFORE` 边界规则，因此 `foo@claude.com` 不会误触发；
 *   - 按精确别名匹配（`name` / `badge` / 去空白的 `label`，大小写不敏感），去重并保留书写顺序；
 *   - 只剥离命中的 `@引擎` token，保留 `@文件路径` 与用户任务文本。
 */
export function extractEngineMentions(
	text: string,
	engines: readonly MentionEngine[],
): {
	engines: string[];
	instruction: string;
	tasks: EngineMentionTask[];
	hasPerEngineTasks: boolean;
} {
	if (engines.length === 0 || !text.includes("@")) {
		return { engines: [], instruction: text.trim(), tasks: [], hasPerEngineTasks: false };
	}
	const aliasMap = new Map<string, string>();
	for (const engine of engines) {
		const aliases = [
			engine.name.toLowerCase(),
			engine.badge.trim().toLowerCase(),
			engine.label.replace(/\s+/g, "").toLowerCase(),
		];
		for (const alias of aliases) {
			if (alias !== "" && !aliasMap.has(alias)) aliasMap.set(alias, engine.name);
		}
	}

	const matched: string[] = [];
	const seen = new Set<string>();
	const hits: Array<{ engine: string; start: number; end: number }> = [];
	const tokenRe = /@([A-Za-z0-9_-]+)/g;

	for (const hit of text.matchAll(tokenRe)) {
		const at = hit.index ?? -1;
		if (at < 0) continue;
		const before = at === 0 ? "" : (text[at - 1] ?? "");
		if (!ALLOWED_BEFORE.has(before)) continue;
		const token = hit[1] ?? "";
		const end = at + 1 + token.length;
		// 紧跟着 `/`、`\` 或 `.` 说明这是文件路径/域名（如 `@codex/foo.ts`、`@claude.md`），不是引擎提及
		const after = text[end] ?? "";
		if (after === "/" || after === "\\" || after === ".") continue;
		const engineName = aliasMap.get(token.toLowerCase());
		if (!engineName) continue;
		if (!seen.has(engineName)) {
			seen.add(engineName);
			matched.push(engineName);
		}
		hits.push({ engine: engineName, start: at, end });
	}

	if (matched.length === 0) {
		return { engines: [], instruction: text.trim(), tasks: [], hasPerEngineTasks: false };
	}

	// 兼容整体的剥离文本（供日志、单任务兜底与旧调用方复用）
	let rebuilt = "";
	let cursor = 0;
	for (const range of hits) {
		rebuilt += text.slice(cursor, range.start);
		cursor = range.end;
		// 顺手吃掉紧跟着的一个空格，避免拼出双空格
		if (text[cursor] === " " || text[cursor] === "\t") cursor += 1;
	}
	rebuilt += text.slice(cursor);

	const instruction = rebuilt
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^[，,、\s]+/, "")
		.trim();

	// 按相邻 `@引擎` 之间是否存在实质任务文本分组：无实质文本 = 同组共享任务；有实质文本 = 独立分工段
	const leadingPrefix = cleanSegmentText(text.slice(0, hits[0]!.start));
	const groups: Array<{ engines: string[]; ownText: string }> = [];
	let currentEngines: string[] = [];

	for (let i = 0; i < hits.length; i += 1) {
		const hit = hits[i]!;
		if (!currentEngines.includes(hit.engine)) {
			currentEngines.push(hit.engine);
		}
		const nextStart = i + 1 < hits.length ? hits[i + 1]!.start : text.length;
		const between = text.slice(hit.end, nextStart);
		if (i + 1 < hits.length && MENTION_CONNECTOR_RE.test(between)) {
			continue;
		}
		groups.push({
			engines: currentEngines,
			ownText: cleanSegmentText(between),
		});
		currentEngines = [];
	}

	const taskByEngine = new Map<string, { parts: string[]; hints: string[] }>();
	for (const engineName of matched) {
		taskByEngine.set(engineName, { parts: [], hints: [] });
	}

	for (const group of groups) {
		for (const engineName of group.engines) {
			const bucket = taskByEngine.get(engineName)!;
			if (group.ownText !== "") {
				bucket.parts.push(group.ownText);
				bucket.hints.push(group.ownText);
			}
		}
	}

	const tasks: EngineMentionTask[] = matched.map((engineName) => {
		const bucket = taskByEngine.get(engineName)!;
		const ownJoined = bucket.parts.join("\n");
		const fullInstruction =
			leadingPrefix !== "" && ownJoined !== ""
				? `${leadingPrefix}\n\n${ownJoined}`
				: ownJoined || leadingPrefix;
		const titleHint = bucket.hints.join("；") || leadingPrefix;
		return {
			engine: engineName,
			instruction: fullInstruction,
			...(titleHint !== "" ? { titleHint } : {}),
		};
	});

	// 只有存在多个分段且各引擎实际领到的指令并非完全相同时，才视为「多引擎各自独立分工」
	const distinctInstructions = new Set(tasks.map((item) => item.instruction));
	const hasPerEngineTasks = groups.length > 1 && distinctInstructions.size > 1;

	return {
		engines: matched,
		instruction,
		tasks,
		hasPerEngineTasks,
	};
}
