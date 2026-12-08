#!/usr/bin/env node
/**
 * Tauri v2 桌面壳统一启动/打包入口（支持 macOS + Windows）：
 *   - 自动同步 package.json 版本到 src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml
 *   - 自动将 ~/.cargo/bin 加入 PATH，避免非登录 shell 找不到 cargo/rustc
 *   - macOS 打包后自动修复 node-runtime/bin 的相对符号链接（Tauri resources 会解引用 symlink），
 *     校验包内 node/npm 可执行、在未配置正式证书时补 ad-hoc 签名，并用 hdiutil 一步直出高压缩 .dmg
 *   - 产物归档到 release/ 目录并采用固定命名，方便直接分发与对比体积
 *
 * 用法：
 *   node scripts/tauri-run.mjs dev
 *   node scripts/tauri-run.mjs build [--thin] [--target <rust-triple>] [--skip-prepare]
 */
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = join(ROOT, "src-tauri");
const RELEASE_DIR = join(ROOT, "release");

const argv = process.argv.slice(2);
const mode = argv[0] ?? "build";
const thin = argv.includes("--thin");
const skipPrepare = argv.includes("--skip-prepare");
const targetIdx = argv.indexOf("--target");
const rustTarget = targetIdx >= 0 ? argv[targetIdx + 1] : undefined;

function resolveSigningKeyFile(env) {
	if (env.TAURI_SIGNING_PRIVATE_KEY_PATH && existsSync(env.TAURI_SIGNING_PRIVATE_KEY_PATH)) {
		return env.TAURI_SIGNING_PRIVATE_KEY_PATH;
	}
	const defaultKey = join(homedir(), ".tauri", "popagent.key");
	if (!env.TAURI_SIGNING_PRIVATE_KEY && existsSync(defaultKey)) {
		return defaultKey;
	}
	return null;
}

function buildEnv() {
	const env = { ...process.env };
	delete env.npm_config_allow_scripts;
	const cargoBin = join(homedir(), ".cargo", "bin");
	const sep = process.platform === "win32" ? ";" : ":";
	const pathKey = env.PATH !== undefined ? "PATH" : env.Path !== undefined ? "Path" : "PATH";
	if (existsSync(cargoBin)) {
		const cur = env[pathKey] ?? "";
		if (!cur.split(sep).includes(cargoBin)) {
			env[pathKey] = `${cargoBin}${sep}${cur}`;
		}
	}
	// 本机若存在 ~/.tauri/popagent.key 且未显式传私钥，自动注入供 tauri build / signer sign 使用
	const localKey = resolveSigningKeyFile(env);
	if (localKey && !env.TAURI_SIGNING_PRIVATE_KEY) {
		env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(localKey, "utf8").trim();
	}
	// 无密码私钥必须显式提供空字符串，否则 Tauri CLI 会交互式卡在 `Password:` 提示
	if (env.TAURI_SIGNING_PRIVATE_KEY && env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
		env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "";
	}
	return env;
}

function signUpdaterArtifact(filePath, env) {
	if (!env.TAURI_SIGNING_PRIVATE_KEY && !env.TAURI_SIGNING_PRIVATE_KEY_PATH) {
		console.warn(`[tauri] 未配置 TAURI_SIGNING_PRIVATE_KEY，跳过更新包签名：${filePath}`);
		return null;
	}
	const signEnv = { ...env };
	const args = ["tauri", "signer", "sign"];
	if (signEnv.TAURI_SIGNING_PRIVATE_KEY && signEnv.TAURI_SIGNING_PRIVATE_KEY.trim() !== "") {
		args.push("--private-key", signEnv.TAURI_SIGNING_PRIVATE_KEY.trim());
	} else if (signEnv.TAURI_SIGNING_PRIVATE_KEY_PATH) {
		args.push("--private-key-path", signEnv.TAURI_SIGNING_PRIVATE_KEY_PATH);
	}
	args.push("--password", signEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "");
	args.push(filePath);
	run("npx", args, signEnv);
	const sigPath = `${filePath}.sig`;
	return existsSync(sigPath) ? sigPath : null;
}

function run(command, args, env, extra = {}) {
	const isWin = process.platform === "win32";
	const res = spawnSync(command, args, {
		cwd: ROOT,
		env,
		stdio: "inherit",
		shell: isWin && (command === "npm" || command === "npx"),
		...extra,
	});
	if (res.status !== 0) {
		throw new Error(`命令失败：${command} ${args.join(" ")}（退出码 ${res.status}）`);
	}
}

