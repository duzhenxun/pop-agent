/**
 * 工作区路径的真实路径归一化与重复项目合并。
 *
 * 根因：macOS / Linux 上常见软链接目录（例如 `/data` → `/Users/xxx/data`，`/tmp` → `/private/tmp`）。
 * 宿主按启动目录 `resolve()` 得到 `/data/ai/pop-agent`，而部分引擎（agy / pi / codex 等）
 * 写入或返回的会话 `cwd` 是 `realpath` 后的 `/Users/xxx/data/ai/pop-agent`。
 * 浏览器侧无法调 `realpathSync`，仅靠字符串对比会把同一个物理项目拆成两个侧栏分组。
 *
 * 统一在服务端边界把工作区归一化到物理路径（不存在的目录沿最近存在的祖先做 `realpathSync`），
 * 并在会话清单入库前合并指向同一真实目录的 `PiProject`。
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import type { PiProject, PiSessionSummary } from "../protocol.js";

/** 去掉尾部路径分隔符（保留根目录 `/` 或盘符根如 `C:\`） */
function stripTrailingSlash(path: string): string {
	const root = parse(path).root;
	if (path === root) return path;
	return path.replace(/[\\/]+$/, "");
}

/**
 * 把路径归一化为真实物理路径：
 *   - 优先 `realpathSync`（解析所有软链接）；
 *   - 目标尚不存在时，向上找到最近存在的祖先目录做 `realpathSync`，再拼回剩余子路径；
 *   - 空串原样返回 `""`；永不抛错。
 */
export function canonicalCwd(cwd: string): string {
	const trimmed = cwd.trim();
	if (trimmed === "") return "";
	try {
		return stripTrailingSlash(realpathSync(trimmed));
	} catch {
		const resolved = resolve(trimmed);
		const missingParts: string[] = [];
		let cursor = resolved;
		while (true) {
			const parent = dirname(cursor);
			if (parent === cursor) return stripTrailingSlash(resolved);
			missingParts.unshift(basename(cursor));
			cursor = parent;
			try {
				const realBase = realpathSync(cursor);
				return stripTrailingSlash(join(realBase, ...missingParts));
			} catch {
				// 继续向上找最近存在的祖先目录
			}
		}
	}
}

/** 两条同 id 会话冲突时，挑更新时间更新或元数据更完整的一条 */
function preferSession(existing: PiSessionSummary, incoming: PiSessionSummary): PiSessionSummary {
	if (incoming.updatedAt !== existing.updatedAt) {
		return incoming.updatedAt > existing.updatedAt ? incoming : existing;
	}
	const existingScore = (existing.sessionPath ? 2 : 0) + (existing.model ? 1 : 0);
	const incomingScore = (incoming.sessionPath ? 2 : 0) + (incoming.model ? 1 : 0);
	return incomingScore > existingScore ? incoming : existing;
}

/** 项目默认创建时间：取最早一条会话的 `startedAt`（没有时回落 `updatedAt`），确保会话活跃不让项目跳位 */
function earliestProjectAt(sessions: readonly PiSessionSummary[]): number {
	let earliest = Number.POSITIVE_INFINITY;
	for (const session of sessions) {
		const ts = session.startedAt > 0 ? session.startedAt : session.updatedAt;
		if (ts > 0 && ts < earliest) earliest = ts;
	}
	return Number.isFinite(earliest) ? earliest : Number.POSITIVE_INFINITY;
}

/**
 * 把指向同一物理目录的多个 `PiProject` 合并为一个，按 `session.id` 去重，
 * 并把项目与会话里的 `cwd` 统一改写为真实路径。
 * 合并结果默认按项目创建时间正序稳定排列（不因会话更新而乱跳）。
 */
export function mergeProjectsByCanonicalCwd(projects: PiProject[]): PiProject[] {
	const cache = new Map<string, string>();
	const resolveCached = (raw: string): string => {
		const cached = cache.get(raw);
		if (cached !== undefined) return cached;
		const value = canonicalCwd(raw);
		cache.set(raw, value);
		return value;
	};

	const groups = new Map<
		string,
		{
			cwd: string;
			name: string;
			mergedCount: number;
			sessionsById: Map<string, PiSessionSummary>;
		}
	>();
	const order: string[] = [];

	for (const project of projects) {
		const cwd = resolveCached(project.cwd);
		let group = groups.get(cwd);
		if (!group) {
			const fallbackName = cwd ? basename(cwd) || cwd : project.name;
			group = {
				cwd,
				name: project.name || fallbackName,
				mergedCount: 0,
				sessionsById: new Map(),
			};
			groups.set(cwd, group);
			order.push(cwd);
		}
		group.mergedCount += 1;

		for (const session of project.sessions) {
			const sessionCwd = session.cwd ? resolveCached(session.cwd) : cwd;
			const normalizedSession: PiSessionSummary = {
				...session,
				cwd: sessionCwd || cwd,
			};
			const existing = group.sessionsById.get(session.id);
			group.sessionsById.set(
				session.id,
				existing ? preferSession(existing, normalizedSession) : normalizedSession,
			);
		}
	}

	return order
		.map((key) => {
			const group = groups.get(key)!;
			const sessions = [...group.sessionsById.values()];
			// 仅当多组被合并时按更新时间倒序重排，未发生合并时保留引擎原排序
			if (group.mergedCount > 1) {
				sessions.sort((a, b) => b.updatedAt - a.updatedAt);
			}
			return {
				cwd: group.cwd,
				name: group.name,
				sessions,
			};
		})
		.sort((a, b) => {
			const ca = earliestProjectAt(a.sessions);
			const cb = earliestProjectAt(b.sessions);
			if (ca !== cb) return ca - cb;
			return a.cwd.localeCompare(b.cwd);
		});
}
