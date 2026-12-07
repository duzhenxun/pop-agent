/**
 * 把「下一步建议」的写法带进 dsh（ADR-0022 的 dsh 版）。
 *
 * 为什么只能走 patch 文件：ACP 是**唯一**入口，而它的 `session/new` 只有
 * `cwd / additionalDirectories / mcpServers / _meta`（schema 实测），没有系统提示字段；
 * dsh 的系统提示由插件栈里的 `@deepseek-ai/dsh-system-prompt` 组装，其中
 * `personaSuffix` 排在系统提示末尾 —— 正好是这段说明该待的位置。
 *
 * 两个必须写清的约束：
 *   1. patch 的 `config` 是**整块替换**（不是深合并）：只写 `personaSuffix` 会把 acp 模板
 *      原本的 `personaPrefix` 冲掉（实测 dump 里会整个消失）。所以两句 persona 都带上，
 *      取值照抄 `@deepseek-ai/dsh-acp-app` 的默认值；dsh 改这两句默认值时这里要跟着改。
 *   2. 它是**进程级**的：dsh 子进程启动时才 compose 配置栈，所以改完「想想」条数要
 *      重启工作台（引擎）才生效 —— 不像 pi / codex 那样每条新会话现读。
 *
 * 为什么 persona 里**不能**再写 `{{cwd}}`：dsh 从 0.2.1-alpha.1 起移除了 loop 内置的
 * `{{cwd}}` 提示词变量（工作目录改由 session 的 working-directory user context 提供），
 * 官方升级指南要求从 `personaSuffix` / preset `suffix` 里删掉引用它的目录语句。
 * 新版 dsh 组装提示词时该段只注册 `provider`、`model` 两个变量，残留 `{{cwd}}` 会让
 * 整轮在发请求前就失败：`unknown prompt variable "{{cwd}}" ... registered variables: provider, model`。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `@deepseek-ai/dsh-acp-app` 给 acp profile 的默认 persona 前缀（照抄，别改措辞）。
 * `{{model}}` 在新旧 dsh 里都注册着，可以留。
 */
const PERSONA_PREFIX = "You are a coding agent powered by the {{model}} model.";

/** YAML 块标量的缩进：`personaSuffix: |` 下的内容比 key 深两级 */
function indentBlock(text: string): string {
	return text
		.split("\n")
		.map((line) => (line === "" ? "" : `      ${line}`))
		.join("\n");
}

/** 纯函数：生成 patch 文件内容（喂给 `dsh --patch <file>`） */
export function dshSuggestionPatch(guidance: string, options?: { subagentsEnabled?: boolean }): string {
	const lines = [
		"# 由 pop-agent 生成（不要手改）：给 dsh 的 system prompt 追加提示与子代理策略。",
		"- id: system-prompt",
		"  config:",
		"    personaPrefix: |",
		indentBlock(PERSONA_PREFIX),
		"    personaSuffix: |",
		indentBlock(guidance),
	];
	if (options?.subagentsEnabled === false) {
		lines.push(
			"- id: tool-subagent",
			"  disabled: true",
			"- id: tool-subagent-fork",
			"  disabled: true",
			"- id: tool-workflow",
			"  disabled: true",
		);
	}
	lines.push("");
	return lines.join("\n");
}

/** 写到一个临时目录里（不污染用户的 `dsh-patches` 目录），返回 patch 文件路径 */
export function writeDshSuggestionPatch(
	dir: string,
	guidance: string,
	options?: { subagentsEnabled?: boolean },
): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "dsh-suggestion-patch.yml");
	writeFileSync(file, dshSuggestionPatch(guidance, options), "utf8");
	return file;
}
