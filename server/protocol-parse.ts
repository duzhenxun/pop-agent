/**
 * 协议的输入校验（从 protocol.ts 拆出：400 行护栏 + 职责分离）。
 * 纯函数、无副作用：只做**形状**校验；业务级规则在各自模块里。
 */
import type { ApprovalDecision, AttachmentRef, ClientRequest, ClientRequestType, SettingsView } from "./protocol.js";
import { normalizeWorkspacePath } from "./util/paths.js";

// ---------------------------------------------------------------------------

/** 这个服务端版本认识这条请求吗？（用来把"不认识"和"载荷不对"分开报） */
export function isKnownRequestType(type: unknown): type is ClientRequestType {
	return typeof type === "string" && (REQUEST_TYPES as readonly string[]).includes(type);
}

export const REQUEST_TYPES = [
	"set_engine",
	"verify_with_engines",
	"refresh_resources",
	"refresh_actions",
	"send_message",
	"interrupt",
	"rename_session",
	"suggest_title",
	"approve",
	"get_state",
	"new_chat",
	"persist_conversation",
	"close_ephemeral",
	"clear_handoff",
	"group_control",
	"fork_session",
	"switch_conversation",
	"move_session",
	"canvas_set_status",
	"canvas_delete",
	"canvas_move",
	"canvas_link",
	"canvas_unlink",
	"canvas_curve",
	"canvas_start_node",
	"canvas_update_node",
	"canvas_undo",
	"canvas_redo",
	"canvas_suggest",
	"set_settings",
	"set_model",
	"set_approval_mode",
	"list_providers",
	"upsert_provider",
	"delete_provider",
	"test_provider",
	"set_thinking_level",
	"update_model",
	"remove_model",
	"cancel_queued",
	"set_enabled_models",
	"save_subagent_profile",
	"delete_subagent_profile",
	"set_subagent_settings",
	"interrupt_subagent",
	"steer_subagent",
] as const satisfies readonly ClientRequestType[];

/**
 * 编译期护栏：`ClientRequest` 里新加了一种请求、却忘了往上面那张清单里加，这一行就编译不过。
 *
 * 为什么需要它：清单是手工维护的，只改 `protocol.ts` 的联合类型 + ws 的 switch 也能过 tsc，
 * 但请求在**进入 switch 之前**就先被 `isKnownRequestType` 判掉了 —— 前端收到的是
 * 「这个版本不认识这条请求，重启一下就好」，看着像没重启，其实代码里就缺这一行。
 * （2026-11-26：`canvas_link` / `canvas_unlink` 就是这么翻车的。）
 */
export const REQUEST_TYPES_COMPLETE: Exclude<ClientRequestType, (typeof REQUEST_TYPES)[number]> extends never
	? true
	: never = true;
const DECISIONS: ApprovalDecision[] = ["once", "always", "deny"];

function isAttachmentRef(value: unknown): value is AttachmentRef {
	if (!isRecord(value)) return false;
	const { id, kind, name, mime, bytes } = value;
	return (
		nonEmptyString(id) &&
		(kind === "image" || kind === "file") &&
		typeof name === "string" &&
		typeof mime === "string" &&
		typeof bytes === "number"
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** 连线的端点可落在卡片的四条边上 */
function sideOf(value: unknown): "top" | "right" | "bottom" | "left" | null {
	return value === "top" || value === "right" || value === "bottom" || value === "left" ? value : null;
}

/** 锚点沿边偏移：合法值夹在 [0.05, 0.95]；null 表示显式复位到中点 */
function edgeOffsetOf(value: unknown): number | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.round(Math.max(0.05, Math.min(0.95, value)) * 1000) / 1000;
}

/** 画布写操作的公共校验：会话 id 必须是字符串，节点 id 只收安全字符（与 canvas.ts 一致） */
const CANVAS_NODE_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** 节点类型白名单，与 `session/canvas.ts` 的 `KINDS` 保持一致（`task` 是默认值，落盘时不写） */
const CANVAS_KINDS: readonly string[] = ["task", "milestone", "risk", "doc", "decision"];

/** 可选 parent（= 子计划挂在哪一步下面）；不传就是主图 */
function optionalParent(value: unknown): { ok: boolean; parent?: string } {
	if (value === undefined) return { ok: true };
	if (!nonEmptyString(value)) return { ok: false };
	const trimmed = value.trim();
	if (!CANVAS_NODE_ID.test(trimmed)) return { ok: false };
	return { ok: true, parent: trimmed };
}

function canvasIds(value: unknown, max: number): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
	const ids: string[] = [];
	for (const each of value) {
		if (!nonEmptyString(each)) return null;
		const trimmed = each.trim();
		if (!CANVAS_NODE_ID.test(trimmed)) return null;
		ids.push(trimmed);
	}
	return ids;
}

