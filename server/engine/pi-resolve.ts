/**
 * 本机 `@earendil-works/pi-coding-agent` 包定位器（纯同步，零 SDK import）。
 *
 * 为什么要单独拆出这一层：
 *   1. `engine-install.ts` 与启动流程在真正加载 SDK 之前就要判断「用户本机有没有装 pi」，
 *      不能因为查路径顺手触发动态 import；
 *   2. 工作台不再内置 100MB+ 的 `@earendil-works/pi-*`，完全使用用户本机安装的 `pi`，
 *      没装时提示引导用户安装（终端全局安装或一键安装到 `~/.pop-agent`）。
 *
 * 查找优先级（同路径去重）：
 *   1. `POP_AGENT_PI_BIN`：用户显式指定的可执行文件、入口脚本或包目录；
 *   2. `PATH` 里的 `pi`：跳过指向当前仓库开发依赖 `node_modules` 的项（避免 `npm run` 把
 *      `devDependencies` 里的 `.bin` 塞到 `PATH` 最前面而误判为本机已安装）；
 *   3. `<dataDir>`（默认 `~/.pop-agent`）npm prefix：用户在界面点「一键安装」装下的位置。
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
export const PI_AI_PACKAGE_NAME = "@earendil-works/pi-ai";
export const PI_MCP_PACKAGE_NAME = "@earendil-works/pi-mcp";

export type PiCandidateSource = "env" | "path" | "prefix";

export type PiCandidate = {
	source: PiCandidateSource;
	/** 包根目录（已 realpath 归一化，含 package.json） */
	root: string;
	/** ESM 主入口绝对路径（如 `<root>/dist/index.js`） */
	entry: string;
	/** CLI 入口绝对路径（如 `<root>/dist/bundle/cli.js`，找不到时为 null） */
	cli: string | null;
	/** package.json 里的版本号 */
	version: string | null;
};

export type PiResolveOptions = {
	env?: NodeJS.ProcessEnv;
	dataDir?: string;
	platform?: NodeJS.Platform;
};

type PackageJsonMeta = {
	name?: unknown;
	version?: unknown;
	main?: unknown;
	exports?: unknown;
	bin?: unknown;
};

function safeRealpath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

function readPackageJson(dir: string): PackageJsonMeta | null {
	const file = join(dir, "package.json");
	if (!existsSync(file)) return null;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as PackageJsonMeta;
	} catch {
		return null;
	}
}

function extractImportTarget(node: unknown): string | null {
	if (typeof node === "string") return node;
	if (typeof node !== "object" || node === null) return null;
	const record = node as Record<string, unknown>;
	if (typeof record.import === "string") return record.import;
	if (typeof record.default === "string") return record.default;
	if (typeof record.import === "object" && record.import !== null) {
		return extractImportTarget(record.import);
	}
	if (typeof record.default === "object" && record.default !== null) {
		return extractImportTarget(record.default);
	}
	return null;
}

function resolveMainEntry(pkgRoot: string, meta: PackageJsonMeta): string | null {
	const exportsField = meta.exports;
	let rel: string | null = null;
	if (typeof exportsField === "string") {
		rel = exportsField;
	} else if (typeof exportsField === "object" && exportsField !== null) {
		const record = exportsField as Record<string, unknown>;
		rel = extractImportTarget(record["."] ?? record);
	}
	if (!rel && typeof meta.main === "string") {
		rel = meta.main;
	}
	for (const candidateRel of [rel, "dist/index.js", "index.js"]) {
		if (!candidateRel) continue;
		const full = resolve(pkgRoot, candidateRel);
		if (existsSync(full)) return full;
	}
	return null;
}

function resolveCliEntry(pkgRoot: string, meta: PackageJsonMeta): string | null {
	let binRel: string | null = null;
	if (typeof meta.bin === "string") {
		binRel = meta.bin;
	} else if (typeof meta.bin === "object" && meta.bin !== null) {
		const record = meta.bin as Record<string, unknown>;
		if (typeof record.pi === "string") binRel = record.pi;
	}
	for (const candidateRel of [binRel, "dist/bundle/cli.js"]) {
		if (!candidateRel) continue;
		const full = resolve(pkgRoot, candidateRel);
		if (existsSync(full)) return full;
	}
	return null;
}

