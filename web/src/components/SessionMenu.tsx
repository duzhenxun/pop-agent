/**
 * 一条会话的右键菜单（**两个入口共用这一份**）：
 *   - 侧栏那条会话行上点右键 / 点行尾 `⋯`；
 *   - **顶栏中间那颗会话标题**上点右键（用户要求：在那儿右键也要能改这条会话）。
 *
 * 为什么要抽成组件：以前这套菜单只活在 `SessionRow` 里，顶栏要复用就只能抄一遍 ——
 * 抄一份就容易出现「侧栏有、顶栏没有」或者两边文案/可用性不一致。
 *
 * 纪律（跟侧栏那份一致）：**不做假按钮**。还没有能力支撑的项不放进菜单，
 * 而不是点下去没反应。
 */
import { useState } from "react";
import { ProjectMenuPopover, type MenuPoint } from "./ProjectMenuPopover.tsx";
import { ForkEngineItems, SelectTurnsIcon } from "./ForkToMenu.tsx";
import type { ForkTarget } from "../fork-targets.ts";
import { useT } from "../use-language.ts";
import { useArmed } from "../use-armed.ts";

export function SessionMenu({
	point,
	anchor,
	title,
	pinned,
	splitSide,
	fork,
	forkTo,
	onSelectiveFork,
	onShare,
	onClose,
	onAiRename,
	aiRenaming = false,
	onPin,
	onSetBotPrimary,
	onSaveAsBot,
	onOpenInNewTab,
	onArchive,
	onDelete,
}: {
	/**
	 * 弹出位置（鼠标点）。**会话菜单一般传 `anchor` 就够**：那张菜单是针对「这一行」的，
	 * 挂在行下面 + 一条尾巴指过去比跟着鼠标走更清楚（见下面 `anchor`）。
	 */
	point?: MenuPoint | null;
	/**
	 * 这张菜单「属于」哪个元素（那一行 / 顶栏那颗标题）。
	 * 浮窗会拿它算定位与**小尾巴**的指向 —— 没有它时菜单像凭空浮着，
	 * 看不出是针对哪条会话的（用户 2026-10-29 的要求）。
	 */
	anchor?: HTMLElement | null;
	title: string;
	pinned: boolean;
	/**
	 * 菜单头一项：「把对话挪到另一侧」（跟分栏里那块工作区换个位置）。
	 *
	 * **只有分栏真的分成两块时才传**（面板开着、没铺开）—— 没有两块就没有“对调”这回事。
	 * 也只有顶栏那颗标题菜单传（侧栏行菜单不传）：这是“这一屏怎么摆”，不是“这条会话怎么了”。
	 */
	splitSide?: { chatOnRight: boolean; onMove: () => void };
	/**
	 * 「分叉」这一项：能不能点、为什么不能、点了做什么。
	 * 只有**当前正在看的那条会话**给得出（要从它最后一条消息上切，得有消息 id）；
	 * 侧栏行不传 → 还是那句「需要引擎的分叉能力」的禁用占位。
	 */
	fork?: { enabled: boolean; reason?: string; onFork: () => void };
	/**
	 * 「分叉到其它引擎」（2026-12-09）：给了且有目标时，「分叉」变成可展开的子菜单 ——
	 * 第一项是原生的「在当前引擎分叉」（沿用上面 `fork` 的可用性），下面列出各个目标引擎。
	 * 跨引擎分叉不依赖引擎的原生分叉能力，所以临时会话 / 不支持分叉的引擎也能用。
	 */
	forkTo?: { targets: readonly ForkTarget[]; onForkTo: (engine: string) => void };
	/** 打开「挑选轮次分叉」弹窗（全引擎通用：按整轮勾选保留哪些问答） */
	onSelectiveFork?: () => void;
	/** 打开「分享会话」弹窗：生成免密只读链接或下载单文件 HTML（全引擎通用） */
	onShare?: () => void;
	onClose: () => void;
	/**
	 * 「AI 重命名」：跟顶栏标题前那枚气泡图标**同一件事** ——
	 * 按这条会话的内容让 AI 起个名字，结果直接落盘成会话名（服务端 `suggest_title`）。
	 *
	 * 不传 = 没有这个能力（老调用点）；侧栏行和顶栏标题都传了，所以两边一致。
	 * 为什么侧栏行也能用：服务端拿不到内存里的消息时会去读转录，
	 * 所以「没打开这条会话」也能起名（见 `runtime.ts` 的 `suggestSessionTitle`）。
	 */
	onAiRename?: () => void;
	/** 正在起名：菜单项禁用并显示进行中（顶栏那颗气泡图标转圈时同一个状态） */
	aiRenaming?: boolean;
	onPin: () => void;
	/** Bot 子话题右键：把这条会话设为该 Bot 的常驻主对话 */
	onSetBotPrimary?: () => void;
	/** 普通会话右键：把当前会话配置一键存为常驻 Bot */
	onSaveAsBot?: () => void;
	onOpenInNewTab: () => void;
	onArchive: () => void;
	/** **真删**（服务端 `unlink`，不可恢复）：界面上只有这一种删除 */
	onDelete: () => void;
}) {
	const t = useT();
	// 菜单里每一个动作都以「先收起菜单」开始：菜单还挂着就弹输入框 / 弹确认框，视觉上会叠在一起
	const act = (run: () => void) => () => {
		onClose();
		run();
	};
	/**
	 * 删除 = **两下**：第一下只是「上膛」，第二下才真删。
	 * 不用 `window.confirm`（它能被浏览器整页屏蔽，点了等于没点，见 delete-session.ts）。
	 */
	const del = useArmed();
	/** 「分叉」子菜单是否展开：悬停或点一下就展开（手机上没有悬停，靠点） */
	const [forkOpen, setForkOpen] = useState(false);
	const hasForkTargets = (forkTo?.targets.length ?? 0) > 0;
	const hasForkSubmenu = hasForkTargets || Boolean(onSelectiveFork);
	const nativeForkTitle =
		fork === undefined
			? t("打开这条会话后，从它的标题上分叉", "Open this session, then fork from its title")
			: fork.enabled
				? t("从这条会话的最后一条消息派生一条新会话（原会话不动）", "Branch a new session from its last message")
				: (fork.reason ?? t("现在不能分叉", "Cannot fork right now"));

	return (
		<ProjectMenuPopover point={point} anchor={anchor} className="pi-menu" closeOnLeave onClose={onClose}>
			<button
				type="button"
				className="proj-menu-item"
				title={t("在新标签页打开这条会话（?session=…）", "Open this session in a new tab (?session=…)")}
				onClick={act(onOpenInNewTab)}
			>
				↗ {t("在新标签页打开", "Open in new tab")}
			</button>
			{splitSide ? (
				<button
					type="button"
					className="proj-menu-item"
					title={t("和右边那块交换位置", "Swap places with the right part")}
					onClick={act(splitSide.onMove)}
				>
					{splitSide.chatOnRight
						? // 标签只写动作：括号里的解释挪到 title（悬停才看），菜单才不会被解释撑得又长又啰
							`← ${t("移至左侧", "Move to the left")}`
						: `→ ${t("移至右侧面板", "Move to the right panel")}`}
				</button>
			) : null}
			<button type="button" className="proj-menu-item" onClick={act(onPin)}>
				📌 {pinned ? t("取消置顶会话", "Unpin session") : t("置顶会话", "Pin session")}
			</button>
			{onSetBotPrimary ? (
				<button
					type="button"
					className="proj-menu-item"
					title={t("点击左侧角色或群聊时默认进入这条会话", "Open this chat by default when clicking the Role or Group")}
					onClick={act(onSetBotPrimary)}
				>
					★ {t("设为主对话", "Set as main chat")}
				</button>
			) : null}
			{onSaveAsBot ? (
				<button
					type="button"
					className="proj-menu-item"
					title={t("复用当前会话的目录和模型创建一个左侧角色", "Create a Role from this session's folder & model")}
					onClick={act(onSaveAsBot)}
				>
					🤖 {t("存为角色…", "Save as Role…")}
				</button>
			) : null}
			{/* AI 重命名：和顶栏标题前那枚气泡图标是同一个动作（用户 2026-11-24 要求菜单里也放一条） */}
			{onAiRename ? (
				<button
					type="button"
					className="proj-menu-item"
					disabled={aiRenaming}
					title={t(
						"按这条会话的内容让 AI 起一个简洁的名字（会直接改会话名）",
						"Let AI name this session from its content (renames it directly)",
					)}
					onClick={act(onAiRename)}
				>
					💬 {aiRenaming ? t("AI 正在起名…", "AI is naming…") : t("AI 重命名", "AI rename")}
				</button>
			) : null}
			{onShare ? (
				<button
					type="button"
					className="proj-menu-item"
					title={t(
						"生成免密只读分享链接，或导出单文件 HTML 发给别人查看",
						"Create a read-only share link or download a standalone HTML file",
					)}
					onClick={act(onShare)}
				>
					🔗 {t("分享", "Share")}
				</button>
			) : null}
			{/*
			 * 归档紧挨删除（用户 2026-10-29：“归档图标放到删除上面”）：
			 * 两者都是“把这条会话从眼前拿掉”，放一起才不用先扫一遍整张菜单；
			 * 批量菜单（SessionBatchMenu）本来就是这个顺序，两处对齐。
			 */}
			<button
				type="button"
				className="proj-menu-item"
				title={t("从列表里隐藏，可在「已归档」里找回", "Hide it from the list; find it again under Archived")}
				onClick={act(onArchive)}
			>
				🗄 {t("归档", "Archive")}
			</button>
			<button
				type="button"
				className={`proj-menu-item proj-menu-danger${del.armed ? " proj-menu-item-armed" : ""}`}
				title={
					del.armed
						? t(
								`再点一次就真删「${title}」的会话文件：不可恢复`,
								`Click again to permanently delete the session file for "${title}"`,
							)
						: t(
								`把「${title}」连同磁盘上的会话文件一起删掉（不可恢复）；第一下只是确认`,
								`Delete "${title}" together with its session file on disk (cannot be undone); the first click only arms it`,
							)
				}
				onClick={() =>
					del.run(() => {
						onClose();
						onDelete();
					})
				}
				aria-label={del.armed ? t("再点一次确认删除", "Click again to confirm delete") : t("删除", "Delete")}
			>
				{del.armed ? t("🧨 再点一次确认删除", "🧨 Click again to delete") : `🧨 ${t("删除", "Delete")}`}
			</button>
			{/* 「分叉」放到菜单最后：鼠标划过就地展开子菜单时不会把「分享 / 归档 / 彻底删除」往下推 */}
			{hasForkSubmenu ? (
				<div className="fork-submenu" onMouseEnter={() => setForkOpen(true)}>
					<button
						type="button"
						className="proj-menu-item fork-submenu-toggle"
						aria-expanded={forkOpen}
						title={t("在当前引擎分叉、挑选轮次分叉，或分叉到其它引擎", "Fork in this engine, select turns, or fork to another engine")}
						onClick={() => setForkOpen((value) => !value)}
					>
						🌿 {t("分叉", "Fork")}
						<span className="fork-submenu-caret" aria-hidden="true">
							{forkOpen ? "▾" : "▸"}
						</span>
					</button>
					{forkOpen ? (
						<div className="fork-submenu-items" role="group" aria-label={t("分叉", "Fork")}>
							<button
								type="button"
								className="proj-menu-item fork-to-item"
								disabled={fork === undefined || !fork.enabled}
								title={nativeForkTitle}
								onClick={fork?.enabled ? act(fork.onFork) : undefined}
							>
								🌿 {t("在当前引擎分叉", "Fork in this engine")}
							</button>
							{onSelectiveFork ? (
								<button
									type="button"
									className="proj-menu-item fork-to-item"
									title={t(
										"勾选需要保留的问答轮次，剔除不需要的对话并创建干净新会话",
										"Pick specific Q&A turns to keep in a clean new session",
									)}
									onClick={act(onSelectiveFork)}
								>
									<SelectTurnsIcon size={14} />
									<span>{t("挑选轮次分叉", "Select turns to fork")}</span>
								</button>
							) : null}
							{hasForkTargets && forkTo ? (
								<ForkEngineItems targets={forkTo.targets} onPick={(engine) => act(() => forkTo.onForkTo(engine))()} />
							) : null}
						</div>
					) : null}
				</div>
			) : (
				<button
					type="button"
					className="proj-menu-item"
					disabled={fork === undefined || !fork.enabled}
					title={nativeForkTitle}
					onClick={fork?.enabled ? act(fork.onFork) : undefined}
				>
					🌿 {t("分叉", "Fork")}
				</button>
			)}
		</ProjectMenuPopover>
	);
}
