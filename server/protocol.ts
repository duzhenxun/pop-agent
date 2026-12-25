/** 三类消息：ClientRequest / ServerReply / ServerEvent。 */
export const PROTOCOL_VERSION = 1;

export const SNAPSHOT_MESSAGE_LIMIT = 100;
export const TOOL_EXCERPT_CHARS = 2000; // 工具输出摘录上限

export type TextBlock = { kind: "text"; text: string };
export type ThinkingBlock = { kind: "thinking"; text: string }; // 思考过程：默认折叠

export type ToolBlock = {
	kind: "tool";
	toolCallId: string;
	name: string;
	argsSummary: string;
	/**
	 * 完整参数（原始命令 / 完整 JSON），比 `argsSummary` 长时才有值。
	 *
	 * 为什么要两份：摘要是给**一行预览**用的（截到 200 字），`bash` 的长命令
	 * 正好在那 200 字之后才关键 —— 展开了也看不见全。这一份留给展开后的
	 * 「完整命令 + 复制」（服务端也截，上限 4000 字，不让快照被参数撞大）。
	 */
	argsFull?: string;
	status: "running" | "ok" | "failed" | "interrupted";
	outputExcerpt: string;
	truncated: boolean;
	exitCode?: number;
	startedAt: number;
	endedAt?: number;
};

/**
 * 一条错误提示。
 *
 * `count` = 同一条错误（同 code + 同 message）在这一轮里重复出现了几次。
 * 为什么要它（2026-11-13）：每次重试失败都会追加一个错误块，于是一次连接抖动
 * 就在对话里摞出四条一模一样的红条（用户：「这种出来一条提示就行」）。
 * 现在**同一条只留一个块、次数记在这里**（`×4`），历史里的旧数据由前端合并。
 * 可缺省：老快照 / 老会话没有这个字段，当 1 看。
 */
export type ErrorBlock = { kind: "error"; code: string; message: string; count?: number };

export type MessageBlock = TextBlock | ThinkingBlock | ToolBlock | ErrorBlock;
export type UiMessage = {
	id: string;
	role: "user" | "assistant";
	ts: number;
	/** 这条助手消息**跑完**的时间（界面显示「完成时间」，不再显示开始时间） */
	endedAt?: number;
	/**
	 * 这一轮是**被停掉的**（用户点「停止」/ 看门狗超时中断），不是自己跑完的。
	 *
	 * 为什么要落到消息上：语音播报只看得到快照，而收尾那一拍「跑完了」和「被停掉」
	 * 在 `running` 里长得一模一样（都是 idle）—— 以前手动停止也会念一句「任务已完成」。
	 * 有了这个标记，收尾那一拍才说得准话（「任务已停止」），历史里也留得住。
	 */
	stopped?: boolean;
	/**
	 * 这一轮的 `stopped` 是因为**插队（steer）打断**造成的，而不是用户点了「停止」。
	 * 界面仍可标「已停」，但语音播报据此静默「任务已停止」，只播「有新任务插队」，避免两段语音重叠。
	 */
	stoppedBySteer?: boolean;
	blocks: MessageBlock[];
	steer?: boolean; // 这条用户消息是「插队」插进正在跑的那一轮的（界面打标签，和「排队」区分开）
	model?: string; // 这条回复用的模型（`provider/model`）：历史按当时那个，不跟当前选择变
	thinkingMs?: number; // 「思考」累计耗时（毫秒）：折叠行显示「· 耗时 2s」；内存态，重开历史就没有
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number }; // 尾注的 token 用量 / 花费（美元，拿不到就不给）
	/**
	 * 跨引擎分叉带入的历史消息来源（2026-12-09）：
	 * 这条消息原本产生于另一个 Agent，只保存在宿主侧供目标引擎界面完整回放；
	 * 它不在目标引擎的原生会话树里（前端据此标出来源与分界线，且不显示同引擎原生分叉按钮）。
	 */
	carriedFrom?: { engine: string; label: string };
	/** 这条助手回复由哪个 Bot 发出（V1 单聊记录归属，V2 群聊渲染对应 Bot 头像与昵称） */
	senderBotId?: string;
	/** 跨引擎 Bot / 群聊消息记录实际执行引擎名（如 pi / agy / codex / claude） */
	senderEngine?: string;
};

export type Notice = {
	id: string;
	level: "info" | "warn" | "error";
	text: string;
	ts: number;
	/** 同一 key 的提示「**替换**」而不是堆叠（例：审批模式切换只占一行，跟着状态变） */
	key?: string;
	/**
	 * 这条提示属于哪个会话（有才带）。
	 *
	 * 为什么需要：`state.notices` 是**全局**一份，事件也广播给所有客户端 ——
	 * 于是 A 会话报的错会在 B 会话、在另一个窗口的提示条上一起冒出来。
	 * 带上会话 id 后，界面只显示「当前看的这个会话」的提示（没带 id 的仍全局显示，
	 * 例如连接断开这类跟会话无关的）。
	 */
	conversationId?: string;
};

export type ConversationMeta = {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	workspace: string;
	/** 消息数（扫描列表时给不出，打开过之后才知道 → 可选） */
	messageCount?: number;
	/**
	 * 临时会话：只在内存里，**不落盘、不进历史**，服务端重启 / 关掉就没了。
	 * 界面上要显式标出来（提示条 + 侧栏角标），因为「以为存下来了、其实没存」代价很大。
	 * 「保存为正式对话」之后这个标记才清掉。
	 */
	ephemeral?: boolean;
};

export type RunningState = {
	status: "idle" | "streaming" | "awaiting_approval" | "error";
	/** 正在跑的是**哪个会话**（不是"当前选中的那个"）—— 侧栏据此给对应行加转圈 */
	conversationId: string | null;
	turnStartedAt: number | null;
	/** 当前助手文本（增量另走 message_delta 事件，避免每字全量重推） */
	streamingText: string;
	/**
	 * 正在跑的那一步。`argsFull` 跟 `ToolBlock.argsFull` 同一个用途：`argsSummary` 被截到 200 字，
	 * 而实时行点开的弹层要看到**完整命令**（用户 2026-11-02：「正在跑的命令应可以点开看到全部」）。
	 */
	activeTool: { name: string; argsSummary: string; argsFull?: string; startedAt: number } | null;
	/**
	 * 正在**自动重试**（传输层被打断，引擎自己再试一次）：
	 * 退避期间界面上什么都不会动，必须靠这一行说「还在，在重试」。
	 * 下一次尝试开始吐字 / 调工具时清掉。
	 */
	retrying: { attempt: number; maxAttempts: number } | null;
};

export type PendingApproval = {
	requestId: string;
	toolName: string;
	argsSummary: string;
	/** 为什么要问（人话） */
	riskNote: string;
	/** 「这类」的人类可读描述（命令名 / 目标目录），用于「总是允许这类」 */
	scopeHint: string;
};

export type TerminalMeta = { id: string; cols: number; rows: number; alive: boolean };

export type FilesMeta = { root: string; treeVersion: number };

