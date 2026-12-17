/**
 * 引擎列表排序与可见性过滤（纯函数，Web 端各选择器与设置页共用）。
 *
 * 设计口径：
 *  1. 显式 `engineOrder`（用户在「设置 → 引擎 → 可用引擎」拖拽保存的全量顺序）优先级最高，
 *     保证已勾选与未勾选引擎拖动后都能固定在目标位置、刷新不丢，且全选（`enabledEngines = []`）时
 *     依然保留自定义顺序；
 *  2. 若尚未保存 `engineOrder`、但 `enabledEngines` 带有自定义顺序（例如手工编辑 settings.json
 *     或通过 AI 工具直接设置白名单顺序），则在不打乱未勾选引擎槽位的前提下按 `enabledEngines` 顺序排布，
 *     避免点击勾选/取消勾选时列表无故乱跳；
 *  3. 后续版本新增的引擎（不在旧顺序数组中）自动按服务端注册表顺序追加在末尾；
 *     已移除/未知的旧引擎名会被静默忽略。
 */

export type NamedEngine = { name: string };

/** 去重并清洗引擎名称数组（严格保留首次出现的顺序） */
function cleanNameList(list: readonly string[] | null | undefined): string[] {
	if (!list || list.length === 0) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of list) {
		const name = raw.trim();
		if (name === "" || seen.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out;
}

/** 对引擎数组按 `name` 去重（保留首次出现项） */
function dedupeEngines<T extends NamedEngine>(engines: readonly T[] | null | undefined): T[] {
	if (!engines || engines.length === 0) return [];
	const seen = new Set<string>();
	const out: T[] = [];
	for (const engine of engines) {
		if (!engine.name || seen.has(engine.name)) continue;
		seen.add(engine.name);
		out.push(engine);
	}
	return out;
}

/**
 * 对全部引擎按用户偏好排序：
 *  - 有 `engineOrder` 时严格按 `engineOrder` 排列，其余未列出引擎按原顺序追加；
 *  - 无 `engineOrder` 但有 `enabledEngines` 时，将已启用引擎按 `enabledEngines` 顺序原地填入其既有槽位，
 *    既尊重白名单顺序又避免设置页勾选/取消勾选时卡片乱跳；
 *  - 两者都为空时原样返回注册表顺序。
 */
export function orderEngines<T extends NamedEngine>(
	engines: readonly T[] | null | undefined,
	engineOrder?: readonly string[] | null | undefined,
	enabledEngines?: readonly string[] | null | undefined,
): T[] {
	const unique = dedupeEngines(engines);
	if (unique.length <= 1) return unique;

	const explicitOrder = cleanNameList(engineOrder);
	if (explicitOrder.length > 0) {
		const byName = new Map<string, T>();
		for (const engine of unique) byName.set(engine.name, engine);
		const placed = new Set<string>();
		const out: T[] = [];
		for (const name of explicitOrder) {
			const matched = byName.get(name);
			if (!matched || placed.has(name)) continue;
			placed.add(name);
			out.push(matched);
		}
		for (const engine of unique) {
			if (!placed.has(engine.name)) out.push(engine);
		}
		return out;
	}

	const enabled = cleanNameList(enabledEngines);
	if (enabled.length === 0) return unique;

	const byName = new Map<string, T>();
	for (const engine of unique) byName.set(engine.name, engine);
	const orderedEnabled: T[] = [];
	const enabledSet = new Set<string>();
	for (const name of enabled) {
		const matched = byName.get(name);
		if (!matched || enabledSet.has(name)) continue;
		enabledSet.add(name);
		orderedEnabled.push(matched);
	}
	if (orderedEnabled.length <= 1) return unique;

	// 原地槽位回填：未勾选引擎位置不变，已勾选引擎按 enabledEngines 顺序依次落入原有槽位
	let cursor = 0;
	return unique.map((engine) => {
		if (!enabledSet.has(engine.name)) return engine;
		const next = orderedEnabled[cursor];
		cursor += 1;
		return next ?? engine;
	});
}

export type SelectVisibleEnginesOptions = {
	enabledEngines?: readonly string[] | null | undefined;
	engineOrder?: readonly string[] | null | undefined;
	/** 即使不在 enabledEngines 白名单中也要保留的引擎（如当前正在使用的引擎、角色默认 pi） */
	alwaysInclude?: readonly (string | null | undefined)[];
	/** 白名单过滤后若为空，是否回退返回全部已排序引擎（默认 false） */
	fallbackToAll?: boolean;
};

/**
 * 过滤并排序可见引擎列表（供顶栏/底栏 EnginePicker、多引擎 PK、@ 委派、角色表单、定时任务、跨引擎分叉等共用）。
 */
export function selectVisibleEngines<T extends NamedEngine>(
	engines: readonly T[] | null | undefined,
	options: SelectVisibleEnginesOptions = {},
): T[] {
	const enabled = cleanNameList(options.enabledEngines);
	const ordered = orderEngines(engines, options.engineOrder, enabled);
	if (ordered.length === 0 || enabled.length === 0) return ordered;

	const allowSet = new Set<string>(enabled);
	for (const extra of options.alwaysInclude ?? []) {
		const trimmed = extra?.trim();
		if (trimmed) allowSet.add(trimmed);
	}
	const filtered = ordered.filter((engine) => allowSet.has(engine.name));
	if (filtered.length === 0 && options.fallbackToAll) return ordered;
	return filtered;
}

/**
 * 拖拽重排纯函数：将 `draggedName` 移动到 `targetName` 的上方（`before`）或下方（`after`）。
 * 若起止位置无变化或名称不存在，直接返回原数组引用（便于调用方判断无操作跳过写盘）。
 */
export function reorderEngineList(
	order: readonly string[],
	draggedName: string,
	targetName: string,
	position: "before" | "after",
): string[] {
	if (!draggedName || !targetName || draggedName === targetName) return order as string[];
	const fromIndex = order.indexOf(draggedName);
	const targetIndex = order.indexOf(targetName);
	if (fromIndex < 0 || targetIndex < 0) return order as string[];

	const rest = order.filter((name) => name !== draggedName);
	const nextTargetIndex = rest.indexOf(targetName);
	if (nextTargetIndex < 0) return order as string[];
	const insertAt = position === "before" ? nextTargetIndex : nextTargetIndex + 1;
	const next = [...rest.slice(0, insertAt), draggedName, ...rest.slice(insertAt)];

	if (next.length === order.length && next.every((item, idx) => item === order[idx])) {
		return order as string[];
	}
	return next;
}
