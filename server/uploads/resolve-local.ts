/**
 * 浏览器本机回环访问时的「拖放文件原路径指纹反查」。
 *
 * 背景：浏览器出于安全沙箱限制，拖入的文件只给 `name / size / lastModified / bytes` 而不给绝对路径。
 * 当服务端与浏览器跑在同一台本机（回环直连、非 Relay）时，利用：
 *   1. 当前工作区 + 常见热区目录（Desktop / Downloads / Documents / Home）的极速浅层扫描；
 *   2. macOS Spotlight (`mdfind`) 毫秒级全盘按文件名检索；
 *   3. 严格比对精确文件字节数（`size`）与前 64KB 头部 SHA-256（`headSha256`）强指纹；
 * 仅在**唯一命中**时返回真实原路径，零误判，且绝不命中 `.pop-agent/uploads` 自身的副本目录。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { uploadsDir } from "./upload-store.js";

/** 前端与服务端共同约定的头部哈希字节长度（64KB，大文件也能毫秒级完成校验） */
export const RESOLVE_HEAD_BYTES = 64 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_CANDIDATES = 48;
const MAX_DIR_ENTRIES = 2500;
const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"target",
	".next",
	".nuxt",
	".cache",
	".Trash",
	"Library",
	"__pycache__",
	".venv",
	"venv",
]);

export type ResolveLocalFileInput = {
	name: string;
	size: number;
	headSha256: string;
	lastModified?: number;
	workspace?: string;
};

export type ResolveLocalFileResult =
	| { path: string; source: "workspace" | "common" | "spotlight" }
	| { path: null; reason: "invalid" | "not_found" | "ambiguous" };

export type ResolveLocalFileDeps = {
	dataDir?: string;
	/** 覆盖默认家目录常用目录（单元测试用） */
	commonRoots?: readonly string[];
	/** 覆盖 macOS mdfind 查询（单元测试或非 macOS 环境用） */
	spotlightSearch?: (fileName: string) => Promise<string[]>;
};

function normalizeSafeFileName(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed.length > 255) return null;
	if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return null;
	if (trimmed === "." || trimmed === "..") return null;
	return trimmed;
}

function isInsideDir(filePath: string, dirPath: string): boolean {
	const normFile = resolve(filePath);
	const normDir = resolve(dirPath);
	return normFile === normDir || normFile.startsWith(`${normDir}${sep}`);
}

function isExcludedPath(filePath: string, excludedUploadsDir: string | null): boolean {
	if (excludedUploadsDir && isInsideDir(filePath, excludedUploadsDir)) return true;
	const lower = filePath.toLowerCase();
	if (lower.includes("/.trash/") || lower.includes("/library/caches/") || lower.includes("/.pop-agent/uploads/")) {
		return true;
	}
	return false;
}

/** 计算文件前 `RESOLVE_HEAD_BYTES` 字节的 SHA-256（十六进制小写） */
export async function computeHeadSha256(filePath: string, byteLimit = RESOLVE_HEAD_BYTES): Promise<string> {
	const handle = await open(filePath, "r");
	try {
		const size = Math.max(0, Math.min(byteLimit, RESOLVE_HEAD_BYTES));
		const buf = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return createHash("sha256").update(buf.subarray(0, offset)).digest("hex");
	} finally {
		await handle.close();
	}
}

/** 有界广度优先浅层扫描指定目录，按精确文件名快速收集候选路径 */
async function scanDirForName(
	rootDir: string,
	targetName: string,
	maxDepth: number,
	excludedUploadsDir: string | null,
	limit: number,
): Promise<string[]> {
	const found: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: resolve(rootDir), depth: 0 }];
	let visitedEntries = 0;

	while (queue.length > 0 && found.length < limit && visitedEntries < MAX_DIR_ENTRIES) {
		const current = queue.shift()!;
		if (isExcludedPath(current.dir, excludedUploadsDir)) continue;
		let entries;
		try {
			entries = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			visitedEntries += 1;
			if (visitedEntries > MAX_DIR_ENTRIES || found.length >= limit) break;
			const full = join(current.dir, entry.name);
			if (entry.isFile() && entry.name === targetName) {
				if (!isExcludedPath(full, excludedUploadsDir)) found.push(full);
				continue;
			}
			if (entry.isDirectory() && current.depth < maxDepth) {
				if (SKIP_DIRS.has(entry.name)) continue;
				if (entry.name.startsWith(".") && current.depth > 0) continue;
				queue.push({ dir: full, depth: current.depth + 1 });
			}
		}
	}
	return found;
}