/** pi 已有会话的列表行（ADR-0021 §1：只读展示） */
export type PiSessionSummary = {
	id: string;
	title: string;
	/** 会话开始时间（header 里的 timestamp） */
	startedAt: number;
	updatedAt: number;
	cwd: string;
	model: string | null;
	/** 会话文件路径（宿主打开它要用；界面不显示）。引擎不落文件时为 undefined */
	sessionPath?: string;
	/**
	 * 引擎自己的会话句柄（codex = threadId）：打开 / 改名 / 删除都靠它；pi 用文件路径。
	 */
	engineSessionId?: string;
};

/** 附件引用（ADR-0020 §P3）：只带 id 不带内容（图片走 HTTP 上传） */
export type AttachmentRef = {
	id: string;
	kind: "image" | "file";
	name: string;
	mime: string;
	bytes: number;
};

export type ModelOption = {
	id: string;
	label: string;
	/** 引擎报上来的端点（内置 provider 测试用） */ baseUrl?: string;
	api?: string;
	/** 上下文窗口上限（tokens） */
	contextWindow?: number;
	/** 最大输出 tokens */
	maxTokens?: number;
	/** 每百万 tokens 价格（美元） */
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** 规格来源：override = 用户手动覆写，builtin = 自动匹配（本地配置 / 内置模型表） */
	specSource?: "override" | "builtin";
};

export type ModelSpecView = {
	id: string;
	name: string;
	/**
	 * 模型自己的协议 / 端点（内置目录里逐模型给的）：
	 * 同一个 provider 可能混用多种协议（OpenCode Go 就有 anthropic / openai / gemini 三种），
	 * 试连时必须按模型自己的走，不能拿 provider 级的默认值充数。
	 */
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	imageInput?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost?: Record<string, number>;
	/** 分时价格（ADR-0026 D 期）：编辑器回填用；没配就是缺省 = 全天一个价 */
	costSchedule?: PriceSegment[];
};

export type ProviderView = {
	provider: string;
	/**
	 * custom = 用户在 models-store.json 里配的，可以编辑/删除；
	 */
	source: "custom" | "builtin";
	baseUrl: string;
	api: string;
	hasKey: boolean;
	keyHint: string | null;
	/**
	 * 凭证来源（ADR-0025 / 订阅登录）：
	 *   apiKey = auth.json 里存着 API key；
	 *   oauth  = 订阅登录（ChatGPT Plus/Pro 等）写进去的 access/refresh，**没有 API key**；
	 *   none   = 两者都没有。
	 * `hasKey` 保持原义（只表示有没有 API key），判断「能不能用」请用 `credential`。
	 */
	credential?: "apiKey" | "oauth" | "none";
	/** 订阅凭据的可见信息（只在 credential === "oauth" 时有；不含任何 token 原文） */
	oauth?: { expired: boolean; expiresAt?: number; accountHint: string | null };
	/** 自定义 header 只回传名称，不回传值 */
	headerNames?: string[];
	/** 逐模型规格（编辑器预填用；没配过就缺省，不算 0） */
	models: ModelSpecView[];
	/**
	 * 引擎目录里这个 provider 有多少模型 —— **只在 `models` 为空时出现**：
	 * 没配 key 的时候引擎拿不到清单，界面靠这个说清「填一把 key 有几个可用」。
	 */
	modelCount?: number;
	/** 引擎目录给的显示名（xAI / Google Vertex AI…）；没有就用 provider 名 */
	label?: string;
	/**
	 * 真的是「官方内置」= 引擎自己的 provider 目录里就有它。
	 * 区分于 `source: "builtin"` 的另一种含义（用户手写进 pi 的 models.json 的条目）：
	 * 后者是我们能编辑的配置，不该混进「官方内置服务商」那一组。
	 */
	official?: boolean;
	/** 只支持订阅登录（如 openai-codex）：填 API key 没用 */
	oauthOnly?: boolean;
	/** 除 key 外还要端点 / 云凭证（bedrock、vertex、azure、cloudflare）：只填 key 跑不起来 */
	needsExtraConfig?: boolean;
};

export type ActionItem = {
	id: string;
	/** 按钮显示文字 */
	label: string;
	/** 点击后发送的文本 */
	prompt: string;
};

/** 会话统计（顶部「会话信息」）：从 pi 的会话 JSONL 聚合出来 */
export type SessionStats = {
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	inputTokens: number;
	outputTokens: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** 上下文占用（最近一条 assistant 的输入侧，近似"当前上下文多大"） */
	contextTokens: number;
	/**
	 * 整段会话的总花费（美元，Σ 每次调用的 usage.cost.total）。
	 * 可选：provider 没配价格 / 免费模型时 pi 压根不给 cost，那种情况宁可不显示也不编 0。
	 */
	cost?: number;
};

export type {
	AppearanceView,
	BotAvatar,
	BotGroupDispatchMode,
	BotGroupRelayMode,
	BotGroupSpec,
	BotPrefs,
	BotWorkspaceMode,
	ClientPrefsView,
	ProjectPrefs,
	PromptTemplate,
	QuickPhrase,
	SessionPrefs,
	SettingsView,
} from "./protocol-settings.js";
import type { BotAvatar, BotWorkspaceMode, PromptTemplate, SettingsView } from "./protocol-settings.js";
import type { PriceSegment } from "./util/pricing.js";

/* ── 画布（agent 生成的“接下来要做什么”图） ─────────────────── */

/** 一个任务节点的状态。和图上那个色点是同一套。 */
export type CanvasNodeStatus = "todo" | "doing" | "done" | "blocked";

/**
 * 节点的类型：同一个图里不该所有节点长一样。
 *   - task：普通一步（默认）
 *   - milestone：里程碑 / 交付点（值得停下来看的那个）
 *   - risk：风险 / 容易出错的点
 *   - doc：文档 / 参考资料
 *   - decision：需要拍板的决策
 */
export type CanvasNodeKind = "task" | "milestone" | "risk" | "doc" | "decision";

/**
 * 挂在节点上的**产出**（这一轮实际做出来的东西）。
 *   - file：改过的文件（相对工作区路径）
 *   - command：跑过的命令
 *   - note：没有文件/命令时的结论摘要
 */
export type CanvasArtifactKind = "file" | "command" | "note";

export type CanvasArtifact = {
	kind: CanvasArtifactKind;
	/** 文件：路径；命令：命令行；note：摘要文字 */
	label: string;
	/** 附注（工作区外 / 退出码非 0 之类） */
	detail?: string;
};

/** 一层子计划：挂在某个节点下面的更细的步骤 */
export type CanvasSubPlan = {
	nodes: CanvasNode[];
	edges: CanvasEdge[];
};

export type CanvasNode = {
	id: string;
	title: string;
	/**
	 * 这一步的**子计划**（双击节点钻进去看）。
	 * 主图只留这一步的汇总，细节收在这里；没有就是还没展开。
	 */
	sub?: CanvasSubPlan;
	/** 这一轮做完之后附上的产出；还没跑过就没有这个字段 */
	artifacts?: CanvasArtifact[];
	/** 不给就是 `task`（普通一步） */
	kind?: CanvasNodeKind;
	/** 一两句说明（怎么做 / 验收标准）；不写就不画 */
	detail?: string;
	status: CanvasNodeStatus;
	/**
	 * 节点左上角的**世界坐标**（画布自己的坐标系，不是屏幕像素）。
	 * 初次由服务端按依赖层级排好（见 `server/session/canvas.ts` 的 `layout`）；
	 * 用户在画布上拖过之后由客户端回写。
	 */
	x: number;
	y: number;
	/** agent 给的先后顺序（排布用，界面不展示） */
	order?: number;
};

