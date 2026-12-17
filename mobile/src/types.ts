/**
 * 与服务端 `server/protocol.ts` 对齐的移动端精简协议类型。
 * 只保留伴侣 App 高频场景所需字段：会话列表、流式对话、思考/工具折叠、审批门禁与语音流。
 */
export type TextBlock = { kind: "text"; text: string };
export type ThinkingBlock = { kind: "thinking"; text: string };
export type ToolBlock = {
	kind: "tool";
	toolCallId: string;
	name: string;
	argsSummary: string;
	argsFull?: string;
	status: "running" | "ok" | "failed" | "interrupted";
	outputExcerpt: string;
	truncated: boolean;
	exitCode?: number;
	startedAt: number;
	endedAt?: number;
};
export type ErrorBlock = { kind: "error"; code: string; message: string; count?: number };
export type MessageBlock = TextBlock | ThinkingBlock | ToolBlock | ErrorBlock;

export type UiMessage = {
	id: string;
	role: "user" | "assistant";
	ts: number;
	endedAt?: number;
	stopped?: boolean;
	blocks: MessageBlock[];
	steer?: boolean;
	model?: string;
	thinkingMs?: number;
	usage?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost?: number;
	};
};

export type ConversationMeta = {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	workspace: string;
	messageCount?: number;
	ephemeral?: boolean;
};

export type PiSessionSummary = {
	id: string;
	title: string;
	startedAt: number;
	updatedAt: number;
	cwd: string;
	model: string | null;
	sessionPath?: string;
	engineSessionId?: string;
};

export type PiProject = {
	cwd: string;
	name: string;
	sessions: PiSessionSummary[];
};

export type RunningState = {
	status: "idle" | "streaming" | "awaiting_approval" | "error";
	conversationId: string | null;
	turnStartedAt: number | null;
	streamingText: string;
	activeTool: { name: string; argsSummary: string; argsFull?: string; startedAt: number } | null;
	retrying: { attempt: number; maxAttempts: number } | null;
};

export type PendingApproval = {
	requestId: string;
	toolName: string;
	argsSummary: string;
	riskNote: string;
	scopeHint: string;
};

export type ApprovalDecision = "once" | "always" | "deny";
export type ApprovalMode = "ask" | "allow";

export type EngineSummary = {
	name: string;
	label: string;
	badge?: string;
	description?: string;
	available?: boolean;
	runningCount?: number;
	pendingApproval?: boolean;
};

export type ModelOption = {
	id: string;
	label: string;
};

export type ActionItem = {
	id: string;
	label: string;
	prompt: string;
};

export type AttachmentRef = {
	id: string;
	kind: "image" | "file";
	name: string;
	mime: string;
	bytes: number;
};

export type CanvasNodeStatus = "todo" | "doing" | "done" | "blocked";
export type CanvasNodeKind = "task" | "milestone" | "risk" | "doc" | "decision";

export type CanvasArtifact = {
	kind: "file" | "command" | "note";
	label: string;
	detail?: string;
};

export type CanvasEdge = {
	from: string;
	to: string;
	label?: string;
};

export type CanvasSubPlan = {
	nodes: CanvasNode[];
	edges: CanvasEdge[];
};

export type CanvasNode = {
	id: string;
	title: string;
	kind?: CanvasNodeKind;
	detail?: string;
	status: CanvasNodeStatus;
	sub?: CanvasSubPlan;
	artifacts?: CanvasArtifact[];
	order?: number;
};

export type CanvasDoc = {
	goal?: string;
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	updatedAt?: number;
};

export type PromptTemplate = {
	id: string;
	name: string;
	description?: string;
	icon?: string;
	text: string;
	hidden?: boolean;
};

export type QuickPhrase = { text: string; textEn?: string } | string;

export type Snapshot = {
	protocolVersion: number;
	engine: string;
	engines?: EngineSummary[];
	models?: ModelOption[];
	model?: string | null;
	approvalMode?: ApprovalMode;
	thinkingLevel?: string | null;
	thinkingLevels?: string[];
	actions?: ActionItem[];
	settings?: {
		enabledEngines?: string[];
		engineOrder?: string[];
		templates?: PromptTemplate[];
		quickPhrases?: QuickPhrase[];
		thinkCount?: number;
		thinkTimeoutSec?: number;
	};
	workspace?: string;
	active: {
		conversationId: string | null;
		title?: string;
		workspace?: string;
		messages: UiMessage[];
		hasMoreBefore?: boolean;
	};
	conversations: ConversationMeta[];
	piProjects?: PiProject[];
	running: RunningState;
	runningByConversation?: Record<
		string,
		{
			status: RunningState["status"];
			turnStartedAt?: number;
		}
	>;
	pendingApproval: PendingApproval | null;
	canvas?: CanvasDoc | null;
};

export type ServerMessage =
	| { type: "event"; event: "snapshot"; snapshot: Snapshot }
	| { type: "event"; event: "message_delta"; conversationId?: string; delta?: string; text?: string }
	| { type: "event"; event: "notice"; notice: { id: string; level: string; text: string } }
	| { type: "reply"; id: string; ok: boolean; error?: { code: string; message: string }; result?: unknown };

export type PairedHost = {
	id: string;
	name: string;
	baseUrl: string;
	token: string;
	deviceId: string;
	hostLabel?: string;
	addedAt: number;
	lastConnectedAt?: number;
};

export type PairingPayload = {
	url: string;
	code: string;
	host?: string;
};
