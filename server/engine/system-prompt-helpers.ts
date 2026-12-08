/**
 * 跨引擎「系统提示词」读取辅助（纯 Node，不依赖任何引擎 SDK / 子进程）。
 *
 * 职责：
 *   1. 按工作区目录向上（至 git 根或家目录）收集上下文指令文件（AGENTS.md / CLAUDE.md / GEMINI.md / rules 等）；
 *   2. 格式化结构化段落（跳过空段，避免展示空白标题）；
 *   3. 解析 Codex 原生 rollout JSONL 中的 `base_instructions`、`developer` 指令与环境/AGENTS 注入段。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** 单份上下文文件读取上限（防误把超大文件塞进预览卡片） */
const MAX_CONTEXT_FILE_BYTES = 256 * 1024;

export type PromptSection = {
	title: string;
	body: string;
};

export type ContextFileEntry = {
	path: string;
	content: string;
};

/** 规范化拼接多段系统提示词，跳过空白段 */
export function formatPromptSections(sections: PromptSection[]): string {
	return sections
		.map((section) => ({ title: section.title.trim(), body: section.body.trim() }))
		.filter((section) => section.body !== "")
		.map((section) => (section.title ? `## ${section.title}\n\n${section.body}` : section.body))
		.join("\n\n---\n\n");
}

function safeRealpath(filePath: string): string {
	try {
		return realpathSync(filePath);
	} catch {
		return resolve(filePath);
	}
}

function readTextFileCapped(filePath: string): string | null {
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return null;
		const raw = readFileSync(filePath, "utf8");
		if (Buffer.byteLength(raw, "utf8") <= MAX_CONTEXT_FILE_BYTES) {
			return raw.trim() === "" ? null : raw.trim();
		}
		const truncated = raw.slice(0, MAX_CONTEXT_FILE_BYTES).trim();
		return `${truncated}\n\n…（文件超过 ${Math.round(MAX_CONTEXT_FILE_BYTES / 1024)} KB，已截断展示）`;
	} catch {
		return null;
	}
}

