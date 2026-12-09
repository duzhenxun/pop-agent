/**
 * 会话全文与模糊检索（侧栏搜索框后端支撑）。
 *
 * 目标：用户在侧栏搜「大概聊过的内容」时，即使标题完全不是那个词，
 * 也能跨当前引擎的全部历史会话（内存 + 磁盘转录）快速找到并给出命中正文片段。
 *
 * 匹配分三档（高档优先，噪声严格收口）：
 *   1. 精确匹配：所有空格分词都在标题 / 项目名 / 会话正文中原样命中；
 *   2. 紧凑子序列模糊：查询字符按顺序出现在紧凑窗口内（如「模型看不到」命中「模型怎么看不到了」）；
 *   3. 词片/二元组模糊：较长查询（≥4 字）拆分英文词 + 中文 2-gram，在同一 160 字窗口内覆盖 ≥55% 且至少命中 2 个不同片段
 *      （如「自动更新失败」命中「重启以更新，点后失败是怎么回事」）。
 */
import { readFile } from "node:fs/promises";
import type { EngineMessage } from "../engine/port.js";
import type { ConversationMeta, PiProject, UiMessage } from "../protocol.js";

export type SearchChunk = {
	role: "user" | "assistant";
	text: string;
};

export type SessionSearchHit = {
	id: string;
	cwd: string;
	title: string;
	projectName: string;
	updatedAt: number;
	matchSource: "title" | "project" | "content";
	fuzzy: boolean;
	role?: "user" | "assistant";
	snippet?: string;
	matchTerms: string[];
	score: number;
};

export type SessionSearchResponse = {
	query: string;
	results: SessionSearchHit[];
	truncated: boolean;
};

type MatchDetail = {
	tier: 1 | 2 | 3;
	score: number;
	fuzzy: boolean;
	start: number;
	end: number;
	matchTerms: string[];
};

const MAX_CACHED_SESSIONS = 400;
const MAX_SESSION_CHARS = 150_000;
const MAX_CHUNK_CHARS = 8_000;
const DEFAULT_LIMIT = 60;
const LOAD_CONCURRENCY = 6;
const SCAN_BUDGET_MS = 2_500;
const SNIPPET_RADIUS = 44;

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/** 清洗正文里的行动标记、超长 data URI 与多余空白，保持单行易读 */
export function cleanSearchText(raw: string): string {
	if (!raw) return "";
	return raw
		.replace(/\[\[action:[^\]]+\]\]\]*/g, " ")
		.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, " ")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
}

/** 拆出用于词片/二元组模糊检索的检索单元（英文/数字词 + CJK 2-gram） */
function extractFuzzyUnits(queryLower: string): string[] {
	const units: string[] = [];
	const seen = new Set<string>();
	const push = (unit: string) => {
		if (unit.length < 2 || seen.has(unit)) return;
		seen.add(unit);
		units.push(unit);
	};

	const asciiMatches = queryLower.match(/[a-z0-9_.-]{2,}/g) ?? [];
	for (const word of asciiMatches) push(word);

	// 连续 CJK 串拆 2-gram
	const cjkRuns = queryLower.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? [];
	for (const run of cjkRuns) {
		if (run.length === 1) continue;
		for (let i = 0; i < run.length - 1; i += 1) {
			push(run.slice(i, i + 2));
		}
	}
	return units;
}

/**
 * 紧凑有序子序列匹配：找出 `textLower` 里包含 `needle` 所有字符（按顺序）的最短窗口。
 * 窗口过大直接拒绝，避免不相关的长文被随机散落字符误命中。
 */
