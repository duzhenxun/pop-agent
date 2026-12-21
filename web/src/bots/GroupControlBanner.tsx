/**
 * 群聊挂起 / 单步交棒底部状态胶囊（挂载在输入框正上方，复用 `.ephemeral-banner` 视觉语言）：
 *   - `wait_user`：单行展示 `⏸ {成员} 等待你补充：{原因}` + 「取消挂起」按钮；
 *   - `handoff`：单行展示 `→ 请求交棒给 {成员}：{原因}` + 「继续让 {成员} 接手」（防连点）与「结束本轮」按钮。
 *
 * 超长文案自动省略（`ellipsis`），完整内容放原生 `title` 悬停可见。
 */
import { useEffect, useState } from "react";
import type { GroupTurnQueueView, SubagentProfileView } from "../types.ts";
import { useT } from "../use-language.ts";
import { groupControl } from "../ws.ts";

export function GroupControlBanner({
	conversationId,
	queueView,
	members,
}: {
	conversationId: string;
	queueView: GroupTurnQueueView | null;
	members: SubagentProfileView[];
}) {
	const t = useT();
	const [busyKey, setBusyKey] = useState<string | null>(null);

	const state = queueView?.state;
	const actionKey =
		queueView && (state === "wait_user" || state === "handoff")
			? `${conversationId}:${state}:${queueView.sourceMessageId ?? ""}:${queueView.nextBotId ?? ""}`
			: null;

	useEffect(() => {
		setBusyKey(null);
	}, [actionKey]);

	if (!queueView || (state !== "wait_user" && state !== "handoff")) return null;

	const labelOf = (id: string | undefined) => (id ? (members.find((m) => m.id === id)?.label ?? id) : "");
	const submitting = actionKey !== null && busyKey === actionKey;

	const runAction = (action: "continue_handoff" | "dismiss") => {
		if (!actionKey || submitting) return;
		setBusyKey(actionKey);
		groupControl(conversationId, action, queueView.sourceMessageId);
	};

	if (state === "wait_user") {
		const who = labelOf(queueView.pausedBotId || queueView.currentBotId);
		const summary = queueView.reason
			? t(`${who} 等待你补充：${queueView.reason}`, `${who} waiting for your input: ${queueView.reason}`)
			: t(`${who} 等待你补充信息`, `${who} waiting for your input`);
		return (
			<div className="ephemeral-banner bot-group-control-banner is-wait-user" role="status">
				<span className="ephemeral-banner-text bot-group-control-text" title={summary}>
					<span aria-hidden="true">⏸</span> {summary}
				</span>
				<button
					type="button"
					className="ephemeral-close"
					disabled={submitting}
					title={t("取消挂起后，下一条消息恢复默认路由", "Clear pause so the next message uses default routing")}
					onClick={() => runAction("dismiss")}
				>
					{t("取消挂起", "Dismiss")}
				</button>
			</div>
		);
	}

	const nextName = labelOf(queueView.nextBotId);
	const summary = queueView.reason
		? t(`请求交棒给 ${nextName}：${queueView.reason}`, `Handoff to ${nextName}: ${queueView.reason}`)
		: t(`请求交棒给 ${nextName}`, `Handoff to ${nextName}`);

	return (
		<div className="ephemeral-banner bot-group-control-banner is-handoff" role="status">
			<span className="ephemeral-banner-text bot-group-control-text" title={summary}>
				<span aria-hidden="true">→</span> {summary}
			</span>
			<button
				type="button"
				className="ephemeral-save"
				disabled={submitting || !queueView.nextBotId}
				onClick={() => runAction("continue_handoff")}
			>
				{submitting
					? t("启动中…", "Starting…")
					: t(`继续让 ${nextName} 接手`, `Continue with ${nextName}`)}
			</button>
			<button
				type="button"
				className="ephemeral-close"
				disabled={submitting}
				onClick={() => runAction("dismiss")}
			>
				{t("结束本轮", "End turn")}
			</button>
		</div>
	);
}
