/**
 * 手机端引擎列表排序与可见性过滤（与 web/src/engine-order.ts 同口径）。
 */

export type NamedEngine = { name: string };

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

	let cursor = 0;
	return unique.map((engine) => {
		if (!enabledSet.has(engine.name)) return engine;
		const next = orderedEnabled[cursor];
		cursor += 1;
		return next ?? engine;
	});
}

export function selectVisibleEngines<T extends NamedEngine>(
	engines: readonly T[] | null | undefined,
	options: {
		enabledEngines?: readonly string[] | null | undefined;
		engineOrder?: readonly string[] | null | undefined;
		alwaysInclude?: readonly (string | null | undefined)[];
	} = {},
): T[] {
	const enabled = cleanNameList(options.enabledEngines);
	const ordered = orderEngines(engines, options.engineOrder, enabled);
	if (ordered.length === 0 || enabled.length === 0) return ordered;

	const allowSet = new Set<string>(enabled);
	for (const extra of options.alwaysInclude ?? []) {
		const trimmed = extra?.trim();
		if (trimmed) allowSet.add(trimmed);
	}
	return ordered.filter((engine) => allowSet.has(engine.name));
}
