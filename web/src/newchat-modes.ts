/**
 * 新会话页的增强起手模式纯函数（可单测）：
 *  - ④ 「先画方案再动手」：引导 Agent 先通过右侧无限画布拆解步骤与风险节点再推进；
 *  - ② 「多引擎同题对比（PK）」：挑选默认参与对比的 2 个引擎，以及合并文件智能动作到当前草稿；
 *  - ⑤ 「后台任务」：引导 Agent 通过 `background_task` 启动常驻监听/服务或一次性后台长任务并展开右侧后台页签。
 */
import type { Language } from "./language.ts";

export type BackgroundTaskPreset = "auto" | "daemon" | "job";

/** ④ 为「先画方案再动手」模式包裹开场提示词（不改动用户原意） */
export function applyCanvasPlanPrefix(text: string, language: Language): string {
	const trimmed = text.trim();
	if (trimmed === "") return text;
	if (language === "en") {
		return [
			"Please first plan this task on the right-side infinite canvas (using the `canvas` tool with `action: \"plan\"`) with concrete steps, dependencies, and key risks before modifying files. Wait for my confirmation, then execute step by step and update node statuses.",
			"",
			"Task:",
			trimmed,
		].join("\n");
	}
	return [
		"请先用右侧无限画布（调用 `canvas` 工具的 `plan`）把这项任务拆解为可执行节点、依赖关系与关键风险（先不要直接改代码）；等我确认方案后再按节点推进并实时更新节点状态。",
		"",
		"任务需求：",
		trimmed,
	].join("\n");
}

/** ⑤ 为「后台任务」模式包裹开场提示词（不改动用户原意） */
export function applyBackgroundTaskPrefix(
	text: string,
	preset: BackgroundTaskPreset,
	language: Language,
): string {
	const trimmed = text.trim();
	if (trimmed === "") return text;
	if (language === "en") {
		const guide =
			preset === "daemon"
				? 'Please run this as a long-running background daemon via the `background_task` tool (`action: "start"`, `mode: "daemon"`). For message/log watchers, pass `notify_on_match` so matching events notify this chat while keeping the process running continuously (do not block the conversation).'
				: preset === "job"
					? 'Please run this as a one-shot background job via the `background_task` tool (`action: "start"`, `mode: "job"`), so it executes asynchronously without blocking this chat and notifies me automatically upon completion.'
					: 'Please execute this using the `background_task` tool (`action: "start"`) without blocking the main conversation: use `mode: "daemon"` (with `notify_on_match` for watchers, keeping it running) for persistent services/listeners, or `mode: "job"` for long-running one-shot commands. Report the task label and status once started.';
		return [guide, "", "Background task request:", trimmed].join("\n");
	}
	const guide =
		preset === "daemon"
			? "请使用 `background_task` 工具（`action: \"start\"`, `mode: \"daemon\"`）以常驻后台服务方式启动此任务，不要用前台命令卡住主对话；若涉及消息或日志监听，请配置 `notify_on_match`（命中即通知主会话并保持进程持续运行不退出），启动后简述任务名称与监听规则即可。"
			: preset === "job"
				? "请使用 `background_task` 工具（`action: \"start\"`, `mode: \"job\"`）将此任务作为一次性后台长任务异步启动，不要阻塞当前对话；启动后汇报任务名称，待其完成后再自动同步结果。"
				: "请使用 `background_task` 工具（`action: \"start\"`）在后台异步运行此任务，不要阻塞主对话：常驻服务/监听请选 `mode: \"daemon\"`（消息或日志监听传 `notify_on_match`，命中通知且保持持续运行不退出），耗时构建/脚本请选 `mode: \"job\"`。启动后汇报任务名称与运行状态即可。";
	return [guide, "", "后台任务需求：", trimmed].join("\n");
}

/** ② 默认挑选 2 个引擎参与同题 PK：当前引擎 + 列表中第一个其他可用引擎 */
export function pickDefaultPkEngines(
	engines: readonly { name: string }[],
	currentEngine: string | null | undefined,
): string[] {
	const names = engines.map((item) => item.name).filter((name) => name.trim() !== "");
	if (names.length < 2) return names;
	const first = currentEngine && names.includes(currentEngine) ? currentEngine : names[0]!;
	const second = names.find((name) => name !== first);
	return second ? [first, second] : [first];
}

