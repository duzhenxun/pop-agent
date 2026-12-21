/**
 * 命令行主逻辑（由 `cli.ts` 通过 Node 版本检查后动态导入执行）。
 *
 * 命令行入口（ADR-0031）：`pop-agent` / 简写 **`pop`** / **`pop-agent`** [命令] [选项]。
 * 两个 bin（`pop-agent` / 短别名 `pop`）指向同一个文件，完全等价。
 *
 * 命令：start（默认）/ stop / restart / status / version / upgrade / help
 *
 * 为什么要有它：以前只能用 `npm start`，进程一多就「端口被占」，而停掉旧进程得自己
 * `lsof`/`kill`。这里把常用三件事收进一条命令，并且复用 `server.lock`（ADR-0007）
 * 里记的 pid —— 不去猜、不去扫端口。
 *
 * 选项（也可用同名环境变量，命令行优先）：
 *   -p, --port <n>        POP_AGENT_PORT       默认 9090
 *   -H, --host <addr>     POP_AGENT_HOST       默认 0.0.0.0（局域网可连；无密码时远程被拦住）
 *   -P, --password <pwd>  POP_AGENT_PASSWORD   非本机访问时的登录密码（写进 <dataDir>/password，之后以那份为准）
 *                                              给了就存进数据目录，下次重启不必再给
 *       --allow-host <h>  POP_AGENT_ALLOWED_HOSTS  给「发给本机」的跨源请求额外放行的域名（一般用不到）
 *       --data-dir <dir>  POP_AGENT_DATA_DIR   默认 ~/.pop-agent
 *   -d, --detach          后台运行（脱离终端，日志进 daemon.log）
 *   -f, --foreground      前台运行（就是默认，留着给老脚本）
 *       --no-open         不要在浏览器里打开页面
 *
 * 默认行为：**前台起来 + 打开浏览器**（日志直接打在终端，Ctrl-C 退出）；`-d` 才丢到后台。
 * 后台模式只是「spawn 一个脱离终端的自己 + 等它写好 server.lock」：
 * 真正的事实源仍然是锁文件，所以 stop / restart 对前台、后台一视同仁。
 *
 * 没给的选项会从 `<dataDir>/password`、`<dataDir>/allowed-hosts` 兜底（见 cli-config.ts）：
 * 这样 `restart` 少带参数也不会把远程访问关掉。
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { applyStoredOptions } from "./cli-config.js";
import { writePasswordFile } from "./http/password-store.js";
import { migrateLegacyDataDir } from "./util/data-dir.js";
import { DEFAULT_DATA_DIR_NAME } from "./util/env.js";
import { logFileName } from "./util/log-file.js";
import { prunePtyPrebuilds } from "./util/prune-pty.js";
import { fetchHealth, showEngines, showStatus, showVersion, upgrade } from "./cli-info.js";
import { checkForUpdate, describeUpdate } from "./update-check.js";
import { offerUpgrade } from "./update-prompt.js";
import { defaultIsAlive, describeHolder, readLock } from "./session/lock.js";
import { applyDesktopEnv, isDesktopMode, nodeExec, readyLine } from "./util/desktop.js";
import { suppressSqliteExperimentalWarning } from "./util/sqlite.js";

suppressSqliteExperimentalWarning();

const USAGE = `用法: pop-agent [命令] [选项]        （pop-agent / pop 两个命令完全等价）

命令:
  start              启动（默认前台；已在跑就只把地址给你，不会再起一个）
  start -d           后台运行（脱离终端，日志进 daemon.log，终端立刻还给你）
  stop               停止正在跑的实例（读 dataDir/server.lock 里的 pid）
  restart            先停再起（默认仍前台；带 -d 则后台）
  status             看状态：pid / 端口 / 已运行多久 / 引擎 / 会话数 / 工作区
  version            看版本号（-v / --version 同义）
  engine             看四个第三方引擎装没装（只给安装引导，不替你装）
  upgrade            升级全局安装（npm i -g <包名>@latest；private 包会拒绝并提示怎么做）
  help               显示本帮助（-h / --help 同义）

选项（也可以用环境变量）:
  -p, --port <n>       监听端口            POP_AGENT_PORT（默认 9090）
  -H, --host <addr>    监听地址            POP_AGENT_HOST（默认 0.0.0.0；只想本机用 127.0.0.1）
  -P, --password <pwd> 访问密码            POP_AGENT_PASSWORD（给了就存进数据目录；之后一律以数据目录那份为准）
      --allow-host <h> 跨源白名单（少见）    POP_AGENT_ALLOWED_HOSTS（可多次 / 逗号分隔）
      --data-dir <dir> 数据目录            POP_AGENT_DATA_DIR（默认 ~/.pop-agent）
  -d, --detach         后台运行（脱离终端；日志见 daemon.log）
  -f, --foreground     前台运行（就是默认，留着给老脚本）
      --no-open        不要在浏览器里打开页面

发现新版会先问一句「现在升级吗？」：**直接回车 = 升级**（升完自动用新版重启），敲 n 跳过。
  POP_AGENT_UPDATE_PROMPT=off  不问（只保留那行被动提示）
  POP_AGENT_UPDATE_CHECK=off   连检查也关掉（离线 / 内网 / CI）

密码只有一个来源：<dataDir>/password（给了 -P / POP_AGENT_PASSWORD 会先写进去，之后只读它）
（设一次就一直在，重启不必重复输入；也可以在本机页面的 设置 → 远程 里改）。
远程（局域网 IP / 域名 / 隧道）只要访问时带上密码就能进，**不用再配域名白名单**；
但密码必须**先在本机设好**（本机打开 设置 → 远程，或启动时 -P）—— 远程不能设第一个密码。

例：
  pop                                                    # 前台起 + 打开页面（Ctrl-C 退出）
  pop -d                                                 # 后台起，终端立刻还给你
  pop -H 0.0.0.0                                    # 局域网可访问（先在本机设好密码）
  pop -H 0.0.0.0 -P <密码>                          # 直接带密码起（远程用域名/ IP 访问都行）
  pop status && pop restart                               # 看完状态再重启
  pop stop                                               # 停掉（前台/后台都行）`;

type ParsedArgs = {
	command: "start" | "stop" | "restart" | "status" | "version" | "upgrade" | "engine";
	/** `pop engine install codex` 这类命令后面的裸词（不解析成选项） */
	args: string[];
	env: Record<string, string>;
	help: boolean;
	/** 前台运行（默认）；`-d` 关掉它 */
	foreground: boolean;
	/** 起来后要不要打开浏览器（`--no-open` 关掉） */
	open: boolean;
	/** `-P` 显式给的密码（`null` = 没给）：只有它会改写 `<dataDir>/password` */
	password: string | null;
};