/** 调用 macOS Spotlight (`mdfind`) 按精确文件名毫秒级检索全盘候选路径 */
function defaultSpotlightSearch(fileName: string): Promise<string[]> {
	if (process.platform !== "darwin") return Promise.resolve([]);
	const escaped = fileName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const query = `kMDItemFSName == "${escaped}"`;
	return new Promise((resolvePromise) => {
		execFile(
			"mdfind",
			[query],
			{ timeout: 1200, maxBuffer: 256 * 1024 },
			(error, stdout) => {
				if (error || !stdout) {
					resolvePromise([]);
					return;
				}
				const lines = stdout
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter((line) => line !== "" && basename(line) === fileName);
				resolvePromise(lines.slice(0, MAX_CANDIDATES));
			},
		);
	});
}

type VerifiedMatch = {
	path: string;
	mtimeMs: number;
	source: "workspace" | "common" | "spotlight";
};

async function verifyCandidate(
	candidatePath: string,
	source: VerifiedMatch["source"],
	expectedSize: number,
	expectedHashLower: string,
	excludedUploadsDir: string | null,
): Promise<VerifiedMatch | null> {
	if (isExcludedPath(candidatePath, excludedUploadsDir)) return null;
	try {
		const info = await stat(candidatePath);
		if (!info.isFile()) return null;
		if (info.size !== expectedSize) return null;
		const actualHash = await computeHeadSha256(candidatePath, Math.min(expectedSize, RESOLVE_HEAD_BYTES));
		if (actualHash !== expectedHashLower) return null;
		return { path: resolve(candidatePath), mtimeMs: info.mtimeMs, source };
	} catch {
		return null;
	}
}

function pickUniqueMatch(
	matches: readonly VerifiedMatch[],
	lastModified: number | undefined,
	workspace: string | undefined,
): VerifiedMatch | null {
	if (matches.length === 0) return null;
	if (matches.length === 1) return matches[0]!;

	// 多份内容完全一致的拷贝时：先按 lastModified（2s 误差内）精确消歧
	if (typeof lastModified === "number" && Number.isFinite(lastModified) && lastModified > 0) {
		const byTime = matches.filter((m) => Math.abs(m.mtimeMs - lastModified) <= 2000);
		if (byTime.length === 1) return byTime[0]!;
		if (byTime.length > 1) {
			// 时间也相同的情况下，若恰好唯一一份在当前工作区内，优先归属工作区
			if (workspace) {
				const inWs = byTime.filter((m) => isInsideDir(m.path, workspace));
				if (inWs.length === 1) return inWs[0]!;
			}
			return null;
		}
	}

	if (workspace) {
		const inWs = matches.filter((m) => isInsideDir(m.path, workspace));
		if (inWs.length === 1) return inWs[0]!;
	}
	return null;
}

/**
 * 反查浏览器拖入文件在本机的真实绝对路径（仅强指纹唯一命中时返回）。
 */
export async function resolveLocalFile(
	input: ResolveLocalFileInput,
	deps: ResolveLocalFileDeps = {},
): Promise<ResolveLocalFileResult> {
	const name = normalizeSafeFileName(input.name);
	const size = typeof input.size === "number" && Number.isInteger(input.size) && input.size > 0 ? input.size : 0;
	const headSha256 =
		typeof input.headSha256 === "string" && SHA256_HEX_RE.test(input.headSha256.trim())
			? input.headSha256.trim().toLowerCase()
			: "";
	if (!name || size <= 0 || !headSha256) {
		return { path: null, reason: "invalid" };
	}

	const excludedUploadsDir = deps.dataDir ? uploadsDir(deps.dataDir) : null;
	const workspace = typeof input.workspace === "string" && input.workspace.trim() !== "" ? resolve(input.workspace) : undefined;

	const seen = new Set<string>();
	const matches: VerifiedMatch[] = [];

	const checkBatch = async (paths: readonly string[], source: VerifiedMatch["source"]) => {
		for (const rawPath of paths) {
			const abs = resolve(rawPath);
			if (seen.has(abs)) continue;
			seen.add(abs);
			const verified = await verifyCandidate(abs, source, size, headSha256, excludedUploadsDir);
			if (verified) matches.push(verified);
		}
	};

	// 1. 当前工作区极速浅搜（深度 3）
	if (workspace) {
		const wsCandidates = await scanDirForName(workspace, name, 3, excludedUploadsDir, 16);
		await checkBatch(wsCandidates, "workspace");
	}

	// 2. 家目录热区（Desktop / Downloads / Documents / Home 根）浅搜
	const home = homedir();
	const commonRoots = deps.commonRoots ?? [
		join(home, "Desktop"),
		join(home, "Downloads"),
		join(home, "Documents"),
		home,
	];
	for (const root of commonRoots) {
		const maxDepth = resolve(root) === resolve(home) ? 0 : 2;
		const candidates = await scanDirForName(root, name, maxDepth, excludedUploadsDir, 16);
		await checkBatch(candidates, "common");
	}

	// 3. macOS Spotlight 全盘索引补全（即便热区已有 1 个匹配也需确认全盘无完全相同的第二份副本）
	const spotlight = deps.spotlightSearch ?? defaultSpotlightSearch;
	const spotCandidates = await spotlight(name);
	await checkBatch(spotCandidates, "spotlight");

	const winner = pickUniqueMatch(matches, input.lastModified, workspace);
	if (winner) return { path: winner.path, source: winner.source };
	return { path: null, reason: matches.length > 1 ? "ambiguous" : "not_found" };
}

