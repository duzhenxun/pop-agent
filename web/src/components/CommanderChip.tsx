/**
 * 输入框工具行的「指挥模式」开关胶囊。
 *
 * 开/关当前会话的纯粹总指挥模式（开启后主智能体收起读写与命令工具，全权调度小队干活）；
 * 仅在当前引擎支持子代理且子代理总开关未关闭时显示。
 */
import { useMemo } from "react";
import { buildLiveBotsFromSnapshot, readyPool } from "../botface/agent.ts";
import {
	disabledSubagentsOf,
	resolveCurrentWorkspace,
	toggleCommanderMode,
	useCommanderMode,
} from "../commander-prefs.ts";
import { useAppSelector } from "../store.ts";
import { useT } from "../use-language.ts";

export function CommanderChip({
	conversationId,
	newSessionWorkspace,
	isNewSession,
}: {
	conversationId: string | null;
	newSessionWorkspace?: string | null;
	isNewSession: boolean;
}) {
	const t = useT();
	const snapshot = useAppSelector((s) => s.snapshot);
	const commanderOn = useCommanderMode(conversationId, isNewSession);

	const readyCount = useMemo(() => {
		if (!snapshot) return 0;
		const ws = resolveCurrentWorkspace(snapshot, newSessionWorkspace);
		const disabled = disabledSubagentsOf(snapshot, ws);
		const entries = buildLiveBotsFromSnapshot(snapshot, {
			suppressSessionState: isNewSession,
			lastMainDoneAt: null,
			now: Date.now(),
			projectDisabledIds: disabled,
		});
		const subBots = entries.filter((e) => e.bot.kind === "subagent").map((e) => e.bot);
		return readyPool(subBots).length;
	}, [snapshot, newSessionWorkspace, isNewSession]);

	// 只要当前引擎支持子代理且总开关未关，即可开启「指挥模式」（支持 0 常驻模板下按需动态组队）
	const canOrchestrate =
		snapshot?.engineCapabilities.subagents === true && snapshot?.subagentSettings?.enabled !== false;
	if (!canOrchestrate) return null;

	const pinnedHintZh = readyCount > 0 ? `（含 ${readyCount} 个已存角色）` : "";
	const pinnedHintEn = readyCount > 0 ? ` (+ ${readyCount} saved role(s))` : "";

	return (
		<button
			type="button"
			className={`tool-chip commander-chip-toggle${commanderOn ? " is-active" : ""}`}
			aria-pressed={commanderOn}
			onClick={() => toggleCommanderMode(conversationId, isNewSession)}
			title={
				commanderOn
					? t(
							`总指挥按需组建小队并行协作${pinnedHintZh}。点击切回单兵模式`,
							`Commander Mode ON${pinnedHintEn}: lead orchestrator assembles an on-demand squad in parallel. Click for solo mode`,
						)
					: t(
							`开启指挥模式：总指挥按需组建小队并行协作${pinnedHintZh}`,
							`Enable Commander Mode${pinnedHintEn}: lead orchestrator assembles an on-demand squad in parallel`,
						)
			}
			// 无障碍名称独立于可见文案：可见文案只有状态词（指挥 / 单兵），语义靠这里补全；在岗子代理数量仍只出现在 title 里
			aria-label={
				commanderOn ? t("切回单兵模式", "Switch to Solo Mode") : t("打开指挥模式", "Enable Commander Mode")
			}
		>
			<svg
				viewBox="0 0 16 16"
				width="13"
				height="13"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.45"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<circle cx="8" cy="4.2" r="2" />
				<circle cx="3.3" cy="12" r="1.7" />
				<circle cx="8" cy="12.5" r="1.7" />
				<circle cx="12.7" cy="12" r="1.7" />
				<path d="M6.8 5.9 4.2 10.4M8 6.3v4.4M9.2 5.9l2.6 4.5" />
			</svg>
			{/*
			 * 用户要求：指挥后面的数字不用写，只显示状态文案。
			 * 因此胶囊上只保留「指挥 / 单兵」两个字的状态词，在岗子代理数量 readyCount 仅用于上面的 title 悬浮提示。
			 * 开启→指挥 / Commander；未开启（单兵模式）→单兵 / Solo。
			 */}
			<span>{commanderOn ? t("指挥", "Commander") : t("单兵", "Solo")}</span>
		</button>
	);
}