/** 依赖连线：from 先于 to。`label` 可选（例如「走完才能进下一步」）。 */
/**
 * 一条依赖线。
 *
 * `curve` 是**用户手动拖出来的形状**：控制点相对「两端中点」的偏移（世界坐标）。
 * 存相对偏移而不是绝对坐标，节点挪动时弧线会跟着一起走，而不是留在原地。
 * 没有 `curve` = 用默认的 S 形（见 `CanvasView` 里那段曲线算法）。
 */
/** 连线端点可停靠的卡片四条边 */
export type CanvasEdgeSide = "top" | "right" | "bottom" | "left";

export type CanvasEdge = {
	from: string;
	to: string;
	label?: string;
	/**
	 * 从卡片哪一条边出线 / 进线（用户手画或拖拽端点指定的）。
	 * 不写就按两张卡片相对位置自动挑选最短不绕路的边。
	 */
	fromSide?: CanvasEdgeSide;
	toSide?: CanvasEdgeSide;
	/** 沿该边的相对位置（0.1~0.9，缺省 0.5 即中点） */
	fromOffset?: number;
	toOffset?: number;
	curve?: { dx: number; dy: number };
};

export type CanvasLayoutStyle =
	| "card"
	| "flowchart"
	| "arch"
	| "radial"
	| "mindmap"
	| "swimlane"
	| "gantt"
	| "timeline"
	| "kanban"
	| "matrix"
	| "grouped"
	| "checklist";

/**
 * 一条会话对应的一份画布。
 *
 * 存在服务端（不是 localStorage）：它是 agent 写出来的**工作产物**，刷新/换设备都得在，
 * 也才能让 agent 下一轮读回来接着改。
 */
export type CanvasDoc = {
	/** 用户那句话的浓缩（“做一个签到活动”），画布抬头就显示它 */
	goal: string;
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	/** Agent 画图时可选建议的默认展示视图（前端优先尊重用户手动选择，未手动锁定时采纳） */
	layout?: CanvasLayoutStyle;
	/** 单调递增：客户端据此判断“这份和上一份不一样” */
	rev: number;
	updatedAt: number;
};

export type PiProject = {
	cwd: string;
	name: string;
	sessions: PiSessionSummary[];
};

/** 引擎注册名（ADR-0024）：`pi` / `fake` 是内置的，新增引擎只是注册一个新名字 */
export type EngineName = string;

/** 引擎能力（ADR-0024 §2）：界面按它决定显示哪些控件 */
export type EngineCapabilities = {
	approvals: boolean;
	tools: boolean;
	modelSwitch: boolean;
	thinkingLevel: boolean;
	resume: boolean;
	/**
	 * 有没有内置 `canvas` 绘图工具（pi 走内置扩展，ACP 引擎走工作台注入的 `pop-canvas` MCP）。
	 */
	canvas?: boolean;
	/**
	 * 有没有「子代理」（并行委派 + 面板）。可选：只有 pi 引擎实现了它，
	 * 没写的引擎按「不支持」处理（界面就不出现子代理模块，而不是点了报错）。
	 */
	subagents?: boolean;
	/**
	 * 能不能把一条消息**插进正在跑的这一轮中间**（ADR-0043）。
	 *
	 * 只有 pi 的 SDK 有 `streamingBehavior: "steer"` 这个语义；codex / dsh / opencode 的
	 * 底层协议（JSON-RPC / ACP）都是「一个会话同时只能跑一条 prompt」。
	 * 没写的引擎按「不支持」处理：宿主会把「插队」降级成「排队」，
	 * 而不是硬发第二条 —— 那会覆盖引擎自己的活跃回合，导致永久 busy 或整轮输出丢失。
	 */
	steer?: boolean;
	/**
	 * 「插队」是怎么做出来的（ADR-0054）：
	 *   - `native`：引擎协议**原生**支持把消息插进正在跑的这一轮（目前只有 pi 的
	 *     `streamingBehavior: "steer"`）；插队对用户是「同一轮里多了一句」，回合不结束；
	 *   - `interrupt`：协议没有插话语义，宿主**打断当前轮**、再把这条消息当**下一轮**立刻发出
	 *     （codex 的 `turn/interrupt` + `turn/start`；ACP 三家的 `session/cancel` + `session/prompt`）。
	 *     观感是「它停下来了，然后听我的」，所以界面上会看到本轮被打断的收尾。
	 *
	 * 不写 = `native`（pi 的现状 / 老版本服务端）。`steer: false` 时本字段无意义。
	 */
	steerMode?: "native" | "interrupt";
	/**
	 * 能不能给某个模型「测速」（真跑一个最小回合，量首字节延迟 / 出字速度）。
	 *
	 * 有它 → 「模型」面板里出现测速按钮；没有就不画（pi 的测速在 provider 面板，
	 * 走的是另一条路：工作台自己持有 key，直接发 HTTP，见 providers/model-test.ts）。
	 */
	modelProbe?: boolean;
	/**
	 * 子代理能按「逐工具白名单」隔离吗（pi：能，模板勾了 read/grep 就只有只读工具）。
	 *
	 * codex 给的是 `false`：它的隔离单位是**沙箱 + 审批策略**（只读沙箱 / 可写工作区），
	 * 没有「不给 bash 但给 grep」这种粒度。面板据此提示一句，避免让人以为勾选真的生效。
	 * 不写 = 按 true 处理（pi 的现状）。
	 */
	subagentToolWhitelist?: boolean;
	/**
	 * 能不能开**临时会话**：只在内存里跑、不落盘、不进历史，可一键「保存为正式对话」。
	 *
	 * 要求引擎的会话存储支持「纯内存会话」（pi 的 `SessionManager.inMemory` 正好是它）。
	 * 不写 = 不支持：顶栏不出现「临时对话」按钮，而不是点了报错。
	 */
	ephemeralChat?: boolean;
	/**
	 * 能不能「从某条消息派生一条新会话」（分支）。
	 *
	 * 要求引擎能按 entry id 裁剪历史并另存成新会话。不写 = 不支持：消息尾注不出现分支图标。
	 */
	forkChat?: boolean;
	/**
	 * 能不能看**完整历史**（整份会话转录，含被界面裁掉/折叠的那些）。
	 *
	 * 只有 pi 有：它自带会话导出页（`pi --export` 那套模板，会把工具调用、思考、
	 * 分支树全画出来）。其它引擎的会话存储不给这个能力 →
	 * 不写 = 不支持，底部状态栏不画那颗按钮（而不是点了报一句看不懂的错）。
	 */
	historyExport?: boolean;
	/**
	 * 能不能看**这次运行实际拼出或注入的系统提示词**（AGENTS.md / CLAUDE.md / GEMINI.md / 技能 / 附加段等）。
	 *
	 * 所有引擎均可提供：pi 直接返回 SDK 拼完的全文；codex / dsh 优先读原生 rollout / v4 日志里的真实系统指令；
	 * opencode / claude / agy 展示工作台注入的附加系统提示词、数据库指令快照与加载的上下文规则文件。
	 */
	systemPrompt?: boolean;
};

