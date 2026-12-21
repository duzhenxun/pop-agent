/**
 * 协议里「设置」这一组类型（从 protocol.ts 拆出：那边贴着 400 行上限）。
 * 仍然是**单源**：`server/protocol.ts` 只做重导出，web 侧照旧走 `web/src/types.ts` shim。
 */
/** 会话级偏好：置顶 / 归档 / 手动顺序（**不含重命名**：名字写在 pi 的会话文件里） */
export type SessionPrefs = {
	pinned: string[];
	archived: string[];
	/**
	 * 会话的显式顺序（会话 id 数组，与 `ProjectPrefs.order` 同语义）：
	 * 拖动互换位置后落盘。不在这个数组里的会话按创建时间倒序排在「有顺序的」之后。
	 */
	order: string[];
	/**
	 * 开启了「指挥模式（纯粹总指挥）」的会话 id 列表：
	 * 开启后主 Agent 收起读写与终端工具，只负责拆解需求、调度子代理与验收汇总。
	 */
	commander?: string[];
};

export type BotWorkspaceMode = "follow_active" | "fixed" | "worktree" | "none";

export type BotAvatar =
	| { kind: "botface"; shape: string; color?: string }
	| { kind: "emoji"; value: string };

/** V2 群聊预留：群内无人 @ 时的发言调度模式 */
export type BotGroupDispatchMode = "mention" | "router" | "all" | "relay";

/** 群聊交棒执行方式：auto = 满足跳数上限时自动接力；step = 每次交棒停在底部等用户点「继续」 */
export type BotGroupRelayMode = "auto" | "step";

/** V2 群聊预留：一个多 Bot 协作群的配置 */
export type BotGroupSpec = {
	id: string;
	name: string;
	description?: string;
	memberBotIds: string[];
	dispatchMode: BotGroupDispatchMode;
	relayMode?: BotGroupRelayMode;
	maxHops?: number;
	workspaceMode?: BotWorkspaceMode;
	workspace?: string;
};

/** 左侧 Bots 偏好与会话归属（跨引擎持久化，切主 Agent 不清空） */
export type BotPrefs = {
	/** 左侧 Bots 手动排序（botId[]；V2 兼容 `group:<id>`） */
	order: string[];
	/** 置顶的 Bot（botId[]） */
	pinned: string[];
	/** 每个 Bot 当前的常驻主会话：botId -> conversationId */
	primarySessionByBot: Record<string, string>;
	/** 会话归属映射：conversationId -> botId */
	sessionBotMap: Record<string, string>;
	/** 单 Bot 会话创建时绑定的执行引擎：conversationId -> engineName（缺省 pi） */
	sessionEngineMap?: Record<string, string>;
	/** V2 群聊预留：群配置、常驻群会话与归属映射 */
	groups?: BotGroupSpec[];
	primarySessionByGroup?: Record<string, string>;
	sessionGroupMap?: Record<string, string>;
};

/** 项目偏好（ADR-0028）：显式顺序 + 置顶 + 显示名别名（身份仍是 cwd） */
export type ProjectPrefs = {
	order: string[];
	pinned: string[];
	aliases: Record<string, string>;
	/**
	 * 被用户「隐藏」的项目 cwd（右键菜单 → 隐藏项目）。
	 *
	 * 只是**侧栏不画它**，会话、别名、置顶、顺序全都原样留着 ——
	 * 取消隐藏（「已隐藏 · N」入口 / 刚隐藏时那条提示的「撤销」）就回来了。
	 */
	hidden: string[];
	/**
	 * 按项目目录（canonical cwd）禁用的子代理岗位 id 列表（如纯后端项目关掉 `["ui"]`）：
	 * 被禁用的岗位在该项目下不进入主指挥的派单名单，也不消耗任何上下文。
	 */
	disabledSubagents?: Record<string, string[]>;
};

