/**
 * 声明式通用 ACP（Agent Client Protocol）Agent 注册清单。
 *
 * 新增一个支持 ACP 的 Agent，只需在这里加一条声明对象（无需再复制粘贴一套
 * transport / engine / sessions 样板代码）：
 *   - 自动接入 `engine-specs.ts` → `/api/engines` 自动发现、一键安装、缺失提示；
 *   - 自动接入 `builtin.ts` + `wiring.ts` → 懒启动 ACP 客户端、模型/思考档切换、审批、打断、画布 MCP；
 *   - 自动接入 `settings-tool.ts` → 支持自然语言开启/关闭该 Agent。
 *
 * 各条目启动参数与包名均对照官方 ACP Registry（`agentclientprotocol/registry`）核实。
 */
import { homedir } from "node:os";
import { join } from "node:path";

export type GenericAcpInstallCommand = {
	label: string;
	labelEn?: string;
	command: string;
};

export type GenericAcpAgentKey = "qwen" | "kimi" | "copilot" | "grok" | "goose" | "cline" | "freehand";

export type GenericAcpAgentSpec = {
	/** 引擎唯一 key（全链路统一标识） */
	key: GenericAcpAgentKey;
	/** 界面显示名 */
	label: string;
	/** 短徽标 */
	badge: string;
	/** 引擎切换器中的中文说明 */
	description: string;
	/** 引擎切换器中的英文说明 */
	descriptionEn: string;
	/** 自动发现的可执行文件名（按优先级排，先命中哪个用哪个） */
	bins: string[];
	/** 手动指定可执行文件的环境变量名（如 `POP_AGENT_GEMINI_BIN`） */
	binEnv: string;
	/** 启动 ACP 模式的固定参数（如 `["--acp"]` 或 `["acp"]`） */
	acpArgs: string[];
	/** 额外环境变量（可选，如禁用子进程自更新干扰 stdio） */
	extraEnv?: Record<string, string>;
	/** 版本号探测方式：默认运行 `<bin> --version` */
	versionProbe?: "cli" | "package";
	/** 支持界面一键 `npm install -g --prefix ~/.pop-agent` 的包名（空数组表示不走 npm 一键装） */
	packages: string[];
	/** 给用户看的推荐安装命令 */
	commands: GenericAcpInstallCommand[];
	/** 卸载命令（供设置页已安装项一键在终端卸载） */
	uninstallCommand?: string;
	/** 手动安装指引 */
	guide: string[];
	/** 官方文档链接 */
	docsUrl: string;
	/** 安装完成后的登录/配置提示 */
	afterInstall: string;
	afterInstallEn: string;
	/** 给「查看系统提示词」收集的全局指令文件（相对用户家目录） */
	globalInstructionPaths?: string[];
	/** 工作区指令文件名（默认 `AGENTS.md` / `CLAUDE.md`） */
	workspaceInstructionFiles?: string[];
	/** 自然语言别名（供 settings-tool 识别） */
	aliases: string[];
};

