#!/usr/bin/env node
/**
 * 汇总各平台 Tauri Updater 更新包与 `.sig` 签名，生成 Tauri v2 静态更新清单 `latest.json`。
 *
 * 用法：
 *   node scripts/build-latest-json.mjs \
 *     --version 0.3.3 \
 *     --tag v0.3.3 \
 *     --repo duzhenxun/pop-agent \
 *     --dir release \
 *     --notes-file /tmp/notes.md \
 *     --out release/latest.json
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import process from "node:process";

const PLATFORM_MATCHERS = [
	{
		platform: "darwin-aarch64",
		match: (name) => /^PopAgent-v.+-macOS-arm64\.app\.tar\.gz$/i.test(name),
	},
	{
		platform: "darwin-x86_64",
		match: (name) => /^PopAgent-v.+-macOS-x64\.app\.tar\.gz$/i.test(name),
	},
	{
		platform: "windows-x86_64",
		match: (name) => /^PopAgent-v.+-Windows-x64-setup\.exe$/i.test(name),
	},
];

function walkFiles(dir) {
	const files = [];
	if (!existsSync(dir)) return files;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walkFiles(full));
		} else if (entry.isFile()) {
			files.push(full);
		}
	}
	return files;
}

export function buildLatestManifest({
	version,
	tag,
	repo = "duzhenxun/pop-agent",
	baseUrl,
	notes = "",
	pubDate = new Date().toISOString(),
	files,
}) {
	const cleanVersion = String(version).trim().replace(/^v/i, "");
	const releaseTag = String(tag || `v${cleanVersion}`).trim();
	const downloadBase = (baseUrl || `https://github.com/${repo}/releases/download/${releaseTag}`).replace(/\/+$/, "");

	const byName = new Map();
	for (const file of files) {
		byName.set(basename(file), file);
	}

	const platforms = {};
	for (const { platform, match } of PLATFORM_MATCHERS) {
		const assetName = [...byName.keys()].find(match);
		if (!assetName) continue;
		const sigPath = byName.get(`${assetName}.sig`);
		if (!sigPath || !existsSync(sigPath)) continue;
		const signature = readFileSync(sigPath, "utf8").trim();
		if (!signature) continue;
		platforms[platform] = {
			signature,
			url: `${downloadBase}/${encodeURIComponent(assetName)}`,
		};
	}

	return {
		version: cleanVersion,
		notes: String(notes ?? "").trim(),
		pub_date: pubDate,
		platforms,
	};
}

function parseArg(argv, flag, fallback = "") {
	const index = argv.indexOf(flag);
	if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
	return fallback;
}

function main() {
	const argv = process.argv.slice(2);
	const version = parseArg(argv, "--version");
	const tag = parseArg(argv, "--tag", version ? `v${version.replace(/^v/i, "")}` : "");
	const repo = parseArg(argv, "--repo", "duzhenxun/pop-agent");
	const baseUrl = parseArg(argv, "--base-url", "");
	const dir = resolve(parseArg(argv, "--dir", "release"));
	const notesFile = parseArg(argv, "--notes-file", "");
	const outPath = resolve(parseArg(argv, "--out", join(dir, "latest.json")));
	const pubDate = parseArg(argv, "--pub-date", new Date().toISOString());

	if (!version) {
		throw new Error("缺少 --version 参数（例如 --version 0.3.3）");
	}
	const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, "utf8") : "";
	const files = walkFiles(dir);
	const manifest = buildLatestManifest({
		version,
		tag,
		repo,
		baseUrl: baseUrl || undefined,
		notes,
		pubDate,
		files,
	});
	const foundPlatforms = Object.keys(manifest.platforms);
	if (foundPlatforms.length === 0) {
		throw new Error(`未在 ${dir} 下找到带 .sig 签名的更新包，无法生成 latest.json`);
	}
	writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	console.log(`[updater] 已生成 ${outPath}（v${manifest.version}，平台：${foundPlatforms.join(", ")}）`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
