import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { PiSessionSummary } from "../types.ts";
import type { MenuPoint } from "./ProjectMenuPopover.tsx";
import { SessionMenu } from "./SessionMenu.tsx";
import { SessionRowHint } from "./SessionRowHint.tsx";
import { useT } from "../use-language.ts";
import { PLAIN_TEXT_INPUT } from "../plain-text-input.ts";
import type { ForkTarget } from "../fork-targets.ts";

/** 「最后修改」的格式化搬到了 `SessionRowHint` 里（那里才算得出日期 + 星期 + 多久前），
 * 这一行只负责把 `session.updatedAt` 原样传过去。 */

/**
 * 一条会话 + 菜单（从 Sidebar 抽出来：400 行护栏）。
 *
 * 两种打开方式共用同一张菜单：行上**点右键**，或点行尾那个 **⋯**
 * （行尾那颗「🗄 快速归档」已按用户要求去掉 —— 手机上手指一蹭就误归档）；
 * 归档本身仍在菜单里，多一步但可反悔。
 * 点别处自动收（portal + outside click）。
 *
 * 重命名是**就地编辑**：双击标题（或菜单里的「重命名」）这一行变成输入框，
 * 回车保存 / Esc 取消 / 点外面也保存 —— 不弹系统 prompt（那个窗口既丑又挡视线）。
 * 名字写进 pi 的会话文件（session_info），由外层负责发请求。
 *
 * 「分叉」接的是真能力：`onFork` 由外层给（服务端从这条会话的当前叶子派生，不必先打开它）。
 *
 * 「跑完了、你还没看」的**小蓝点**（`unseen`）：被 `session-unseen.ts` 记住，
 * 点开这条会话（切过去）就抹掉 —— 圆点自己不是按钮，点击落在整行上，
 * 也就是说「点它 = 打开它」，跟用户要的「一旦点击后圆点就消失」一致。
 *
 * 选中态（`selected`）只负责画，不负责算：哪些行被选中、Shift 连选切哪一段，
 * 全在 `Sidebar` 里算（它才知道整条列表的可见顺序）。这里只把**修饰键**原样上报（`onSwitch`）。
 */