export const GENERIC_ACP_AGENTS: readonly GenericAcpAgentSpec[] = [
	{
		key: "qwen",
		label: "Qwen Code",
		badge: "Qwen",
		description: "阿里通义代码代理：提供友好免费额度与出色中文代码理解，支持通义账号登录与 OpenAI 兼容模型，上手门槛低",
		descriptionEn:
			"Alibaba Qwen Code: generous free quota and strong Chinese code comprehension, supporting Qwen OAuth and OpenAI-compatible models",
		bins: ["qwen"],
		binEnv: "POP_AGENT_QWEN_BIN",
		acpArgs: ["--acp"],
		packages: ["@qwen-code/qwen-code"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install globally via npm",
				command: "npm install -g @qwen-code/qwen-code",
			},
		],
		uninstallCommand: "npm uninstall -g @qwen-code/qwen-code",
		guide: ["npm install -g @qwen-code/qwen-code"],
		docsUrl: "https://github.com/QwenLM/qwen-code",
		afterInstall: "装好后在终端运行 qwen 完成通义账号授权或配置模型 API Key",
		afterInstallEn: "After installing, run `qwen` in your terminal to sign in or configure your API key.",
		globalInstructionPaths: [".qwen/QWEN.md"],
		workspaceInstructionFiles: ["QWEN.md", "AGENTS.md"],
		aliases: ["qwen", "qwen-code", "qwen code", "通义"],
	},
	{
		key: "kimi",
		label: "Kimi CLI",
		badge: "Kimi",
		description: "月之暗面长文本专家：擅长超长文档/大仓库全局分析与流畅中文表达，配合 Kimi Coding 订阅使用体验顺滑",
		descriptionEn:
			"Moonshot's long-context specialist: excels at whole-repo analysis and long documents, running smoothly with Kimi Coding subscriptions",
		bins: ["kimi-code", "kimi"],
		binEnv: "POP_AGENT_KIMI_BIN",
		acpArgs: ["acp"],
		packages: ["@moonshot-ai/kimi-code"],
		commands: [
			{
				label: "npm 全局安装（Kimi Code）",
				labelEn: "Install Kimi Code globally via npm",
				command: "npm install -g @moonshot-ai/kimi-code",
			},
		],
		uninstallCommand: "npm uninstall -g @moonshot-ai/kimi-code",
		guide: ["npm install -g @moonshot-ai/kimi-code（或 uv tool install kimi-cli）"],
		docsUrl: "https://github.com/MoonshotAI/kimi-cli",
		afterInstall: "装好后在终端运行 kimi-code 或 kimi 完成登录与模型配置",
		afterInstallEn: "After installing, run `kimi-code` or `kimi` in your terminal to sign in.",
		globalInstructionPaths: [".kimi/AGENTS.md"],
		workspaceInstructionFiles: ["AGENTS.md", "CLAUDE.md"],
		aliases: ["kimi", "kimi-cli", "kimi cli", "kimi-code", "kimi code"],
	},
	{
		key: "copilot",
		label: "GitHub Copilot",
		badge: "Copilot",
		description: "GitHub 生态直连：直接复用现有 Copilot 订阅额度，内置多厂商旗舰模型切换，深度贴合 GitHub 研发与 PR 工作流",
		descriptionEn:
			"Native GitHub integration: reuses your existing Copilot subscription with multi-vendor flagship models tailored to GitHub workflows",
		bins: ["copilot"],
		binEnv: "POP_AGENT_COPILOT_BIN",
		acpArgs: ["--acp"],
		packages: ["@github/copilot"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install globally via npm",
				command: "npm install -g @github/copilot",
			},
		],
		uninstallCommand: "npm uninstall -g @github/copilot",
		guide: ["npm install -g @github/copilot"],
		docsUrl: "https://github.com/features/copilot/cli",
		afterInstall: "装好后在终端运行 copilot 登录 GitHub 账号并确认已开通 Copilot",
		afterInstallEn: "After installing, run `copilot` in your terminal to sign in with GitHub.",
		globalInstructionPaths: [".copilot/copilot-instructions.md"],
		workspaceInstructionFiles: [".github/copilot-instructions.md", "AGENTS.md"],
		aliases: ["copilot", "github copilot", "github-copilot", "copilot-cli"],
	},
	{
		key: "grok",
		label: "Grok Build",
		badge: "Grok",
		description: "xAI（原 Cursor）代码代理：融合原 Cursor 招牌代码编辑流与 Grok 强推理能力，内置标准 ACP 协议，多文件重构与终端协作流畅",
		descriptionEn:
			"xAI's coding agent (formerly Cursor): combines Cursor's signature editing flow with Grok reasoning and native ACP support",
		bins: ["grok"],
		binEnv: "POP_AGENT_GROK_BIN",
		acpArgs: ["agent", "stdio"],
		packages: ["@xai-official/grok"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "npm global install",
				command: "npm install -g @xai-official/grok",
			},
			{
				label: "官方安装脚本（macOS / Linux）",
				labelEn: "Official installer (macOS / Linux)",
				command: "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
			},
		],
		uninstallCommand: "npm uninstall -g @xai-official/grok",
		guide: [
			"npm install -g @xai-official/grok（推荐）",
			"curl -fsSL https://x.ai/cli/unified/install.sh | bash（官方安装脚本）",
		],
		docsUrl: "https://x.ai/cli",
		afterInstall: "装好后在终端运行 grok login 登录 Grok Build / xAI 账号（或配置 XAI_API_KEY）",
		afterInstallEn: "After installing, run `grok login` in your terminal to sign in (or set XAI_API_KEY).",
		globalInstructionPaths: [".grok/rules", ".cursor/rules"],
		workspaceInstructionFiles: ["AGENTS.md", ".cursorrules"],
		aliases: ["grok", "grok-build", "grok build", "cursor", "cursor-agent", "cursor agent"],
	},
	{
		key: "goose",
		label: "Goose",
		badge: "Goose",
		description: "Block 开源可扩展代理：以 MCP 插件化与本地自动化配方见长，不绑定单一模型厂商，适合串联脚本与本地工程流程",
		descriptionEn:
			"Block's extensible open-source agent: excels at MCP toolchains, local automation recipes, and vendor-neutral multi-provider setups",
		bins: ["goose"],
		binEnv: "POP_AGENT_GOOSE_BIN",
		acpArgs: ["acp"],
		packages: [],
		commands: [
			{
				label: "Homebrew（macOS）",
				labelEn: "Homebrew (macOS)",
				command: "brew install block-goose-cli",
			},
			{
				label: "官方安装脚本（macOS / Linux）",
				labelEn: "Official installer (macOS / Linux)",
				command: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash",
			},
		],
		uninstallCommand: "brew uninstall block-goose-cli",
		guide: ["brew install block-goose-cli（或参见官方文档安装 goose CLI）"],
		docsUrl: "https://block.github.io/goose",
		afterInstall: "装好后在终端运行 goose configure 配置模型服务商与密钥",
		afterInstallEn: "After installing, run `goose configure` in your terminal to pick a provider and API key.",
		globalInstructionPaths: [".config/goose/.goosehints"],
		workspaceInstructionFiles: [".goosehints", "AGENTS.md"],
		aliases: ["goose", "block goose", "goose-cli"],
	},
	{
		key: "cline",
		label: "Cline",
		badge: "Cline",
		description: "开源自主规划代理：强在分步拆解、Plan/Act 透明执行与任意模型接入，每步变更清晰可控，深受开源社区信赖",
		descriptionEn:
			"Open-source autonomous planner: excels at transparent step-by-step Plan/Act execution and bring-your-own-model flexibility",
		bins: ["cline"],
		binEnv: "POP_AGENT_CLINE_BIN",
		acpArgs: ["--acp"],
		packages: ["cline"],
		commands: [
			{
				label: "npm 全局安装",
				labelEn: "Install globally via npm",
				command: "npm install -g cline",
			},
		],
		uninstallCommand: "npm uninstall -g cline",
		guide: ["npm install -g cline"],
		docsUrl: "https://docs.cline.bot/cline-cli/overview",
		afterInstall: "装好后在终端运行 cline auth 完成登录或配置模型 API Key",
		afterInstallEn: "After installing, run `cline auth` in your terminal to sign in or configure your API key.",
		globalInstructionPaths: [".cline/rules"],
		workspaceInstructionFiles: [".clinerules", "AGENTS.md"],
		aliases: ["cline", "cline-cli", "cline cli"],
	},
	{
		key: "freehand",
		label: "FreeHand",
		badge: "FreeHand",
		description: "微软研究院极简前沿代理：只给模型约 200 词运行说明与一个 bash 工具，由模型自主管理上下文与执行节奏，支持原生 ACP 与多模型服务商",
		descriptionEn:
			"Microsoft Research's minimalist frontier harness: gives the model ~200 words of context and a single bash tool with self-managed memory, native ACP, and multi-provider support",
		bins: ["freehand"],
		binEnv: "POP_AGENT_FREEHAND_BIN",
		acpArgs: ["acp"],
		packages: [],
		commands: [
			{
				label: "官方安装脚本（macOS / Linux，自动配置 uv 与 Python）",
				labelEn: "Official installer (macOS / Linux, installs uv & Python)",
				command: "curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh",
			},
			{
				label: "uv tool 安装（PyPI，推荐已装 uv）",
				labelEn: "Install via uv tool (PyPI)",
				command: "uv tool install freehand-ai",
			},
			{
				label: "pip 安装（PyPI，需 Python 3.10+）",
				labelEn: "Install via pip (PyPI, Python 3.10+)",
				command: "pip install freehand-ai",
			},
		],
		uninstallCommand:
			'PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; if command -v uv >/dev/null 2>&1 && uv tool list 2>/dev/null | grep -q \'^freehand-ai \'; then uv tool uninstall freehand-ai; elif command -v pipx >/dev/null 2>&1 && pipx list --short 2>/dev/null | grep -q \'^freehand-ai \'; then pipx uninstall freehand-ai; elif command -v pip3 >/dev/null 2>&1 && pip3 show freehand-ai >/dev/null 2>&1; then pip3 uninstall -y freehand-ai; else pip uninstall -y freehand-ai; fi',
		guide: [
			"curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh（macOS / Linux 官方脚本）",
			"uv tool install freehand-ai 或 pip install freehand-ai（PyPI，需 Python 3.10+）",
		],
		docsUrl: "https://github.com/microsoft/FreeHand/blob/main/README.zh-CN.md",
		afterInstall: "FreeHand 无独立账号：装好后可在「模型」面板直接添加或一键导入 API 服务商，也可在终端运行 freehand login 登录 ChatGPT 订阅（或 freehand login copilot / anthropic / deepseek）",
		afterInstallEn:
			"FreeHand has no separate account: add or import any API provider in the Models panel, or run `freehand login` for ChatGPT (or `freehand login copilot` / `anthropic` / `deepseek`).",
		globalInstructionPaths: [".freehand/AGENTS.md"],
		workspaceInstructionFiles: ["AGENTS.md"],
		aliases: ["freehand", "freehand-ai", "freehand ai", "microsoft freehand", "ms freehand"],
	},
];

export const GENERIC_ACP_KEYS: readonly GenericAcpAgentKey[] = GENERIC_ACP_AGENTS.map((item) => item.key);

export const GENERIC_ACP_BY_KEY: Record<GenericAcpAgentKey, GenericAcpAgentSpec> = Object.fromEntries(
	GENERIC_ACP_AGENTS.map((item) => [item.key, item]),
) as Record<GenericAcpAgentKey, GenericAcpAgentSpec>;

export function isGenericAcpKey(value: string): value is GenericAcpAgentKey {
	return (GENERIC_ACP_KEYS as readonly string[]).includes(value);
}

/** 展开配置里的家目录相对路径（给 `collectContextFiles` 用） */
export function resolveGlobalInstructionFiles(spec: GenericAcpAgentSpec): string[] {
	const home = homedir();
	return (spec.globalInstructionPaths ?? []).map((rel) => join(home, rel));
}