function findCompactSubsequence(
	textLower: string,
	needle: string,
): { start: number; end: number; matchTerms: string[] } | null {
	const len = needle.length;
	if (len < 2 || len > 24) return null;
	// 2 字查询必须几乎紧挨着（最多隔 4 字）；更长查询放宽到 max(len*4, 24)
	const maxSpan = len === 2 ? 6 : Math.max(len * 4, 24);
	const firstChar = needle[0]!;
	let bestStart = -1;
	let bestEnd = -1;
	let bestSpan = Number.POSITIVE_INFINITY;
	let bestPositions: number[] = [];

	let searchFrom = 0;
	let attempts = 0;
	while (searchFrom < textLower.length && attempts < 200) {
		const start = textLower.indexOf(firstChar, searchFrom);
		if (start < 0) break;
		attempts += 1;
		const limit = Math.min(textLower.length, start + maxSpan);
		const positions: number[] = [start];
		let cursor = start + 1;
		let matched = true;
		for (let i = 1; i < len; i += 1) {
			const nextPos = textLower.indexOf(needle[i]!, cursor);
			if (nextPos < 0 || nextPos >= limit) {
				matched = false;
				break;
			}
			positions.push(nextPos);
			cursor = nextPos + 1;
		}
		if (matched) {
			const end = positions[positions.length - 1]! + 1;
			const span = end - start;
			if (span < bestSpan) {
				bestSpan = span;
				bestStart = start;
				bestEnd = end;
				bestPositions = positions;
				if (span === len) break;
			}
		}
		searchFrom = start + 1;
	}

	if (bestStart < 0) return null;

	// 把相邻的命中位置合并成高亮词片，UI 可以直接高亮
	const terms: string[] = [];
	let runStart = bestPositions[0]!;
	let runEnd = runStart + 1;
	for (let i = 1; i < bestPositions.length; i += 1) {
		const pos = bestPositions[i]!;
		if (pos === runEnd) {
			runEnd = pos + 1;
		} else {
			terms.push(textLower.slice(runStart, runEnd));
			runStart = pos;
			runEnd = pos + 1;
		}
	}
	terms.push(textLower.slice(runStart, runEnd));

	return {
		start: bestStart,
		end: bestEnd,
		matchTerms: [...new Set(terms.filter(Boolean))],
	};
}

/**
 * 词片/二元组滑窗模糊匹配：适合「大概记得几个关键词但顺序/措辞不同」的查询。
 */
function findFuzzyWindow(
	textLower: string,
	units: readonly string[],
	isShortField: boolean,
): { start: number; end: number; coverage: number; hitCount: number; matchTerms: string[] } | null {
	if (units.length < 2) return null;
	// 收集所有命中位置（每个 unit 最多记前 12 次出现，防止大文档爆炸）
	const hits: Array<{ pos: number; end: number; unit: string }> = [];
	const presentUnits = new Set<string>();
	for (const unit of units) {
		let from = 0;
		let count = 0;
		while (from < textLower.length && count < 12) {
			const pos = textLower.indexOf(unit, from);
			if (pos < 0) break;
			hits.push({ pos, end: pos + unit.length, unit });
			presentUnits.add(unit);
			count += 1;
			from = pos + unit.length;
		}
	}
	const minDistinct = Math.max(2, Math.ceil(units.length * 0.55));
	if (presentUnits.size < minDistinct) return null;

	if (isShortField) {
		hits.sort((a, b) => a.pos - b.pos);
		return {
			start: hits[0]!.pos,
			end: hits[hits.length - 1]!.end,
			coverage: presentUnits.size / units.length,
			hitCount: presentUnits.size,
			matchTerms: [...presentUnits],
		};
	}

	hits.sort((a, b) => a.pos - b.pos);
	const WINDOW_CHARS = 160;
	let best: { start: number; end: number; coverage: number; hitCount: number; matchTerms: string[] } | null = null;
	const inWindow = new Map<string, number>();
	let left = 0;

	for (let right = 0; right < hits.length; right += 1) {
		const cur = hits[right]!;
		inWindow.set(cur.unit, (inWindow.get(cur.unit) ?? 0) + 1);

		while (left < right && cur.end - hits[left]!.pos > WINDOW_CHARS) {
			const drop = hits[left]!;
			const prev = inWindow.get(drop.unit) ?? 0;
			if (prev <= 1) inWindow.delete(drop.unit);
			else inWindow.set(drop.unit, prev - 1);
			left += 1;
		}

		const distinct = inWindow.size;
		if (distinct >= minDistinct) {
			const start = hits[left]!.pos;
			const end = cur.end;
			const coverage = distinct / units.length;
			if (
				!best ||
				distinct > best.hitCount ||
				(distinct === best.hitCount && end - start < best.end - best.start)
			) {
				best = {
					start,
					end,
					coverage,
					hitCount: distinct,
					matchTerms: [...inWindow.keys()],
				};
			}
		}
	}

	return best;
}