/**
 * 解析并校验一条上行请求。返回 null 表示「不是合法请求」，
 * 调用方负责回 `protocol.unknown_type` / `protocol.bad_payload`。
 */
export function parseClientRequest(raw: unknown): ClientRequest | null {
	if (!isRecord(raw)) return null;
	const { id, type } = raw;
	if (!nonEmptyString(id) || !nonEmptyString(type)) return null;
	if (!isKnownRequestType(type)) return null;

	if (type === "get_state") return { id, type: "get_state" };
	if (type === "new_chat") {
		const payload = isRecord(raw.payload) ? raw.payload : null;
		// workspace 必须在这个入口就归一化（见 normalizeWorkspacePath 的注释：尾斜杠会变成两个项目）
		const workspace =
			payload && nonEmptyString(payload.workspace) ? normalizeWorkspacePath(payload.workspace) : undefined;
		const model = payload && nonEmptyString(payload.model) ? payload.model.trim() : undefined;
		// 只认显式 `true`：临时会话是个「不能默认开」的模式（消息不落盘）
		const ephemeral = payload?.ephemeral === true;
		const commander = payload?.commander === true;
		const botId = payload && nonEmptyString(payload.botId) ? payload.botId.trim() : undefined;
		const groupId = !botId && payload && nonEmptyString(payload.groupId) ? payload.groupId.trim() : undefined;
		const setAsPrimary = payload?.setAsPrimary === true;
		const next: {
			workspace?: string;
			model?: string;
			ephemeral?: boolean;
			commander?: boolean;
			botId?: string;
			groupId?: string;
			setAsPrimary?: boolean;
		} = {
			...(workspace ? { workspace } : {}),
			...(model ? { model } : {}),
			...(ephemeral ? { ephemeral } : {}),
			...(commander ? { commander } : {}),
			...(botId ? { botId } : {}),
			...(groupId ? { groupId } : {}),
			...((botId || groupId) && setAsPrimary ? { setAsPrimary } : {}),
		};
		return Object.keys(next).length > 0 ? { id, type: "new_chat", payload: next } : { id, type: "new_chat" };
	}

	if (type === "persist_conversation") {
		const conversationId =
			isRecord(raw.payload) && nonEmptyString(raw.payload.conversationId) ? raw.payload.conversationId : "";
		return conversationId === "" ? null : { id, type: "persist_conversation", payload: { conversationId } };
	}

	if (type === "close_ephemeral") {
		const conversationId =
			isRecord(raw.payload) && nonEmptyString(raw.payload.conversationId) ? raw.payload.conversationId : "";
		return conversationId === "" ? null : { id, type: "close_ephemeral", payload: { conversationId } };
	}

	if (type === "clear_handoff") {
		const conversationId =
			isRecord(raw.payload) && nonEmptyString(raw.payload.conversationId) ? raw.payload.conversationId : "";
		return conversationId === "" ? null : { id, type: "clear_handoff", payload: { conversationId } };
	}

	if (type === "group_control") {
		if (!isRecord(raw.payload) || !nonEmptyString(raw.payload.conversationId)) return null;
		const action = raw.payload.action;
		if (action !== "continue_handoff" && action !== "dismiss") return null;
		const sourceMessageId = nonEmptyString(raw.payload.sourceMessageId)
			? raw.payload.sourceMessageId.trim()
			: undefined;
		return {
			id,
			type: "group_control",
			payload: {
				conversationId: raw.payload.conversationId.trim(),
				action,
				...(sourceMessageId ? { sourceMessageId } : {}),
			},
		};
	}

	if (type === "fork_session") {
		if (!isRecord(raw.payload)) return null;
		const { conversationId, messageId, startMessageId, targetEngine, selectedTurns } = raw.payload;
		if (!nonEmptyString(conversationId)) return null;
		// messageId / startMessageId / targetEngine 均可缺省；给了就必须是非空串
		if (messageId !== undefined && !nonEmptyString(messageId)) return null;
		if (startMessageId !== undefined && !nonEmptyString(startMessageId)) return null;
		// targetEngine 是引擎注册名：先去空白再判空（`nonEmptyString` 不拦纯空白，"   " 会变成空引擎名）
		const engineName = typeof targetEngine === "string" ? targetEngine.trim() : targetEngine;
		if (engineName !== undefined && !nonEmptyString(engineName)) return null;
		// selectedTurns（可选）：非空的非负整数数组，自动去重并升序排列
		let parsedTurns: number[] | undefined;
		if (selectedTurns !== undefined) {
			if (!Array.isArray(selectedTurns) || selectedTurns.length === 0) return null;
			const set = new Set<number>();
			for (const item of selectedTurns) {
				if (typeof item !== "number" || !Number.isInteger(item) || item < 0) return null;
				set.add(item);
			}
			parsedTurns = [...set].sort((a, b) => a - b);
		}
		return {
			id,
			type: "fork_session",
			payload: {
				conversationId,
				...(messageId === undefined ? {} : { messageId }),
				...(startMessageId === undefined ? {} : { startMessageId }),
				...(engineName === undefined ? {} : { targetEngine: engineName }),
				...(parsedTurns === undefined ? {} : { selectedTurns: parsedTurns }),
			},
		};
	}

	if (type === "refresh_actions") {
		const payload = isRecord(raw.payload) ? raw.payload : undefined;
		const conversationId = payload && nonEmptyString(payload.conversationId) ? payload.conversationId : undefined;
		const rawCount = payload?.count;
		const count =
			typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 5
				? rawCount
				: undefined;
		return {
			id,
			type: "refresh_actions",
			...(conversationId || count
				? { payload: { ...(conversationId ? { conversationId } : {}), ...(count ? { count } : {}) } }
				: {}),
		};
	}
	// 这两个请求的 provider 在**顶层**（老的形状），也容忍放进 payload 里
	if (type === "delete_provider" || type === "test_provider") {
		const source = isRecord(raw.payload) ? raw.payload.provider : undefined;
		const rawProvider = typeof raw.provider === "string" ? raw.provider : source;
		const provider = typeof rawProvider === "string" ? rawProvider.trim() : "";
		if (provider === "") return null;
		return type === "delete_provider"
			? { id, type: "delete_provider", provider }
			: { id, type: "test_provider", provider };
	}

	// list_providers 不需要 payload（前端 `requestProviders()` 就是 {id, type}）。
	// 这个早返回必须在下面的「payload 必须是对象」之前，否则每次刷新 provider 列表都会被判 bad_payload。
	if (type === "list_providers") return { id, type: "list_providers" };

	const payload = raw.payload;
	if (!isRecord(payload)) return null;

	if (type === "send_message") {
		// 附件只校验形状（id/kind/name/mime/bytes）：真正的文件校验在服务端读回时做
		const attachments = Array.isArray(payload.attachments)
			? payload.attachments.filter(isAttachmentRef).slice(0, 5)
			: undefined;
		if (!nonEmptyString(payload.text) && !attachments?.length) return null;
		return {
			id,
			type: "send_message",
			payload: {
				text: String(payload.text ?? ""),
				...(payload.mode === "queue" || payload.mode === "steer" ? { mode: payload.mode } : {}),
				...(attachments?.length ? { attachments } : {}),
			},
		};
	}

	if (type === "verify_with_engines") {
		if (!Array.isArray(payload.engines)) return null;
		const engines = payload.engines
			.filter((item): item is string => typeof item === "string" && item.trim() !== "")
			.map((item) => item.trim())
			.slice(0, 8);
		if (engines.length === 0) return null;
		const tasks = Array.isArray(payload.tasks)
			? payload.tasks
					.filter((item): item is Record<string, unknown> => isRecord(item) && nonEmptyString(item.engine))
					.map((item) => ({
						engine: (item.engine as string).trim(),
						...(typeof item.instruction === "string" ? { instruction: item.instruction } : {}),
						...(typeof item.titleHint === "string" && item.titleHint.trim() !== ""
							? { titleHint: item.titleHint.trim() }
							: {}),
					}))
					.slice(0, 8)
			: undefined;
		const instruction = typeof payload.instruction === "string" ? payload.instruction : undefined;
		const rawText = typeof payload.rawText === "string" ? payload.rawText : undefined;
		const conversationId = nonEmptyString(payload.conversationId) ? payload.conversationId.trim() : undefined;
		const workspace = nonEmptyString(payload.workspace) ? normalizeWorkspacePath(payload.workspace) : undefined;
		const mode = payload.mode === "verify" || payload.mode === "pk" ? payload.mode : undefined;
		const ephemeral = payload.ephemeral === true ? true : undefined;
		const attachments = Array.isArray(payload.attachments)
			? payload.attachments.filter(isAttachmentRef).slice(0, 5)
			: undefined;
		return {
			id,
			type: "verify_with_engines",
			payload: {
				engines,
				...(tasks && tasks.length > 0 ? { tasks } : {}),
				...(instruction !== undefined ? { instruction } : {}),
				...(rawText !== undefined ? { rawText } : {}),
				...(conversationId ? { conversationId } : {}),
				...(workspace ? { workspace } : {}),
				...(mode ? { mode } : {}),
				...(ephemeral ? { ephemeral } : {}),
				...(attachments?.length ? { attachments } : {}),
			},
		};
	}

	if (type === "upsert_provider") {
		// 细节校验在 providers/validate.ts（这里只做形状校验，避免协议层重复实现业务规则）
		if (!isRecord(payload)) return null;
		const models = Array.isArray(payload.models) ? payload.models : null;
		if (models === null) return null;
		return {
			id,
			type: "upsert_provider",
			payload: {
				provider: String(payload.provider ?? ""),
				baseUrl: String(payload.baseUrl ?? ""),
				...(typeof payload.api === "string" ? { api: payload.api } : {}),
				...(typeof payload.apiKey === "string" ? { apiKey: payload.apiKey } : {}),
				...(typeof payload.previousProvider === "string" && payload.previousProvider.trim() !== ""
					? { previousProvider: payload.previousProvider.trim() }
					: {}),
				...(isRecord(payload.headers)
					? {
							headers: Object.fromEntries(
								Object.entries(payload.headers).filter(([, value]) => typeof value === "string"),
							) as Record<string, string>,
						}
					: {}),
				models: models.map((item) =>
					isRecord(item)
						? { id: String(item.id ?? ""), ...(typeof item.name === "string" ? { name: item.name } : {}) }
						: { id: "" },
				),
			},
		};
	}

	if (type === "update_model") {
		if (!isRecord(payload)) return null;
		const provider = typeof payload.provider === "string" ? payload.provider.trim() : "";
		const model = isRecord(payload.model) ? payload.model : null;
		if (provider === "" || model === null) return null;
		return { id, type: "update_model", payload: { provider, model } };
	}

	if (type === "remove_model") {
		const provider = typeof payload?.provider === "string" ? payload.provider.trim() : "";
		const modelId = typeof payload?.modelId === "string" ? payload.modelId.trim() : "";
		return provider === "" || modelId === "" ? null : { id, type: "remove_model", payload: { provider, modelId } };
	}

	if (type === "set_enabled_models") {
		const provider = typeof payload?.provider === "string" ? payload.provider.trim() : "";
		if (provider === "" || typeof payload?.enabled !== "boolean") return null;
		const modelId =
			typeof payload?.modelId === "string" && payload.modelId.trim() !== "" ? payload.modelId.trim() : undefined;
		return {
			id,
			type: "set_enabled_models",
			payload: { provider, enabled: payload.enabled, ...(modelId ? { modelId } : {}) },
		};
	}

	if (type === "cancel_queued") {
		const queueId = typeof payload?.queueId === "string" ? payload.queueId.trim() : "";
		return queueId === "" ? null : { id, type: "cancel_queued", payload: { queueId } };
	}

	if (type === "set_thinking_level") {
		const level = typeof payload?.level === "string" ? payload.level.trim() : "";
		return level === "" ? null : { id, type: "set_thinking_level", payload: { level } };
	}

	if (type === "set_approval_mode") {
		const mode = payload.mode;
		if (mode !== "ask" && mode !== "allow") return null;
		// 会话 id 可省略（老客户端）：给了就必须是字符串，别的形状当非法请求
		const conversationId = payload.conversationId;
		if (conversationId !== undefined && !nonEmptyString(conversationId)) return null;
		return {
			id,
			type: "set_approval_mode",
			payload: typeof conversationId === "string" ? { mode, conversationId: conversationId.trim() } : { mode },
		};
	}

	if (type === "canvas_set_status") {
		const conversationId = payload.conversationId;
		const nodeId = payload.nodeId;
		const status = payload.status;
		if (!nonEmptyString(conversationId) || !nonEmptyString(nodeId)) return null;
		if (!CANVAS_NODE_ID.test(nodeId.trim())) return null;
		if (status !== "todo" && status !== "doing" && status !== "done" && status !== "blocked") return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_set_status",
			payload: {
				conversationId: conversationId.trim(),
				nodeId: nodeId.trim(),
				status,
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	if (type === "canvas_delete") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		const ids = canvasIds(payload.ids, 40);
		if (ids === null) return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_delete",
			payload: {
				conversationId: conversationId.trim(),
				ids,
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	if (type === "canvas_suggest") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		const ids = canvasIds(payload.nodeIds, 20);
		if (ids === null) return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_suggest",
			payload: {
				conversationId: conversationId.trim(),
				nodeIds: ids,
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	if (type === "canvas_update_node") {
		const conversationId = payload.conversationId;
		const nodeId = payload.nodeId;
		if (!nonEmptyString(conversationId) || !nonEmptyString(nodeId)) return null;
		if (!CANVAS_NODE_ID.test(nodeId.trim())) return null;
		const title = payload.title;
		const detail = payload.detail;
		/**
		 * 改**类型**（风险 / 决策卡处理完想换回普通任务）走的是同一条请求，只带 kind、
		 * 不带标题说明。原来这里只认 title/detail，前端发 `{ kind }` 会被当成坏载荷 ——
		 * 表现就是「换个类型报 protocol.bad_payload」。（2026-12-02）
		 */
		const kind = payload.kind;
		if (title !== undefined && typeof title !== "string") return null;
		if (detail !== undefined && typeof detail !== "string") return null;
		if (kind !== undefined && !(typeof kind === "string" && CANVAS_KINDS.includes(kind.trim()))) return null;
		if (title === undefined && detail === undefined && kind === undefined) return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_update_node",
			payload: {
				conversationId: conversationId.trim(),
				nodeId: nodeId.trim(),
				...(typeof title === "string" ? { title } : {}),
				...(typeof detail === "string" ? { detail } : {}),
				...(typeof kind === "string" ? { kind: kind.trim() } : {}),
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	if (type === "canvas_start_node") {
		const conversationId = payload.conversationId;
		const nodeId = payload.nodeId;
		if (!nonEmptyString(conversationId) || !nonEmptyString(nodeId)) return null;
		if (!CANVAS_NODE_ID.test(nodeId.trim())) return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_start_node",
			payload: {
				conversationId: conversationId.trim(),
				nodeId: nodeId.trim(),
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	if (type === "canvas_move") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		const raw = payload.moves;
		if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) return null;
		const moves: { id: string; x: number; y: number }[] = [];
		for (const each of raw) {
			const entry = each as { id?: unknown; x?: unknown; y?: unknown } | null;
			if (entry === null || typeof entry !== "object") return null;
			const nodeId = entry.id;
			if (!nonEmptyString(nodeId) || !CANVAS_NODE_ID.test(nodeId.trim())) return null;
			const x = entry.x;
			const y = entry.y;
			if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
			// 坐标限一下：一个 NaN/Infinity 就能让画布上的节点飞到天上去
			moves.push({ id: nodeId.trim(), x: Math.max(-100000, Math.min(100000, x)), y: Math.max(-100000, Math.min(100000, y)) });
		}
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_move",
			payload: {
				conversationId: conversationId.trim(),
				moves,
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	// 用户手画/调整依赖线：两端都是节点 id（和 canvas_move 里的 id 同一条规矩），自己连自己一律不收
	if (type === "canvas_link" || type === "canvas_unlink") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		const from = payload.from;
		const to = payload.to;
		if (!nonEmptyString(from) || !nonEmptyString(to)) return null;
		const fromId = from.trim();
		const toId = to.trim();
		if (!CANVAS_NODE_ID.test(fromId) || !CANVAS_NODE_ID.test(toId) || fromId === toId) return null;
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		if (type === "canvas_unlink") {
			return {
				id,
				type: "canvas_unlink",
				payload: {
					conversationId: conversationId.trim(),
					from: fromId,
					to: toId,
					...(parent.parent === undefined ? {} : { parent: parent.parent }),
				},
			};
		}
		const fromSide = payload.fromSide === null ? null : sideOf(payload.fromSide);
		const toSide = payload.toSide === null ? null : sideOf(payload.toSide);
		const fromOffset = edgeOffsetOf(payload.fromOffset);
		const toOffset = edgeOffsetOf(payload.toOffset);
		const resetCurve = payload.resetCurve === true ? true : undefined;
		let replaceFrom: string | undefined;
		let replaceTo: string | undefined;
		if (payload.replaceFrom !== undefined || payload.replaceTo !== undefined) {
			if (!nonEmptyString(payload.replaceFrom) || !nonEmptyString(payload.replaceTo)) return null;
			const rf = payload.replaceFrom.trim();
			const rt = payload.replaceTo.trim();
			if (!CANVAS_NODE_ID.test(rf) || !CANVAS_NODE_ID.test(rt) || rf === rt) return null;
			replaceFrom = rf;
			replaceTo = rt;
		}
		return {
			id,
			type: "canvas_link",
			payload: {
				conversationId: conversationId.trim(),
				from: fromId,
				to: toId,
				...(payload.fromSide === null ? { fromSide: null } : fromSide === null ? {} : { fromSide }),
				...(payload.toSide === null ? { toSide: null } : toSide === null ? {} : { toSide }),
				...(fromOffset === undefined ? {} : { fromOffset }),
				...(toOffset === undefined ? {} : { toOffset }),
				...(resetCurve === undefined ? {} : { resetCurve }),
				...(replaceFrom === undefined ? {} : { replaceFrom, replaceTo }),
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	// 拖线的弧度：`curve: null` = 复位成默认形状
	if (type === "canvas_curve") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		const from = payload.from;
		const to = payload.to;
		if (!nonEmptyString(from) || !nonEmptyString(to)) return null;
		const fromId = from.trim();
		const toId = to.trim();
		if (!CANVAS_NODE_ID.test(fromId) || !CANVAS_NODE_ID.test(toId) || fromId === toId) return null;
		let curve: { dx: number; dy: number } | null = null;
		const raw = payload.curve;
		if (raw !== null && raw !== undefined) {
			if (!isRecord(raw)) return null;
			const { dx, dy } = raw;
			if (typeof dx !== "number" || typeof dy !== "number") return null;
			if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
			// 和 canvas.ts 的 CURVE_LIMIT 一致：再大的偏移只会把线甩到屏幕外
			const clamp = (value: number) => Math.max(-4000, Math.min(4000, value));
			curve = { dx: clamp(dx), dy: clamp(dy) };
		}
		const parent = optionalParent(payload.parent);
		if (!parent.ok) return null;
		return {
			id,
			type: "canvas_curve",
			payload: {
				conversationId: conversationId.trim(),
				from: fromId,
				to: toId,
				curve,
				...(parent.parent === undefined ? {} : { parent: parent.parent }),
			},
		};
	}

	/**
	 * 画布撤回 / 前进：只要一个会话 id。
	 *
	 * 这两个类型一直在 `CLIENT_REQUEST_TYPES` 白名单里，但**这里漏了分支**，于是每条请求都
	 * 掉到末尾返回 null，服务端回 `protocol.bad_payload` —— 撤回按钮和 ⌘Z 从来没通过过
	 * （用户 2026-11-27 报的「回放功能不好用」，控制台就是这个错）。
	 */
	if (type === "canvas_undo" || type === "canvas_redo") {
		const conversationId = payload.conversationId;
		if (!nonEmptyString(conversationId)) return null;
		return type === "canvas_undo"
			? { id, type: "canvas_undo", payload: { conversationId: conversationId.trim() } }
			: { id, type: "canvas_redo", payload: { conversationId: conversationId.trim() } };
	}

	if (type === "set_engine") {
		// 引擎名只做形状校验；「是不是注册过的引擎」由目录判断（未知名字要回一条可读错误）
		return nonEmptyString(payload.engine) ? { id, type: "set_engine", payload: { engine: payload.engine } } : null;
	}
	if (type === "set_model") {
		if (!nonEmptyString(payload.modelId)) return null;
		const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
		return {
			id,
			type: "set_model",
			payload: conversationId ? { modelId: payload.modelId, conversationId } : { modelId: payload.modelId },
		};
	}
	if (type === "set_settings") {
		// 结构有意放宽：真正的归一化在服务端 settings 模块（超长/重复/条数都在那里收敛）
		return { id, type: "set_settings", payload: payload as Partial<SettingsView> };
	}
	if (type === "switch_conversation") {
		return nonEmptyString(payload.conversationId)
			? { id, type: "switch_conversation", payload: { conversationId: payload.conversationId } }
			: null;
	}
	if (type === "move_session") {
		const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
		// 同理：搬家目标也要归一化，否则搬完新项目里会多出一个「同名不同 key」的组
		const workspace = typeof payload.workspace === "string" ? normalizeWorkspacePath(payload.workspace) : "";
		return conversationId !== "" && workspace !== ""
			? { id, type: "move_session", payload: { conversationId, workspace } }
			: null;
	}
	if (type === "rename_session") {
		const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
		const title = typeof payload.title === "string" ? payload.title.replace(/\s+/g, " ").trim().slice(0, 60) : "";
		return conversationId === "" ? null : { id, type: "rename_session", payload: { conversationId, title } };
	}

	/**
	 * AI 起名：只接受一个会话 id（标题由服务端生成，客户端不能传）。
	 * 跟 `rename_session` 同一个校验风格 —— 空 id 直接判非法。
	 */
	if (type === "suggest_title") {
		const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
		return conversationId === "" ? null : { id, type: "suggest_title", payload: { conversationId } };
	}

	/** 刷新网页时重载资源：跟 `suggest_title` 一样只认一个非空会话 id；`force` 只收布尔 */
	if (type === "refresh_resources") {
		const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
		if (conversationId === "") return null;
		const force = typeof payload.force === "boolean" ? payload.force : undefined;
		return {
			id,
			type: "refresh_resources",
			payload: force === undefined ? { conversationId } : { conversationId, force },
		};
	}

	if (type === "delete_subagent_profile") {
		const profileId = typeof payload?.profileId === "string" ? payload.profileId.trim() : "";
		return profileId === "" ? null : { id, type: "delete_subagent_profile", payload: { profileId } };
	}

	if (type === "interrupt_subagent") {
		const runId = typeof payload?.runId === "string" ? payload.runId.trim() : "";
		return runId === "" ? null : { id, type: "interrupt_subagent", payload: { runId } };
	}

	if (type === "steer_subagent") {
		const runId = typeof payload?.runId === "string" ? payload.runId.trim() : "";
		const text = typeof payload?.text === "string" ? payload.text.trim() : "";
		if (runId === "" || text === "" || text.length > 4000) return null;
		return { id, type: "steer_subagent", payload: { runId, text } };
	}

	if (type === "set_subagent_settings") {
		const enabled = typeof payload?.enabled === "boolean" ? payload.enabled : undefined;
		const rawConcurrency = payload?.concurrency;
		const concurrency =
			typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency)
				? Math.min(12, Math.max(1, Math.round(rawConcurrency)))
				: undefined;
		const reusePinnedProfiles =
			typeof payload?.reusePinnedProfiles === "boolean" ? payload.reusePinnedProfiles : undefined;
		if (enabled === undefined && concurrency === undefined && reusePinnedProfiles === undefined) return null;
		return {
			id,
			type: "set_subagent_settings",
			payload: {
				...(enabled === undefined ? {} : { enabled }),
				...(concurrency === undefined ? {} : { concurrency }),
				...(reusePinnedProfiles === undefined ? {} : { reusePinnedProfiles }),
			},
		};
	}

	if (type === "save_subagent_profile") {
		// 只做形状校验：id 的合法性与「内置不能删」这些业务规则在 profile-store 里
		const profile = isRecord(payload?.profile) ? payload.profile : null;
		if (profile === null) return null;
		const profileId = typeof profile.id === "string" ? profile.id.trim() : "";
		if (profileId === "") return null;
		const tools = Array.isArray(profile.tools)
			? profile.tools.filter((tool): tool is string => typeof tool === "string")
			: [];
		const maxTurns =
			typeof profile.maxTurns === "number" && profile.maxTurns > 0 ? Math.round(profile.maxTurns) : undefined;
		const workspaceMode =
			profile.workspaceMode === "follow_active" ||
			profile.workspaceMode === "fixed" ||
			profile.workspaceMode === "worktree" ||
			profile.workspaceMode === "none"
				? profile.workspaceMode
				: undefined;
		const workspace =
			typeof profile.workspace === "string" && profile.workspace.trim() !== ""
				? normalizeWorkspacePath(profile.workspace)
				: undefined;
		const stringList = (value: unknown, limit: number, maxLen: number): string[] | undefined => {
			if (!Array.isArray(value)) return undefined;
			const out = [
				...new Set(
					value
						.filter((item): item is string => typeof item === "string")
						.map((item) => item.trim().slice(0, maxLen))
						.filter(Boolean),
				),
			].slice(0, limit);
			return out.length > 0 ? out : [];
		};
		const skills = stringList(profile.skills, 20, 80);
		const mcps = stringList(profile.mcps, 20, 80);
		const starterPrompts = stringList(profile.starterPrompts, 4, 200);
		let avatar: { kind: "botface"; shape: string; color?: string } | { kind: "emoji"; value: string } | undefined;
		if (isRecord(profile.avatar)) {
			if (profile.avatar.kind === "emoji" && typeof profile.avatar.value === "string" && profile.avatar.value.trim() !== "") {
				avatar = { kind: "emoji", value: [...profile.avatar.value.trim()].slice(0, 2).join("") };
			} else if (
				profile.avatar.kind === "botface" &&
				typeof profile.avatar.shape === "string" &&
				profile.avatar.shape.trim() !== ""
			) {
				const color =
					typeof profile.avatar.color === "string" && profile.avatar.color.trim() !== ""
						? profile.avatar.color.trim().slice(0, 32)
						: undefined;
				avatar = { kind: "botface", shape: profile.avatar.shape.trim(), ...(color ? { color } : {}) };
			}
		}
		return {
			id,
			type: "save_subagent_profile",
			payload: {
				profile: {
					id: profileId,
					label: typeof profile.label === "string" ? profile.label : "",
					description: typeof profile.description === "string" ? profile.description : "",
					systemPrompt: typeof profile.systemPrompt === "string" ? profile.systemPrompt : "",
					...(typeof profile.soul === "string" ? { soul: profile.soul } : {}),
					...(typeof profile.shape === "string" && profile.shape.trim() !== ""
						? { shape: profile.shape.trim() }
						: {}),
					tools,
					...(typeof profile.engine === "string" && profile.engine.trim() !== ""
						? { engine: profile.engine.trim().toLowerCase().slice(0, 40) }
						: {}),
					...(typeof profile.model === "string" && profile.model.trim() !== "" ? { model: profile.model.trim() } : {}),
					...(typeof profile.thinking === "string" && profile.thinking.trim() !== ""
						? { thinking: profile.thinking.trim() }
						: {}),
					...(maxTurns === undefined ? {} : { maxTurns }),
					enabled: profile.enabled !== false,
					builtin: profile.builtin === true,
					...(typeof profile.showInSidebar === "boolean" ? { showInSidebar: profile.showInSidebar } : {}),
					...(typeof profile.allowAsSubagent === "boolean" ? { allowAsSubagent: profile.allowAsSubagent } : {}),
					...(avatar ? { avatar } : {}),
					...(workspaceMode ? { workspaceMode } : {}),
					...(workspace ? { workspace } : {}),
					...(skills !== undefined ? { skills } : {}),
					...(mcps !== undefined ? { mcps } : {}),
					...(starterPrompts !== undefined ? { starterPrompts } : {}),
				},
			},
		};
	}

	if (type === "interrupt") {
		return nonEmptyString(payload.conversationId)
			? { id, type: "interrupt", payload: { conversationId: payload.conversationId } }
			: null;
	}
	return nonEmptyString(payload.requestId) && DECISIONS.includes(payload.decision as ApprovalDecision)
		? { id, type: "approve", payload: { requestId: payload.requestId, decision: payload.decision as ApprovalDecision } }
		: null;
}