// ---------------------------------------------------------------------------
// 子代理（多开、可管理）
// ---------------------------------------------------------------------------

/** 一次子代理运行的状态机（宿主只认这五个） */
export type SubagentStatus = "queued" | "running" | "completed" | "failed" | "aborted";

/** 面板上一行 = 一次子代理运行（引擎推上来，宿主投影进快照） */
export type SubagentRunView = {
	id: string;
	/** 属于哪个会话（面板只显示当前会话的；侧栏不受影响） */
	conversationId: string;
	/** 用的是哪个模板 */
	profile: string;
	/** 模板显示名（模板改名后老记录仍显示当时的名字，取不到就回落 profile） */
	label: string;
	/** 一句话说明这次让它干什么（模型的 description 参数） */
	description: string;
	status: SubagentStatus;
	/** 完整的任务原文（展开看全 / 复制） */
	task: string;
	startedAt: number;
	endedAt?: number;
	/** 子会话文件路径（能拿它去 pi 里续上，也是「在哪看」的答案） */
	sessionPath?: string;
	/** 这个子代理实际用的模型（`provider/model`） */
	model?: string;
	tokens?: { input: number; output: number; total: number };
	cost?: number;
	toolCalls?: number;
	/** 完成时的最终文本（面板里可展开） */
	result?: string;
	/**
	 * **正在跑的那个工具**（跑完 / 还没开始就没有）：卡片里回答「它此刻在干什么」。
	 * 只有一行摘要，完整参数不给 —— 快照每 300ms 推一次，不能跟着膨胀。
	 */
	activeTool?: { name: string; argsSummary: string; startedAt: number };
	/** 几何核心轮廓 ID（继承自常驻专家模板，缺省由前端按角色推算） */
	shape?: string;
	/** 该运行态是否支持单节点中途纠偏（Pi 原生子会话在 running 态下为 true） */
	canSteer?: boolean;
	/** 最近一次发出的纠偏摘要，便于卡片展示反馈 */
	lastSteer?: string;
	error?: string;
};

/** 一个子代理模板（面板左侧列表 + 编辑表单） */
export type SubagentProfileView = {
	id: string;
	label: string;
	description: string;
	/** 内置模板的英文描述（仅当描述还是内置原句时下发；界面用它 `t(description, descriptionEn)`） */
	descriptionEn?: string;
	systemPrompt: string;
	/** 常驻 Bot 的独立性格 / 沟通姿态 / 原则（落盘在 `~/.pop-agent/agents/<id>/SOUL.md`） */
	soul?: string;
	/** 几何核心轮廓 ID（如 circle / squircle / hexagon / diamond / shield / triangle / sigil） */
	shape?: string;
	tools: string[];
	/** 常驻 Bot 执行引擎（如 pi / agy / codex / claude / opencode / dsh；缺省走 pi） */
	engine?: string;
	model?: string;
	thinking?: string;
	maxTurns?: number;
	enabled: boolean;
	builtin: boolean;
	/** 是否在左侧栏「Bots」区块显示为可直聊的常驻 Bot（老模板缺省 false） */
	showInSidebar?: boolean;
	/** 是否允许被主会话作为子代理委派（缺省沿用 enabled） */
	allowAsSubagent?: boolean;
	/** 外观头像（BotFace 几何形象或自定义 Emoji） */
	avatar?: BotAvatar;
	/** 工作目录策略：跟随当前活跃目录 / 固定目录 / 独立 Git Worktree / 不绑定项目 */
	workspaceMode?: BotWorkspaceMode;
	/** `workspaceMode === "fixed"` 时的固定本地目录，或 `workspaceMode === "worktree"` 时的源仓库目录 */
	workspace?: string;
	/** 优先使用的技能名称列表（空 = 不限） */
	skills?: string[];
	/** 允许使用的 MCP 列表（空 = 不限） */
	mcps?: string[];
	/** 空白迎宾页上的快捷开场提问（最多 4 条） */
	starterPrompts?: string[];
};

/** 子代理总开关 + 并发上限 + 是否允许自动注入并复用已保存的常驻专家模板（默认关闭 = 纯按需动态组队） */
export type SubagentSettingsView = {
	enabled: boolean;
	concurrency: number;
	reusePinnedProfiles?: boolean;
};

/** 待带入交接上下文的摘要（界面提示条用） */
export type PendingHandoffView = {
	/** 源引擎注册名 / 显示名 */
	fromEngine: string;
	fromLabel: string;
	/** 带入几轮（一问一答算一轮） */
	turns: number;
	/** 交接正文字数（让人心里有数：全量带入，不截断） */
	chars: number;
	/** true = 同引擎「挑选轮次分叉」新建的干净会话（文案与跨引擎区分，不写“另一个 AI Agent”） */
	sameEngine?: boolean;
};

/** 可选引擎（顶栏切换面板的列表项）；当前是谁由 `Snapshot.engine` 说，不重复表达 */
export type EngineOption = {
	name: EngineName;
	/** 显示名（pi / 假引擎 / Codex） */
	label: string;
	/** 短标签（PI / FAKE / CODEX） */
	badge: string;
	/** 一句话能力说明：如实写，别夸大（ADR-0024 §2） */
	description: string;
	/**
	 * 这个引擎自己的版本号（面板每一行各显各的）；探不到为 null。
	 *
	 * 与 `Snapshot.versions.engine` 的区别：那个只描述**当前**引擎，而且是引擎握手给的最准的值；
	 * 这里是列表里每个引擎各自的（非当前引擎靠一次轻量探测，见 engine/engine-versions.ts）。
	 */
	version?: string | null;
	/** 该引擎当前正在运行中的会话数（用于跨引擎 / 跨标签页显示后台运行态） */
	runningCount?: number;
	/** 该引擎当前是否有会话卡在待审批弹窗（用于跨引擎红点提醒） */
	pendingApproval?: boolean;
	capabilities: EngineCapabilities;
};

export type BackgroundTaskMode = "daemon" | "job";

export type BackgroundTaskStatus = "running" | "exited" | "failed" | "stopped";

/** 一条受管后台任务 / 常驻脚本的元数据（按会话隔离，日志不塞进全量快照） */
export type BackgroundTaskView = {
	id: string;
	conversationId: string;
	label: string;
	command: string;
	cwd: string;
	mode: BackgroundTaskMode;
	status: BackgroundTaskStatus;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null;
	stopReason?: string;
	autoStop?: { timeoutSec?: number; matchRegex?: string };
	/** 日志命中该正则时自动向主会话发通知，但不停止进程（适合消息监听等常驻脚本） */
	notifyOnMatch?: string;
	logLines: number;
};

