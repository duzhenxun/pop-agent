import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { splitHandoff } from "../handoff-block.ts";
import { parseSystemRelayMessage } from "../system-relay-message.ts";
import type { UiMessage } from "../types.ts";
import { tNow, useT } from "../use-language.ts";

type Item = { id: string; index: number; question: string };

/** 从消息列表里抽出所有用户提问，供右侧大纲快速定位（系统回流消息自动转精简摘要） */
function buildItems(messages: UiMessage[]): Item[] {
	const rawTextOf = (message: UiMessage): string =>
		message.blocks
			.filter((block) => block.kind === "text")
			.map((block) => (block.kind === "text" ? block.text : ""))
			.join("\n")
			.trim();
	const items: Item[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const body = splitHandoff(rawTextOf(message)).rest;
		const relay = !message.steer ? parseSystemRelayMessage(body) : null;
		const label = relay
			? `[${tNow(relay.tagZh, relay.tagEn)}] ${tNow(relay.summaryZh, relay.summaryEn)}`
			: body.replace(/\s+/g, " ").trim().slice(0, 120);
		items.push({
			id: message.id,
			index: items.length + 1,
			question: label || tNow("（空消息）", "(empty message)"),
		});
	}
	return items;
}

/**
 * 对话大纲（右侧窄条）：每条用户提问一个空心方块。
 * - 鼠标移到方块上 → 弹出这条问答的简版
 * - 点击 → 滚到那条消息
 *
 * 只依赖已有的消息数组，不额外拉数据。
 */
export function ConversationOutline({
	messages,
	onJump,
}: {
	messages: UiMessage[];
	onJump?: (id: string) => void;
}) {
	const t = useT();
	const [hoverIndex, setHoverIndex] = useState<number | null>(null);
	/**
	 * 关闭有个短延迟：鼠标从窄条移到预览面板要跨过 6px 间隙，
	 * 没延迟的话一离开窄条预览就消失，根本移不进去（更别说点里面的条目）。
	 */
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const keepOpen = () => {
		if (closeTimer.current) clearTimeout(closeTimer.current);
		closeTimer.current = null;
	};
	const scheduleClose = () => {
		keepOpen();
		closeTimer.current = setTimeout(() => setHoverIndex(null), 160);
	};
	/**
	 * O(消息数) 的抽取只跑一遍：本组件会因为 hoverIndex 每秒重渲染，而手机上它虽然被 CSS
	 * 隐藏，计算照样会发生 —— 长会话里每帧重建一整套大纲纯属白烧 CPU。
	 * 依赖里带上 `t`：条目文本里有 `tNow` 的空消息文案，切语言要跟着重算。
	 */
	const items = useMemo(() => buildItems(messages), [messages, t]);
	/**
	 * 预览面板位置与滚动：
	 * 展示全部大纲条目（不再只截前后 5 条）：
	 *   - 条目较少时，面板随悬停方块上下对齐；
	 *   - 条目较多撑满高度时，面板贴顶展开并自动把当前高亮条滚到面板中间，鼠标移进面板后可自由滚看全部。
	 */
	const [previewOffset, setPreviewOffset] = useState(0);
	const outlineRef = useRef<HTMLDivElement | null>(null);
	const railRef = useRef<HTMLDivElement | null>(null);
	const previewRef = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (hoverIndex === null) return;
		const container = outlineRef.current;
		const preview = previewRef.current;
		const dot = railRef.current?.children[hoverIndex] as HTMLElement | undefined;
		if (!container || !preview || !dot) return;
		const containerRect = container.getBoundingClientRect();
		const active = preview.querySelector<HTMLElement>(".outline-entry-on");
		if (active && preview.scrollHeight > preview.clientHeight) {
			const activeOffsetTop =
				active.getBoundingClientRect().top - preview.getBoundingClientRect().top + preview.scrollTop;
			const headHeight = preview.querySelector<HTMLElement>(".outline-head")?.offsetHeight ?? 0;
			const visibleHeight = Math.max(0, preview.clientHeight - headHeight);
			const targetTop = activeOffsetTop - headHeight - visibleHeight / 2 + active.offsetHeight / 2;
			preview.scrollTop = Math.max(0, targetTop);
		}
		const previewRect = preview.getBoundingClientRect();
		const activeTop = active ? active.getBoundingClientRect().top - previewRect.top : 0;
		const dotTop = dot.getBoundingClientRect().top - containerRect.top;
		const max = Math.max(0, container.clientHeight - preview.offsetHeight - 8);
		setPreviewOffset(Math.max(0, Math.min(dotTop - activeTop, max)));
	}, [hoverIndex, items.length]);
	if (items.length === 0) return null;

	const jump = (id: string) => {
		keepOpen();
		setHoverIndex(null);
		if (onJump) {
			onJump(id);
			return;
		}
		document.getElementById(`msg-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
	};

	return (
		<div className={`outline${hoverIndex !== null ? " outline-open" : ""}`} aria-label={t("对话大纲")} ref={outlineRef}>
			<div className="outline-rail" ref={railRef} onMouseLeave={scheduleClose} onMouseEnter={keepOpen}>
				{items.map((item, index) => (
					<button
						type="button"
						key={item.id}
						className={`outline-dot${hoverIndex === index ? " outline-dot-on" : ""}`}
						onMouseEnter={() => setHoverIndex(index)}
						onFocus={() => setHoverIndex(index)}
						onClick={() => jump(item.id)}
						title={t(`第 ${item.index} 问`, `Question ${item.index}`)}
					/>
				))}
			</div>
			{hoverIndex !== null ? (
				<div
					className="outline-preview"
					ref={previewRef}
					style={{ marginTop: previewOffset }}
					onMouseEnter={keepOpen}
					onMouseLeave={scheduleClose}
				>
					<div className="outline-head">
						<span>{t(`全部共 ${items.length} 问`, `${items.length} turns total`)}</span>
						<span className="outline-head-tip">{t("点击任意一条定位", "Click any to jump")}</span>
					</div>
					{items.map((item) => {
						const isCurrent = items[hoverIndex]?.id === item.id;
						return (
							<button
								type="button"
								key={item.id}
								className={`outline-entry${isCurrent ? " outline-entry-on" : ""}`}
								onClick={() => jump(item.id)}
								title={t("点击定位到这条消息")}
							>
								<div className="outline-item">
									<span className="outline-num mono">{String(item.index).padStart(2, "0")}</span>
									<span className="outline-q">{item.question}</span>
								</div>
							</button>
						);
					})}
				</div>
			) : null}
		</div>
	);
}
