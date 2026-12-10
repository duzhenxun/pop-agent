/**
 * 各引擎「认哪个命令、缺了怎么说」—— ADR-0052。
 *
 * 一条硬规矩：**用户机器上已有的东西只读不改**。
 *
 * 缺的那份怎么来，经过三次收敛（2026-11-23）：
 *   1. 先是想「缺了自动装进私有目录」→ 否掉：那是偷偷往用户机器上塞东西；
 *   2. 再改成「只给文字引导，让用户自己去装」→ 不够：用户不想开终端；
 *   3. 最终（当前实现）：**界面上给一个按钮，用户点了我们才装** —— 装到他自己的
 *      npm prefix（与 `scripts/install.sh` 同一个：`~/.pop-agent`，不碰系统全局、不用 sudo）。
 *
 * 所以本文件里 `packages` / `guide` 都有了：`packages` 是「用户点了安装时跑什么」，
 * `guide` 是「不想点按钮、想自己装时跑什么」。两者都不是自动行为。
 *
 * 用户 2026-11-23：
 * > 如果用户电脑里有 codex claude 这些……不能动用户的。咱们只是一个壳，可以用他们的，但不能改人家的软件。
 * > 缺了也不能装到私有目录中。
 *
 * 所以这个工作台对第三方引擎只做两件事：
 *   1. **检测**：按 PATH（以及各自的 `POP_AGENT_*_BIN`）看有没有，有就用他的那一份；
 *   2. **说实话**：没有就明确说「没找到 + 我们不装 + 你自己装好后就能用」。
 *
 * 不做的三件事（写清楚，免得以后有人「顺手加一下」）：
 *   - 不跑 `npm i -g`（会改用户全局环境）；
 *   - 不往 `<dataDir>/engines` 之类的地方装（那也是往用户机器上塞东西）；
 *   - 不改引擎自己的配置 / 升级它的版本 —— 我们只是调用它。
 *
 * 唯一「自带」的引擎是 pi：它是本项目的依赖，随工作台一起发（不是第三方安装）。
 * 这个文件只有纯数据与文案，能被纯映射模块直接引。
 */
import { GENERIC_ACP_AGENTS, GENERIC_ACP_KEYS, type GenericAcpAgentKey } from "./acp-catalog.js";

/** 第三方引擎（可切换、可能要装） */
export type EngineKey = "codex" | "agy" | "dsh" | "opencode" | "claude" | GenericAcpAgentKey;
/** 全部引擎：pi 是默认那个，也在同一个「缺了就装」的机制里（ADR-0052 §4） */
export type AnyEngineKey = "pi" | EngineKey;

export type EngineInstallCommand = {
	/** 命令用途说明（如「npm 全局安装」「1. 安装本体」） */
	label: string;
	/** 英文用途说明 */
	labelEn?: string;
	/** 可直接复制到终端执行的命令 */
	command: string;
};

export type EngineSpec = {
	label: string;
	/** 认哪些命令（第一个是首选；claude 的 ACP 适配器改过名，两个都得认） */
	bins: string[];
	/** 指向可执行文件的逃生阀环境变量（文案里要告诉人） */
	binEnv: string;
	/**
	 * 用户点「安装」时装哪个 npm 包（按顺序试，第一个成功就停）。
	 * **只有用户点了按钮才会跑**，装进 `<dataDir>` 这个 npm prefix（见 engine-install.ts）。
	 */
	packages: string[];
	/**
	 * 可直接复制到终端执行的安装命令清单（前端未安装弹窗逐条展示 + 复制按钮）。
	 * 没有单行 CLI 安装命令的引擎（如 Antigravity 桌面端）留空，改用 `guide` + `docsUrl`。
	 */
	commands: EngineInstallCommand[];
	/** 卸载命令（供设置页已安装项一键在终端卸载） */
	uninstallCommand?: string;
	/**
	 * 安装引导：**给用户看的**，不是我们要执行的动作（ADR-0052）。
	 * 每条都是用户自己去终端里跑的命令 / 自己的安装渠道。
	 */
	guide: string[];
	/** 官方文档或下载页链接 */
	docsUrl?: string;
	/** 光装它还不足以跑起来的部分（如需要登录账号或安装本体） */
	afterInstall?: string;
	/** `afterInstall` 的英文版 */
	afterInstallEn?: string;
	/**
	 * true = 这个引擎是**以模块**被工作台使用的（pi 走 SDK，进程内跑），不是靠 PATH 找命令。
	 * 判「装没装」时不能查 PATH，要查模块能不能解析出来。
	 */
	inProcess?: boolean;
};