/** 群聊调度状态：运行中 / 挂起等待用户补充 / 等待用户确认交棒 / 已停止 */
export type GroupTurnQueueState = "running" | "wait_user" | "handoff" | "stopped";

/** 群聊多 Bot 调度中的实时发言队列与挂起状态视图 */
export type GroupTurnQueueView = {
	state?: GroupTurnQueueState;
	currentBotId: string;
	queuedBotIds: string[];
	hop: number;
	maxHops: number;
	pausedBotId?: string;
	nextBotId?: string;
	reason?: string;
	sourceMessageId?: string;
};

export type Snapshot = {
	protocolVersion: number;
	engine: EngineName;
	/** 可切换的引擎清单（含当前这个）：顶栏切换面板靠它渲染，不需要额外接口 */
	engines: EngineOption[];
	/** 可用模型列表（ADR-0020 §P2；打开会话后才拿得到，可能为空） */
	models: ModelOption[];
	/** 当前模型（`provider/model`；取不到为 null）——M3 起界面要能看见自己在跟谁说话 */
	model: string | null;
	/** 审批模式（P4）：本会话是「照旧询问」还是「全部放行」 */
	approvalMode: ApprovalMode;
	/** 当前引擎的能力（ADR-0024）：不支持的功能界面直接不显示，而不是点了报错 */
	engineCapabilities: EngineCapabilities;
	providers: ProviderView[];
	/** 已启用模型白名单（pi settings.json；空 = 全开） */
	enabledModels: string[];
	/** 排队中的后续消息（逐条下发，界面上的 × 才能真取消）
	 *  `mode`：queue = 等这一轮结束再发；steer = 插队（先挂在宿主，到 step 边界注入，注入前可取消） */
	queued: { id: string; conversationId: string; text: string; mode: QueuedMode }[];
	/** 当前会话的子代理运行记录（新→旧）；引擎不支持时是空数组 */
	subagents: SubagentRunView[];
	/** 子代理模板（内置 + 用户文件）；空数组 = 这个引擎没有子代理 */
	subagentProfiles: SubagentProfileView[];
	/** 子代理总开关与并发上限 */
	subagentSettings: SubagentSettingsView;
	/**
	 * 每条会话自己的「在跑」状态（并行回合用）。
	 *
	 * 带上 `streamingText` / `activeTool` / `retrying`：以前只记 status，于是「客户端看的不是
	 * 全局那条会话」时，快照只能把流式正文 / 工具卡 / 重试提示**全置空** —— 界面显示「在跑」
	 * 却什么都看不到（用户 2026-10-30 报的「跑着跑着看不到工具调用」）。现在按会话各记一份，
	 * 看谁就给谁那份。
	 */
	runningByConversation: Record<
		string,
		{
			status: RunningState["status"];
			turnStartedAt: number;
			/** 这条会话自己的流式正文（只给正在看它的人；没开始吐字就是空串） */
			streamingText?: string;
			activeTool?: RunningState["activeTool"];
			/** 正在自动重试（属于这条会话的那次退避） */
			retrying?: RunningState["retrying"];
		}
	>;
	/** 会话统计（顶部会话信息）：消息数 / 工具调用 / token 与上下文占用 */
	sessionStats: SessionStats | null;
	/** 本会话当前思考强度（null = 该模型不支持） */
	thinkingLevel: string | null;
	/** 可选的思考强度档位（空数组 → 界面隐藏该控件） */
	thinkingLevels: string[];
	/** pi 已有项目与会话（ADR-0021 §1）。可选：带 `slim=1` 的客户端只在清单变了时才收到，省下上百 KB */
	piProjects?: PiProject[];
	/** 独立常驻 Bot 运行时的历史会话清单（与顶栏主引擎解耦，切引擎不清空） */
	botSessions?: PiSessionSummary[];
	/** 多 Bot 群聊的独立共享时间线会话清单（与顶栏主引擎解耦，切引擎不清空） */
	botGroupSessions?: PiSessionSummary[];
	/** 各群聊会话正在执行的发言队列状态（当前发言 Bot + 待发言列表 + 跳数） */
	groupTurnQueue?: Record<string, GroupTurnQueueView>;
	/** 独立常驻 Bot 运行时的可用模型列表（与顶栏主引擎解耦，切引擎不清空） */
	botModels?: ModelOption[];
	/**
	 * 版本号（抬头显示）：web = pop-agent 自己，engine = 引擎 SDK（拿不到为 null）。
	 * latest = 上游（GitHub `main`）最新版本，查不到为 null（离线/超时）；
	 * outdated = 上游比本机新，抬头那行标红提醒「有新版」。都由服务端算好，界面不自己比版本号。
	 */
	versions: { web: string; engine: string | null; latest: string | null; outdated: boolean };
	/**
	 * 是否跑在桌面 App 壳（Electron）里。界面据此决定「有新版」那颗提示该干什么：
	 * 壳里没有 npm 全局包可升级，点它应该去打开发布页下载新安装包；
	 * 浏览器 / 命令行装的才有 `npm -g install` 这条路。
	 */
	desktop: boolean;
	/** 客户端设置（快捷短语等） */
	settings: SettingsView;
	/**
	 * 当前会话的画布（agent 用它画“接下来要做什么”）。
	 * `null` = 这条会话还没有画布（画布标签就显示空状态）。
	 */
	canvas: CanvasDoc | null;
	/**
	 * 这一轮正在做画布上的哪个节点（双击节点开工时宿主记下的）。
	 * 节点据此显示实时进度（正在跑什么工具、跑了多久）；`null` = 没有节点在跑。
	 */
	canvasRunningNodeId: string | null;
	/** 正在跑的画布节点所属的子计划父节点 id（`null` = 主图节点） */
	canvasRunningParentId?: string | null;
	/** 当前会话的受管后台任务与常驻脚本（按会话强隔离，不串台） */
	backgroundTasks?: BackgroundTaskView[];
	/** 各会话当前正在运行的后台任务数量（用于侧栏小绿点提示，不含日志内容） */
	backgroundTaskCounts?: Record<string, number>;
	/** 画布撤销 / 重做还剩几步（按钮据此置灰）；没接画布存储时为 null */
	canvasHistory: { undo: number; redo: number } | null;
	/**
	 * 当前会话有没有「待带入的交接上下文」（跨引擎分叉出来、还没发第一条消息）：
	 * 新会话顶部据此提示「发第一条消息时会带上来自 X 的 N 轮对话记录」。只带摘要，不带正文。
	 */
	pendingHandoff?: PendingHandoffView | null;
	/** 建议操作（ADR-0022）：新一轮开始时清空 */
	actions: ActionItem[];
	conversations: ConversationMeta[];
	active: {
		conversationId: string | null;
		messages: UiMessage[];
		hasMoreBefore: boolean;
	};
	running: RunningState;
	pendingApproval: PendingApproval | null;
	terminal: TerminalMeta | null;
	files: FilesMeta | null;
	notices: Notice[];
};

// 上行：请求

export type ApprovalDecision = "once" | "always" | "deny";

/** 发送方式：now=立刻发；queue=回合结束后发（排队）；steer=尝试插进当前回合（插队） */
export type SendMode = "now" | "queue" | "steer";