function inspectPiRoot(dir: string, source: PiCandidateSource): PiCandidate | null {
	if (!existsSync(dir)) return null;
	const root = safeRealpath(dir);
	const meta = readPackageJson(root);
	if (!meta || meta.name !== PI_PACKAGE_NAME) return null;
	const entry = resolveMainEntry(root, meta);
	if (!entry) return null;
	const version = typeof meta.version === "string" && meta.version.trim() !== "" ? meta.version.trim() : null;
	return {
		source,
		root,
		entry,
		cli: resolveCliEntry(root, meta),
		version,
	};
}

/** 从任意文件路径或目录往上找 `@earendil-works/pi-coding-agent` 的包根目录 */
function walkUpToPiRoot(startPath: string): string | null {
	let current = safeRealpath(startPath);
	try {
		if (!statSync(current).isDirectory()) current = dirname(current);
	} catch {
		current = dirname(current);
	}
	for (let depth = 0; depth < 8; depth++) {
		const meta = readPackageJson(current);
		if (meta?.name === PI_PACKAGE_NAME) return current;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

/**
 * 从一个可能是 bin 软链 / Windows `.cmd` shim / 包目录 / 入口文件的提示路径推导出包根目录。
 */
function resolvePiRootFromHint(rawPath: string): string | null {
	if (!rawPath || !existsSync(rawPath)) return null;
	// 1. 跟着符号链接找到真实文件（POSIX 下 npm 全局 bin 是指向 dist/bundle/cli.js 的软链）
	const walked = walkUpToPiRoot(rawPath);
	if (walked) return walked;
	// 2. Windows `.cmd`/`.ps1` shim 或未用软链的 wrapper：按常见 npm prefix 布局向上探测
	const baseDir = dirname(resolve(rawPath));
	const probes = [
		join(baseDir, "node_modules", PI_PACKAGE_NAME),
		join(baseDir, "..", "lib", "node_modules", PI_PACKAGE_NAME),
		join(baseDir, "..", "node_modules", PI_PACKAGE_NAME),
	];
	for (const probe of probes) {
		const meta = readPackageJson(probe);
		if (meta?.name === PI_PACKAGE_NAME) return safeRealpath(probe);
	}
	return null;
}

/**
 * 当前仓库开发态 `devDependencies` 里的 `@earendil-works/pi-coding-agent` 根目录。
 * 仅用于从 `PATH` 扫描中排除（避免 `npm run` 把仓库自己的 `node_modules/.bin` 塞进 PATH
 * 导致开发态误以为用户本机已全局安装 `pi`）；生产包里不存在此目录，返回 `null`。
 */
function resolveProjectDevPiRoot(): string | null {
	try {
		const entry = fileURLToPath(import.meta.resolve(PI_PACKAGE_NAME));
		return walkUpToPiRoot(entry);
	} catch {
		return null;
	}
}

function defaultDataDir(env: NodeJS.ProcessEnv): string {
	const explicit = env.POP_AGENT_DATA_DIR?.trim();
	return explicit ? resolve(explicit) : join(homedir(), ".pop-agent");
}

function piBinNames(platform: NodeJS.Platform): string[] {
	return platform === "win32" ? ["pi.cmd", "pi.exe", "pi.ps1", "pi"] : ["pi"];
}

function scanPathForPi(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
	const rawPath = env.PATH ?? env.Path ?? "";
	if (!rawPath) return [];
	const names = piBinNames(platform);
	const roots: string[] = [];
	const seen = new Set<string>();
	for (const dir of rawPath.split(delimiter)) {
		const trimmed = dir.trim();
		if (!trimmed) continue;
		for (const name of names) {
			const candidate = join(trimmed, name);
			if (!existsSync(candidate)) continue;
			const root = resolvePiRootFromHint(candidate);
			if (root && !seen.has(root)) {
				seen.add(root);
				roots.push(root);
			}
		}
	}
	return roots;
}

/**
 * 列出按优先级排好序的用户本机可用 `pi` 候选（去重，不包含项目开发依赖兜底）：
 * `POP_AGENT_PI_BIN` → `PATH`（排除开发态仓库自身 `node_modules`）→ `~/.pop-agent` prefix。
 */
export function resolvePiCandidates(options: PiResolveOptions = {}): PiCandidate[] {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const dataDir = options.dataDir?.trim() ? resolve(options.dataDir) : defaultDataDir(env);
	const devPiRoot = resolveProjectDevPiRoot();

	const results: PiCandidate[] = [];
	const seenRoots = new Set<string>();
	const push = (candidate: PiCandidate | null): void => {
		if (!candidate || seenRoots.has(candidate.root)) return;
		seenRoots.add(candidate.root);
		results.push(candidate);
	};

	// 1. POP_AGENT_PI_BIN 显式指定
	const explicit = env.POP_AGENT_PI_BIN?.trim();
	if (explicit) {
		const root = resolvePiRootFromHint(explicit);
		if (root) push(inspectPiRoot(root, "env"));
	}

	// 2. PATH 里的 pi（跳过指向当前仓库 devDependencies 的条目，避免 npm run 误判为本机已装）
	for (const root of scanPathForPi(env, platform)) {
		if (devPiRoot && root === devPiRoot) continue;
		push(inspectPiRoot(root, "path"));
	}

	// 3. 工作台自己的 npm prefix（~/.pop-agent）
	for (const prefixCandidate of [
		join(dataDir, "lib", "node_modules", PI_PACKAGE_NAME),
		join(dataDir, "node_modules", PI_PACKAGE_NAME),
	]) {
		const inspected = inspectPiRoot(prefixCandidate, "prefix");
		if (inspected) push(inspected);
	}

	return results;
}

/** 当前优先级最高的 `pi` 包信息 */
export function resolvePiPackage(options: PiResolveOptions = {}): PiCandidate | null {
	return resolvePiCandidates(options)[0] ?? null;
}

/** 当前优先级最高的 `pi` CLI 入口文件（供 MCP OAuth 登录等子进程调用） */
export function resolvePiCliPath(options: PiResolveOptions = {}): string | null {
	for (const candidate of resolvePiCandidates(options)) {
		if (candidate.cli) return candidate.cli;
	}
	return null;
}

/**
 * 从指定的 `pi` 包根目录沿 `node_modules` 向上查找其配套子包（如 `@earendil-works/pi-ai`、`@earendil-works/pi-mcp`）。
 *
 * 为什么不用 `createRequire.resolve` 或 `import.meta.resolve(spec, parent)`：
 *   - `@earendil-works/pi-ai` / `pi-mcp` 是纯 ESM（`exports` 只有 `import` 没有 `require`），`createRequire.resolve` 会拒；
 *   - Node 22 默认构建下 `import.meta.resolve` 不支持第二个 `parent` 参数，会落回项目本地包。
 * 直接按标准 Node 规则沿 `node_modules` 向上找，嵌套与 hoisted 布局都能命中同一份安装。
 */
export function findCompanionPackageRoot(piRoot: string, packageName: string): string | null {
	let dir = safeRealpath(piRoot);
	for (let depth = 0; depth < 10; depth++) {
		const candidate = join(dir, "node_modules", packageName);
		const meta = readPackageJson(candidate);
		if (meta?.name === packageName) return safeRealpath(candidate);
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/** 解析配套子包的 ESM 入口文件（`subpath` 为 `"."` 或如 `"./providers/all"`） */
export function resolveCompanionEntry(piRoot: string, packageName: string, subpath: "." | `./${string}`): string | null {
	const pkgRoot = findCompanionPackageRoot(piRoot, packageName);
	if (!pkgRoot) return null;
	const meta = readPackageJson(pkgRoot);
	if (!meta) return null;

	if (subpath === ".") {
		return resolveMainEntry(pkgRoot, meta);
	}

	const exportsField = meta.exports;
	if (typeof exportsField === "object" && exportsField !== null) {
		const record = exportsField as Record<string, unknown>;
		// 精确匹配
		const direct = extractImportTarget(record[subpath]);
		if (direct) {
			const full = resolve(pkgRoot, direct);
			if (existsSync(full)) return full;
		}
		// 通配符匹配（如 `./providers/*` -> `./dist/providers/*.js`）
		for (const [pattern, target] of Object.entries(record)) {
			const star = pattern.indexOf("*");
			if (star === -1) continue;
			const prefix = pattern.slice(0, star);
			const suffix = pattern.slice(star + 1);
			if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
			const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
			const targetRel = extractImportTarget(target);
			if (!targetRel || !targetRel.includes("*")) continue;
			const full = resolve(pkgRoot, targetRel.replace("*", matched));
			if (existsSync(full)) return full;
		}
	}

	// 兜底：按常规 dist 布局猜一次
	const stripped = subpath.slice(2);
	const fallback = resolve(pkgRoot, "dist", `${stripped}.js`);
	return existsSync(fallback) ? fallback : null;
}
