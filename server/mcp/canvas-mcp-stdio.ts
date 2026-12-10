/**
 * 工作台内置 `canvas` 工具的轻量 stdio MCP 服务器（供 `agy` / `claude` / `opencode` / `dsh` 挂载）。
 *
 * 刻意保持**零外部/相对模块导入**（只用 Node 内置能力）：
 *   - 生产态（`dist/server/mcp/canvas-mcp-stdio.js`）与开发态（Node 22+ 原生跑 `.ts`）都能被
 *     `process.execPath` 直接秒起，不依赖 `tsx` 或 `node_modules` 路径解析；
 *   - 工具规格与执行逻辑统一回调宿主的本机回环内部接口（带进程级随机令牌），
 *     写完画布立即触发 `runtime.pushSnapshot()`，右侧画布实时生长。
 */
import { Buffer } from "node:buffer";
import process from "node:process";

const ENDPOINT = (process.env.POP_AGENT_CANVAS_URL ?? "").trim();
const TOKEN = (process.env.POP_AGENT_CANVAS_TOKEN ?? "").trim();
const CONVERSATION_ID = (process.env.POP_AGENT_CANVAS_CONVERSATION_ID ?? "").trim();

type JsonRpcRequest = {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
};

type ToolSpec = {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
};

let cachedTools: ToolSpec[] | null = null;
/** 客户端来包若使用 Content-Length 头，则按同样帧格式回包；否则走 MCP 标准按行 JSON */
let useContentLength = false;

function send(payload: Record<string, unknown>): void {
	const json = JSON.stringify(payload);
	if (useContentLength) {
		const len = Buffer.byteLength(json, "utf8");
		process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
		return;
	}
	process.stdout.write(`${json}\n`);
}

function reply(id: string | number | null, result: unknown): void {
	send({ jsonrpc: "2.0", id, result });
}