/** 对单段文本执行三档匹配（精确 → 紧凑子序列 → 二元组窗口） */
export function matchText(
	text: string,
	queryLower: string,
	tokens: readonly string[],
	compactQuery: string,
	fuzzyUnits: readonly string[],
	options: { isShortField?: boolean } = {},
): MatchDetail | null {
	if (!text) return null;
	const textLower = text.toLowerCase();

	// 1. 精确全分词命中
	if (tokens.length > 0 && tokens.every((tok) => textLower.includes(tok))) {
		const exactIdx = textLower.indexOf(queryLower);
		if (exactIdx >= 0) {
			return {
				tier: 3,
				score: 100,
				fuzzy: false,
				start: exactIdx,
				end: exactIdx + queryLower.length,
				matchTerms: tokens.length > 1 ? [queryLower, ...tokens] : [queryLower],
			};
		}
		// 多词乱序全命中：找最小覆盖片段
		const positions = tokens.map((tok) => ({ tok, pos: textLower.indexOf(tok) })).sort((a, b) => a.pos - b.pos);
		const start = positions[0]!.pos;
		const last = positions[positions.length - 1]!;
		const end = last.pos + last.tok.length;
		const proximityBonus = end - start <= 120 ? 15 : 0;
		return {
			tier: 3,
			score: 80 + proximityBonus,
			fuzzy: false,
			start,
			end,
			matchTerms: [...tokens],
		};
	}

	// 2. 紧凑有序子序列模糊（如「模型看不到」→「模型怎么看不到了」）
	if (compactQuery.length >= 2 && (CJK_CHAR_RE.test(compactQuery) || compactQuery.length >= 4)) {
		const sub = findCompactSubsequence(textLower, compactQuery);
		if (sub) {
			const span = Math.max(1, sub.end - sub.start);
			const compactness = compactQuery.length / span;
			return {
				tier: 2,
				score: Math.round(52 + compactness * 24),
				fuzzy: true,
				start: sub.start,
				end: sub.end,
				matchTerms: sub.matchTerms,
			};
		}
	}

	// 3. 词片 / CJK 2-gram 窗口模糊（适合记忆模糊、词序颠倒、多字少字）
	if (fuzzyUnits.length >= 2) {
		const win = findFuzzyWindow(textLower, fuzzyUnits, options.isShortField === true);
		if (win) {
			return {
				tier: 1,
				score: Math.round(30 + win.coverage * 28),
				fuzzy: true,
				start: win.start,
				end: win.end,
				matchTerms: win.matchTerms,
			};
		}
	}

	return null;
}

/** 围绕命中区间裁剪出简洁可读的正文预览片段 */
export function extractSnippet(text: string, start: number, end: number): string {
	if (text.length <= SNIPPET_RADIUS * 2 + 24) return text;
	const safeStart = Math.max(0, Math.min(start, text.length));
	const safeEnd = Math.max(safeStart, Math.min(end, text.length));
	const matchLen = safeEnd - safeStart;
	const leftPad = matchLen > 50 ? 22 : SNIPPET_RADIUS;
	const rightPad = matchLen > 50 ? 30 : SNIPPET_RADIUS + 14;
	const sliceStart = Math.max(0, safeStart - leftPad);
	const sliceEnd = Math.min(text.length, safeEnd + rightPad);
	const prefix = sliceStart > 0 ? "…" : "";
	const suffix = sliceEnd < text.length ? "…" : "";
	return `${prefix}${text.slice(sliceStart, sliceEnd).trim()}${suffix}`;
}

/** 把内存里的 UiMessage[] 转成供搜索的纯文本片段（跳过工具大输出与思考块） */
export function chunksFromUiMessages(messages: readonly UiMessage[]): SearchChunk[] {
	const chunks: SearchChunk[] = [];
	let total = 0;
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "assistant") continue;
		const parts: string[] = [];
		for (const block of message.blocks) {
			if (block.kind === "text" && block.text) parts.push(block.text);
		}
		const cleaned = cleanSearchText(parts.join(" "));
		if (!cleaned) continue;
		const clipped = cleaned.length > MAX_CHUNK_CHARS ? cleaned.slice(0, MAX_CHUNK_CHARS) : cleaned;
		chunks.push({ role: message.role, text: clipped });
		total += clipped.length;
		if (total >= MAX_SESSION_CHARS) break;
	}
	return chunks;
}

/** 把引擎只读 readTranscript 返回的 EngineMessage[] 转成供搜索的纯文本片段 */
export function chunksFromEngineMessages(messages: readonly EngineMessage[]): SearchChunk[] {
	const chunks: SearchChunk[] = [];
	let total = 0;
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "assistant") continue;
		const cleaned = cleanSearchText(message.text);
		if (!cleaned) continue;
		const clipped = cleaned.length > MAX_CHUNK_CHARS ? cleaned.slice(0, MAX_CHUNK_CHARS) : cleaned;
		chunks.push({ role: message.role, text: clipped });
		total += clipped.length;
		if (total >= MAX_SESSION_CHARS) break;
	}
	return chunks;
}

