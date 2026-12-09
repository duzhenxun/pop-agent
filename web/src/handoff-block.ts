/**
 * 用户消息里的 `<pop-handoff>` 交接块（跨引擎分叉，2026-12-09）。
 *
 * 由来：跨引擎分叉后，第一条消息发给目标引擎时前面拼了一整段交接上下文（见服务端 handoff-store.ts）。
 * 内存里的用户气泡只有用户原话；但**重新打开**这条会话时，消息是从目标引擎的会话文件读回来的，
 * 那里存的是「交接块 + 原话」的完整文本 —— 不折叠的话，气泡里就是几千上万字的历史记录。
 *
 * 这里把它拆成「交接块」和「用户原话」两段：气泡里交接块画成一张可展开的卡片，原话照常显示；
 * 复制 / 编辑只拿原话。快照会裁过长的单块文本，闭合标签可能被裁掉 —— 那种情况整段都算交接块。
 */
export type HandoffBlock = {
	/** 源引擎注册名 / 显示名 */
	engine: string;
	label: string;
	/** 带入了几轮；读不出来为 null */
	turns: number | null;
	/** 交接正文（含前言） */
	body: string;
	/** 闭合标签缺失（被快照裁掉了）：正文不完整 */
	truncated: boolean;
};

const OPEN_TAG_RE = /<pop-handoff\b([^>]*)>/;
const CLOSE_TAG = "</pop-handoff>";

const decodeAttr = (value: string): string =>
	value.replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));

function attrOf(attrs: string, name: string): string | null {
	const match = new RegExp(`${name}="([^"]*)"`).exec(attrs);
	return match ? decodeAttr(match[1] ?? "") : null;
}

export function splitHandoff(text: string): { handoff: HandoffBlock | null; rest: string } {
	const open = OPEN_TAG_RE.exec(text);
	if (!open) return { handoff: null, rest: text };
	const attrs = open[1] ?? "";
	const bodyStart = open.index + open[0].length;
	const closeAt = text.indexOf(CLOSE_TAG, bodyStart);
	const truncated = closeAt < 0;
	const rawBody = truncated ? text.slice(bodyStart) : text.slice(bodyStart, closeAt);
	const before = text.slice(0, open.index);
	const after = truncated ? "" : text.slice(closeAt + CLOSE_TAG.length);
	const engine = attrOf(attrs, "from") ?? "";
	const turnsText = attrOf(attrs, "turns");
	const turns = turnsText !== null && /^\d+$/.test(turnsText) ? Number(turnsText) : null;
	return {
		handoff: {
			engine,
			label: attrOf(attrs, "label") ?? engine,
			turns,
			// 服务端为防提前闭合把正文里的闭合标签写成了 `<\/pop-handoff>`，展示时还原
			body: rawBody.replace(/<\\\/pop-handoff>/g, CLOSE_TAG).trim(),
			truncated,
		},
		rest: `${before}${after}`.trim(),
	};
}
