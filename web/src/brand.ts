/**
 * 产品在界面上的自称（顶栏、欢迎页、通知、标签页标题都用它）。
 * 集中一处：名字改一次就够，避免四处各写一份又漂移。
 *
 * 这是**产品名**，不是用户在设置里起的名字：顶栏与标签页的显示名可以被
 * `brand-name.ts`（设置 → 外观）覆盖 / 隐藏，服务端登录框与推送标题仍用这里的真名。
 */
export const BRAND_NAME = "PopAgent";

/**
 * 兜底表：仅在快照尚未带上引擎 `label` 时按引擎 key 补齐显示名。
 * 正常运行时由 `App.tsx` 直接传当前引擎的 `label`（与引擎选择器弹窗完全一致，
 * 不再单独维护简写或拼 `Agent` 后缀）。
 */
const ENGINE_BRAND_NAMES: Record<string, string> = {
	pi: "Pi",
	codex: "Codex",
	opencode: "Opencode",
	dsh: "DeepSeek",
	claude: "Claude Code",
	agy: "Antigravity",
	qwen: "Qwen Code",
	kimi: "Kimi CLI",
	copilot: "GitHub Copilot",
	grok: "Grok Build",
	goose: "Goose",
	cline: "Cline",
	freehand: "FreeHand",
};

/** 顶栏默认产品 logo（没切到引擎模式且未自定义时使用） */
export const DEFAULT_BRAND_LOGO = "/favicon.svg?v=9";

/**
 * 各引擎统一尺寸（64×64 圆角方块）的矢量 Logo（放 `web/public/icons/engines/`）。
 * 复用在 `@` 交叉验证面板、子代理卡片、底部状态栏、顶栏「引擎名」模式及浏览器标签页图标。
 * 图案有改动时递增 `?v=`，防止浏览器命中旧缓存。
 */
const ENGINE_BRAND_LOGOS: Record<string, string> = {
	pi: "/icons/engines/pi.svg?v=2",
	codex: "/icons/engines/codex.svg?v=2",
	claude: "/icons/engines/claude.svg?v=2",
	agy: "/icons/engines/agy.svg?v=2",
	dsh: "/icons/engines/dsh.svg?v=2",
	opencode: "/icons/engines/opencode.svg?v=2",
	qwen: "/icons/engines/qwen.svg?v=2",
	kimi: "/icons/engines/kimi.svg?v=3",
	copilot: "/icons/engines/copilot.svg?v=3",
	grok: "/icons/engines/grok.svg?v=1",
	goose: "/icons/engines/goose.svg?v=3",
	cline: "/icons/engines/cline.svg?v=3",
	freehand: "/icons/engines/freehand.svg?v=1",
};

/** 引擎 → 统一图标路径（未收录的新引擎返回 null，由调用方回落首字母徽标或默认产品 logo） */
export function engineLogoSrc(engine: string | null | undefined): string | null {
	if (!engine) return null;
	return ENGINE_BRAND_LOGOS[engine.trim().toLowerCase()] ?? null;
}

/**
 * 引擎 → 顶栏显示名：优先直接用引擎清单里的 `label`（Pi / Codex / Antigravity / DeepSeek / Opencode / Claude Code），
 * 与引擎选择器完全同一份；没拿到 `label` 时再按内置表或回落产品名。
 */
export function engineBrandName(engine: string | null | undefined, label?: string | null): string {
	const trimmed = label?.trim();
	if (trimmed) return trimmed;
	if (!engine) return BRAND_NAME;
	return ENGINE_BRAND_NAMES[engine.trim().toLowerCase()] ?? BRAND_NAME;
}

/**
 * 仓库地址（新会话抬头的版本号指向它：更新日志 / 提 issue 都在那儿）。
 *
 * 为什么不直接从 `server/util/upstream-version.ts` import：web 只允许通过
 * `web/src/types.ts` 这个 shim 碰 server 的**协议类型**（ADR-0002 纪律①）。
 * 一个 URL 常量不值得开这个口子 —— 改仓库时这两处一起改。
 */
export const REPO_URL = "https://github.com/duzhenxun/pop-agent";

/**
 * 升级命令：抬头「↑ 有新版」点一下，就在终端里**自动敲这一行并回车**（不用人复制粘贴）。
 *
 * 跟 `pop upgrade`（server/cli-info.ts）装的是同一个东西 —— 那边是 `npm install -g <name>@latest`，
 * 这边写成全名是为了让用户在终端里看得懂自己在跑什么。改包名时两处一起改。
 */
export const UPGRADE_COMMAND = "npm -g install pop-agent@latest";

/**
 * 跑在桌面壳（Tauri WebView）里。
 *
 * 用途：桌面壳内置 WebView（WKWebView / WebView2）不具备 Chrome 官方版内置的
 * Google Web Speech 私有服务，所以桌面壳里直接不给浏览器识别选项，默认走本地识别。
 */
export const IS_DESKTOP_SHELL = typeof navigator !== "undefined" && /PopAgentDesktop\//i.test(navigator.userAgent);