/** 直接解析 pi 的 JSONL 会话文件（不占引擎句柄，支持搜索全部历史 pi 会话） */
export async function readPiJsonlChunks(sessionPath: string): Promise<SearchChunk[]> {
	let raw: string;
	try {
		raw = await readFile(sessionPath, "utf8");
	} catch {
		return [];
	}
	const chunks: SearchChunk[] = [];
	let total = 0;
	for (const line of raw.split("\n")) {
		if (!line.includes('"message"')) continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (record.type !== "message") continue;
		const msg = record.message as { role?: unknown; content?: unknown } | undefined;
		if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
		let text = "";
		if (typeof msg.content === "string") {
			text = msg.content;
		} else if (Array.isArray(msg.content)) {
			text = msg.content
				.map((part) => {
					if (!part || typeof part !== "object") return "";
					const item = part as { type?: unknown; text?: unknown };
					if (item.type && item.type !== "text") return "";
					return typeof item.text === "string" ? item.text : "";
				})
				.filter(Boolean)
				.join(" ");
		}
		const cleaned = cleanSearchText(text);
		if (!cleaned) continue;
		const clipped = cleaned.length > MAX_CHUNK_CHARS ? cleaned.slice(0, MAX_CHUNK_CHARS) : cleaned;
		chunks.push({ role: msg.role, text: clipped });
		total += clipped.length;
		if (total >= MAX_SESSION_CHARS) break;
	}
	return chunks;
}