/**
 * 待发消息的两种语义（界面统一成同一种「待发行」，只是标签不同）：
 *   - `queue`：等这一轮结束再发（普通排队）；
 *   - `steer`：插队 —— 先挂在宿主，到当前回合的 step 边界再注入，**注入前可以撤回 / 取消**。
 *
 * 为什么插队也要挂一下：一旦交给了引擎，「撤回」就没有任何手段了。挂到注入点这几秒
 * 正好是「趁它还没插进去」那个窗口，而注入时机（step 边界）本来就是引擎插队的时机。
 */
export type QueuedMode = "queue" | "steer";

export type SendMessageRequest = {
	id: string;
	type: "send_message";
	payload: { text: string; attachments?: AttachmentRef[]; mode?: SendMode };
};
export type InterruptRequest = { id: string; type: "interrupt"; payload: { conversationId: string } };
/** 改会话显示名：写进 pi 的会话文件（session_info），不另存本地变量 */
export type RenameSessionRequest = {
	id: string;
	type: "rename_session";
	payload: { conversationId: string; title: string };
};
/**
 * 让 AI 按会话内容重新起名：只给会话 id，标题由服务端生成后落盘
 * （提示词 / 清洗 / 兜底都在服务端，前后端不同步一套规则）。
 */
type SuggestTitleRequest = {
	id: string;
	type: "suggest_title";
	payload: { conversationId: string };
};
export type ApproveRequest = {
	id: string;
	type: "approve";
	payload: { requestId: string; decision: ApprovalDecision };
};
export type GetStateRequest = { id: string; type: "get_state" };

/** 改客户端设置（ADR-0020 §P1）：只带要改的字段，服务端归一化后落盘。 */
export type SetSettingsRequest = {
	id: string;
	type: "set_settings";
	payload: Partial<Omit<SettingsView, "templates">> & { templates?: PromptTemplate[] | null };
};

/**
 * 审批模式（P4 / ADR-0034）：`allow` = 全部放行（默认），`ask` = 危险操作先问；只存内存、不落盘。
 * **按会话**生效：快照里的 `approvalMode` 是「当前这条会话」的那一份。
 */
export type ApprovalMode = "ask" | "allow";

/**
 * 改审批模式。
 * `conversationId` 是「界面正看着哪条会话」—— 不带就落到服务端的全局 activeId（老客户端兼容）。
 */
export type SetApprovalModeRequest = {
	id: string;
	type: "set_approval_mode";
	payload: { mode: ApprovalMode; conversationId?: string };
};

/** 列出已配置的 provider（ADR-0025） */
export type ListProvidersRequest = { id: string; type: "list_providers" };

/** 新增/覆盖 provider 配置（ADR-0025 §3）：apiKey 缺省 = 不改动已有 key */
export type UpsertProviderRequest = {
	id: string;
	type: "upsert_provider";
	payload: {
		provider: string;
		baseUrl: string;
		api?: string;
		apiKey?: string;
		headers?: Record<string, string>;
		/** 改名时传原名字（服务端据此把旧条目搬过去） */
		previousProvider?: string;
		models: { id: string; name?: string; contextWindow?: number }[];
	};
};

/** 删除 provider（ADR-0025 B 期）：模型表与凭证一起删，界面应二次确认 */
export type DeleteProviderRequest = { id: string; type: "delete_provider"; provider: string };

/** 连通性测试（ADR-0025 B 期）：只打一次 GET /models，不花钱也不改远端状态 */
export type TestProviderRequest = { id: string; type: "test_provider"; provider: string };

/** 写回单个模型的规格（ADR-0026 A 期）：能力 / 规格 / 价格 */
export type UpdateModelRequest = {
	id: string;
	type: "update_model";
	payload: { provider: string; model: Record<string, unknown> };
};

/** 从 provider 下移除一个模型（不动凭证） */
export type RemoveModelRequest = { id: string; type: "remove_model"; payload: { provider: string; modelId: string } };

export type CancelQueuedRequest = { id: string; type: "cancel_queued"; payload: { queueId: string } };

/** 启用/停用 provider（写 pi settings.json 的 enabledModels） */
export type SetEnabledModelsRequest = {
	id: string;
	type: "set_enabled_models";
	payload: { provider: string; enabled: boolean; /** 给了就是模型级开关 */ modelId?: string };
};
export type SetThinkingLevelRequest = { id: string; type: "set_thinking_level"; payload: { level: string } };

/** 新建/覆盖一个子代理模板（写 `~/.pop-agent/agents/<id>.md`） */
export type SaveSubagentProfileRequest = {
	id: string;
	type: "save_subagent_profile";
	payload: { profile: SubagentProfileView };
};

/** 删掉一个用户模板（内置模板只能停用，删会回一条可读错误） */
export type DeleteSubagentProfileRequest = {
	id: string;
	type: "delete_subagent_profile";
	payload: { profileId: string };
};

/** 子代理总开关 / 并发上限 / 常驻专家复用开关（落 `agents/settings.json` 里我们自己那个键） */
export type SetSubagentSettingsRequest = {
	id: string;
	type: "set_subagent_settings";
	payload: { enabled?: boolean; concurrency?: number; reusePinnedProfiles?: boolean };
};

/** 停掉一个正在跑的子代理（只停它，不动主会话那一轮） */
export type InterruptSubagentRequest = {
	id: string;
	type: "interrupt_subagent";
	payload: { runId: string };
};

/** 向运行中的单个子代理发送中途纠偏指令（Pi 原生 session.steer） */
export type SteerSubagentRequest = {
	id: string;
	type: "steer_subagent";
	payload: { runId: string; text: string };
};

/** 切换当前会话的模型（ADR-0020 §P2）：写进会话文件，续聊时不变 */
export type SetModelRequest = {
	id: string;
	type: "set_model";
	payload: { modelId: string; conversationId?: string };
};

/** 切换智能体引擎（零重启）：项目 / 模型 / 能力矩阵都换；回合在飞时拒绝（engine.busy）。 */
export type SetEngineRequest = { id: string; type: "set_engine"; payload: { engine: string } };

/**
 * 「刷新网页时顺手重载资源」：让引擎把这条会话的技能 / MCP / AGENTS.md 重新读一遒。
 *
 * 为什么要一个显式请求：刷新网页只是浏览器重连 WS，引擎那边的会话**并未重开**，
 * 提示词还停在旧的那份。前端在每次连接就绪时喷一次，用户不用等下一句话才发现
 * 刚关掉的技能真的不在了。
 */
export type RefreshResourcesRequest = {
	id: string;
	type: "refresh_resources";
	/** `force`：不管资源变没变都重载一次（页面刷新）；不传就按指纹判断（断线重连） */
	payload: { conversationId: string; force?: boolean };
};

/** 「想一想」：隐藏回合重新要一批建议（count = 这一批几条，手机用 3；1~5） */
export type RefreshActionsRequest = {
	id: string;
	type: "refresh_actions";
	payload?: { conversationId?: string; count?: number };
};

