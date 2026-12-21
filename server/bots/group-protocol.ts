/**
 * 多 Bot 群聊统一控制协议解析（纯函数）：
 *
 * 约定群内 Bot 回复最末尾输出单行控制指令（可位于 `[[action:suggest:...]]` 之前或之后）：
 *   - `[[group:wait_user resume=<self_id> reason="<简短原因>"]]`
 *   - `[[group:handoff to=<bot_id> reason="<交棒要点>"]]`
 *   - `[[group:done reason="<收尾总结>"]]`
 *
 * 安全边界：
 *   - 忽略 fenced 代码块与行内代码，防止讨论协议文本时误触发；
 *   - 仅接受末尾（忽略空白与建议按钮标记）的合法指令，容忍多余 `]` / 单双引号 / 无引号短原因；
 *   - 缺失或畸形一律返回 `null`，由调度器按安全策略兜底停下。
 */

export type GroupControlDirective =
	| { kind: "wait_user"; resume?: string; reason?: string }
	| { kind: "handoff"; to: string; targets?: string[]; reason?: string }
	| { kind: "fanout"; targets: string[]; reason?: string }
	| { kind: "done"; reason?: string };

const GROUP_TOKEN_RE = /\[{2,}\s*group\s*:\s*([a-z_]+)\s*([^[\]]*?)\s*\]{2,}/gi;
const ACTION_TOKEN_RE = /\[{2,}\s*(?:action|suggest)\s*:[^[\]]*\]{2,}/gi;

const MAX_REASON_CHARS = 160;
const MAX_ID_CHARS = 80;

/** 去掉代码块与行内代码，保留字符位置长度无所谓，只用于末尾指令判断 */
function stripCode(text: string): string {
	return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

function readAttr(attrs: string, name: string): string | undefined {
	const quoted = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
	if (quoted) {
		const val = (quoted[1] ?? quoted[2] ?? "").trim();
		return val !== "" ? val : undefined;
	}
	const bare = new RegExp(`(?:^|\\s)${name}\\s*=\\s*([^\\s"']+)`, "i").exec(attrs);
	if (bare?.[1]) {
		const val = bare[1].trim();
		return val !== "" ? val : undefined;
	}
	return undefined;
}

function sanitizeReason(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
	return clean || undefined;
}

function sanitizeId(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const clean = value.trim().slice(0, MAX_ID_CHARS);
	return clean || undefined;
}

/** 从群成员回复原始全文末尾解析唯一生效的 `[[group:...]]` 控制指令 */
export function parseGroupControlDirective(rawText: string): GroupControlDirective | null {
	if (!rawText || !rawText.includes("[[")) return null;
	const cleaned = stripCode(rawText);

	GROUP_TOKEN_RE.lastIndex = 0;
	let lastMatch: { op: string; attrs: string; end: number } | null = null;
	let match: RegExpExecArray | null;
	while ((match = GROUP_TOKEN_RE.exec(cleaned)) !== null) {
		const op = (match[1] ?? "").toLowerCase();
		const attrs = match[2] ?? "";
		lastMatch = { op, attrs, end: GROUP_TOKEN_RE.lastIndex };
	}
	if (!lastMatch) return null;

	// 指令必须位于末尾区域（后面只允许空白或建议按钮标记 `[[action:suggest:...]]`）
	const trailing = cleaned.slice(lastMatch.end).replace(ACTION_TOKEN_RE, "").trim();
	if (trailing !== "") return null;

	const reason = sanitizeReason(readAttr(lastMatch.attrs, "reason"));

	if (lastMatch.op === "wait_user") {
		const resume = sanitizeId(readAttr(lastMatch.attrs, "resume"));
		return {
			kind: "wait_user",
			...(resume ? { resume } : {}),
			...(reason ? { reason } : {}),
		};
	}

	if (lastMatch.op === "handoff" || lastMatch.op === "fanout") {
		const rawTo = readAttr(lastMatch.attrs, "to");
		if (!rawTo) return null;
		const targets = Array.from(
			new Set(
				rawTo
					.split(",")
					.map((item) => sanitizeId(item))
					.filter((item): item is string => Boolean(item)),
			),
		);
		if (targets.length === 0) return null;
		if (lastMatch.op === "fanout") {
			return {
				kind: "fanout",
				targets,
				...(reason ? { reason } : {}),
			};
		}
		return {
			kind: "handoff",
			to: targets[0],
			...(targets.length > 1 ? { targets } : {}),
			...(reason ? { reason } : {}),
		};
	}

	if (lastMatch.op === "done") {
		return {
			kind: "done",
			...(reason ? { reason } : {}),
		};
	}

	return null;
}