/** 从 cwd 向上枚举目录，遇 `.git` 停止（含该层）；最多向上走 12 层 */
function ancestorDirsToRepoRoot(cwd: string): string[] {
	const dirs: string[] = [];
	const home = safeRealpath(homedir());
	let current = resolve(cwd);
	for (let depth = 0; depth < 12; depth += 1) {
		dirs.push(current);
		if (existsSync(join(current, ".git"))) break;
		if (safeRealpath(current) === home) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	// 由外到内（仓库根 → 当前目录），符合常见上下文叠加顺序
	return dirs.reverse();
}

/**
 * 收集工作区与全局的上下文指令文件（按真实路径去重）。
 */
export function collectContextFiles(
	cwd: string | null | undefined,
	options: {
		/** 工作区（及向上至仓库根）逐层查找的相对文件路径，例如 ["AGENTS.md", "CLAUDE.md"] */
		workspaceFiles?: string[];
		/** 工作区根目录下的规则目录（读取其中 *.md），例如 [".agent/rules", ".agents/rules"] */
		workspaceRuleDirs?: string[];
		/** 全局固定文件路径，例如 ["~/.claude/CLAUDE.md"] */
		globalFiles?: string[];
	},
): ContextFileEntry[] {
	const seen = new Set<string>();
	const entries: ContextFileEntry[] = [];

	const tryAdd = (filePath: string): void => {
		if (!existsSync(filePath)) return;
		const canonical = safeRealpath(filePath);
		if (seen.has(canonical)) return;
		const content = readTextFileCapped(filePath);
		if (content === null) return;
		seen.add(canonical);
		entries.push({ path: filePath, content });
	};

	for (const globalFile of options.globalFiles ?? []) {
		tryAdd(globalFile);
	}

	const trimmedCwd = cwd?.trim();
	if (trimmedCwd && existsSync(trimmedCwd)) {
		const dirs = ancestorDirsToRepoRoot(trimmedCwd);
		for (const dir of dirs) {
			for (const rel of options.workspaceFiles ?? []) {
				tryAdd(join(dir, rel));
			}
		}
		for (const dir of dirs) {
			for (const relDir of options.workspaceRuleDirs ?? []) {
				const fullDir = join(dir, relDir);
				if (!existsSync(fullDir)) continue;
				try {
					const names = readdirSync(fullDir)
						.filter((name) => name.endsWith(".md") || name.endsWith(".txt"))
						.sort();
					for (const name of names) {
						tryAdd(join(fullDir, name));
					}
				} catch {
					// 目录不可读时跳过
				}
			}
		}
	}

	return entries;
}

/** 把收集到的上下文文件拼成一段可读文本 */
export function formatContextFiles(entries: ContextFileEntry[]): string {
	return entries.map((entry) => `### ${entry.path}\n\n${entry.content}`).join("\n\n");
}

/**
 * 从 Codex 原生 rollout JSONL 中提取本次会话实际下发给模型的系统/开发者指令。
 *
 * Codex 落盘顺序实测：
 *   - `session_meta.payload.base_instructions.text`：内置基础系统提示词；
 *   - `response_item`（`payload.type === "message"`, `payload.role === "developer"`）：
 *     开发者指令（含 pop-agent 注入的 `developerInstructions`、沙箱/审批与多代理规则）；
 *   - 首轮用户消息前的系统注入 `user` 消息（如 `# AGENTS.md instructions for ...`、
 *     `<INSTRUCTIONS>`、`<environment_context>`）。
 */
export function extractCodexRolloutSystemPrompt(rawRollout: string): {
	baseInstructions: string | null;
	developerMessages: string[];
	contextMessages: string[];
} {
	let baseInstructions: string | null = null;
	const developerMessages: string[] = [];
	const contextMessages: string[] = [];
	const seenDeveloper = new Set<string>();
	const seenContext = new Set<string>();

	const extractText = (content: unknown): string => {
		if (!Array.isArray(content)) return "";
		return content
			.map((item) => {
				if (!item || typeof item !== "object") return "";
				const record = item as { text?: unknown };
				return typeof record.text === "string" ? record.text : "";
			})
			.filter((text) => text !== "")
			.join("\n")
			.trim();
	};

	const isCodexInjectedContext = (text: string): boolean => {
		const head = text.trimStart();
		return (
			head.startsWith("# AGENTS.md instructions for ") ||
			head.startsWith("<INSTRUCTIONS>") ||
			head.startsWith("<environment_context>") ||
			head.startsWith("<permissions instructions>") ||
			head.startsWith("<collaboration_mode>")
		);
	};

	for (const line of rawRollout.split("\n")) {
		if (line.trim() === "") continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const payload =
			entry.payload && typeof entry.payload === "object"
				? (entry.payload as Record<string, unknown>)
				: null;
		if (!payload) continue;

		if (entry.type === "session_meta") {
			const base = payload.base_instructions;
			if (typeof base === "string" && base.trim() !== "") {
				baseInstructions = base.trim();
			} else if (base && typeof base === "object") {
				const text = (base as { text?: unknown }).text;
				if (typeof text === "string" && text.trim() !== "") {
					baseInstructions = text.trim();
				}
			}
			continue;
		}

		if (entry.type === "response_item" && payload.type === "message") {
			const role = payload.role;
			const text = extractText(payload.content);
			if (!text) continue;
			if (role === "developer" || role === "system") {
				if (!seenDeveloper.has(text)) {
					seenDeveloper.add(text);
					developerMessages.push(text);
				}
			} else if (role === "user" && isCodexInjectedContext(text)) {
				if (!seenContext.has(text)) {
					seenContext.add(text);
					contextMessages.push(text);
				}
			}
		}
	}

	return { baseInstructions, developerMessages, contextMessages };
}