/**
 * 画布的三个写操作（用户在画布上手改）：
 *
 *   - `canvas_set_status`：改一个节点的状态（待办 / 正在做 / 已完成 / 卡住）；
 *   - `canvas_delete`：删节点（连带删掉挂在它上面的线）；
 *   - `canvas_move`：拖动之后回写坐标。
 *
 * 为什么带 `conversationId`：画布是按会话存的，而“界面看着哪条会话”是客户端自己的事
 * （多标签/多设备各看各的）。服务端不拿全局 activeId 猜。
 */
export type CanvasSetStatusRequest = {
	id: string;
	type: "canvas_set_status";
	payload: { conversationId: string; nodeId: string; status: CanvasNodeStatus; parent?: string };
};

export type CanvasDeleteNodesRequest = {
	id: string;
	type: "canvas_delete";
	payload: { conversationId: string; ids: string[]; parent?: string };
};

export type CanvasMoveNodesRequest = {
	id: string;
	type: "canvas_move";
	payload: { conversationId: string; moves: { id: string; x: number; y: number }[]; parent?: string };
};

/**
 * 用户自己在画布上画的那条依赖线（从一张卡的圆点拖到另一张卡）。
 *
 * 和 `canvas_move` 分开两条而不是「整份 edges 覆盖」：手画和手删是同一个动作的正反面，
 * 传「一条线」不用担心两边同时改把对方的改动抺掉。只改依赖，坐标不动（用户刚摆好的位置不能被重排）。
 */
export type CanvasLinkRequest = {
	id: string;
	type: "canvas_link";
	payload: {
		conversationId: string;
		from: string;
		to: string;
		/** 从源卡哪一条边出线（null = 清除手动指定回到自动） */
		fromSide?: CanvasEdgeSide | null;
		/** 进目标卡哪一条边（null = 清除手动指定回到自动） */
		toSide?: CanvasEdgeSide | null;
		/** 源卡锚点沿边偏移 0.1~0.9（null = 回到中点 0.5） */
		fromOffset?: number | null;
		/** 目标卡锚点沿边偏移 0.1~0.9（null = 回到中点 0.5） */
		toOffset?: number | null;
		/** true = 同时清除手动拖拽出来的 curve 弧度（一键复位自动路由） */
		resetCurve?: boolean;
		/** 拖拽端点换绑到另一张卡片时，原子替换掉原连线并保留其 label */
		replaceFrom?: string;
		replaceTo?: string;
		parent?: string;
	};
};

/**
 * 拖线的弧度（用户在线中间那个把手上拖动）。
 *
 * `curve: null` = 恢复默认 S 形。存的是控制点相对两端中点的偏移，所以节点被拖动/重排后
 * 弧线的形状还跟着这两端走，不会飘在原处。
 */
export type CanvasCurveRequest = {
	id: string;
	type: "canvas_curve";
	payload: {
		conversationId: string;
		from: string;
		to: string;
		curve: { dx: number; dy: number } | null;
		parent?: string;
	};
};

/** 删掉一条依赖线（是 `canvas_link` 的反操作） */
export type CanvasUnlinkRequest = {
	id: string;
	type: "canvas_unlink";
	payload: { conversationId: string; from: string; to: string; parent?: string };
};

/**
 * 画布：让模型给几条"用户可能想说的话"（那个输入框的候选指令）。
 * 返回 `{ ok: true, suggestions: string[] }`。
 */
export type CanvasSuggestRequest = {
	id: string;
	type: "canvas_suggest";
	payload: { conversationId: string; nodeIds: string[]; parent?: string };
};

/** 画布：改一个节点的标题 / 说明（右键菜单里的「重命名」） */
export type CanvasUpdateNodeRequest = {
	id: string;
	type: "canvas_update_node";
	payload: {
		conversationId: string;
		nodeId: string;
		title?: string;
		detail?: string;
		/** 改类型（风险处理完想变回普通任务就靠它；不传 = 不动） */
		kind?: string;
		parent?: string;
	};
};

/**
 * 让 agent 开始做画布上的某一步（双击节点）。
 *
 * 为什么要单独一条请求、而不是"改状态 + 发消息"两下：
 * 宿主得记住「这一轮在干哪个节点」，回合结束时才能自动把它推到 done / blocked。
 * 拆成两条的话这个绑定关系就丢了，只能靠模型自己记得去调工具标状态。
 */
export type CanvasStartNodeRequest = {
	id: string;
	type: "canvas_start_node";
	payload: { conversationId: string; nodeId: string; parent?: string };
};

/**
 * 画布：撤销 / 重做一档。
 *
 * 栈在服务端存储层（`session/canvas-store.ts`）——用户手改和 agent 重排都会进同一栈，
 * 所以刷新页面、换一个标签页接着敲 Cmd+Z 也还是对的。不需要 `parent`：
 * 快照是整份 doc，子计划里的改动一并回退。
 */
export type CanvasUndoRequest = {
	id: string;
	type: "canvas_undo";
	payload: { conversationId: string };
};

export type CanvasRedoRequest = {
	id: string;
	type: "canvas_redo";
	payload: { conversationId: string };
};

/** 跨引擎子代理委派中单个目标引擎的独立任务描述 */
export type EngineTaskItem = {
	engine: string;
	instruction?: string;
	titleHint?: string;
};

/**
 * 跨引擎并行子代理委派 / 交叉验证：在后台以无会话模式调用一个或多个引擎执行各自任务
 * （留空指令默认交叉验证上一轮回答，支持同题并行与多引擎各自独立分工），全部完成后汇总回流到当前会话。
 */
export type VerifyWithEnginesRequest = {
	id: string;
	type: "verify_with_engines";
	payload: {
		engines: string[];
		tasks?: EngineTaskItem[];
		instruction?: string;
		rawText?: string;
		conversationId?: string;
		workspace?: string;
		mode?: "verify" | "pk";
		ephemeral?: boolean;
		attachments?: AttachmentRef[];
	};
};

export type ClientRequest =
	| SetEngineRequest
	| VerifyWithEnginesRequest
	| RefreshResourcesRequest
	| RefreshActionsRequest
	| SendMessageRequest
	| InterruptRequest
	| RenameSessionRequest
	| SuggestTitleRequest
	| ApproveRequest
	| GetStateRequest
	| SetSettingsRequest
	| SetModelRequest
	| SetApprovalModeRequest
	| ListProvidersRequest
	| UpsertProviderRequest
	| DeleteProviderRequest
	| TestProviderRequest
	| SetThinkingLevelRequest
	| SaveSubagentProfileRequest
	| DeleteSubagentProfileRequest
	| SetSubagentSettingsRequest
	| InterruptSubagentRequest
	| SteerSubagentRequest
	| CancelQueuedRequest
	| RemoveModelRequest
	| SetEnabledModelsRequest
	| UpdateModelRequest
	| NewChatRequest
	| PersistConversationRequest
	| CloseEphemeralRequest
	| ClearHandoffRequest
	| GroupControlRequest
	| ForkSessionRequest
	| SwitchConversationRequest
	| MoveSessionRequest
	| CanvasSetStatusRequest
	| CanvasDeleteNodesRequest
	| CanvasMoveNodesRequest
	| CanvasLinkRequest
	| CanvasUnlinkRequest
	| CanvasCurveRequest
	| CanvasStartNodeRequest
	| CanvasUpdateNodeRequest
	| CanvasUndoRequest
	| CanvasRedoRequest
	| CanvasSuggestRequest;

