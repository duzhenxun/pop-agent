/**
 * 一次性、单向拷贝的 Bot / 子代理模板目录迁移（ADR-0011 隔离收口）。
 *
 * 背景：早期版本把所有引擎共用的 Bot 与子代理模板寄存在 `~/.pi/agent/agents/`，
 * 现在统一归拢到工作台自己的数据目录 `~/.pop-agent/agents/`。
 *
 * 原则：
 *   - 只拷贝、绝不删除或修改 `~/.pi/agent/agents/`（不破坏原生 Pi 用户）；
 *   - 幂等：目标目录已有有效文件或已有 `.migrated-from-pi` 标记时立即跳过，绝不覆盖新配置；
 *   - 只迁移有效文件：`settings.json`、非 `.deleted-*` 的 `*.md`、以及 `<id>/SOUL.md`（跳过软删除残留）；
 *   - 失败仅记日志，绝不阻塞服务启动。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const MIGRATION_MARKER = ".migrated-from-pi";
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export type LegacyAgentsMigrationResult = {
	migrated: boolean;
	copied: string[];
	skippedReason?: "same_dir" | "already_migrated" | "target_not_empty" | "source_missing" | "source_empty" | "error";
};

function hasExistingAgentsContent(dir: string): boolean {
	if (!existsSync(dir)) return false;
	try {
		return readdirSync(dir).some(
			(name) => name === "settings.json" || (name.endsWith(".md") && !name.startsWith(".")),
		);
	} catch {
		return false;
	}
}

export function migrateLegacyAgentsDir(options: {
	fromDir: string;
	toDir: string;
	log?: (line: string) => void;
}): LegacyAgentsMigrationResult {
	const src = join(options.fromDir, "agents");
	const dst = join(options.toDir, "agents");

	if (resolve(src) === resolve(dst)) {
		return { migrated: false, copied: [], skippedReason: "same_dir" };
	}

	const markerPath = join(dst, MIGRATION_MARKER);
	if (existsSync(markerPath)) {
		return { migrated: false, copied: [], skippedReason: "already_migrated" };
	}

	if (hasExistingAgentsContent(dst)) {
		try {
			writeFileSync(markerPath, `skipped_existing_target=${new Date().toISOString()}\n`, "utf8");
		} catch {
			// 忽略标记写入失败，避免阻塞启动
		}
		return { migrated: false, copied: [], skippedReason: "target_not_empty" };
	}

	if (!existsSync(src)) {
		return { migrated: false, copied: [], skippedReason: "source_missing" };
	}

	try {
		const entries = readdirSync(src);
		const filesToCopy: Array<{ from: string; to: string; rel: string }> = [];

		for (const name of entries) {
			if (name.includes(".deleted-")) continue;
			const srcPath = join(src, name);
			let st;
			try {
				st = statSync(srcPath);
			} catch {
				continue;
			}
			if (st.isFile() && (name === "settings.json" || (name.endsWith(".md") && !name.startsWith(".")))) {
				filesToCopy.push({ from: srcPath, to: join(dst, name), rel: name });
				continue;
			}
			if (st.isDirectory() && PROFILE_ID_RE.test(name)) {
				const soulFrom = join(srcPath, "SOUL.md");
				try {
					if (existsSync(soulFrom) && statSync(soulFrom).isFile()) {
						filesToCopy.push({
							from: soulFrom,
							to: join(dst, name, "SOUL.md"),
							rel: `${name}/SOUL.md`,
						});
					}
				} catch {
					continue;
				}
			}
		}

		if (filesToCopy.length === 0) {
			return { migrated: false, copied: [], skippedReason: "source_empty" };
		}

		mkdirSync(dst, { recursive: true });
		const copied: string[] = [];
		for (const item of filesToCopy) {
			mkdirSync(join(item.to, ".."), { recursive: true });
			copyFileSync(item.from, item.to);
			copied.push(item.rel);
		}
		writeFileSync(
			markerPath,
			`migrated_from=${src}\nmigrated_at=${new Date().toISOString()}\ncount=${copied.length}\n`,
			"utf8",
		);
		options.log?.(
			`已从 ${src} 单向拷贝迁移 ${copied.length} 项 Bot/子代理配置到 ${dst}（原目录保留未删，后续两边独立演进）`,
		);
		return { migrated: true, copied };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		options.log?.(`迁移旧 Bot/子代理目录失败（已跳过，不阻塞启动）：${message}`);
		return { migrated: false, copied: [], skippedReason: "error" };
	}
}
