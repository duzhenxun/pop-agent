/**
 * 把工作台自带的 `canvas` 工具通过本地 stdio MCP 桥接给 ACP 引擎（`agy` / `claude` / `opencode` / `dsh`）。
 *
 * 安全边界：
 *   1. 只接受本机回环（`127.0.0.1` / `::1`）的直接 TCP 连接；
 *   2. 每次进程启动生成 256-bit 随机内存令牌，常量时间比对 `x-pop-canvas-token`，
 *      浏览器跨站页面无法伪造，远程客户端无法触达。
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express } from "express";
import { isLoopback, samePassword } from "../http/auth.js";
import type { CanvasPort } from "../session/canvas.js";
import type { BackgroundTaskPort } from "../session/background-tasks.js";
import {
	BACKGROUND_TASK_TOOL_DESCRIPTION,
	BACKGROUND_TASK_TOOL_JSON_SCHEMA,
	executeBackgroundTaskAction,
	type BackgroundTaskActionParams,
} from "../session/background-task-exec.js";
import {
	CANVAS_TOOL_DESCRIPTION,
	CANVAS_TOOL_JSON_SCHEMA,
	executeCanvasAction,
	type CanvasActionParams,
} from "../session/canvas-exec.js";
import {
	executeSettingsAction,
	SETTINGS_TOOL_DESCRIPTION,
	SETTINGS_TOOL_JSON_SCHEMA,
	SETTINGS_TOOL_NAME,
	type SettingsActionParams,
	type SettingsToolPort,
} from "../session/settings-tool.js";

export type AcpMcpStdioServer = {
	name: string;
	command: string;
	args: string[];
	env: Array<{ name: string; value: string }>;
};

export type CanvasMcpBridge = {
	/** 挂载本机内部路由（挂在密码中间件之前，自带回环 + 进程随机令牌双重校验） */
	registerRoutes(app: Express): void;
	/** 生成传给 ACP `session/new` / `session/resume` 的 `mcpServers` 条目 */
	mcpServersFor(conversationId: string): AcpMcpStdioServer[];
	/** 若引擎在 `session/new` 返回了自建会话 id，把预分配 id 映射到真实会话 id */
	aliasConversation(fromId: string, toId: string): void;
};

const HERE = dirname(fileURLToPath(import.meta.url));