/** 新建会话（ADR-0021 §2 起可指定项目：不传 = 继承当前会话的工作区） */
export type NewChatRequest = {
	id: string;
	type: "new_chat";
	payload?: {
		workspace?: string;
		/** 用户在新会话界面显式选中的模型（优先级高于项目默认模型与项目历史模型） */
		model?: string;
		/** 开一条临时会话（内存里跑、不落盘）；引擎不支持时服务端退回普通会话并提示 */
		ephemeral?: boolean;
		/** 新建会话是否直接开启「纯粹总指挥（指挥模式）」 */
		commander?: boolean;
		/** 归属到指定常驻 Bot（路由到独立常驻 Bot 引擎，不受顶栏切 Agent 影响） */
		botId?: string;
		/** 归属到指定多 Bot 群聊（落盘独立共享时间线，不受顶栏切 Agent 影响） */
		groupId?: string;
		/** true = 将新建的 Bot / 群会话设为常驻主会话（缺省仅在尚无常驻时自动设为常驻） */
		setAsPrimary?: boolean;
	};
};

/**
 * 把临时会话**转正**：把内存里的条目写成一个真正的会话文件，id 不变。
 * 转正之后它才进历史列表、才能被 CLI 看见。
 */
type PersistConversationRequest = {
	id: string;
	type: "persist_conversation";
	payload: { conversationId: string };
};

/**
 * 关闭临时会话：内存里的消息、引擎句柄、侧栏那一行一起扔掉。
 *
 * 跟「删除」不是一回事：删除针对**磁盘上的会话文件**（pi 的做法是改名成 `.deleted-时间戳`，
 * 还能从磁盘捞回来），而临时会话（`--no-session`）压根没有文件 —— 它只能被关闭，
 * 关掉就真没了。所以服务端这条路径不碰磁盘，只做本地清场。
 */
type CloseEphemeralRequest = {
	id: string;
	type: "close_ephemeral";
	payload: { conversationId: string };
};

/**
 * 跨引擎分叉出来的新会话：丢掉「待带入的交接上下文」（新会话顶部提示条上的「不带了」）。
 * 之后发的第一条消息就是一句普通的话，目标引擎从零开始。
 */
type ClearHandoffRequest = {
	id: string;
	type: "clear_handoff";
	payload: { conversationId: string };
};

/** 群聊挂起 / 单步交棒状态控制：继续让下一位接手，或取消挂起 / 结束本轮 */
type GroupControlRequest = {
	id: string;
	type: "group_control";
	payload: { conversationId: string; action: "continue_handoff" | "dismiss"; sourceMessageId?: string };
};

/**
 * 从某条消息派生一条新会话（分支）：
 *
 *   - **不给 `startMessageId`**（消息气泡下面的分叉 / 侧栏会话行右键 / 顶栏标题菜单）：新会话 = 从根到
 *     `messageId`（缺省为当前叶子）为止的对话，**之后的对话不带过去**；
 *   - **给 `startMessageId`**（可选切片模式）：新会话 = 从该起点到 `messageId`（或末尾），之前的丢掉。
 *
 * `messageId` / `startMessageId` 是界面上的 `UiMessage.id`（兼容实时临时 id 与会话 entry id）：服务端负责
 * 把它换算成「这一轮的最后一个 entry」—— 助手气泡是多条 entry 合并出来的，直接按首条切会把工具块砍掉。
 *
 * **跨引擎分叉**（`targetEngine`，2026-12-09）：
 *   - 不传，或等于源会话所在引擎 → 走引擎自己的**原生分叉**（上面两种语义，行为完全不变）；
 *   - 是另一个引擎 → 把源会话（到 `messageId` 为止）整理成交接文本，在目标引擎、同一工作目录下新建会话，
 *     首条消息发出时前置注入；**超长也全量保留，不截断**。
 *
 * 回包 `result` = `{ conversationId, workspace, engine }`：`engine` 是新会话**实际落在**的引擎，
 * 前端靠它切换引擎视图（原生分叉时就是源引擎）。
 */
type ForkSessionRequest = {
	id: string;
	type: "fork_session";
	payload: {
		/** `messageId` 缺省 = 到源会话的**当前叶子**（最后一条消息）为止；侧栏行右键分叉用它，不必先打开会话 */
		conversationId: string;
		messageId?: string;
		/** 给了就从这条消息开始（之前的历史丢掉）；不给就是从根开始 */
		startMessageId?: string;
		/** 分叉到哪个引擎（引擎注册名，如 `claude` / `codex`）；不传或等于源引擎 = 原生分叉 */
		targetEngine?: string;
		/**
		 * 挑选轮次分叉（0-based 轮次索引，按「一问一答」分组）：
		 *   - 给了它时只保留选中的那几轮问答（自动去重、升序排列）；
		 *   - Pi 支持原生多轮 JSONL 拼装；连续前缀在原生支持分叉的引擎上走原生分叉；
		 *   - 其余情况（同引擎掐头/挖空、跨引擎、临时会话、含带入历史）统一走交接新建干净会话。
		 */
		selectedTurns?: number[];
	};
};

/** 切换会话（M2） */
export type SwitchConversationRequest = {
	id: string;
	type: "switch_conversation";
	payload: { conversationId: string };
};

/**
 * 把一条会话移到另一个项目（改动工作目录 cwd）。
 *
 * 对 pi 引擎：重写会话文件 header 的 `cwd` 并把文件搬到新项目的会话目录，
 * 会话 id 与历史不变（不是派生，是搬家）；对不支持搬家（没落盘 / 引擎没这个能力）的会话返回错误。
 */
export type MoveSessionRequest = {
	id: string;
	type: "move_session";
	payload: { conversationId: string; workspace: string };
};

export type ClientRequestType = ClientRequest["type"];

export type ProtocolError = { code: string; message: string };

export type ServerReply =
	| { type: "reply"; id: string; ok: true; result?: unknown }
	| { type: "reply"; id: string; ok: false; error: ProtocolError };

export type SnapshotEvent = { type: "event"; event: "snapshot"; snapshot: Snapshot };
export type MessageDeltaEvent = {
	type: "event";
	event: "message_delta";
	conversationId: string;
	messageId: string;
	text: string;
};
export type NoticeEvent = { type: "event"; event: "notice"; notice: Notice };

export type ServerEvent = SnapshotEvent | MessageDeltaEvent | NoticeEvent;

export type ServerMessage = ServerReply | ServerEvent;

// 这里**不要**再 re-export `parseClientRequest`：protocol.ts 同时是前端的类型源
// （`web/src/types.ts` → 这里），re-export 会把 protocol-parse.ts → util/paths.ts
// 一起拉进浏览器模块图，开发态直接白屏（`node:path` 被 externalize）。
// 服务端自己从 `./protocol-parse.js` 直接 import。
