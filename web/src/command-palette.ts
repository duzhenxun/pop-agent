/**
 * 全局 ⌘K 命令面板的纯检索、前缀路由与排序逻辑（零 React 依赖，便于单测）。
 *
 * 交互约定：
 *  - 支持无前缀全局检索（跨会话 / 项目 / 引擎 / 模型 / 技能 / 动作）；
 *  - 支持快捷前缀缩小范围：`>` 动作、`#` 会话、`@` 项目、`/` 技能；
 *  - 支持多词空格分词（全部命中才返回）+ 连续子串 / 词边界 / 子序列模糊匹配打分；
 *  - 空输入时返回精简的默认推荐（近期会话 + 常用动作 + 引擎 + 项目 + 技能），打开就能直接选。
 */

export type PaletteCategory = "session" | "project" | "engine" | "model" | "skill" | "action";

export type PaletteScope = "all" | "session" | "project" | "engine_model" | "skill" | "action";

export type PaletteItem = {
	id: string;
	category: PaletteCategory;
	title: string;
	subtitle?: string;
	/** 额外搜索关键词（英文别名、路径、provider、命令名等，不直接展示但参与检索） */
	keywords?: string;
	/** 右侧状态徽标（例如「当前」「未安装」） */
	badge?: string;
	/** 右侧快捷键组合（原始 combo，由 UI 格式化） */
	shortcut?: string | null;
	/** 引擎图标地址（仅 engine 条目使用） */
	iconSrc?: string;
	/** 排序时间戳（会话/项目在同分或空查询时按最近活跃优先） */
	recency?: number;
	/** 是否当前激活项（微弱提权或加徽标） */
	active?: boolean;
	/** 禁用项（如未安装的引擎） */
	disabled?: boolean;
	/** 执行回调 */
	run: () => void;
};

export type PaletteGroup = {
	category: PaletteCategory;
	items: PaletteItem[];
};

const CATEGORY_ORDER: readonly PaletteCategory[] = ["session", "action", "engine", "model", "project", "skill"];

/** 空查询时每个分组最多展示多少条，避免首屏被某一个大列表淹没 */
const EMPTY_LIMITS: Record<PaletteCategory, number> = {
	session: 5,
	action: 6,
	engine: 6,
	model: 4,
	project: 4,
	skill: 4,
};

/** 筛选单个分组时的默认展示上限 */
const SCOPED_EMPTY_LIMIT = 24;

/** 有关键词时每个分组最多返回多少条 */
const SEARCH_GROUP_LIMIT = 10;

/**
 * 解析查询前缀：
 *   `> 终端` → scope="action", term="终端"
 *   `# bug`  → scope="session", term="bug"
 *   `@ pop`  → scope="project", term="pop"
 *   `/ git`  → scope="skill", term="git"
 */
export function parsePaletteQuery(
	raw: string,
	selectedScope: PaletteScope,
): { scope: PaletteScope; term: string; prefixMatched: boolean } {
	const trimmed = raw.trimStart();
	if (trimmed.startsWith(">")) {
		return { scope: "action", term: trimmed.slice(1).trim(), prefixMatched: true };
	}
	if (trimmed.startsWith("#")) {
		return { scope: "session", term: trimmed.slice(1).trim(), prefixMatched: true };
	}
	if (trimmed.startsWith("@")) {
		return { scope: "project", term: trimmed.slice(1).trim(), prefixMatched: true };
	}
	if (trimmed.startsWith("/")) {
		const rest = trimmed.slice(1).replace(/^skill:/i, "").trim();
		return { scope: "skill", term: rest, prefixMatched: true };
	}
	return { scope: selectedScope, term: trimmed.trim(), prefixMatched: false };
}

export function matchesPaletteScope(category: PaletteCategory, scope: PaletteScope): boolean {
	if (scope === "all") return true;
	if (scope === "engine_model") return category === "engine" || category === "model";
	return category === scope;
}

/** 单个词在单个字段中的匹配得分（0 = 不命中，越大越相关） */
function scoreTokenInField(token: string, field: string): number {
	if (!field) return 0;
	const lower = field.toLowerCase();
	if (lower === token) return 120;
	if (lower.startsWith(token)) return 95;
	const idx = lower.indexOf(token);
	if (idx >= 0) {
		const prev = lower[idx - 1];
		const isBoundary = prev === " " || prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === ":";
		return isBoundary ? 82 : 68 - Math.min(idx, 20);
	}
	// 子序列模糊匹配（例如 "g4n" 命中 "Gemini 4 Neon"、"oc" 命中 "OpenCode"）
	let ti = 0;
	let streak = 0;
	let bonus = 0;
	for (let fi = 0; fi < lower.length && ti < token.length; fi += 1) {
		if (lower[fi] === token[ti]) {
			const prev = lower[fi - 1];
			if (fi === 0 || prev === " " || prev === "/" || prev === "-" || prev === "_") bonus += 6;
			streak += 1;
			bonus += streak * 2;
			ti += 1;
		} else {
			streak = 0;
		}
	}
	if (ti < token.length) return 0;
	return Math.max(12, Math.min(54, 18 + bonus - Math.floor((lower.length - token.length) / 6)));
}