export const ENGINE_SPECS: Record<AnyEngineKey, EngineSpec> = {
	pi: {
		label: "Pi Agent",
		bins: ["pi"],
		binEnv: "POP_AGENT_PI_BIN",
		packages: ["@earendil-works/pi-coding-agent"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install globally via npm",
				command: "npm install -g @earendil-works/pi-coding-agent",
			},
		],
		uninstallCommand: "npm uninstall -g @earendil-works/pi-coding-agent",
		guide: ["npm install -g @earendil-works/pi-coding-agent"],
		afterInstall: "安装完成后即可直接切换使用，或在「模型」面板配置 API Key / 订阅登录",
		afterInstallEn: "Once installed, switch to Pi Agent directly and configure API keys or subscriptions in Models.",
		inProcess: true,
	},
	codex: {
		label: "Codex",
		bins: ["codex"],
		binEnv: "POP_AGENT_CODEX_BIN",
		packages: ["@openai/codex"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install via npm",
				command: "npm install -g @openai/codex",
			},
			{
				label: "Homebrew（macOS）",
				labelEn: "Homebrew (macOS)",
				command: "brew install --cask codex",
			},
		],
		uninstallCommand: "npm uninstall -g @openai/codex",
		guide: ["npm install -g @openai/codex（macOS 也可用 brew install --cask codex）"],
		docsUrl: "https://github.com/openai/codex",
		afterInstall: "装好后在终端运行 codex 登录账号，或在环境变量里配置 OPENAI_API_KEY",
		afterInstallEn: "After installing, run `codex` in your terminal to sign in, or set OPENAI_API_KEY.",
	},
	agy: {
		label: "Antigravity",
		bins: ["agy"],
		binEnv: "POP_AGENT_AGY_BIN",
		packages: [],
		commands: [],
		guide: [
			"前往官网下载并安装 Google Antigravity 桌面端或 agy CLI（https://antigravity.google/docs/getting-started）",
			"安装完成后确认终端能运行 agy --version，或设置 POP_AGENT_AGY_BIN 指向 agy 可执行文件",
		],
		docsUrl: "https://antigravity.google/docs/getting-started",
		afterInstall: "安装后请先登录 Google Antigravity 账号，再切回此引擎",
		afterInstallEn: "Sign in to Google Antigravity before switching to this engine.",
	},
	dsh: {
		label: "DeepSeek",
		bins: ["dsh"],
		binEnv: "POP_AGENT_DSH_BIN",
		packages: ["@deepseek-ai/dsh"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install globally via npm",
				command: "npm install -g @deepseek-ai/dsh",
			},
		],
		uninstallCommand: "npm uninstall -g @deepseek-ai/dsh",
		guide: ["npm install -g @deepseek-ai/dsh（需要 Node ≥ 22）"],
		docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
		afterInstall: "装好后在终端运行 dsh web 登录 DeepSeek 账号，或在环境里配置 DEEPSEEK_API_KEY",
		afterInstallEn: "After installing, run `dsh web` to sign in with your DeepSeek account, or set DEEPSEEK_API_KEY.",
	},
	opencode: {
		label: "opencode",
		bins: ["opencode"],
		binEnv: "POP_AGENT_OPENCODE_BIN",
		packages: ["opencode-ai"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install via npm",
				command: "npm install -g opencode-ai",
			},
			{
				label: "官方安装脚本（macOS / Linux）",
				labelEn: "Official installer (macOS / Linux)",
				command: "curl -fsSL https://opencode.ai/install | bash",
			},
		],
		uninstallCommand: "npm uninstall -g opencode-ai",
		guide: ["npm install -g opencode-ai（或 curl -fsSL https://opencode.ai/install | bash）"],
		docsUrl: "https://opencode.ai/docs",
		afterInstall: "装好后在终端运行 opencode 完成模型与供应商凭据配置",
		afterInstallEn: "After installing, run `opencode` in your terminal to configure your provider credentials.",
	},
	claude: {
		label: "Claude Code",
		bins: ["claude-code-acp", "claude-agent-acp"],
		binEnv: "POP_AGENT_CLAUDE_BIN",
		packages: ["@agentclientprotocol/claude-agent-acp", "@zed-industries/claude-code-acp"],
		commands: [
			{
				label: "npm 全局安装（本体 + ACP 适配器）",
				labelEn: "Install Claude Code + ACP adapter via npm",
				command: "npm install -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp",
			},
		],
		uninstallCommand: "npm uninstall -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp",
		// 适配器改过名：新名在前、旧名在后，两个都写给人看
		guide: ["npm install -g @anthropic-ai/claude-code && npm install -g @agentclientprotocol/claude-agent-acp（旧名 @zed-industries/claude-code-acp）"],
		docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
		afterInstall: "Claude Code 本体（`claude`）也要装好并登录一次，适配器只是它的 ACP 外壳",
		afterInstallEn: "Install and sign in to Claude Code (`claude`) as well — the adapter is only its ACP wrapper.",
	},
	...(Object.fromEntries(
		GENERIC_ACP_AGENTS.map((agent) => [
			agent.key,
			{
				label: agent.label,
				bins: agent.bins,
				binEnv: agent.binEnv,
				packages: agent.packages,
				commands: agent.commands,
				...(agent.uninstallCommand ? { uninstallCommand: agent.uninstallCommand } : {}),
				guide: agent.guide,
				docsUrl: agent.docsUrl,
				afterInstall: agent.afterInstall,
				afterInstallEn: agent.afterInstallEn,
			} satisfies EngineSpec,
		]),
	) as Record<GenericAcpAgentKey, EngineSpec>),
};