/** 对单个会话（标题 + 项目名 + 正文片段）综合打分，返回最佳命中 */
export function scoreSessionCandidate(input: {
	id: string;
	cwd: string;
	title: string;
	projectName: string;
	updatedAt: number;
	chunks: readonly SearchChunk[];
	queryLower: string;
	tokens: readonly string[];
	compactQuery: string;
	fuzzyUnits: readonly string[];
}): SessionSearchHit | null {
	const { id, cwd, title, projectName, updatedAt, chunks, queryLower, tokens, compactQuery, fuzzyUnits } = input;
	const cleanTitle = cleanSearchText(title);
	const cleanProject = cleanSearchText(projectName);

	const titleMatch = matchText(cleanTitle, queryLower, tokens, compactQuery, fuzzyUnits, { isShortField: true });
	const projectMatch = matchText(cleanProject, queryLower, tokens, compactQuery, fuzzyUnits, { isShortField: true });
	const combinedMeta = `${cleanTitle} ${cleanProject}`.trim();
	const metaMatch =
		!titleMatch && !projectMatch && tokens.length > 1
			? matchText(combinedMeta, queryLower, tokens, compactQuery, fuzzyUnits, { isShortField: true })
			: null;

	// 正文匹配：优先找单条消息里得分最高的命中
	let bestContent: { detail: MatchDetail; chunk: SearchChunk } | null = null;
	for (const chunk of chunks) {
		const detail = matchText(chunk.text, queryLower, tokens, compactQuery, fuzzyUnits);
		if (!detail) continue;
		// 稍微偏好用户自己说过的话（用户搜回忆时常按自己问过的原话搜）
		const roleBonus = chunk.role === "user" ? 6 : 0;
		const weighted = detail.score + roleBonus;
		if (
			!bestContent ||
			detail.tier > bestContent.detail.tier ||
			(detail.tier === bestContent.detail.tier && weighted > bestContent.detail.score)
		) {
			bestContent = { detail: { ...detail, score: weighted }, chunk };
			if (detail.tier === 3 && detail.score >= 100 && chunk.role === "user") break;
		}
	}

	// 多关键词跨消息命中兜底（如一条消息说了「自动升级」，另一条说了「R2」）
	if (!bestContent && tokens.length > 1 && chunks.length > 1) {
		const remaining = new Set(tokens);
		let firstHitChunk: SearchChunk | null = null;
		let firstHitPos = 0;
		let firstHitToken = "";
		for (const chunk of chunks) {
			const lower = chunk.text.toLowerCase();
			for (const tok of remaining) {
				const idx = lower.indexOf(tok);
				if (idx >= 0) {
					remaining.delete(tok);
					if (!firstHitChunk) {
						firstHitChunk = chunk;
						firstHitPos = idx;
						firstHitToken = tok;
					}
				}
			}
			if (remaining.size === 0) break;
		}
		if (remaining.size === 0 && firstHitChunk) {
			bestContent = {
				detail: {
					tier: 3,
					score: 62,
					fuzzy: false,
					start: firstHitPos,
					end: firstHitPos + firstHitToken.length,
					matchTerms: [...tokens],
				},
				chunk: firstHitChunk,
			};
		}
	}

	// 挑选最优展示来源：精确标题 > 精确项目 > 精确正文 > 模糊标题 > 模糊正文 > 模糊项目
	const candidates: Array<{
		source: "title" | "project" | "content";
		rank: number;
		fuzzy: boolean;
		role?: "user" | "assistant";
		snippet?: string;
		matchTerms: string[];
	}> = [];

	if (titleMatch) {
		candidates.push({
			source: "title",
			rank: titleMatch.tier * 1000 + titleMatch.score + 220,
			fuzzy: titleMatch.fuzzy,
			matchTerms: titleMatch.matchTerms,
			...(bestContent
				? {
						role: bestContent.chunk.role,
						snippet: extractSnippet(bestContent.chunk.text, bestContent.detail.start, bestContent.detail.end),
					}
				: {}),
		});
	}
	if (projectMatch) {
		candidates.push({
			source: "project",
			rank: projectMatch.tier * 1000 + projectMatch.score + 120,
			fuzzy: projectMatch.fuzzy,
			matchTerms: projectMatch.matchTerms,
			...(bestContent
				? {
						role: bestContent.chunk.role,
						snippet: extractSnippet(bestContent.chunk.text, bestContent.detail.start, bestContent.detail.end),
					}
				: {}),
		});
	}
	if (metaMatch) {
		candidates.push({
			source: "title",
			rank: metaMatch.tier * 1000 + metaMatch.score + 140,
			fuzzy: metaMatch.fuzzy,
			matchTerms: metaMatch.matchTerms,
		});
	}
	if (bestContent) {
		candidates.push({
			source: "content",
			rank: bestContent.detail.tier * 1000 + bestContent.detail.score + 160,
			fuzzy: bestContent.detail.fuzzy,
			role: bestContent.chunk.role,
			snippet: extractSnippet(bestContent.chunk.text, bestContent.detail.start, bestContent.detail.end),
			matchTerms: bestContent.detail.matchTerms,
		});
	}

	if (candidates.length === 0) return null;
	candidates.sort((a, b) => b.rank - a.rank);
	const winner = candidates[0]!;
	return {
		id,
		cwd,
		title: cleanTitle || "(未命名会话)",
		projectName: cleanProject || "未分组",
		updatedAt,
		matchSource: winner.source,
		fuzzy: winner.fuzzy,
		...(winner.role ? { role: winner.role } : {}),
		...(winner.snippet ? { snippet: winner.snippet } : {}),
		matchTerms: winner.matchTerms,
		score: winner.rank,
	};
}

type CandidateRecord = {
	id: string;
	cwd: string;
	title: string;
	projectName: string;
	updatedAt: number;
	sessionPath?: string;
};

/**
 * 创建绑定到单个引擎 Runtime 的会话检索器（带 LRU 文本缓存与并发/耗时预算控制）。
 */