/** 提示词模板（P5）：一个模板 = 名字 + 一句说明 + 图标 + 正文 */
export type PromptTemplate = {
	id: string;
	name: string;
	description: string;
	icon: string;
	text: string;
	/** 软删除（P5）：内置模板「移出模板库」只隐藏，恢复默认模板即可复原 */
	hidden?: boolean;
	/**
	 * 内置项的**第二份：英文**（2026-11-23 用户：「这个如果是英文得自动显示英文的」）。
	 *
	 * 为什么存在数据里而不是界面里翻：模板正文是要被插进输入框的**内容**，
	 * 不是界面文案 —— 英文界面下应当插入英文提示词，而不只是把标题翻掉。
	 * 由服务端在归一化时补上（见 `session/settings.ts` 的 `normalizeTemplates`）：
	 * **只有原文还等于内置原文时才补**，用户改过的模板不会被塞一份过时的译文。
	 * 缺省 = 没有英文副本，界面就用存下来的原文。
	 */
	nameEn?: string;
	descriptionEn?: string;
	textEn?: string;
	/**
	 * 要不要出现在**新会话空白页**（默认 true；只有明确关掉才存 `false`）。
	 *
	 * 2026-12-05 用户：「上面的模板，加一个在新会话中默认显示哪些」—— 模板库会越攒越多，
	 * 十几张卡铺满新会话页就没地方看别的了。取消勾选 = 只在「提示词」弹窗里还在，
	 * 新会话页不画它：不是删除，随时能勾回来。
	 */
	showInNewChat?: boolean;
};

/**
 * 快捷指令（输入框上方 / 提示词弹窗里那排胶囊）：同样是**存两份**。
 *
 * `text` 是中文原文（也是身份的判定依据），`textEn` 是英文副本。
 * 老版本存的是纯字符串数组 —— `normalizeQuickPhrases` 会认，并给「还是内置原文」的那几条
 * 自动补上英文（与内置模板同一条规则）。用户自己写的短语没有英文副本，两种语言下都原样显示。
 */
export type QuickPhrase = {
	text: string;
	textEn?: string;
};

/**
 * 外观尺寸（ADR-0050）：聊天正文 / 侧栏项目名 / 侧栏会话名的**像素字号**。
 *
 * 为什么放进客户端设置（而不是像以前一样只存浏览器 localStorage）：
 * 只有服务端有一份，agent 才能在对话里改它 —— 用户说一句「对话文字设大一点」
 * 才有落点（走现有 `set_settings` RPC + 快照回推，不需要新接口）。
 * 浏览器那边仍以 localStorage 为第一来源（离线可用），服务端这份是共享权威副本。
 */
export type AppearanceView = {
	/** 聊天正文字号（2–50，双数） */
	chatPx: number;
	/** 侧栏项目名字号（2–30，双数） */
	projectPx: number;
	/** 侧栏会话名字号（2–30，双数） */
	sessionPx: number;
};

/**
 * 可由 AI / API 下发并实时同步到浏览器的本机偏好覆盖包（覆盖设置页 7 个页签中的前端偏好项）。
 *
 * 设计原则与 `appearance`（ADR-0050）一致：
 *   - 顶层 `clientPrefs === null` 表示从未由 AI / API 显式改过，浏览器完全按本地 localStorage 运行；
 *   - 每次通过 AI 工具或 `/api/settings` 写入时递增 `rev`；浏览器记录已应用的 `rev`，
 *     仅在新 `rev` 到达时把本次显式出现的字段立即应用到 DOM / localStorage，不会反过来覆盖用户刚手动点过的项。
 */
export type ClientPrefsView = {
	/** 单调递增修订号：浏览器据此判断是否有来自 AI / API 的新修改需要应用 */
	rev: number;
	/** 本次修订实际改动的字段名列表（浏览器连续接收更新时只应用这批字段，不误覆盖用户刚手动调过的其它偏好） */
	touchedKeys?: string[];
	/** 主题色板 id（light / light-warm / light-cool / dark / dark-night / dark-warm / dark-vscode） */
	theme?: string;
	/** 界面语言（zh / en） */
	language?: "zh" | "en";
	/** 聊天内容最大宽度（px，0 = 满宽，否则 360–2400 步长 20） */
	chatWidthPx?: number;
	/** 右侧终端字号（8–24px） */
	terminalFontPx?: number;
	/** 对话图片最大显示宽度（0 = 原尺寸，或 160–1200px） */
	chatImageMaxWidth?: number;
	/** 侧栏每个项目默认展示会话条数（1–50） */
	sessionsPerProject?: number;
	/** 裸回车是否发送（true = 回车发送，false = 回车换行） */
	composerEnterSend?: boolean;
	/** 思考块默认展开 */
	thinkingOpen?: boolean;
	/** 工具卡默认展开 */
	toolOpen?: boolean;
	/** 跑完自动折叠过程 */
	processAutoCollapse?: boolean;
	/** 跑时自动折叠过程 */
	processAutoFoldRunning?: boolean;
	/** 选中文本弹出标注工具栏 */
	selectionToolbar?: boolean;
	/** 顶栏显示「临时会话」按钮 */
	appbarTempChat?: boolean;
	/** 顶栏各入口显隐 */
	appbarItems?: Record<string, boolean>;
	/** 顶栏显示文案 / 图标 */
	appbarParts?: Partial<Record<"label" | "icon", boolean>>;
	/** 输入框工具栏各项显隐 */
	composerItems?: Record<string, boolean>;
	/** 底部状态栏各项显隐 */
	statusbarItems?: Record<string, boolean>;
	/** 底部状态栏从左到右顺序 */
	statusbarOrder?: string[];
	/** 顶栏是否显示名称 */
	brandShown?: boolean;
	/** 顶栏是否显示 logo */
	brandLogoShown?: boolean;
	/** 顶栏名称来源：产品名 / 引擎名 */
	brandMode?: "brand" | "engine";
	/** 自定义顶栏名称（空串 = 恢复默认） */
	brandName?: string;
	/** 分栏布局：对话在左 / 在右 */
	splitChatSide?: "left" | "right";
	/** 快捷键绑定覆盖（null = 解绑该快捷键，"" 同样视为解绑） */
	shortcuts?: Record<string, string | null>;
};