export function SessionRow({
	session,
	active,
	running,
	unseen = false,
	title,
	pinned,
	botPrimaryBadge = false,
	leadingAvatar,
	selected = false,
	menuPoint,
	onOpenMenu,
	onSwitch,
	onPin,
	onSetBotPrimary,
	onSaveAsBot,
	onRename,
	onAiRename,
	onArchive,
	onDelete,
	onOpenInNewTab,
	onFork,
	canFork = false,
	forkTargets,
	onForkTo,
	onSelectiveFork,
	onShare,
	onCloseMenu,
	draggable,
	onDragStart,
	onDragEnd,
	dragOver,
	onDragOver,
	onDragLeave,
	onDrop,
}: {
	session: PiSessionSummary;
	active: boolean;
	running: boolean;
	/** 跑完了、但还没点开看过（行尾一颗小蓝点；点开这条会话就消失） */
	unseen?: boolean;
	title: string;
	pinned: boolean;
	/** 是否为所属 Bot 的常驻主对话（行首展示小星标） */
	botPrimaryBadge?: boolean;
	/** 会话行首头像（项目列表/置顶列表里的 Bot 或群聊会话显示对应头像） */
	leadingAvatar?: ReactNode;
	/** 多选中的一条（Shift 连选 / Ctrl·⌘ 加减选出来的那一批）：只换样式，不加交互 */
	selected?: boolean;
	/** 非空时菜单就浮在这个位置（右键点出来的地方） */
	menuPoint: MenuPoint | null;
	/** 右键这一行：把菜单弹在鼠标处 */
	onOpenMenu: (point: MenuPoint) => void;
	/**
	 * 点了这一行。修饰键原样带出去（选中逻辑在 Sidebar）：
	 * `shift` = 连选一段，`toggle` = Ctrl/⌘ 加减选，两个都假 = 普通点击（打开这条会话）。
	 */
	onSwitch: (modifiers: { shift: boolean; toggle: boolean }) => void;
	onPin: () => void;
	onSetBotPrimary?: () => void;
	onSaveAsBot?: () => void;
	/** 提交新名字（就地编辑保存时调用） */
	onRename: (title: string) => void;
	/**
	 * 菜单里的「AI 重命名」：按会话内容让 AI 起名，跟顶栏标题前那枚气泡图标同一个动作。
	 * 返回 Promise 时这段期间菜单项显示「AI 正在起名…」（不传 = 没有这个能力）。
	 */
	onAiRename?: () => Promise<unknown> | void;
	onArchive: () => void;
	/** **真删**（服务端 `unlink`，不可恢复）：界面上只有这一种删除 */
	onDelete: () => void;
	/** 在新标签页打开这条会话（多开几个标签对照着看时用） */
	onOpenInNewTab: () => void;
	/** 从这条会话派生分支（不传 = 菜单里「分叉」保持禁用占位） */
	onFork?: () => void;
	/** 引擎支不支持分叉（`engineCapabilities.forkChat`）；不支持时菜单项禁用并说明 */
	canFork?: boolean;
	/** 「分叉到其它引擎」的目标（空 / 不传 = 菜单里只有原生分叉） */
	forkTargets?: readonly ForkTarget[];
	/** 把这条会话分叉到另一个引擎（带到当前末尾） */
	onForkTo?: (engine: string) => void;
	/** 打开「挑选轮次分叉」弹窗 */
	onSelectiveFork?: () => void;
	/** 打开分享弹窗（只读链接 / 单文件 HTML） */
	onShare?: () => void;
	onCloseMenu: () => void;
	/** 拖动：可拖起（把会话拖到别的项目） */
	draggable?: boolean;
	onDragStart?: () => void;
	onDragEnd?: () => void;
	/** 拖动：作为「行内排序」的投放目标（项目分组排项目内顺序，置顶分组排置顶顺序） */
	dragOver?: boolean;
	onDragOver?: () => void;
	onDragLeave?: () => void;
	onDrop?: () => void;
}) {
	const t = useT();
	// 就地编辑：打开输入框 / 草稿 / 提交
	const [editing, setEditing] = useState(false);
	/** AI 起名在跑：防连点，也让菜单项自己显示成「正在起名…」 */
	const [aiRenaming, setAiRenaming] = useState(false);
	const runAiRename = () => {
		if (!onAiRename || aiRenaming) return;
		setAiRenaming(true);
		void Promise.resolve(onAiRename()).finally(() => setAiRenaming(false));
	};
	const [draft, setDraft] = useState(title);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!editing) return;
		setDraft(title);
		// 打开就全选，直接打字替换（不用先删）
		requestAnimationFrame(() => {
			inputRef.current?.focus();
			inputRef.current?.select();
		});
	}, [editing, title]);

	/** 这一行的 DOM：会话菜单要拿它当锚点（小尾巴指着这一行，见 ProjectMenuPopover） */
	const rowRef = useRef<HTMLDivElement>(null);

	/** 标题的裁剪盒（`.pi-row-title`）与里面的文字节点（`.pi-row-title-text`） */
	const titleBoxRef = useRef<HTMLSpanElement>(null);
	const titleTextRef = useRef<HTMLSpanElement>(null);

	/**
	 * 悬停提示卡的定位锚点（= 这一行的 DOM）；`null` 表示没悬停。
	 * 提示内容原来靠原生 `title`，但它有 1 秒延迟、字色也改不了（用户要「放上就显示」），
	 * 于是改成自己画的那张（见 `SessionRowHint`），状态就挂在这里。
	 */
	const [hintAnchor, setHintAnchor] = useState<HTMLElement | null>(null);
	const hideHint = useCallback(() => setHintAnchor(null), []);

	/* 打开菜单或进入就地改名时主动清空锚点：否则菜单关闭（例如点了「分享」打开弹窗）后
	 * `menuPoint === null` 重新成立，会把旧的 `hintAnchor` 原样复活到页面上。 */
	useEffect(() => {
		if (editing || menuPoint !== null) setHintAnchor(null);
	}, [editing, menuPoint]);

	/**
	 * 悬停时让被截断的标题「慢慢往后滑一段」（用户 2026-10-29：鼠标放上去能自己滚一下）。
	 *
	 * 为什么要在 JS 里量：滑动距离 = 「文字自然宽 − 可见宽」，这两个数纯 CSS 拿不到
	 * （`translateX(-100%)` 的 % 是文字自己的宽，不是盒子宽）。
	 * 每次悬停都重量一遍 —— 侧栏拖宽、改字号、行尾冒出「运行中」都会改变可见宽，
	 * 用旧值会滑过头或者滑不到头。量完只往盒子上写两个 CSS 变量，
	 * 真正的位移与时长交给 CSS 的 transition（不重排、不动布局，点一下就走的行不会跳）。
	 */
	const measureTitleScroll = () => {
		const box = titleBoxRef.current;
		const text = titleTextRef.current;
		if (!box || !text) return;
		/* 行尾现在只浮出「⋯」那 20px（悬停时间已按用户要求去掉），底板宽 44px；
		 * 运行中转圈已移至行首，运行中行同样正常露「⋯」与渐变底板。 */
		const coveredByButtons = 44;
		const overflow = Math.ceil(text.getBoundingClientRect().width - (box.clientWidth - coveredByButtons));
		if (overflow <= 0) {
			box.style.removeProperty("--pi-title-shift");
			box.style.removeProperty("--pi-title-dur");
			return;
		}
		box.style.setProperty("--pi-title-shift", `-${overflow}px`);
		/* 约 **25px/s**（2026-10-29 用户：再慢一点）：句子是“跟读”而不是“扫过”，所以留足时间。
		 * 上限放到 12s：按这个速度，超出 200px 的长标题刚好滑完（再长也不再拖，不然看着像卡住）。 */
		const ms = Math.min(12000, Math.max(1500, Math.round((overflow / 25) * 1000)));
		box.style.setProperty("--pi-title-dur", `${ms}ms`);
	};

	const commit = () => {
		const next = draft.replace(/\s+/g, " ").trim().slice(0, 60);
		setEditing(false);
		if (next !== "" && next !== title) onRename(next);
	};

	/**
	 * 这一行要不要画成「亮着」：多选中的一条，或者**菜单正弹在它身上**。
	 *
	 * 右键不再把 id 塞进选区（那会把顶部「已选 N 条 · 彻底删除」那条横幅叫出来，
	 * 见 `Sidebar` 的 `onOpenMenu`），但打开菜单时总得看出指的是哪一行 —— 于是原来靠
	 * `selected` 画的高亮，这里补上 `menuPoint !== null`，右键和「⋯」两条入口都覆盖到。
	 */
	const highlighted = selected || menuPoint !== null;

	return (
		<>
			<div
				ref={rowRef}
				className={`pi-row-wrap${active ? " pi-row-wrap-active" : ""}${highlighted ? " pi-row-wrap-selected" : ""}${running ? " pi-row-wrap-running" : ""}${editing ? " pi-row-wrap-editing" : ""}${dragOver ? " pi-row-drag-over" : ""}`}
				draggable={draggable}
				onDragStart={(event) => {
					setHintAnchor(null);
					// 设一个 dataTransfer 类型：否则部分浏览器拖拽起不来，drop 也收不到内容
					event.dataTransfer.setData("text/plain", session.id);
					event.dataTransfer.effectAllowed = "move";
					onDragStart?.();
				}}
				onDragEnd={onDragEnd}
				onDragOver={
					onDragOver
						? (event) => {
								// 只有真拖起了一条会话才当投放目标（避免把文件/文本拖进来误触发）
								if (event.dataTransfer?.types.includes("text/plain")) {
									event.preventDefault();
									onDragOver();
								}
							}
						: undefined
				}
				onDragLeave={onDragLeave}
				onDrop={
					onDrop
						? (event) => {
								event.preventDefault();
								event.stopPropagation(); // 别让项目级的「搬到这个项目」抢走
								onDrop();
							}
						: undefined
				}
				onContextMenu={(event) => {
					// 右键 = 菜单（原来那个「⋯」按钮的位置），先收掉悬停提示卡
					event.preventDefault();
					setHintAnchor(null);
					/**
					 * macOS 上 **Ctrl+左键 = 二级点击**，浏览器会把它当 `contextmenu` 发出来 —— 而本工作台里
					 * Ctrl+单击是「加/减选」（见下面 onClick 的 `toggle`）。以前这里会把菜单也弹出来，
					 * 看起来就是「一选就冒出一个浮窗」（用户 2026-10-30：「ctrl+单击 时不要弹出右边的弹窗」）。
					 * 带 ctrl 的一律只当选中：顺便把系统菜单也 preventDefault 掉。
					 */
					if (event.ctrlKey) {
						onSwitch({ shift: false, toggle: true });
						return;
					}
					onOpenMenu({ x: event.clientX, y: event.clientY });
				}}
				onMouseEnter={(event) => {
					measureTitleScroll();
					/* 触屏没有真悬停（按下就会触发 mouseenter），菜单/编辑态也不弹提示卡 */
					if (editing || menuPoint !== null || !window.matchMedia("(hover: hover)").matches) return;
					setHintAnchor(event.currentTarget);
				}}
				onMouseLeave={hideHint}
			>
				{editing ? (
					/* 就地改名时改用 div 承载输入框，避免 <input> 嵌套在 <button> 内引发空格误触与无障碍违规 */
					<div
						className={`pi-row${active ? " pi-row-active" : ""}${highlighted ? " pi-row-selected" : ""}${pinned ? " pi-row-pinned" : ""}${leadingAvatar ? " pi-row-has-avatar" : ""}`}
					>
						{running ? (
							<span
								className="pi-running"
								role="img"
								aria-label={t("这个会话正在运行", "This session is running")}
								title={t("这个会话正在运行", "This session is running")}
							>
								<span className="pi-ring" aria-hidden="true" />
							</span>
						) : null}
						{leadingAvatar ? <span className="pi-row-avatar">{leadingAvatar}</span> : null}
						<input
							ref={inputRef}
							className="pi-row-title pi-row-title-input"
							/* 就地改名也是纯文本：不给系统「这是账号框」的信号（属性包见 plain-text-input.ts） */
							{...PLAIN_TEXT_INPUT}
							value={draft}
							onChange={(event) => setDraft(event.target.value)}
							onClick={(event) => event.stopPropagation()}
							onDoubleClick={(event) => event.stopPropagation()}
							onKeyDown={(event) => {
								event.stopPropagation();
								if (event.key === "Enter") {
									event.preventDefault();
									commit();
								} else if (event.key === "Escape") {
									event.preventDefault();
									setEditing(false);
								}
							}}
							onBlur={commit}
						/>
					</div>
				) : (
					<button
						type="button"
						className={`pi-row${active ? " pi-row-active" : ""}${highlighted ? " pi-row-selected" : ""}${pinned ? " pi-row-pinned" : ""}${leadingAvatar ? " pi-row-has-avatar" : ""}`}
						onClick={(event) => onSwitch({ shift: event.shiftKey, toggle: event.metaKey || event.ctrlKey })}
						/* 不再给整行挂原生 `title`（用户 2026-12-08）：浏览器对它有约 1 秒的固定延迟，
						 * 字色也是系统灰调不了。完整标题与最后修改改由 `SessionRowHint` 那张自己画的卡负责，
						 * 而且**鼠标一进入就出现**（`onMouseEnter` 直接开，不带计时器）。 */
					>
						{running ? (
							/* 转圈放到标题前面（不写「运行中」文字）：既一眼扫得到哪条在跑，
							   也不再挤占右侧标题空间。状态同时保留 title + aria-label。 */
							<span
								className="pi-running"
								role="img"
								aria-label={t("这个会话正在运行", "This session is running")}
								title={t("这个会话正在运行", "This session is running")}
							>
								<span className="pi-ring" aria-hidden="true" />
							</span>
						) : null}
						{leadingAvatar ? <span className="pi-row-avatar">{leadingAvatar}</span> : null}
						<span
							ref={titleBoxRef}
							className="pi-row-title"
							// 双击标题 = 就地改名（单击仍然是切会话，别抢它的语义）
							onDoubleClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								setEditing(true);
							}}
						>
							{/* 文字单独一层：悬停时平移的是这一层，外层继续负责裁剪与末尾淡出 */}
							<span ref={titleTextRef} className="pi-row-title-text">
								{botPrimaryBadge ? (
									<span className="bot-primary-star" title={t("主对话", "Main chat")} aria-hidden="true">
										★
									</span>
								) : null}
								{title}
							</span>
						</span>
						{!running && unseen ? (
							// 在跑的时候不画圆点（「跑完了」才有意义）；重新开跑时 session-unseen 也会把标记抹掉
							<span
								className="pi-unseen"
								role="img"
								aria-label={t("已跑完，还没看", "Finished, not reviewed")}
								title={t("跑完了、你还没看（点开这条会话就消失）", "Finished and not reviewed — open it to clear")}
							/>
						) : null}
					</button>
				)}
				<button
					type="button"
					className="pi-more"
					title={t("更多操作（置顶 / 重命名 / 归档…）")}
					onClick={(event) => {
						// 点「⋯」= 和右键同一张菜单，只是从按钮下面弹出来
						event.stopPropagation();
						setHintAnchor(null);
						const rect = event.currentTarget.getBoundingClientRect();
						onOpenMenu({ x: rect.left, y: rect.bottom + 2 });
					}}
				>
					⋯
				</button>
			</div>
			{/* 菜单和提示卡都是 portal 到 body 的浮层：放在 `rowRef` 外侧（同级 Fragment），
			 * 防止 React 沿组件树冒泡把菜单上的悬停/移出事件算到这一行上，导致 `onMouseLeave` 丢失。 */}
			{menuPoint ? (
				<SessionMenu
					anchor={rowRef.current}
					title={title}
					pinned={pinned}
					onClose={onCloseMenu}
					onPin={onPin}
					onSetBotPrimary={onSetBotPrimary}
					onSaveAsBot={onSaveAsBot}
					onAiRename={onAiRename ? runAiRename : undefined}
					aiRenaming={aiRenaming}
					onOpenInNewTab={onOpenInNewTab}
					fork={
						onFork
							? {
									enabled: canFork,
									reason: canFork ? undefined : t("当前引擎不支持分叉", "The current engine does not support forking"),
									onFork,
								}
							: undefined
					}
					forkTo={onForkTo && forkTargets && forkTargets.length > 0 ? { targets: forkTargets, onForkTo } : undefined}
					onSelectiveFork={onSelectiveFork}
					onShare={onShare}
					onArchive={onArchive}
					onDelete={onDelete}
				/>
			) : null}
			{/* 悬停提示卡：鼠标一进入就出现（原生 title 有 1 秒延迟，见 SessionRowHint）。
			 * 菜单弹在这一行上时不画 —— 那时行尾已经写着「⋯」，再盖一张卡就成两层浮窗。 */}
			{!editing && menuPoint === null && hintAnchor ? (
				<SessionRowHint
					anchor={hintAnchor}
					updatedAt={session.updatedAt}
					cwd={session.cwd}
					onHide={hideHint}
				/>
			) : null}
		</>
	);
}