export function createSessionSearcher(deps: {
	getProjects: () => readonly PiProject[];
	getConversations: () => readonly ConversationMeta[];
	getMemoryMessages: (conversationId: string) => readonly UiMessage[] | undefined;
	getAliases: () => Readonly<Record<string, string>>;
	getArchivedIds: () => readonly string[];
	readTranscript: (sessionId: string) => Promise<EngineMessage[]>;
	now?: () => number;
}): {
	search: (query: string, options?: { limit?: number }) => Promise<SessionSearchResponse>;
	clearCache: () => void;
} {
	const cache = new Map<string, { updatedAt: number; chunks: SearchChunk[] }>();
	const now = deps.now ?? Date.now;

	const cachePut = (id: string, updatedAt: number, chunks: SearchChunk[]): void => {
		cache.delete(id);
		cache.set(id, { updatedAt, chunks });
		if (cache.size > MAX_CACHED_SESSIONS) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
	};

	const collectCandidates = (): CandidateRecord[] => {
		const archived = new Set(deps.getArchivedIds());
		const aliases = deps.getAliases();
		const byId = new Map<string, CandidateRecord>();
		const localTitles = new Map<string, ConversationMeta>();
		for (const conv of deps.getConversations()) {
			if (conv.ephemeral || archived.has(conv.id)) continue;
			localTitles.set(conv.id, conv);
		}

		for (const project of deps.getProjects()) {
			const projectName = aliases[project.cwd] || project.name || project.cwd || "未分组";
			for (const session of project.sessions) {
				if (archived.has(session.id)) continue;
				const local = localTitles.get(session.id);
				byId.set(session.id, {
					id: session.id,
					cwd: local?.workspace || project.cwd,
					title: local?.title || session.title,
					projectName,
					updatedAt: Math.max(session.updatedAt || 0, local?.updatedAt || 0),
					...(session.sessionPath ? { sessionPath: session.sessionPath } : {}),
				});
			}
		}

		for (const [id, conv] of localTitles) {
			if (byId.has(id)) continue;
			const projectName = aliases[conv.workspace] || conv.workspace.split(/[\\/]/).filter(Boolean).pop() || "未分组";
			byId.set(id, {
				id,
				cwd: conv.workspace,
				title: conv.title || "新对话",
				projectName,
				updatedAt: conv.updatedAt || conv.createdAt || 0,
			});
		}

		// 最近修改过的会话优先扫描，确保在耗时预算内先命中近期对话
		return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	};

	const loadChunksFor = async (candidate: CandidateRecord): Promise<SearchChunk[]> => {
		const mem = deps.getMemoryMessages(candidate.id);
		if (mem && mem.length > 0) {
			const chunks = chunksFromUiMessages(mem);
			cachePut(candidate.id, candidate.updatedAt, chunks);
			return chunks;
		}
		const cached = cache.get(candidate.id);
		if (cached && cached.updatedAt === candidate.updatedAt) {
			// LRU 续期
			cache.delete(candidate.id);
			cache.set(candidate.id, cached);
			return cached.chunks;
		}
		let chunks: SearchChunk[] = [];
		try {
			if (candidate.sessionPath) {
				chunks = await readPiJsonlChunks(candidate.sessionPath);
			}
			if (chunks.length === 0) {
				const transcript = await deps.readTranscript(candidate.id);
				chunks = chunksFromEngineMessages(transcript);
			}
		} catch {
			chunks = [];
		}
		cachePut(candidate.id, candidate.updatedAt, chunks);
		return chunks;
	};

	return {
		async search(rawQuery: string, options?: { limit?: number }): Promise<SessionSearchResponse> {
			const query = rawQuery.trim();
			const limit = Math.max(1, Math.min(options?.limit ?? DEFAULT_LIMIT, 100));
			if (!query) return { query: "", results: [], truncated: false };

			const queryLower = query.toLowerCase();
			const tokens = queryLower.split(/\s+/).filter(Boolean);
			const compactQuery = queryLower.replace(/\s+/g, "");
			const fuzzyUnits = extractFuzzyUnits(queryLower);

			const candidates = collectCandidates();
			const hits: SessionSearchHit[] = [];
			const deadline = now() + SCAN_BUDGET_MS;
			let truncated = false;

			let cursor = 0;
			const worker = async (): Promise<void> => {
				while (cursor < candidates.length) {
					const idx = cursor;
					cursor += 1;
					const candidate = candidates[idx]!;
					// 超出冷扫描预算时：仅做标题/项目名匹配，不阻塞前端
					const hasWarmText =
						(deps.getMemoryMessages(candidate.id)?.length ?? 0) > 0 ||
						cache.get(candidate.id)?.updatedAt === candidate.updatedAt;
					let chunks: SearchChunk[] = [];
					if (hasWarmText || now() <= deadline) {
						chunks = await loadChunksFor(candidate);
					} else {
						truncated = true;
					}
					const hit = scoreSessionCandidate({
						...candidate,
						chunks,
						queryLower,
						tokens,
						compactQuery,
						fuzzyUnits,
					});
					if (hit) hits.push(hit);
				}
			};

			const workerCount = Math.min(LOAD_CONCURRENCY, Math.max(1, candidates.length));
			await Promise.all(Array.from({ length: workerCount }, () => worker()));

			hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
			return {
				query,
				results: hits.slice(0, limit),
				truncated,
			};
		},

		clearCache() {
			cache.clear();
		},
	};
}