/**
 * 合并「文件智能动作提示词」与草稿里已有的 `@路径` 引用：
 * 桌面端拖文件会把 `@/abs/path` 写进草稿，点动作胶囊时保留路径再接上指令，避免把路径覆盖掉。
 */
export function mergeFileActionWithDraft(currentDraft: string, actionPrompt: string): string {
	const trimmed = currentDraft.trim();
	if (trimmed === "") return actionPrompt;
	// 如果草稿里只有 `@path` 引用（桌面拖放产生的），保留在最前面再换行接动作提示词
	const tokens = trimmed.match(/(?:@"[^"]+"|@\S+)/g) ?? [];
	const stripped = trimmed.replace(/(?:@"[^"]+"|@\S+)/g, "").trim();
	if (tokens.length > 0 && stripped === "") {
		return `${trimmed}\n\n${actionPrompt}`;
	}
	return actionPrompt;
}

/**
 * POSIX 常见系统根路径前缀白名单：
 * 避免把 API 路径（`/api/uploads`）、斜杠命令（`/skill:foo`）或代码注释（`// ...`）误判为本机文件路径。
 */
const POSIX_LOCAL_PATH_RE =
	/^\/(?:Users|home|Volumes|Applications|opt|var|tmp|etc|private|data|srv|mnt|root|Library|System|workspace|workspaces)\/[^\r\n]+$/;
const HOME_LOCAL_PATH_RE = /^~\/[^\r\n]+$/;
const WIN_LOCAL_PATH_RE = /^[A-Za-z]:[\\/][^<>:"|?*\r\n]+$/;

function normalizePastedPathLine(rawLine: string): string | null {
	let line = rawLine.trim();
	if (line === "" || line.length > 512) return null;
	// 已经带 `@` 前缀（说明本来就是路径引用）或明确是网络地址：交回原生粘贴
	if (line.startsWith("@") || /^(?:https?|ftp|ws|wss):\/\//i.test(line)) return null;

	// 去掉终端/Finder 拷贝时可能包裹的成对引号
	if (
		(line.startsWith('"') && line.endsWith('"') && line.length >= 2) ||
		(line.startsWith("'") && line.endsWith("'") && line.length >= 2)
	) {
		line = line.slice(1, -1).trim();
	}

	// 支持 `file:///Users/...` URL 形式
	if (/^file:\/\//i.test(line)) {
		try {
			const decoded = decodeURIComponent(line.replace(/^file:\/\//i, ""));
			// Windows file:///C:/... 去掉前导斜杠
			line = /^\/[A-Za-z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
		} catch {
			return null;
		}
	}

	// 还原 macOS/Linux 终端拖入路径常见的反斜杠转义（空格、括号等）
	if (line.startsWith("/") || line.startsWith("~/")) {
		line = line.replace(/\\([ ()[\]{}'"&;!#$*?~])/g, "$1");
	}

	if (line.includes("://")) return null;
	if (POSIX_LOCAL_PATH_RE.test(line) || HOME_LOCAL_PATH_RE.test(line) || WIN_LOCAL_PATH_RE.test(line)) {
		return line;
	}
	return null;
}

/**
 * 识别剪贴板纯文本是否为「一条或多条本机绝对路径」（如 Finder 按 ⌥⌘C 拷贝的路径、终端复制路径）。
 *
 * 规则：只有当剪贴板内**每一非空行**都是合法本机路径（且不超过 12 条）时才命中；
 * 只要混杂普通文字、代码或 URL 就返回空数组，交回浏览器原生文本粘贴，零误伤。
 */
export function extractPastedLocalPaths(raw: string): string[] {
	const lines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
	if (lines.length === 0 || lines.length > 12) return [];
	const resolved: string[] = [];
	for (const line of lines) {
		const path = normalizePastedPathLine(line);
		if (path === null) return [];
		resolved.push(path);
	}
	return resolved;
}

/** 取本地绝对路径的末段名称（用于触发文件类型快捷动作胶囊） */
export function basenameOfLocalPath(filePath: string): string {
	const cleaned = filePath.replace(/[\\/]+$/, "");
	const parts = cleaned.split(/[\\/]/);
	return parts[parts.length - 1] || cleaned;
}
