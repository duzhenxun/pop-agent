import process from "node:process";

let warningSilenced = false;

/**
 * 静默 Node 引入内置 `node:sqlite` 时打印的 `ExperimentalWarning`：
 * 只过滤这一条 SQLite 实验提示，其余警告（Deprecation / 其它 ExperimentalWarning 等）原样保留。
 */
export function suppressSqliteExperimentalWarning(): void {
	if (warningSilenced) return;
	warningSilenced = true;
	const origEmitWarning = process.emitWarning.bind(process);
	process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
		const msg = typeof warning === "string" ? warning : warning.message;
		const firstArg = args[0];
		const type =
			typeof firstArg === "string"
				? firstArg
				: firstArg && typeof firstArg === "object" && "type" in firstArg && typeof firstArg.type === "string"
					? firstArg.type
					: typeof warning === "object"
						? warning.name
						: "";
		if (type === "ExperimentalWarning" && /\bSQLite\b/i.test(msg)) return;
		return (origEmitWarning as (...all: unknown[]) => void)(warning, ...args);
	}) as typeof process.emitWarning;
}

/** 加载内置 `node:sqlite`（自动静默实验特性告警） */
export async function importNodeSqlite(): Promise<typeof import("node:sqlite")> {
	suppressSqliteExperimentalWarning();
	return import("node:sqlite");
}