function resolveStdioScriptPath(): string {
	const candidates = [
		join(HERE, "canvas-mcp-stdio.js"),
		resolve(HERE, "..", "..", "dist", "server", "mcp", "canvas-mcp-stdio.js"),
		join(HERE, "canvas-mcp-stdio.ts"),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return join(HERE, "canvas-mcp-stdio.js");
}

export function createCanvasMcpBridge(options: {
	port: () => number;
	canvasPort: () => CanvasPort | null;
	backgroundTasksPort?: () => BackgroundTaskPort | null;
	settingsPort?: () => SettingsToolPort | null;
	workspaceOf?: (conversationId: string) => string;
}): CanvasMcpBridge {
	const token = randomBytes(32).toString("hex");
	const aliases = new Map<string, string>();
	const ROUTE_BASE = "/api/internal/canvas-tool";

	const resolveId = (raw: string): string => {
		let current = raw.trim();
		const visited = new Set<string>();
		while (aliases.has(current) && !visited.has(current)) {
			visited.add(current);
			current = aliases.get(current) ?? current;
		}
		return current;
	};

	const authorized = (remoteAddress: string | undefined, headerToken: string | undefined): boolean => {
		if (!isLoopback(remoteAddress)) return false;
		if (!headerToken) return false;
		return samePassword(headerToken, token);
	};

	return {
		registerRoutes(app) {
			app.get(`${ROUTE_BASE}/spec`, (req, res) => {
				if (!authorized(req.socket.remoteAddress, req.header("x-pop-canvas-token"))) {
					res.status(403).json({ ok: false, text: "forbidden" });
					return;
				}
				const canvasTool = {
					name: "canvas",
					description: CANVAS_TOOL_DESCRIPTION,
					inputSchema: CANVAS_TOOL_JSON_SCHEMA as Record<string, unknown>,
				};
				const tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [canvasTool];
				if (options.backgroundTasksPort) {
					tools.push({
						name: "background_task",
						description: BACKGROUND_TASK_TOOL_DESCRIPTION,
						inputSchema: BACKGROUND_TASK_TOOL_JSON_SCHEMA,
					});
				}
				if (options.settingsPort) {
					tools.push({
						name: SETTINGS_TOOL_NAME,
						description: SETTINGS_TOOL_DESCRIPTION,
						inputSchema: SETTINGS_TOOL_JSON_SCHEMA,
					});
				}
				res.json({
					tool: canvasTool,
					tools,
				});
			});

			app.post(ROUTE_BASE, express.json({ limit: "256kb" }), async (req, res) => {
				if (!authorized(req.socket.remoteAddress, req.header("x-pop-canvas-token"))) {
					res.status(403).json({ ok: false, text: "forbidden" });
					return;
				}
				const body = (req.body ?? {}) as { conversationId?: unknown; params?: unknown };
				const rawId = typeof body.conversationId === "string" ? body.conversationId : "";
				const conversationId = resolveId(rawId);
				const params =
					body.params !== null && typeof body.params === "object" && !Array.isArray(body.params)
						? (body.params as CanvasActionParams)
						: {};
				const result = await executeCanvasAction(options.canvasPort(), conversationId, params);
				res.status(result.ok ? 200 : 400).json(result);
			});

			app.post(`${ROUTE_BASE}/bg`, express.json({ limit: "256kb" }), async (req, res) => {
				if (!authorized(req.socket.remoteAddress, req.header("x-pop-canvas-token"))) {
					res.status(403).json({ ok: false, text: "forbidden" });
					return;
				}
				const body = (req.body ?? {}) as { conversationId?: unknown; params?: unknown };
				const rawId = typeof body.conversationId === "string" ? body.conversationId : "";
				const conversationId = resolveId(rawId);
				const params =
					body.params !== null && typeof body.params === "object" && !Array.isArray(body.params)
						? (body.params as BackgroundTaskActionParams)
						: {};
				const workspace = options.workspaceOf?.(conversationId) ?? process.cwd();
				const result = await executeBackgroundTaskAction(
					options.backgroundTasksPort?.() ?? null,
					conversationId,
					workspace,
					params,
				);
				res.status(result.ok ? 200 : 400).json(result);
			});

			app.post(`${ROUTE_BASE}/settings`, express.json({ limit: "256kb" }), async (req, res) => {
				if (!authorized(req.socket.remoteAddress, req.header("x-pop-canvas-token"))) {
					res.status(403).json({ ok: false, text: "forbidden" });
					return;
				}
				const body = (req.body ?? {}) as { params?: unknown };
				const params =
					body.params !== null && typeof body.params === "object" && !Array.isArray(body.params)
						? (body.params as SettingsActionParams)
						: {};
				const result = await executeSettingsAction(options.settingsPort?.() ?? null, params);
				res.status(result.ok ? 200 : 400).json(result);
			});
		},

		mcpServersFor(conversationId) {
			const trimmed = conversationId.trim();
			const port = options.port();
			if (!trimmed || !Number.isFinite(port) || port <= 0) return [];
			const scriptPath = resolveStdioScriptPath();
			return [
				{
					name: "pop-canvas",
					command: process.execPath,
					args: [scriptPath],
					env: [
						{ name: "POP_AGENT_CANVAS_URL", value: `http://127.0.0.1:${port}${ROUTE_BASE}` },
						{ name: "POP_AGENT_CANVAS_TOKEN", value: token },
						{ name: "POP_AGENT_CANVAS_CONVERSATION_ID", value: trimmed },
					],
				},
			];
		},

		aliasConversation(fromId, toId) {
			const a = fromId.trim();
			const b = toId.trim();
			if (a !== "" && b !== "" && a !== b) {
				aliases.set(a, b);
				if (aliases.size > 500) {
					const oldest = aliases.keys().next().value;
					if (oldest) aliases.delete(oldest);
				}
			}
		},
	};
}