export const ENGINE_KEYS: EngineKey[] = ["codex", "agy", "dsh", "opencode", "claude", ...GENERIC_ACP_KEYS];

export function isEngineKey(value: string): value is EngineKey {
	return (ENGINE_KEYS as string[]).includes(value);
}

/**
 * 「缺了这个引擎」该怎么说。
 *
 * 为什么要统一一份：这句话以前散在 `claude-map.ts` / `opencode-map.ts` 里，各自写死
 * 「先 `npm i -g xxx`」—— 那是在**指挥用户改自己的环境**，而且装了 App 的机器上
 * 未必有全局 npm，照着敲只会更困惑。现在统一成三段：没找到 → 我们不装也不改你的环境 →
 * 你自己装的话怎么做（具体命令 + 逃生阀）。
 */
export function missingEngineMessage(engine: EngineKey): string {
	const spec = ENGINE_SPECS[engine];
	const bins = spec.bins.join(" / ");
	const parts = [`没有找到 ${bins}：这台机器上没有 ${spec.label}`];
	if (spec.commands.length > 0) {
		parts.push(`可在「设置 → Agent」点击「一键安装」打开终端执行全局安装`);
	}
	const manual =
		spec.commands.length > 0
			? spec.commands.map((item) => item.command).join(" 或 ")
			: spec.guide.join("；");
	parts.push(`也可以你自己装：${manual}（装好后 PATH 里能找到 ${spec.bins[0]} 就行），或设 ${spec.binEnv} 指向它`);
	if (spec.afterInstall) parts.push(spec.afterInstall);
	return parts.join("。");
}
