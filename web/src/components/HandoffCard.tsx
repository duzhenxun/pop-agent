/**
 * 用户气泡里的「交接上下文」卡片（跨引擎分叉，2026-12-09）：
 * 默认收起成一行「📎 带入了来自 X 的 N 轮对话记录」，点开看全文（纯文字，不渲染 Markdown ——
 * 那是给模型看的原始记录，渲染了反而会把 `【用户】` 这类分隔符排乱）。
 */
import { useState } from "react";
import type { HandoffBlock } from "../handoff-block.ts";
import { useT } from "../use-language.ts";
import { EngineLogo } from "./EngineLogo.tsx";

export function HandoffCard({ handoff }: { handoff: HandoffBlock }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const turns = handoff.turns;
	const summary =
		turns !== null
			? t(
					`带入了来自 ${handoff.label} 的 ${turns} 轮对话记录`,
					`Carried ${turns} turns of history from ${handoff.label}`,
				)
			: t(`带入了来自 ${handoff.label} 的对话记录`, `Carried history from ${handoff.label}`);
	return (
		<div className={`handoff-card${open ? " handoff-card-open" : ""}`}>
			<button
				type="button"
				className="handoff-card-head"
				aria-expanded={open}
				title={t(
					"这条消息发出时，前面带上了从另一个引擎分叉过来的全部文字记录（模型能看到，界面默认收起）",
					"When this message was sent, the full text history forked from another engine was prepended (the model sees it; collapsed here)",
				)}
				onClick={() => setOpen((value) => !value)}
			>
				<span aria-hidden="true">📎</span>
				{handoff.engine ? <EngineLogo engine={handoff.engine} size={13} /> : null}
				<span className="handoff-card-summary">{summary}</span>
				<span className="handoff-card-caret" aria-hidden="true">
					{open ? "▾" : "▸"}
				</span>
			</button>
			{open ? (
				<>
					<pre className="handoff-card-body">{handoff.body}</pre>
					{handoff.truncated ? (
						<div className="handoff-card-note">
							{t(
								"（记录太长，这里只显示了前面一部分；模型收到的是完整的）",
								"(Too long — only the beginning is shown here; the model received all of it)",
							)}
						</div>
					) : null}
				</>
			) : null}
		</div>
	);
}