function syncVersion() {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	const version = pkg.version;

	const confPath = join(TAURI_DIR, "tauri.conf.json");
	const conf = JSON.parse(readFileSync(confPath, "utf8"));
	if (conf.version !== version) {
		conf.version = version;
		writeFileSync(confPath, `${JSON.stringify(conf, null, 2)}\n`, "utf8");
	}

	const cargoPath = join(TAURI_DIR, "Cargo.toml");
	const cargoText = readFileSync(cargoPath, "utf8");
	const updatedCargo = cargoText.replace(/^(version\s*=\s*")[^"]+(")/m, `$1${version}$2`);
	if (updatedCargo !== cargoText) {
		writeFileSync(cargoPath, updatedCargo, "utf8");
	}

	const bootHtmlPath = join(TAURI_DIR, "boot", "index.html");
	if (existsSync(bootHtmlPath)) {
		const bootHtml = readFileSync(bootHtmlPath, "utf8");
		const updatedBootHtml = bootHtml.replace(
			/(<span id="boot-ver" class="ver">)v[^<]+(<\/span>)/,
			`$1v${version}$2`,
		);
		if (updatedBootHtml !== bootHtml) {
			writeFileSync(bootHtmlPath, updatedBootHtml, "utf8");
		}
	}
	console.log(`[tauri] 版本同步完成：v${version}`);
	return version;
}

function resolveTargetArch() {
	if (rustTarget) {
		if (rustTarget.startsWith("aarch64")) return "arm64";
		if (rustTarget.startsWith("x86_64")) return "x64";
	}
	return process.arch === "arm64" ? "arm64" : "x64";
}

function targetFlagsForScripts() {
	const arch = resolveTargetArch();
	const nodePlatform = process.platform === "win32" ? "win" : process.platform;
	const pkgPlatform = process.platform;
	return { arch, nodePlatform, pkgPlatform };
}

function assertBuildInputs() {
	const required = [
		join(ROOT, "dist", "server", "cli.js"),
		join(ROOT, "web", "dist", "index.html"),
		join(ROOT, ".pkg", "node_modules"),
	];
	if (!thin) {
		required.push(join(ROOT, "node-runtime"));
	}
	for (const p of required) {
		if (!existsSync(p)) {
			throw new Error(`缺少构建前置资源：${p}`);
		}
	}
}

function findFirstFile(dir, matcher) {
	if (!existsSync(dir)) return null;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isFile() && matcher(entry.name)) return full;
	}
	return null;
}

/**
 * Tauri `bundle.resources` 会解引用符号链接拷贝文件，导致 `node-runtime/bin/{npm,npx,corepack}`
 * 脱离相对路径无法执行。这里在打包后的 .app 内将它们恢复为正确的相对软链，并在同架构下实测。
 */
function repairMacNodeRuntimeSymlinks(appPath, env) {
	const binDir = join(appPath, "Contents", "Resources", "node-runtime", "bin");
	if (!existsSync(binDir)) return;

	const links = [
		["npm", "../lib/node_modules/npm/bin/npm-cli.js"],
		["npx", "../lib/node_modules/npm/bin/npx-cli.js"],
		["corepack", "../lib/node_modules/corepack/dist/corepack.js"],
	];
	for (const [name, target] of links) {
		const linkPath = join(binDir, name);
		const resolvedTarget = resolve(binDir, target);
		if (!existsSync(resolvedTarget)) continue;
		rmSync(linkPath, { force: true });
		symlinkSync(target, linkPath);
	}

	// 同架构时立即验证内置 node 与 npm 可正常执行
	const hostArch = process.arch === "arm64" ? "arm64" : "x64";
	if (resolveTargetArch() === hostArch) {
		const nodeBin = join(binDir, "node");
		const npmBin = join(binDir, "npm");
		const nodeCheck = spawnSync(nodeBin, ["-v"], { encoding: "utf8" });
		if (nodeCheck.status !== 0) {
			throw new Error(`包内 node 自检失败：${nodeCheck.stderr || nodeCheck.error}`);
		}
		const npmCheck = spawnSync(npmBin, ["-v"], {
			encoding: "utf8",
			env: { ...env, PATH: `${binDir}:${env.PATH ?? ""}` },
		});
		if (npmCheck.status !== 0) {
			throw new Error(`包内 npm 自检失败：${npmCheck.stderr || npmCheck.error}`);
		}
		console.log(`[tauri] 包内运行时自检通过：node ${nodeCheck.stdout.trim()} / npm ${npmCheck.stdout.trim()}`);
	}
}

/**
 * 兜底 ad-hoc 签名：如果未配置正式 Apple 签名身份，补一个干净的 ad-hoc 签名，
 * 防止修改完 Resources 后签名失效导致别的 Mac 报「已损坏」。
 */
function ensureMacAppSigned(appPath, env) {
	if (env.APPLE_SIGNING_IDENTITY && env.APPLE_SIGNING_IDENTITY.trim() !== "") {
		console.log("[tauri] 已配置 APPLE_SIGNING_IDENTITY，使用正式证书重签修复后的 .app");
		run(
			"/usr/bin/codesign",
			[
				"--force",
				"--deep",
				"--options",
				"runtime",
				"--entitlements",
				join(ROOT, "build", "entitlements.mac.plist"),
				"--sign",
				env.APPLE_SIGNING_IDENTITY,
				appPath,
			],
			env,
		);
	} else {
		console.log("[tauri] 未配置正式签名证书 → 补 ad-hoc 签名（供本机/内测使用）");
		run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appPath], env);
	}
	run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], env);
}

