#!/usr/bin/env node
/**
 * 命令行轻量启动入口（`pop-agent` / `pop`）：
 *   1. 在静态导入任何主业务模块之前，先校验当前 Node 版本（>= 22.19.0）；
 *   2. 若本机 Node 过低但 `~/.pop-agent/node`（或 `POP_AGENT_NODE`）已有达标 Node，自动用它透明重跑；
 *   3. 否则输出清晰的中文解决步骤（桌面端 / 一键脚本 / nvm）并退出，避免后续抛出晦涩的 `node:sqlite` 等错误；
 *   4. 版本达标后动态加载 `cli-main.js` 执行完整 CLI 逻辑。
 */
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ensureSupportedNodeOrRelaunch } from "./util/node-version-guard.js";

/** 是否被当脚本执行（npx / 全局安装时 argv[1] 是 bin 软链，必须比 realpath） */
function invokedDirectly(selfFile: string): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(selfFile);
	} catch {
		return false;
	}
}

async function bootstrap(): Promise<void> {
	const selfFile = fileURLToPath(import.meta.url);
	if (!invokedDirectly(selfFile)) return;

	const guard = ensureSupportedNodeOrRelaunch();
	if (guard.action === "relaunched") {
		process.exit(guard.status);
	}
	if (guard.action === "unsupported") {
		console.error(guard.message);
		process.exit(1);
	}

	const { runCli } = await import("./cli-main.js");
	await runCli(selfFile);
}

bootstrap().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