function parseArgs(argv: string[]): ParsedArgs {
	const env: Record<string, string> = {};
	let command: ParsedArgs["command"] = "start";
	const args: string[] = [];
	let help = false;
	let foreground = true;
	let open = true;
	/** `-P` 显式给的密码：只有它会改写 `<dataDir>/password`（纯环境变量不写） */
	let password: string | null = null;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		const takeValue = () => {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("-")) throw new Error(`${arg} 缺少参数值`);
			i += 1;
			return value;
		};
		if (arg === "start" || arg === "stop" || arg === "restart") command = arg;
		else if (arg === "status" || arg === "stat" || arg === "ps") command = "status";
		else if (arg === "version" || arg === "-v" || arg === "--version") command = "version";
		else if (arg === "upgrade" || arg === "up") command = "upgrade";
		else if (arg === "engine" || arg === "engines") command = "engine";
		else if (arg === "-h" || arg === "--help" || arg === "help") help = true;
		else if (arg === "-d" || arg === "--detach" || arg === "--daemon") foreground = false;
		else if (arg === "-f" || arg === "--foreground" || arg === "--fg") foreground = true;
		else if (arg === "--no-open") open = false;
		else if (arg === "--open") open = true;
		else if (arg === "-p" || arg === "--port") env.POP_AGENT_PORT = takeValue();
		else if (arg === "-H" || arg === "--host") env.POP_AGENT_HOST = takeValue();
		else if (arg === "-P" || arg === "--password") {
			password = takeValue();
			env.POP_AGENT_PASSWORD = password;
		} else if (arg === "--allow-host") {
			const value = takeValue();
			env.POP_AGENT_ALLOWED_HOSTS = [env.POP_AGENT_ALLOWED_HOSTS, value].filter(Boolean).join(",");
		} else if (arg === "--data-dir") env.POP_AGENT_DATA_DIR = resolve(takeValue());
		else if (arg.startsWith("-")) throw new Error(`未知选项：${arg}`);
		// `pop engine install codex` / `pop engine codex`：动词和引擎名都原样收下
		else if (command === "engine") args.push(arg);
		else throw new Error(`未知命令：${arg}`);
	}
	return { command, args, env, help, foreground, open, password };
}

function dataDir(): string {
	const fromEnv = process.env.POP_AGENT_DATA_DIR;
	return fromEnv && fromEnv !== "" ? resolve(fromEnv) : join(homedir(), DEFAULT_DATA_DIR_NAME);
}