export type WorktreeAutoMode = "smart" | "always" | "off";

export interface WorktreePrefs {
	autoMode: WorktreeAutoMode;
	subagentAutoIsolate: boolean;
	autoGc: boolean;
	deleteMergedBranch: boolean;
}

export type SettingsView = {
	quickPhrases: QuickPhrase[];
	/** @deprecated 仅老客户端兼容 / 一次性回落用，真正的显隐在本机偏好（见 `web/src/ui-prefs.ts`） */
	quickPhrasesEnabled: boolean;
	/** 提示词模板库（P5）：点卡片直接填进输入框；可增删改、可恢复默认 */
	templates: PromptTemplate[];
	/** 项目排序 / 置顶 / 别名（ADR-0028） */
	projectPrefs: ProjectPrefs;
	/** 会话级偏好：置顶 / 重命名 / 归档（本轮新增） */
	sessionPrefs: SessionPrefs;
	/** 左侧 Bots 排序 / 置顶 / 常驻会话与归属映射（独立于顶栏主引擎） */
	botPrefs?: BotPrefs;
	/** 每个项目的默认模型（workspace 绝对路径 → `provider/model`）：新会话按它起步 */
	defaultModels: Record<string, string>;
	/** 允许在前台与手机端显示的 Agent 引擎白名单（空数组 = 全部显示；同时保留排序） */
	enabledEngines: string[];
	/**
	 * 引擎显示顺序（可选，引擎名数组）：
	 * 在「设置 → 引擎 → 可用引擎」拖拽排序后持久化，覆盖前台切换器、多引擎 PK、@ 委派、
	 * 角色表单、定时任务、跨引擎分叉与手机端等全部引擎列表。缺省/空时回退 enabledEngines / 注册表顺序。
	 */
	engineOrder?: string[];
	/** 「想想」一次生成几条下一步建议（1–8） */
	thinkCount: number;
	/** 「想想」最多等多久（秒，5–180）：超时就中断那个隐藏回合 */
	thinkTimeoutSec: number;
	/**
	 * 外观字号（ADR-0050）：对话里说一句就能改，改完由快照回推给浏览器。
	 *
	 * `null` = **还没人显式设过**（老用户 / 新装的机器）：这时浏览器继续用本机 localStorage 里
	 * 那份字号，服务端不下发、也不把用户自己调过的值按回去。一旦 agent 或面板设过一次，
	 * 这里就不再是 null，之后以它为准（换设备也一致）。
	 */
	appearance: AppearanceView | null;
	/** AI / API 写入的本机界面偏好覆盖包（主题 / 语言 / 布局 / 快捷键等），`null` 表示从未通过服务端下发 */
	clientPrefs?: ClientPrefsView | null;
	/** 浏览器当前界面语言的轻量同步副本（供服务端提示词与子代理角色命名按语言自适应；不触碰 clientPrefs.rev） */
	uiLanguage?: "zh" | "en";
	/** 全局 Git Worktree 偏好（自动隔离 / 子代理隔离 / 自动回收 / 删除已合并分支） */
	worktreePrefs?: WorktreePrefs;
};
