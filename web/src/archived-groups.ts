/**
 * 把「已归档的会话 id」按项目分组（纯函数）。
 * 归档只是从主列表隐藏，会话数据仍在 pi 的存储里。
 *
 * 行上只留标题（用户 2026-11-03：每行后面那个灰字「已归档」不要了）——
 * 整个清单本来就在「已归档 · N」下面，每条再写一遍是纯噪声。
 */
import type { PiProject, SessionPrefs } from "./types.ts";
import { tNow } from "./use-language.ts";

export type ArchivedGroup = { cwd: string; name: string; items: { id: string; title: string }[] };

export function groupArchived(projects: PiProject[], prefs: SessionPrefs): ArchivedGroup[] {
	return projects
		.map((project) => ({
			cwd: project.cwd,
			name: project.name || project.cwd,
			items: project.sessions
				.filter((session) => prefs.archived.includes(session.id))
				.map((session) => ({
					id: session.id,
					title: session.title || tNow("（无标题）", "(untitled)"),
				})),
		}))
		.filter((group) => group.items.length > 0);
}

/** 项目默认展开规则：显式记录优先；否则第一个项目或含当前会话的项目展开 */
export function isProjectOpen(
	project: { cwd: string; sessions: { id: string }[] },
	_index: number,
	openMap: Record<string, boolean>,
	activeId: string | null,
): boolean {
	if (Object.hasOwn(openMap, project.cwd)) return openMap[project.cwd] === true;
	// 未手动展开过的项目默认收起（不再强制展开第一个项目），仅在包含当前活跃会话时临时展开
	return activeId !== null && project.sessions.some((session) => session.id === activeId);
}
