/**
 * 「分叉到…」的目标引擎列表（跨引擎分叉，2026-12-09）。
 *
 * 数据源与新会话页的多引擎 PK 同一套判据（见 App.tsx 的 `visiblePkEngines`）：
 *   - 快照里的 `engines`（服务端已经滤掉了 hidden 的测试引擎）；
 *   - 再按设置里的 `enabledEngines` 白名单过滤（**空数组 = 不限制**）；
 *   - 去掉**当前引擎**：分叉到自己就是普通的原生分叉，那一项单独放在菜单最上面。
 *
 * 纯函数、单独一个文件：侧栏行、顶栏标题、消息气泡三处共用，也方便单测。
 */
import type { EngineOption } from "./types.ts";

export type ForkTarget = { name: string; label: string };

export function forkTargetEngines(
	engines: readonly EngineOption[] | null | undefined,
	enabledEngines: readonly string[] | null | undefined,
	currentEngine: string | null | undefined,
): ForkTarget[] {
	if (!engines || engines.length === 0) return [];
	const allow = enabledEngines && enabledEngines.length > 0 ? new Set(enabledEngines) : null;
	const seen = new Set<string>();
	const targets: ForkTarget[] = [];
	for (const engine of engines) {
		if (!engine.name || engine.name === currentEngine) continue;
		if (allow && !allow.has(engine.name)) continue;
		if (seen.has(engine.name)) continue;
		seen.add(engine.name);
		targets.push({ name: engine.name, label: engine.label || engine.name });
	}
	return targets;
}