async function scanDirForFolder(
	rootDir: string,
	targetName: string,
	maxDepth: number,
	excludedUploadsDir: string | null,
	limit: number,
): Promise<string[]> {
	const found: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: resolve(rootDir), depth: 0 }];
	let visitedEntries = 0;

	while (queue.length > 0 && found.length < limit && visitedEntries < MAX_DIR_ENTRIES) {
		const current = queue.shift()!;
		if (isExcludedPath(current.dir, excludedUploadsDir)) continue;
		let entries;
		try {
			entries = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			visitedEntries += 1;
			if (visitedEntries > MAX_DIR_ENTRIES || found.length >= limit) break;
			if (!entry.isDirectory()) continue;
			const full = join(current.dir, entry.name);
			if (entry.name === targetName && !isExcludedPath(full, excludedUploadsDir)) {
				found.push(full);
			}
			if (current.depth < maxDepth) {
				if (SKIP_DIRS.has(entry.name)) continue;
				if (entry.name.startsWith(".") && current.depth > 0) continue;
				queue.push({ dir: full, depth: current.depth + 1 });
			}
		}
	}
	return found;
}

function defaultSpotlightFolderSearch(dirName: string): Promise<string[]> {
	if (process.platform !== "darwin") return Promise.resolve([]);
	const escaped = dirName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const query = `kMDItemFSName == "${escaped}" && kMDItemContentType == "public.folder"`;
	return new Promise((resolvePromise) => {
		execFile("mdfind", [query], { timeout: 1200, maxBuffer: 256 * 1024 }, (error, stdout) => {
			if (error || !stdout) {
				resolvePromise([]);
				return;
			}
			const lines = stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line !== "" && basename(line) === dirName);
			resolvePromise(lines.slice(0, MAX_CANDIDATES));
		});
	});
}

export type ResolveLocalDirectoryInput = {
	name: string;
	childNames?: readonly string[];
	workspace?: string;
};

/** 反查本机拖入文件夹的真实绝对路径（按目录名 + 直接子项名校验，仅唯一命中时返回） */
export async function resolveLocalDirectory(
	input: ResolveLocalDirectoryInput,
	deps: ResolveLocalFileDeps = {},
): Promise<ResolveLocalFileResult> {
	const name = normalizeSafeFileName(input.name);
	if (!name) return { path: null, reason: "invalid" };

	const expectedChildren = (input.childNames ?? [])
		.filter((item): item is string => typeof item === "string" && item.trim() !== "")
		.map((item) => item.trim())
		.slice(0, 30);

	const excludedUploadsDir = deps.dataDir ? uploadsDir(deps.dataDir) : null;
	const workspace = typeof input.workspace === "string" && input.workspace.trim() !== "" ? resolve(input.workspace) : undefined;

	const seen = new Set<string>();
	const matches: Array<{ path: string; source: "workspace" | "common" | "spotlight" }> = [];

	const checkDirBatch = async (paths: readonly string[], source: "workspace" | "common" | "spotlight") => {
		for (const rawPath of paths) {
			const abs = resolve(rawPath);
			if (seen.has(abs) || isExcludedPath(abs, excludedUploadsDir)) continue;
			seen.add(abs);
			try {
				const info = await stat(abs);
				if (!info.isDirectory()) continue;
				const actualNames = new Set(await readdir(abs));
				if (expectedChildren.length > 0 && !expectedChildren.every((child) => actualNames.has(child))) {
					continue;
				}
				matches.push({ path: abs, source });
			} catch {
				/* ignore unreadable */
			}
		}
	};

	if (workspace) {
		await checkDirBatch(await scanDirForFolder(workspace, name, 3, excludedUploadsDir, 16), "workspace");
	}
	const home = homedir();
	const commonRoots = deps.commonRoots ?? [
		join(home, "Desktop"),
		join(home, "Downloads"),
		join(home, "Documents"),
		home,
	];
	for (const root of commonRoots) {
		const maxDepth = resolve(root) === resolve(home) ? 0 : 2;
		await checkDirBatch(await scanDirForFolder(root, name, maxDepth, excludedUploadsDir, 16), "common");
	}
	const spotlight = deps.spotlightSearch ?? defaultSpotlightFolderSearch;
	await checkDirBatch(await spotlight(name), "spotlight");

	if (matches.length === 1) return { path: matches[0]!.path, source: matches[0]!.source };
	if (matches.length > 1 && workspace) {
		const inWs = matches.filter((m) => isInsideDir(m.path, workspace));
		if (inWs.length === 1) return { path: inWs[0]!.path, source: inWs[0]!.source };
	}
	return { path: null, reason: matches.length > 1 ? "ambiguous" : "not_found" };
}
