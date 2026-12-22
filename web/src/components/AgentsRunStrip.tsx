/**
 * 这一轮对话里的「委派 / 子代理」流式任务列表。
 *
 * 设计原则：
 *   - 彻底去掉外层套娃大框、顶部冗余的时长/tokens 统计与右上角「指挥室」按钮；
 *   - 只有 1 条任务时直接渲染单条全宽任务行，不重复画一层抬头；
 *   - 多条并行任务时顶部只留一行极简折叠小标题，下方纵向紧凑排列全宽任务行；
 *   - 细粒度订阅 store（绝不整份订阅 `state.snapshot`），且仅在 `live` 时运行 1 秒定时器，避免流式期间全量重渲染与历史定时器空转。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { summarizeAgentsStripHeader } from "../delegated-display.ts";
import { useAppSelector } from "../store.ts";
import { countsLabel, isActive } from "../subagent-view.tsx";
import type { SubagentProfileView, SubagentRunView } from "../types.ts";
import { AgentsRunCard } from "./AgentsRunCard.tsx";
import { useT } from "../use-language.ts";

/** 多任务并行时的折叠状态记在本地 */
const OPEN_KEY = "pop-agent:agents-strip-open";

function readStripOpen(): boolean {
	try {
		return localStorage.getItem(OPEN_KEY) !== "0";
	} catch {
		return true;
	}
}

function writeStripOpen(value: boolean): void {
	try {
		localStorage.setItem(OPEN_KEY, value ? "1" : "0");
	} catch {
		// 隐私模式或存储配额满时忽略
	}
}

export function AgentsRunStrip({ runs }: { runs: readonly SubagentRunView[] }) {
	const t = useT();
	// 细粒度订阅：避免主会话流式输出每 60ms 产生新 snapshot 时触发全部历史委派卡片与 Markdown 重渲染
	const concurrency = useAppSelector((state) => state.snapshot?.subagentSettings?.concurrency ?? 4);
	const activeConversationId = useAppSelector((state) => state.snapshot?.active.conversationId ?? null);
	const subagentProfiles = useAppSelector((state) => state.snapshot?.subagentProfiles);
	const engine = useAppSelector((state) => state.snapshot?.engine ?? "");

	const [now, setNow] = useState(() => Date.now());
	const [open, setOpen] = useState(readStripOpen);

	/** 本轮全部运行按启动先后稳定排列（保持 `@` 书写顺序） */
	const ordered = useMemo(
		() => [...runs].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)),
		[runs],
	);
	const active = useMemo(() => ordered.filter(isActive).length, [ordered]);
	const live = active > 0;
	const single = ordered.length === 1;

	const queuedHints = useMemo(() => {
		const map = new Map<string, string>();
		ordered
			.filter((run) => run.status === "queued")
			.sort((a, b) => a.startedAt - b.startedAt)
			.forEach((run, index) => {
				map.set(
					run.id,
					t(
						`排队第 ${index + 1} 位 · 等前面跑完自动开（最多同时 ${concurrency} 个）`,
						`Queued #${index + 1} · starts when an earlier one finishes (max ${concurrency} at a time)`,
					),
				);
			});
		return map;
	}, [ordered, concurrency, t]);

	// 仅在真的有运行中/排队中任务时起 1 秒刷新定时器；已结束的历史条目（含单条）绝不挂空转定时器
	useEffect(() => {
		if (!live) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [live]);

	// 仅在 live 从 false → true 的上升沿自动展开；若用户手动折叠了并行任务组，单个任务结束时不再强行弹开
	const prevLiveRef = useRef(live);
	useEffect(() => {
		if (!prevLiveRef.current && live) setOpen(true);
		prevLiveRef.current = live;
	}, [live]);

	useEffect(() => {
		setOpen(readStripOpen());
	}, [activeConversationId]);

	const pinnedProfileMap = useMemo(() => {
		const map = new Map<string, SubagentProfileView>();
		for (const profile of subagentProfiles ?? []) {
			map.set(profile.id, profile);
		}
		return map;
	}, [subagentProfiles]);
	const pinnedProfileIds = useMemo(() => new Set(pinnedProfileMap.keys()), [pinnedProfileMap]);

	if (ordered.length === 0) return null;
	const header = summarizeAgentsStripHeader(ordered);
	const stripTitle = t(header.titleZh, header.titleEn);
	const showCards = single || open;

	return (
		<section className={`agents-strip${single ? " agents-strip-single" : ""}`} aria-label={stripTitle}>
			{!single ? (
				<header className="agents-strip-bar">
					<button
						type="button"
						className="agents-strip-toggle"
						onClick={() => {
							setOpen((value) => {
								const next = !value;
								writeStripOpen(next);
								return next;
							});
						}}
						aria-expanded={open}
						title={
							open
								? t("收起这组并行任务", "Collapse parallel tasks")
								: t("展开这组并行任务", "Expand parallel tasks")
						}
					>
						<svg
							className={`agents-strip-caret${open ? " agents-strip-caret-open" : ""}`}
							viewBox="0 0 16 16"
							width="12"
							height="12"
							fill="none"
							stroke="currentColor"
							strokeWidth={1.7}
							aria-hidden="true"
						>
							<path d="m6 4 4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
						</svg>
						<span className="agents-strip-name">{stripTitle}</span>
						<span className="agents-strip-count">{countsLabel(active, ordered.length)}</span>
					</button>
				</header>
			) : null}
			{showCards ? (
				<ul className="agents-strip-cards">
					{ordered.map((run) => (
						<AgentsRunCard
							key={run.id}
							run={run}
							now={live ? now : (run.endedAt ?? run.startedAt)}
							queueHint={queuedHints.get(run.id)}
							engine={engine}
							pinnedProfileIds={pinnedProfileIds}
							pinnedProfile={pinnedProfileMap.get(run.profile)}
						/>
					))}
				</ul>
			) : null}
		</section>
	);
}