/** 多词综合打分：空格分隔的每个词都必须至少命中 title / subtitle / keywords 之一 */
export function scorePaletteItem(item: PaletteItem, query: string): number {
	const tokens = query
		.toLowerCase()
		.split(/\s+/)
		.filter((part) => part !== "");
	if (tokens.length === 0) return 1;

	let total = 0;
	for (const token of tokens) {
		const titleScore = scoreTokenInField(token, item.title) * 1.4;
		const subScore = item.subtitle ? scoreTokenInField(token, item.subtitle) * 0.95 : 0;
		const kwScore = item.keywords ? scoreTokenInField(token, item.keywords) * 0.8 : 0;
		const best = Math.max(titleScore, subScore, kwScore);
		if (best <= 0) return 0;
		total += best;
	}
	// 未禁用项略优，当前活跃项轻微提权
	if (item.active) total += 4;
	if (item.disabled) total -= 15;
	return total;
}

/** 过滤、排序并按分组输出命令面板结果 */
export function filterPaletteGroups(
	items: readonly PaletteItem[],
	rawQuery: string,
	selectedScope: PaletteScope,
): { groups: PaletteGroup[]; effectiveScope: PaletteScope; term: string } {
	const { scope, term } = parsePaletteQuery(rawQuery, selectedScope);
	const scoped = items.filter((item) => matchesPaletteScope(item.category, scope));

	if (term === "") {
		const byCategory = new Map<PaletteCategory, PaletteItem[]>();
		for (const item of scoped) {
			const bucket = byCategory.get(item.category) ?? [];
			bucket.push(item);
			byCategory.set(item.category, bucket);
		}
		const groups: PaletteGroup[] = [];
		for (const category of CATEGORY_ORDER) {
			const bucket = byCategory.get(category);
			if (!bucket || bucket.length === 0) continue;
			const limit = scope === "all" ? EMPTY_LIMITS[category] : SCOPED_EMPTY_LIMIT;
			groups.push({ category, items: bucket.slice(0, limit) });
		}
		return { groups, effectiveScope: scope, term };
	}

	const scoredByCategory = new Map<PaletteCategory, Array<{ item: PaletteItem; score: number }>>();
	for (const item of scoped) {
		const score = scorePaletteItem(item, term);
		if (score <= 0) continue;
		const bucket = scoredByCategory.get(item.category) ?? [];
		bucket.push({ item, score });
		scoredByCategory.set(item.category, bucket);
	}

	const groups: PaletteGroup[] = [];
	// 有搜索词时按每个分组最高分排前，让最相关的类别浮到最上面
	const rankedCategories = [...scoredByCategory.entries()]
		.map(([category, entries]) => {
			entries.sort((left, right) => {
				if (right.score !== left.score) return right.score - left.score;
				return (right.item.recency ?? 0) - (left.item.recency ?? 0);
			});
			const topScore = entries[0]?.score ?? 0;
			return { category, entries, topScore };
		})
		.sort((left, right) => {
			if (right.topScore !== left.topScore) return right.topScore - left.topScore;
			return CATEGORY_ORDER.indexOf(left.category) - CATEGORY_ORDER.indexOf(right.category);
		});

	const limit = scope === "all" ? SEARCH_GROUP_LIMIT : SCOPED_EMPTY_LIMIT;
	for (const { category, entries } of rankedCategories) {
		groups.push({ category, items: entries.slice(0, limit).map((entry) => entry.item) });
	}
	return { groups, effectiveScope: scope, term };
}

/** 计算标题里首个完整命中的高亮区间（仅在连续子串命中时高亮，避免把文字切得支离破碎） */
export function highlightRange(text: string, term: string): { start: number; end: number } | null {
	const firstToken = term
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.find((part) => part !== "");
	if (!firstToken) return null;
	const index = text.toLowerCase().indexOf(firstToken);
	if (index < 0) return null;
	return { start: index, end: index + firstToken.length };
}
