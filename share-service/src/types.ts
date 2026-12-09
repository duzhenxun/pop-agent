/**
 * share-service 公共类型（与主仓 server/protocol.ts 里的分享快照结构对齐，零跨目录编译耦合）。
 */

export type MessageBlock =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| {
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
	  }
	| { kind: "error"; code: string; message: string; count?: number };

export type UiMessage = {
	id: string;
	role: "user" | "assistant";
	ts: number;
	endedAt?: number;
	stopped?: boolean;
	steer?: boolean;
	model?: string;
	thinkingMs?: number;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };
	carriedFrom?: { engine: string; label: string };
	blocks: MessageBlock[];
};

export type CanvasNodeStatus = "todo" | "doing" | "done" | "blocked";
export type CanvasNodeKind = "task" | "milestone" | "risk" | "doc" | "decision";

export type CanvasNode = {
	id: string;
	title: string;
	kind?: CanvasNodeKind;
	detail?: string;
	status: CanvasNodeStatus;
	sub?: {
		nodes: Array<{ id: string; title: string; status: CanvasNodeStatus; kind?: CanvasNodeKind; detail?: string }>;
		edges: Array<{ from: string; to: string; label?: string }>;
	};
};

export type CanvasDoc = {
	goal: string;
	nodes: CanvasNode[];
	edges: Array<{ from: string; to: string; label?: string }>;
	rev: number;
	updatedAt: number;
};

export type ShareOptions = {
	includeThinking: boolean;
	includeTools: boolean;
	includeCanvas: boolean;
};

export type ShareSnapshot = {
	title: string;
	engine: string;
	engineLabel: string;
	workspaceName?: string;
	createdAt: number;
	expiresAt: number | null;
	options: ShareOptions;
	messages: UiMessage[];
	canvas: CanvasDoc | null;
};
