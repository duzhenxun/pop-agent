/**
 * 项目排序（ADR-0028 §3）：pinned 段在上 → 其余按显式 order → 未手动排过序的按项目创建时间正序排在后面。
 *
 * 为什么按「项目创建时间（最早一条会话的 startedAt）」正序，而不是按最新会话时间倒序：
 *   - 只要项目里某条会话正在跑、被更新，或者在老项目里新建了一条会话，按最新时间排就会把整个项目顶到最前面；
 *   - 改为「置顶 → 手动顺序 → 按最早创建时间正序」，已有项目永远待在原位，不会因为会话活跃而自己往上跑。
 */
import type { ProjectPrefs } from "./types.ts";

type SortableProject = {
	cwd: string;
	createdAt?: number;
	sessions: { startedAt: number; updatedAt?: number }[];
};

/**
 * 项目的创建时间：优先用显式 `createdAt`，否则取该项目下最早一条会话的 `startedAt`。
 * 没有任何有效时间戳时返回 `Infinity`，统一落到未排序段末尾再按 `cwd` 字典序稳定兜底。
 */
export function projectCreatedAt(project: SortableProject): number {
	if (typeof project.createdAt === "number" && Number.isFinite(project.createdAt) && project.createdAt > 0) {
		return project.createdAt;
	}
	let earliest = Number.POSITIVE_INFINITY;
	for (const session of project.sessions) {
		const ts = session.startedAt > 0 ? session.startedAt : (session.updatedAt ?? 0);
		if (ts > 0 && ts < earliest) earliest = ts;
	}
	return Number.isFinite(earliest) ? earliest : Number.POSITIVE_INFINITY;
}

/** cwd → 首次出现的索引：与服务端归一化（去重保留首次）对齐，脏数据不改变相对顺序 */
function firstIndex(list: string[]): Map<string, number> {
	const map = new Map<string, number>();
	list.forEach((cwd, index) => {
		if (!map.has(cwd)) map.set(cwd, index);
	});
	return map;
}

export function sortProjects<T extends SortableProject>(projects: T[], prefs: ProjectPrefs): T[] {
	const pinnedOrder = firstIndex(prefs.pinned);
	const explicitOrder = firstIndex(prefs.order);

	const pinned = projects
		.filter((project) => pinnedOrder.has(project.cwd))
		.sort((a, b) => (pinnedOrder.get(a.cwd) ?? 0) - (pinnedOrder.get(b.cwd) ?? 0));

	const rest = projects.filter((project) => !pinnedOrder.has(project.cwd));
	const known = rest
		.filter((project) => explicitOrder.has(project.cwd))
		.sort((a, b) => (explicitOrder.get(a.cwd) ?? 0) - (explicitOrder.get(b.cwd) ?? 0));
	// 未置顶且未手动移动过的项目：按项目创建时间正序稳定排列，跟在手动顺序段后面
	const fresh = rest
		.filter((project) => !explicitOrder.has(project.cwd))
		.sort((a, b) => {
			const ca = projectCreatedAt(a);
			const cb = projectCreatedAt(b);
			if (ca !== cb) return ca - cb;
			return a.cwd.localeCompare(b.cwd);
		});

	return [...pinned, ...known, ...fresh];
}

/**
 * 拖动改项目顺序（侧栏那个手势背后的纯函数）：把 `from` 插到 `target` 的**前 / 后**，
 * 再按「谁在置顶段」把结果拆回 `pinned` / `order` 两段。
 *
 * 输入 `visible` 是**当前看到的顺序**（`sortProjects` 之后那一整列 cwd）—— 用它当唯一真相，
 * 而不是分别去动 `order` / `pinned` 两个数组：前者跟眼睛看到的一致，后者一不小心就得出
 * 「拖完一处、另一处顺序莫名变了」。
 *
 * 跨段拖动按**目标所在段**算归属：拖到置顶段里就顺便置顶，拖回下面段就取消置顶。
 * 不这么做的话，松手那一下 `sortProjects` 会把它排回自己那一段的原位，看着像「拖了没反应」。
 *
 * 返回 null = 这次拖动不该改动任何东西（拖到自己身上 / 目标不在列表里）。
 */
export function reorderProjects(input: {
	visible: string[];
	pinned: string[];
	from: string;
	target: string;
	after: boolean;
}): { pinned: string[]; order: string[] } | null {
	const { visible, pinned, from, target, after } = input;
	if (from === target || !visible.includes(from)) return null;
	const nextPinned = new Set(pinned);
	if (pinned.includes(target)) nextPinned.add(from);
	else nextPinned.delete(from);
	const next = visible.filter((cwd) => cwd !== from);
	// 目标索引要在「摘掉被拖项之后」的列表里量：否则往前拖时下标会偏一格
	const at = next.indexOf(target);
	if (at < 0) return null;
	next.splice(at + (after ? 1 : 0), 0, from);
	return {
		pinned: next.filter((cwd) => nextPinned.has(cwd)),
		order: next.filter((cwd) => !nextPinned.has(cwd)),
	};
}
