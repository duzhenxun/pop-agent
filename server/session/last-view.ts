/**
 * 记住「上次使用的 Agent 引擎」与「各引擎上次查看的非临时会话」：`<dataDir>/last-view.json`。
 *
 * 解决关闭桌面 App / 重启服务后每次默认回到 `pi` 空白新会话的问题：
 *  - 切引擎时立即记下 `engine`（除非显式设了 `POP_AGENT_ENGINE`，否则下次启动优先用它）；
 *  - 切会话 / 建新会话 / 派生分支 / 临时会话转正时按引擎记下 `sessionByEngine[engine]`；
 *  - 删除会话时若正好是记住的那条，自动清掉，避免下次启动去开一条不存在的会话。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type LastViewState = {
	engine: string | null;
	sessionByEngine: Record<string, string>;
};

const FILE_NAME = "last-view.json";

function filePathOf(dataDir: string): string {
	return join(dataDir, FILE_NAME);
}

export function readLastView(dataDir: string): LastViewState {
	try {
		const raw = JSON.parse(readFileSync(filePathOf(dataDir), "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { engine: null, sessionByEngine: {} };
		}
		const obj = raw as Record<string, unknown>;
		const engine = typeof obj.engine === "string" && obj.engine.trim() !== "" ? obj.engine.trim() : null;
		const sessionByEngine: Record<string, string> = {};
		if (obj.sessionByEngine && typeof obj.sessionByEngine === "object" && !Array.isArray(obj.sessionByEngine)) {
			for (const [key, value] of Object.entries(obj.sessionByEngine as Record<string, unknown>)) {
				if (key.trim() !== "" && typeof value === "string" && value.trim() !== "") {
					sessionByEngine[key.trim()] = value.trim();
				}
			}
		}
		return { engine, sessionByEngine };
	} catch {
		return { engine: null, sessionByEngine: {} };
	}
}

function writeLastView(dataDir: string, state: LastViewState): LastViewState {
	try {
		const target = filePathOf(dataDir);
		mkdirSync(dirname(target), { recursive: true });
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		renameSync(tmp, target);
	} catch {
		// 磁盘不可写时不阻断正常会话操作
	}
	return state;
}

export function saveLastEngine(dataDir: string, engine: string): LastViewState {
	const name = engine.trim();
	const current = readLastView(dataDir);
	if (!name || current.engine === name) return current;
	return writeLastView(dataDir, { ...current, engine: name });
}

export function saveLastSession(dataDir: string, engine: string, conversationId: string): LastViewState {
	const name = engine.trim();
	const id = conversationId.trim();
	const current = readLastView(dataDir);
	if (!name || !id) return current;
	// 只更新该引擎对应的会话；全局默认引擎由 saveLastEngine 维护，避免多标签/后台会话误覆盖默认引擎
	const nextEngine = current.engine ?? name;
	if (current.engine === nextEngine && current.sessionByEngine[name] === id) return current;
	return writeLastView(dataDir, {
		engine: nextEngine,
		sessionByEngine: { ...current.sessionByEngine, [name]: id },
	});
}

export function clearLastSession(dataDir: string, engine: string, conversationId: string): LastViewState {
	const name = engine.trim();
	const id = conversationId.trim();
	const current = readLastView(dataDir);
	if (!name || !id || current.sessionByEngine[name] !== id) return current;
	const nextMap = { ...current.sessionByEngine };
	delete nextMap[name];
	return writeLastView(dataDir, { ...current, sessionByEngine: nextMap });
}

/**
 * 决定服务端启动时的默认引擎：
 *   1. 显式传了 `POP_AGENT_ENGINE` 环境变量时，以环境变量为准；
 *   2. 否则优先用 `last-view.json` 里记住的上次引擎，其次回落 `configEngine`；
 *   3. 若用户在设置里配置了 `enabledEngines` 白名单且候选引擎已被关闭，则回落到白名单里第一个启用的引擎。
 */
export function resolveBootEngine(input: {
	explicitEnv?: string;
	configEngine: string;
	lastEngine: string | null;
	enabledEngines?: readonly string[];
}): string {
	if ((input.explicitEnv ?? "").trim() !== "") return input.configEngine;
	const candidate = input.lastEngine?.trim() || input.configEngine;
	const enabled = (input.enabledEngines ?? []).map((item) => item.trim()).filter((item) => item !== "");
	if (enabled.length > 0 && !enabled.includes(candidate)) {
		return enabled[0]!;
	}
	return candidate;
}