/**
 * 用 `hdiutil create -srcfolder` 一步生成高压缩 .dmg（不挂载临时卷，彻底避免 Spotlight 导致的「资源忙」）。
 */
function packMacDmg(appPath, destDmg, env) {
	const stageDir = join(ROOT, ".tmp-tauri-dmg");
	rmSync(stageDir, { recursive: true, force: true });
	mkdirSync(stageDir, { recursive: true });
	try {
		// 使用 ditto 保留完整符号链接、扩展属性与签名信息
		run("/usr/bin/ditto", [appPath, join(stageDir, "PopAgent.app")], env);
		symlinkSync("/Applications", join(stageDir, "Applications"));
		rmSync(destDmg, { force: true });
		run(
			"/usr/bin/hdiutil",
			[
				"create",
				"-volname",
				"PopAgent",
				"-srcfolder",
				stageDir,
				"-ov",
				"-format",
				"ULFO",
				destDmg,
			],
			env,
		);
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
	}
}

function finalizeAndArchive(env, version) {
	const targetRoot = rustTarget
		? join(TAURI_DIR, "target", rustTarget, "release", "bundle")
		: join(TAURI_DIR, "target", "release", "bundle");
	const arch = resolveTargetArch();
	const suffix = thin ? "-thin" : "";
	mkdirSync(RELEASE_DIR, { recursive: true });

	const outputs = [];
	if (process.platform === "darwin") {
		const appPath = join(targetRoot, "macos", "PopAgent.app");
		if (!existsSync(appPath)) {
			throw new Error(`未找到打包后的 .app：${appPath}`);
		}
		if (!thin) {
			repairMacNodeRuntimeSymlinks(appPath, env);
		}
		ensureMacAppSigned(appPath, env);
		const destDmg = join(RELEASE_DIR, `PopAgent-v${version}-macOS-${arch}${suffix}.dmg`);
		packMacDmg(appPath, destDmg, env);
		outputs.push(destDmg);

		// 重要：Tauri 内置打包阶段产出的 .app.tar.gz 在软链修复与重签之前生成，
		// 因此这里基于「已修复 node-runtime 软链 + 已重签」的 PopAgent.app 重新打 updater 专用 .app.tar.gz 并签名。
		if (!thin) {
			const destTar = join(RELEASE_DIR, `PopAgent-v${version}-macOS-${arch}.app.tar.gz`);
			rmSync(destTar, { force: true });
			rmSync(`${destTar}.sig`, { force: true });
			run("/usr/bin/tar", ["-czf", destTar, "-C", dirname(appPath), "PopAgent.app"], env);
			outputs.push(destTar);
			const sigPath = signUpdaterArtifact(destTar, env);
			if (sigPath) outputs.push(sigPath);
		}
	} else if (process.platform === "win32") {
		const exe = findFirstFile(join(targetRoot, "nsis"), (n) => n.endsWith(".exe"));
		if (exe) {
			const dest = join(RELEASE_DIR, `PopAgent-v${version}-Windows-${arch}${suffix}-setup.exe`);
			copyFileSync(exe, dest);
			outputs.push(dest);
			if (!thin) {
				const srcSig = `${exe}.sig`;
				const destSig = `${dest}.sig`;
				if (existsSync(srcSig)) {
					copyFileSync(srcSig, destSig);
					outputs.push(destSig);
				} else {
					const sigPath = signUpdaterArtifact(dest, env);
					if (sigPath) outputs.push(sigPath);
				}
			}
		}
	}

	if (outputs.length === 0) {
		console.warn(`[tauri] 未在 ${targetRoot} 下找到安装包产物`);
		return;
	}
	for (const file of outputs) {
		const mb = (statSync(file).size / 1048576).toFixed(1);
		console.log(`[tauri] 产物已归档：${file}（${mb} MB）`);
	}
}

function main() {
	const env = buildEnv();
	const version = syncVersion();

	if (mode === "dev") {
		if (!skipPrepare) {
			run("npm", ["run", "build"], env);
		}
		run("npx", ["tauri", "dev"], env);
		return;
	}

	if (mode !== "build") {
		throw new Error(`不支持的模式：${mode}（请用 dev 或 build）`);
	}

	if (!skipPrepare) {
		const { arch, nodePlatform, pkgPlatform } = targetFlagsForScripts();
		run("npm", ["run", "build"], env);
		if (!thin) {
			run("node", ["scripts/fetch-node-runtime.mjs", "--platform", nodePlatform, "--arch", arch], env);
		}
		run("node", ["scripts/prepare-package.mjs", "--platform", pkgPlatform, "--arch", arch], env);
	}

	assertBuildInputs();

	const tauriArgs = ["tauri", "build"];
	if (thin) {
		tauriArgs.push("--config", "src-tauri/tauri.thin.conf.json");
	}
	if (rustTarget) {
		tauriArgs.push("--target", rustTarget);
	}
	run("npx", tauriArgs, env);
	finalizeAndArchive(env, version);
}

main();