/** 升级问答要用的「我是谁」：数据目录（查缓存）+ 入口脚本 + 原始参数（升完照原样重跑） */
function upgradeTarget(entryFile: string): { dataDir: string; entry: string; argv: string[] } {
	return { dataDir: dataDir(), entry: entryFile, argv: process.argv.slice(2) };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** 等到进程消失或超时；返回是否已经退了 */
async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await sleep(100);
		if (!defaultIsAlive(pid)) return true;
	}
	return !defaultIsAlive(pid);
}

/**
 * 请服务自己收尾（flush 转录 → 收掉引擎子进程 → 还给锁）。
 *
 * 为什么要走 HTTP 而不是发信号：**Windows 上 `SIGTERM` 被映射成 TerminateProcess，
 * 没有任何进程内处理器会跑** —— 发信号就是在回合写到一半时硬断电。
 * 安全上不多开口子：这个端点挂在鉴权之后，而本机回环本来就直接放行。
 */
async function requestShutdown(host: string, port: number): Promise<boolean> {
	try {
		const response = await fetch(`http://${host}:${port}/api/shutdown`, {
			method: "POST",
			signal: AbortSignal.timeout(3000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

/** 停掉锁文件里记录的进程；返回是否真的停了一个 */
async function stopServer(): Promise<boolean> {
	const lock = await readLock(dataDir());
	if (!lock) {
		console.log("没有找到运行中的实例（没有 server.lock）");
		return false;
	}
	if (!defaultIsAlive(lock.pid)) {
		console.log(`锁里的进程 ${lock.pid} 已经不在（陈旧锁，下次启动会自动接管）`);
		return false;
	}
	console.log(`正在停止 pid ${lock.pid}（端口 ${lock.port}）…`);

	// ① 优雅路径：请它自己收尾。Windows 上这是唯一可行的优雅方式。
	const asked = await requestShutdown(probeHostOf(), lock.port);
	if (asked && (await waitGone(lock.pid, 8000))) {
		console.log("已停止");
		return true;
	}

	// ② 兜底：动硬的
	console.log(asked ? "8 秒内没退出，强制结束" : "优雅停机没响应，强制结束");
	if (process.platform === "win32") {
		// 必须 /T：node 还拉着 cmd.exe → 引擎子进程，只杀父进程会留一堆孤儿
		try {
			spawnSync("taskkill", ["/pid", String(lock.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		} catch {
			// 已经不在了就算了
		}
		return true;
	}
	try {
		process.kill(lock.pid, "SIGTERM");
	} catch {
		return false;
	}
	if (await waitGone(lock.pid, 3000)) {
		console.log("已停止");
		return true;
	}
	try {
		process.kill(lock.pid, "SIGKILL");
	} catch {
		// 已经不在了就算了
	}
	return true;
}

/** 后台模式的日志文件（前台日志另有轮转文件，这个只兜住 stdout/stderr） */
function daemonLogPath(): string {
	return join(dataDir(), "daemon.log");
}

/** 读文件末尾若干行（后台启动失败时把原因打给用户看） */
function tailOf(file: string, lines: number): string {
	try {
		const text = readFileSync(file, "utf8").trimEnd().split("\n");
		return text.slice(-lines).join("\n");
	} catch {
		return "(没有日志)";
	}
}

/**
 * 后台启动：spawn 一个**脱离终端**的自己，然后等它把 `server.lock` 写出来。
 *
 * 为什么不是 `child.unref()` 就完事：用户需要知道「到底起没起来 / 端口是多少 /
 * 没起来是为什么」，所以这里等锁出现才返回；失败时把 daemon.log 的尾巴打出来。
 * 锁仍然是唯一事实源 —— 所以 stop / restart 对前台、后台一视同仁。
 */
/** 探活用：0.0.0.0 / :: 这类通配地址要换成能真正连上的本机地址 */
function probeHostOf(): string {
	const host = process.env.POP_AGENT_HOST ?? "127.0.0.1";
	return host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host;
}

/** 探活：等服务真的开始接请求（拿到锁 ≠ 端口已经在听，中间还要装载会话索引） */
async function waitForHttp(host: string, port: number, deadline: number): Promise<boolean> {
	while (Date.now() < deadline) {
		if (await fetchHealth(host, port, 1000)) return true;
		await sleep(200);
	}
	return false;
}

/** 拼出「停止」的准确命令：沿用本次参数（去掉前后台/开页开关与命令词），密码一律打成 *** */
function stopHint(rawArgv: string[]): string {
	const rest: string[] = [];
	const IGNORED = new Set([
		"-d",
		"--detach",
		"--daemon",
		"-f",
		"--foreground",
		"--fg",
		"--open",
		"--no-open",
		"start",
		"restart",
	]);
	for (let i = 0; i < rawArgv.length; i += 1) {
		const arg = rawArgv[i] ?? "";
		if (IGNORED.has(arg)) continue;
		// 行命令会留在终端滚动区和 shell 历史里，密码不能跟着回显
		if (arg === "-P" || arg === "--password") {
			rest.push(arg, "***");
			i += 1;
			continue;
		}
		rest.push(arg);
	}
	const entry = process.argv[1] ?? "";
	const base = entry.split("/").pop() ?? "pop-agent";
	const prefix = base === "cli.js" ? `node ${entry}` : base;
	return [prefix, "stop", ...rest].join(" ");
}

/** 后台子进程要带上的开关（它自己不能再往后台上套娃，也不要再开一次浏览器） */
const CHILD_FLAGS = ["-f", "--no-open"];
/** 子进程要把这些去掉：前后台/开页开关 + 命令词（它只需要「起」，不需要再重启一次） */
const PROCESS_FLAGS = new Set([
	"-d",
	"--detach",
	"--daemon",
	"-f",
	"--foreground",
	"--fg",
	"--open",
	"--no-open",
	"start",
	"restart",
]);

/**
 * 纯函数：该不该自己开浏览器；不该开就把**原因**一同返回（要打给人看）。
 *
 * `isTTY` 是主力依据：桌面壳 spawn 服务时 stdio 是**管道**，这一条自然就把它拦下了。
 * 所以**不需要**再看 `POP_AGENT_APP`（ADR-0051 的桌面模式标记）—— 以前多那一层判断
 * 真实坑人（用户 2026-11-26：「pop 启动时没有自动打开网页」）：从 App 起的终端会继承
 * `POP_AGENT_APP=1`，在里面敲 `pop` 就永远不开浏览器，而且一声不响。
 */
export function browserOpenDecision(input: {
	open: boolean;
	isTTY: boolean;
	ci: boolean;
}): { open: true } | { open: false; why: string } {
	if (!input.open) return { open: false, why: "用了 --no-open" };
	if (input.ci) return { open: false, why: "CI 环境" };
	if (!input.isTTY) return { open: false, why: "当前输出不是终端（被别的程序拉起，或重定向到了文件）" };
	return { open: true };
}

/**
 * 打开系统浏览器。
 *
 * 什么时候**不**开：`--no-open`、没有终端（CI / 被别的程序拉起）、Linux 上没有图形会话。
 * 不开的时候要**把原因和 URL 都打出来** —— 静默跳过只会让人以为「点了没反应」。
 * 打不开（没装 xdg-open / 权限不够）也不报错 —— URL 已经在上面那一行了。
 */
function openBrowser(url: string): void {
	const decision = browserOpenDecision({
		open: true,
		isTTY: process.stdout.isTTY === true,
		ci: process.env.CI !== undefined && process.env.CI !== "",
	});
	if (!decision.open) {
		console.log(`没自动打开浏览器（${decision.why}）—— 手动打开：${url}`);
		return;
	}
	try {
		if (process.platform === "darwin") {
			spawn("open", [url], { stdio: "ignore", detached: true }).unref();
		} else if (process.platform === "win32") {
			// `start` 的第一个参数是窗口标题，必须留一个空串，否则带引号的 URL 会被当成标题
			spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true }).unref();
		} else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
			spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
		}
	} catch {
		// 没装 xdg-open / 权限不够：忽略
	}
}

/** 前台模式：等服务真的在听，再开浏览器（起不来就不开，日志里已经有原因了） */
function openWhenReady(): void {
	const probeHost = probeHostOf();
	const deadline = Date.now() + 20_000;
	void (async () => {
		while (Date.now() < deadline) {
			const lock = await readLock(dataDir());
			if (lock && (await fetchHealth(probeHost, lock.port, 1000))) {
				openBrowser(`http://${probeHost}:${lock.port}`);
				return;
			}
			await sleep(200);
		}
	})();
}

async function startDetached(rawArgv: string[], open: boolean, entryFile: string): Promise<void> {
	const script = entryFile;
	// 把自己再起一遍，但去掉前后台/开页开关 —— 子进程固定「前台 + 不开页」（开页是父进程的事）
	const args = [...rawArgv.filter((arg) => !PROCESS_FLAGS.has(arg)), ...CHILD_FLAGS];
	const log = daemonLogPath();
	mkdirSync(dirname(log), { recursive: true });
	const fd = openSync(log, "a");
	const child = spawn(nodeExec().file, [script, ...args], {
		detached: true, // 脱离当前终端：关掉终端不会把它一起收走
		stdio: ["ignore", fd, fd],
		// 子进程的 stdout 是 daemon.log：别让 quietConsole 把它的正常日志吞了（那是后台模式唯一的现场）
		// nodeExec 的 env：桌面模式（Electron）下要带 ELECTRON_RUN_AS_NODE，否则子进程是 Electron 本体
		env: { ...nodeExec().env, POP_AGENT_FOREGROUND: "0" },
		cwd: process.cwd(),
		// Windows 上 detached 会连带开一个 console：不关掉就会闪一下黑框
		windowsHide: true,
	});
	child.unref();
	closeSync(fd);

	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	const probeHost = probeHostOf();
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		await sleep(150);
		if (exited) break;
		const lock = await readLock(dataDir());
		if (lock && lock.pid === child.pid && defaultIsAlive(lock.pid)) {
			// 拿到锁之后还要等它真的开始接请求（中间要装载 pi 会话索引）
			if (!(await waitForHttp(probeHost, lock.port, deadline))) break;
			console.log(`已在后台启动：pid ${child.pid}，端口 ${lock.port}`);
			console.log(`  → 打开 http://${probeHost}:${lock.port}`);
			console.log(`  → 日志 ${log}`);
			console.log(`  → 停止：${stopHint(rawArgv)}`);
			if (open) openBrowser(`http://${probeHost}:${lock.port}`);
			return;
		}
	}
	console.error(
		exited ? "后台启动失败（进程已退出），日志最后几行：" : "后台启动失败（20 秒内没写好 server.lock），日志最后几行：",
	);
	console.error(tailOf(log, 20));
	process.exitCode = 1;
}

/**
 * 起来之前先看锁（ADR-0007）：已经有一个在跑，就不起第二个。
 *
 * 为什么放在 CLI 而不是只靠 `index.ts` 里的 `acquireLock`：那边要先把会话索引、价格表
 * 都装完才走到拿锁那一步 —— 用户敲完 `pop` 干等几秒，最后看到一条 error；`-d` 更糟，
 * 父进程发现子进程退出，只能甩一段 daemon.log 出来。
 *
 * 两个命令名（`pop-agent` / `pop`）本来就走同一份 cli.js，
 * 所以这一处检测对三者完全一致。
 *
 * @returns true = 已经有一个在跑，本次不再启动
 */
/** 早期 CLI 阶段（还未进入 index.ts 挂载 fileSink）把关键启动事件落进 pop-agent.log，避免排查黑盒 */
function appendCliLog(
	level: "info" | "warn" | "error",
	msg: string,
	ctx?: Record<string, unknown>,
	dir: string = dataDir(),
): void {
	try {
		const file = logFileName(dir);
		mkdirSync(dirname(file), { recursive: true });
		const record = ctx ? { ts: Date.now(), level, scope: "cli", msg, ctx } : { ts: Date.now(), level, scope: "cli", msg };
		appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// 写日志失败绝不拦住 CLI 正常执行
	}
}

export type RunningLockResolution =
	| { status: "none" }
	| { status: "cleared"; previous: { pid: number; port: number; startedAt: number }; waitedMs: number }
	| { status: "healthy"; lock: { pid: number; port: number; startedAt: number }; waitedMs: number }
	| { status: "unresponsive"; lock: { pid: number; port: number; startedAt: number }; waitedMs: number };

/**
 * 探测现有 `server.lock` 实例状态：
 *   - 若锁不存在或 PID 已死 → `none`（调用方照常启动并接管陈旧锁）；
 *   - 若 `/api/health` 立即就绪 → `healthy`（直接复用）；
 *   - 若锁在、PID 活着但端口暂不通 → 多半是旧实例正在优雅退出，或另一实例刚在冷启动；
 *     轮询等待一小段时间（默认 8 秒）：期间旧实例退出则返回 `cleared` 顺势接管，
 *     期间端口通了则返回 `healthy` 复用，超时仍无响应才返回 `unresponsive`。
 */
export async function resolveRunningLock(options: {
	dataDir: string;
	probeHost: string;
	waitTimeoutMs?: number;
	pollIntervalMs?: number;
	readLockFn?: typeof readLock;
	isAliveFn?: (pid: number) => boolean;
	fetchHealthFn?: typeof fetchHealth;
	sleepFn?: (ms: number) => Promise<void>;
	nowFn?: () => number;
}): Promise<RunningLockResolution> {
	const read = options.readLockFn ?? readLock;
	const alive = options.isAliveFn ?? defaultIsAlive;
	const probe = options.fetchHealthFn ?? fetchHealth;
	const wait = options.sleepFn ?? sleep;
	const now = options.nowFn ?? Date.now;
	const waitTimeoutMs = options.waitTimeoutMs ?? 8_000;
	const pollIntervalMs = options.pollIntervalMs ?? 250;

	const initial = await read(options.dataDir);
	if (!initial || !alive(initial.pid)) return { status: "none" };
	if (await probe(options.probeHost, initial.port, 1500)) {
		return { status: "healthy", lock: initial, waitedMs: 0 };
	}

	const startedAt = now();
	let latest = initial;
	while (now() - startedAt < waitTimeoutMs) {
		await wait(pollIntervalMs);
		const current = await read(options.dataDir);
		if (!current || !alive(current.pid)) {
			return { status: "cleared", previous: latest, waitedMs: now() - startedAt };
		}
		latest = current;
		if (await probe(options.probeHost, current.port, 800)) {
			return { status: "healthy", lock: current, waitedMs: now() - startedAt };
		}
	}
	return { status: "unresponsive", lock: latest, waitedMs: now() - startedAt };
}

async function detectRunning(open: boolean): Promise<boolean> {
	const dir = dataDir();
	const probeHost = probeHostOf();
	const stop = stopHint(process.argv.slice(2));
	const resolution = await resolveRunningLock({ dataDir: dir, probeHost });

	if (resolution.status === "none") return false;
	if (resolution.status === "cleared") {
		appendCliLog(
			"info",
			"旧实例在启动等待期间已退出，接管并继续启动",
			{ previousPid: resolution.previous.pid, port: resolution.previous.port, waitedMs: resolution.waitedMs },
			dir,
		);
		return false;
	}

	const lock = resolution.lock;
	const url = `http://${probeHost}:${lock.port}`;
	if (resolution.status === "healthy") {
		/**
		 * 桌面模式（ADR-0051）：壳 spawn 的是这个文件（`cli.js`），它只认 `__POP_AGENT_READY__`
		 * 那一行 —— 这里如果只打印人话就返回，壳会看到「进程退出 code=0 但没给地址」而弹
		 * 「PopAgent 启动失败」（真实踩过：先用 `pop -d` 起过服务，再双击 App）。
		 * 所以复用别人时也必须把地址说出来；窗口由壳自己开，这里不再开浏览器。
		 */
		if (isDesktopMode()) {
			appendCliLog("info", "桌面模式复用已运行实例", {
				pid: lock.pid,
				port: lock.port,
				waitedMs: resolution.waitedMs,
			}, dir);
			console.log(readyLine({ port: lock.port, pid: lock.pid, url, reused: true }));
			return true;
		}
		console.log(`已经有一个在跑，不再起第二个：\n  ${describeHolder(lock)}\n  → 打开 ${url}\n  → 停止：${stop}`);
		if (open) openBrowser(url);
		return true;
	}

	// 等满超时后锁仍在、pid 仍在、端口仍不通：明确记录到日志并提示用户收掉卡死进程
	appendCliLog(
		"error",
		"检测到运行中锁文件但健康检查持续无响应，放弃启动",
		{ pid: lock.pid, port: lock.port, url, waitedMs: resolution.waitedMs, desktop: isDesktopMode() },
		dir,
	);
	console.error(`已经有一个在跑，但 ${url} 持续无响应（已等待 ${Math.round(resolution.waitedMs / 1000)} 秒）：\n  ${describeHolder(lock)}`);
	console.error(`  → 可能卡死了，请先收掉它再试：${stop}`);
	process.exitCode = 1;
	return true;
}

/** 用户敲的是哪个名字（pop / pop-agent / pop-agent）：启动提示里照拄，不硬写 pop */
function invokedName(): string {
	const base = (process.argv[1] ?? "").split(/[\\/]/).pop() ?? "";
	// 直接用 node 跑文件（开发、脚本、npx）时 argv[1] 是 cli.js / cli.ts，没有任何命令名可用
	if (base === "" || base === "cli.js" || base === "cli.ts") return "pop";
	// Windows 上 npm 的 bin 是 .cmd（pop.cmd）
	return base.replace(/\.(cmd|exe|ps1|bat)$/i, "");
}

/**
 * 纯函数：「这个进程真的是壳 spawn 出来的吗」。
 *
 * `POP_AGENT_APP=1` 本身不够：壳 spawn 服务时 stdio 是**管道**，而人真在终端里敲 `pop` 时
 * stdout 是 tty。从 App 里起的终端会把 `POP_AGENT_APP` 一起继承下来（实测 2026-11-26），
 * 于是用户在自己终端里敲 `pop` 就被当成壳的子进程 —— 不开浏览器、不问升级、只打一行 READY JSON。
 * 所以判据是「带了桌面标记 **且** 没有终端」。
 */
export function isShellChild(input: { desktop: boolean; stdoutIsTTY: boolean }): boolean {
	return input.desktop && !input.stdoutIsTTY;
}

export async function runCli(entryFile: string = fileURLToPath(import.meta.url)): Promise<void> {
	const parsed = parseArgs(process.argv.slice(2));
	if (parsed.help) {
		console.log(USAGE);
		return;
	}
	Object.assign(process.env, parsed.env);
	/**
	 * 继承来的桌面标记要**先弄清楚真假**：没有终端 = 真的是壳在起我（保留桌面行为）；
	 * 有终端 = 用户自己在跑（撕掉标记，否则升级不会被问、浏览器不会被开）。
	 * 这行必须在任何分支之前 —— 后面的 `applyDesktopEnv()`、ready 行、升级询问都看它。
	 */
	if (isDesktopMode() && !isShellChild({ desktop: true, stdoutIsTTY: process.stdout.isTTY === true })) {
		/**
		 * 从 App 里起的终端会把壳那一整套环境变量带回用户 shell（实测 2026-11-26：
		 * `POP_AGENT_APP=1` / `POP_AGENT_WEB_DIST=/Applications/PopAgent.app/…/web/dist` /
		 * `POP_AGENT_VERSION=0.1.3` / `POP_AGENT_CLI_NAME`）。逐个举例为什么必须撕：
		 *   - `POP_AGENT_APP`：不开浏览器、不问升级、只打一行 READY JSON；
		 *   - `POP_AGENT_WEB_DIST`：会让**别的版本**的前端配当前版本的服务端（0.1.5 的接口
		 *     + App 里那 0.1.3 的页面）—— “改了前端没生效”也经常是这个；
		 *   - `POP_AGENT_VERSION`：抬头会写成 App 的版本，“我明明升了怎么还显示旧版”。
		 * `POP_AGENT_CLI_NAME` 下面会由 `invokedName()` 重写，不用管。
		 */
		delete process.env.POP_AGENT_APP;
		delete process.env.POP_AGENT_WEB_DIST;
		delete process.env.POP_AGENT_VERSION;
	}
	// 旧目录（~/.pop-agent）→ 新目录（~/.pop-agent）：搬的是密码/订阅/设置/日志/锁
	migrateLegacyDataDir({ dataDir: dataDir(), log: (line) => console.log(line) });
	// 只有 `-P/--password` 算「显式改密码」：它会写进 `<dataDir>/password`，
	// 之后一律以那份文件为准（用户 2026-10-30：「都用 ~/.pop-agent/password，
	// 不需要走 POP_AGENT_PASSWORD」）。纯环境变量不再改写文件 —— 否则又会出现
	// 「设置里改了、重启后却变回去」那种自相矛盾。
	const explicitPassword = (parsed.password ?? "").trim();
	// 命令行没给的：用数据目录里存的那份补上（远程密码忘了带 = 远程直接 403，踩过）
	await applyStoredOptions(process.env, dataDir());

	// 默认 start 命中「已有实例在跑」时直接秒级复用退出，不必再做桌面 PATH 补全或裁剪 node-pty
	if (parsed.command === "start" && (await detectRunning(parsed.open))) return;

	// 桌面 App（ADR-0051）：壳把 node/npm/npx 打进包里并指向 POP_AGENT_RUNTIME_DIR，
	// 这里把它前置进 PATH（走本地缓存 + 后台异步刷新，绝不阻塞冷启动）。
	applyDesktopEnv();

	if (parsed.command === "status") {
		await showStatus({ dataDir: dataDir(), probeHost: probeHostOf() });
		const line = describeUpdate(await checkForUpdate({ dataDir: dataDir() }).catch(() => null));
		if (line) console.log(`  ${line}`);
		return;
	}
	if (parsed.command === "version") {
		showVersion();
		return;
	}
	if (parsed.command === "engine") {
		// 只给引导，不装任何东西（ADR-0052）：用户可以带上引擎名细看
		showEngines(parsed.args);
		return;
	}
	if (parsed.command === "upgrade") {
		process.exitCode = await upgrade();
		return;
	}
	if (parsed.command === "stop") {
		await stopServer();
		return;
	}
	if (parsed.command === "restart") {
		// 升级问在「停」之前：问在停之后，用户就得先白等一次完整重启
		if ((await offerUpgrade(upgradeTarget(entryFile))).upgraded) return;
		await stopServer();
		// 等端口真正释放再起，否则会撞 EADDRINUSE
		await sleep(400);
	}

	// start / restart：顺手裁掉 node-pty 里别的平台的预编译产物（幂等，裁干净之后就是空转）。
	// 这事以前放在 postinstall，但 npm 11.16+ 会把它当成「未批准的 install 脚本」逐个警告，
	// 用户得先 approve 才轮到我们省体积 —— 挪到运行时顺便做，装包时就没有任何脚本要审了。
	const pruned = prunePtyPrebuilds();
	if (pruned?.removed) {
		console.log(`[pop-agent] node-pty 已裁掉 ${pruned.removed} 个无关平台的预编译产物（保留 ${pruned.keep}）`);
	}

	// restart：确认旧进程已经停干净、没有另一个实例抢先起来（start 在前面已经快速检测过）
	if (parsed.command !== "start" && (await detectRunning(parsed.open))) return;

	// 真的要起了，才问「要不要升级」（已经在跑的那一路上面就返回了，不该再打扰）。
	// restart 路径刚刚问过：offerUpgrade 记住结果，这里不会第二次打断你。
	const offer = await offerUpgrade(upgradeTarget(entryFile));
	if (offer.upgraded) return;

	// 真的要起来了，才把「显式给的密码」落盘：已经在跑的时候不写，
	// 否则文件里的新密码和当前进程里的旧密码对不上，只会让人下次重启时奇怪。
	// 写进去之后，下次 `pop` 不带 -P 也仍然有密码（用户 2026-10-30 的要求）。
	if (explicitPassword !== "") {
		try {
			await writePasswordFile(join(dataDir(), "password"), explicitPassword);
		} catch (error) {
			// 存不下不该拦住启动：进程内存里仍然有密码，只是下次重启得再给一次
			console.error(
				`[pop-agent] 访问密码没能存进数据目录（${error instanceof Error ? error.message : String(error)}）：本次仍然生效，但重启后要重新给`,
			);
		}
	}

	// start / restart：默认**前台**跑（日志直接打在终端，Ctrl-C 退出），`-d` 才丢到后台
	if (!parsed.foreground) {
		// 后台启动：没被问过（非交互）才需要补那行被动提示；
		// 并发问一次、起来之后再打印，别让网络拖住启动。
		const update = offer.asked ? null : checkForUpdate({ dataDir: dataDir() }).catch(() => null);
		await startDetached(process.argv.slice(2), parsed.open, entryFile);
		const line = describeUpdate(update ? await update : null);
		if (line) console.log(line);
		return;
	}
	/**
	 * 不再看 `isDesktopMode()`：壳 spawn 的服务 stdout 是管道，`openBrowser` 里的
	 * isTTY 判断已经把它拦下了。多一层标记判断反而会误伤「从 App 起的终端」（那里带着
	 * `POP_AGENT_APP=1`，用户在里面敲 `pop` 就永远看不到浏览器，就是 2026-11-26 那次）。
	 */
	if (parsed.open) openWhenReady();
	// 告诉服务层「终端在看着」：只留 warn / error，正常日志光进文件（见 index.ts 的 quietConsole）。
	// 必须看 isTTY：后台子进程也走这个分支，但它的 stdout 是 daemon.log —— 那里要保留全部日志。
	if (process.stdout.isTTY) process.env.POP_AGENT_FOREGROUND = "1";
	// 交互询问刚刚在终端里问过了（offerUpgrade）：别再让 index.ts 印一遍被动提示。
	// 升级提示由 index.ts 印在启动那屏里（`pop > log` 这种不是 TTY 的也照样印）。
	// 后台子进程（`POP_AGENT_FOREGROUND=0`，见 startDetached）跳过：那一路的提示由父进程在
	// 终端上印，子进程再印一份就只会在 daemon.log 里重复一遍（还白查一次 registry）。
	// 这里不光是「设」，而是「定了算」：这个变量是**继承**来的（从 pop-agent 起的终端里再敲
	// pop-agent，父进程环境里就带着一个 =1），不删就会在已经问过之后又补印一行。
	if (offer.asked || process.env.POP_AGENT_FOREGROUND === "0") delete process.env.POP_AGENT_UPDATE_NOTICE;
	else process.env.POP_AGENT_UPDATE_NOTICE = "1";
	// 启动提示里的命令名（pop / pop-agent / pop-agent）由实际敲的那个决定
	process.env.POP_AGENT_CLI_NAME = invokedName();
	await import("./index.js");
	// 前台的「有新版本」提示由 index.ts 印在启动那屏（banner）下面：
	// 这里再印一次就会跑到 banner 上面去、还容易被启动日志淹没。
}

export { stopServer, USAGE };