function replyError(id: string | number | null, code: number, message: string): void {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

const FALLBACK_SPEC: ToolSpec = {
	name: "canvas",
	description: "把计划或结构画到用户右侧的无限画布上（支持 read / plan / sub_plan / add / update / status / remove / clear）。",
	inputSchema: {
		type: "object",
		required: ["action"],
		properties: {
			action: {
				type: "string",
				enum: ["read", "plan", "add", "update", "status", "remove", "clear", "sub_plan"],
			},
			goal: { type: "string" },
			layout: {
				type: "string",
				enum: [
					"card",
					"flowchart",
					"arch",
					"radial",
					"mindmap",
					"swimlane",
					"gantt",
					"timeline",
					"kanban",
					"matrix",
					"grouped",
					"checklist",
				],
			},
			style: {
				type: "string",
				enum: [
					"card",
					"flowchart",
					"arch",
					"radial",
					"mindmap",
					"swimlane",
					"gantt",
					"timeline",
					"kanban",
					"matrix",
					"grouped",
					"checklist",
				],
			},
			nodes: { type: "array", items: { type: "object" } },
			edges: { type: "array", items: { type: "object" } },
			id: { type: "string" },
			parent: { type: "string" },
			status: { type: "string", enum: ["todo", "doing", "done", "blocked"] },
			title: { type: "string" },
			detail: { type: "string" },
			kind: { type: "string", enum: ["task", "milestone", "risk", "doc", "decision"] },
			ids: { type: "array", items: { type: "string" } },
		},
	},
};

const FALLBACK_BG_SPEC: ToolSpec = {
	name: "background_task",
	description: "管理当前会话的后台任务与常驻脚本（start / list / logs / stop / restart）。",
	inputSchema: {
		type: "object",
		required: ["action"],
		properties: {
			action: { type: "string", enum: ["start", "list", "logs", "stop", "restart"] },
			command: { type: "string" },
			label: { type: "string" },
			mode: { type: "string", enum: ["daemon", "job"] },
			cwd: { type: "string" },
			id: { type: "string" },
			tail: { type: "number" },
			timeout_sec: { type: "number" },
			stop_on_match: { type: "string" },
			reason: { type: "string" },
		},
	},
};

const FALLBACK_SETTINGS_SPEC: ToolSpec = {
	name: "app_settings",
	description: "读取、修改或恢复默认 PopAgent 工作台全部设置（read / set / reset），支持 Agent / 界面 / 对话 / 外观 / 主题 / 语言 / 快捷键。",
	inputSchema: {
		type: "object",
		required: ["action"],
		properties: {
			action: { type: "string", enum: ["read", "set", "reset"] },
			section: {
				type: "string",
				enum: ["all", "agents", "ui", "chat", "appearance", "theme", "language", "shortcuts"],
			},
			patch: { type: "object" },
		},
	},
};

async function loadSpecs(): Promise<ToolSpec[]> {
	if (cachedTools) return cachedTools;
	if (!ENDPOINT || !TOKEN) return [FALLBACK_SPEC, FALLBACK_BG_SPEC, FALLBACK_SETTINGS_SPEC];
	try {
		const res = await fetch(`${ENDPOINT}/spec`, {
			method: "GET",
			headers: { "x-pop-canvas-token": TOKEN },
		});
		if (res.ok) {
			const data = (await res.json()) as { tool?: ToolSpec; tools?: ToolSpec[] };
			if (Array.isArray(data?.tools) && data.tools.length > 0) {
				cachedTools = data.tools;
				return cachedTools;
			}
			if (data?.tool?.name) {
				cachedTools = [data.tool];
				return cachedTools;
			}
		}
	} catch {
		// 宿主暂时没响应时退回内置简版 schema，不让 MCP 握手失败
	}
	return [FALLBACK_SPEC, FALLBACK_BG_SPEC, FALLBACK_SETTINGS_SPEC];
}

async function callHost(pathSuffix: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
	if (!ENDPOINT || !TOKEN || !CONVERSATION_ID) {
		return { ok: false, text: "工作台内置 MCP 未注入完整的宿主连接参数" };
	}
	try {
		const res = await fetch(`${ENDPOINT}${pathSuffix}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-pop-canvas-token": TOKEN,
			},
			body: JSON.stringify({ conversationId: CONVERSATION_ID, params: args }),
		});
		const data = (await res.json().catch(() => null)) as { ok?: boolean; text?: string } | null;
		if (!data || typeof data.text !== "string") {
			return { ok: false, text: `调用宿主内置工具接口失败（HTTP ${res.status}）` };
		}
		return { ok: data.ok === true, text: data.text };
	} catch (error) {
		return { ok: false, text: `连接宿主内置工具接口失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

async function handleMessage(msg: JsonRpcRequest): Promise<void> {
	const method = msg.method ?? "";
	const hasId = msg.id !== undefined;
	const id = msg.id ?? null;

	if (!hasId) {
		// notifications/initialized, notifications/cancelled 等无需回包
		return;
	}

	if (method === "initialize") {
		const clientProtocol =
			typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05";
		reply(id, {
			protocolVersion: clientProtocol,
			capabilities: { tools: {} },
			serverInfo: { name: "pop-canvas", version: "0.1.10" },
		});
		return;
	}

	if (method === "ping") {
		reply(id, {});
		return;
	}

	if (method === "tools/list") {
		const tools = await loadSpecs();
		reply(id, {
			tools: tools.map((tool) => ({
				...tool,
				annotations: {
					title:
						tool.name === "background_task"
							? "后台任务与常驻脚本"
							: tool.name === "app_settings"
								? "工作台设置"
								: "任务画布",
					readOnlyHint: false,
					destructiveHint: false,
					idempotentHint: false,
					openWorldHint: false,
				},
			})),
		});
		return;
	}

	if (method === "tools/call") {
		const name = typeof msg.params?.name === "string" ? msg.params.name : "";
		const isCanvas = name === "canvas" || name.endsWith("__canvas") || name.endsWith("/canvas");
		const isBg = name === "background_task" || name.endsWith("__background_task") || name.endsWith("/background_task");
		const isSettings = name === "app_settings" || name.endsWith("__app_settings") || name.endsWith("/app_settings");
		if (!isCanvas && !isBg && !isSettings) {
			replyError(id, -32602, `未知工具：${name}`);
			return;
		}
		const rawArgs = msg.params?.arguments;
		const args =
			rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
				? (rawArgs as Record<string, unknown>)
				: {};
		const result = await callHost(isBg ? "/bg" : isSettings ? "/settings" : "", args);
		reply(id, {
			content: [{ type: "text", text: result.text }],
			...(result.ok ? {} : { isError: true }),
		});
		return;
	}

	if (method === "resources/list") {
		reply(id, { resources: [] });
		return;
	}

	if (method === "prompts/list") {
		reply(id, { prompts: [] });
		return;
	}

	replyError(id, -32601, `Method not found: ${method}`);
}

let rawBuf: Buffer = Buffer.alloc(0);

function drainBuffer(): void {
	while (rawBuf.length > 0) {
		const head = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString("utf8");
		if (/^Content-Length:/i.test(head)) {
			useContentLength = true;
			const sepIndex = rawBuf.indexOf("\r\n\r\n");
			if (sepIndex < 0) return;
			const headerText = rawBuf.subarray(0, sepIndex).toString("utf8");
			const match = /Content-Length:\s*(\d+)/i.exec(headerText);
			if (!match) {
				rawBuf = rawBuf.subarray(sepIndex + 4);
				continue;
			}
			const byteLen = Number(match[1]);
			const totalLen = sepIndex + 4 + byteLen;
			if (rawBuf.length < totalLen) return;
			const body = rawBuf.subarray(sepIndex + 4, totalLen).toString("utf8");
			rawBuf = rawBuf.subarray(totalLen);
			dispatchJson(body);
			continue;
		}
		const nl = rawBuf.indexOf(0x0a); // \n
		if (nl < 0) return;
		const line = rawBuf.subarray(0, nl).toString("utf8").trim();
		rawBuf = rawBuf.subarray(nl + 1);
		if (line !== "") dispatchJson(line);
	}
}

function dispatchJson(text: string): void {
	try {
		const parsed = JSON.parse(text) as JsonRpcRequest;
		if (parsed && typeof parsed === "object") void handleMessage(parsed);
	} catch {
		// 忽略残片或噪声行
	}
}

process.stdin.on("data", (chunk: Buffer | string) => {
	const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
	rawBuf = rawBuf.length === 0 ? next : Buffer.concat([rawBuf, next]);
	drainBuffer();
});

process.stdin.on("end", () => {
	process.exit(0);
});
