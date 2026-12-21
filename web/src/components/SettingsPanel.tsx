import { useEffect, useMemo, useRef, useState } from "react";
import { useAppSelector } from "../store.ts";
import type { SettingsView } from "../types.ts";
import { send, setSettings } from "../ws.ts";
import { THEMES, modeOf, type ThemeDef } from "../theme.ts";
import { useTheme } from "../use-theme.ts";
import { useChatDisplay } from "../use-chat-display.ts";
import { CHAT_WIDTHS, CHAT_WIDTH_MIN_PX, CHAT_WIDTH_STEP_PX, chatWidthCap } from "../chat-display.ts";
import { FONT_LADDERS, FONT_STEP_PX, fontMaxPx, fontMinPx, presetOfPx, type FontLayer } from "../font-scale.ts";
import { useSidebarFonts } from "../use-sidebar-font.ts";
import {
	PROCESS_AUTO_COLLAPSE_KEY,
	PROCESS_AUTO_FOLD_RUNNING_KEY,
	THINKING_OPEN_KEY,
	TOOL_OPEN_KEY,
	SELECTION_TOOLBAR_KEY,
	APPBAR_ITEM_LABEL,
	APPBAR_ITEM_LABEL_EN,
	APPBAR_PART_KEY,
	APPBAR_PART_LABEL,
	APPBAR_PART_LABEL_EN,
	APPBAR_PARTS,
	APPBAR_TEMPCHAT_DEFAULT,
	APPBAR_TEMPCHAT_KEY,
	APPBAR_TOGGLES,
	COMPOSER_ENTER_SEND_DEFAULT,
	COMPOSER_ENTER_SEND_KEY,
	COMPOSER_ITEM_KEY,
	COMPOSER_ITEM_LABEL,
	COMPOSER_ITEM_LABEL_EN,
	COMPOSER_TOGGLES,
	composerItemDefault,
	STATUSBAR_ITEM_KEY,
	STATUSBAR_ITEM_LABEL,
	STATUSBAR_ITEM_LABEL_EN,
	STATUSBAR_TOGGLES,
	statusbarItemDefault,
	SESSIONS_PER_PROJECT_DEFAULT,
	SESSIONS_PER_PROJECT_KEY,
	SESSIONS_PER_PROJECT_MAX,
	SESSIONS_PER_PROJECT_MIN,
	SIDEBAR_BOTS_DEFAULT,
	SIDEBAR_BOTS_KEY,
	CHAT_IMAGE_WIDTH_DEFAULT,
	CHAT_IMAGE_WIDTH_KEY,
	TERMINAL_FONT_KEY,
	TERMINAL_FONT_DEFAULT,
	TERMINAL_FONT_MIN,
	TERMINAL_FONT_MAX,
	type AppbarPart,
	type ComposerToggle,
	type StatusbarToggle,
} from "../ui-prefs.ts";
import { usePrefFlags } from "../use-pref-flags.ts";
import { useStoredBool } from "../use-stored-bool.ts";
import { useStoredNumber } from "../use-stored-number.ts";
import { useShortcuts } from "../use-shortcuts.ts";
import {
	comboFromEvent,
	findConflict,
	formatCombo,
	isLoneModifierEvent,
	isMacPlatform,
	isReservedCombo,
	loneModifierCombo,
	noteModifierKeys,
	shortcutLabel,
	type ShortcutId,
} from "../shortcuts.ts";
import { useAppbarItems } from "../use-appbar-items.ts";
import { useBrandName } from "../use-brand-name.ts";
import { BRAND_NAME, DEFAULT_BRAND_LOGO } from "../brand.ts";
import { BRAND_NAME_MAX } from "../brand-name.ts";
import { readLogoFile } from "../brand-logo.ts";
import { showToast } from "../toast.ts";
import { moveStatusbarItem, useStatusbarOrder } from "../statusbar-order.ts";

import { useLanguage, useT } from "../use-language.ts";
import { LANGUAGES, type Language } from "../language.ts";
import { PanelIcon } from "./PanelIcon.tsx";
import { EngineLogo } from "./EngineLogo.tsx";
import { EngineInstallDialog, type EngineInstallStatus } from "./EngineInstallDialog.tsx";
import { orderEngines, reorderEngineList } from "../engine-order.ts";
import {
	cancelQueuedInstall,
	getAgentInstallState,
	onAgentInstallChanged,
	requestAgentInstall,
	setAgentInstallMinimized,
	subscribeAgentInstall,
	type AgentInstallState,
} from "../agent-install.ts";
import { SettingsTabStrip } from "./SettingsTabStrip.tsx";
import { defaultSettingsTab, useSettingsTabOrder, type SettingsTabId } from "../settings-tabs.ts";
import { consumePendingSettingsTab, onSettingsTabRequest } from "../open-panel.ts";
import { setDesktopMenuShortcutsPaused } from "../desktop-updater.ts";
import { ShortcutsPane } from "./ShortcutsPane.tsx";

/** 上面那串占位示例的英文（三行示例，分行和中文那串一一对应） */

type SettingsTab = SettingsTabId;

/**
 * 设置面板（ADR-0020 §P1）：**内联在侧栏里，不是模态** —— ADR-0013 规定只有审批可以弹模态。
 *
 * 七个 tab（ADR-0030），默认停在「界面」（最常用的一组；也排在最左）：
 *   - **界面**：外框 —— 侧栏、对话里图片的最大宽度、
 *     顶栏（模型 / 技能 / 推送 / 语音 / 插件 / MCP / 子代理）、
 *     顶栏文字与图标（每个入口画不画文案 / 图标，只管顶栏那一排）、
 *     底部状态栏（所有项目的显隐与从左到右排序）。
 *     全是本机偏好（localStorage）、点一下或拖一下立刻生效。
 *     「设置」与大屏上压根看不见的东西不在可隐藏之列，否则就再也勾不回来了；
 *   - **对话**（原「通用」）：说的是对话区自己长什么样 ——
 *     对话窗口（模板 / 想想 / 快捷指令 的显隐）、快捷短语内容、想想的参数、
 *     过程（思考块 / 工具卡默认展开）、用量（那几处统计）。
 *     2026-10-29 用户把后三块（用量 / 对话窗口 / 过程）从「界面」搬了过来：
 *     它们不是“壳子”，是对话里的东西。
 *     保存方式两种：快捷短语 / 想想走 `set_settings`（服务端归一化后落盘并推快照，带「保存」按钮）；
 *     其余全是本机偏好，勾一下就生效。
 *     「快捷指令」的显隐以前写服务端（`quickPhrasesEnabled`，多设备一致），
 *     现在归本机：手机想不想看那一行、桌面想不想看，本来就该能不一样。
 *   - **外观**：只讲尺寸 —— 三处字号（聊天正文 / 侧栏项目名 / 侧栏会话名，共用 `font-scale.ts` 那张档位表）、
 *     内容宽度 4 档。顶栏的名称与高度挪到了「界面」（挨着顶栏那几块）。
 *   - **主题**：3 浅 + 3 深的色板卡（2026-10-29 从「外观」拆出来的一页）。
 *     这两页都是立刻生效、不用保存，只改本机 `<html data-theme>` / CSS 变量与 `localStorage`。
 *   - **快捷键**：一张表 + 改键 + 冲突提示（`shortcuts.ts`，本机偏好）。
 *   - **远程**：这台服务现在是怎么被访问的（本机 / 域名），**本机可以设 / 改访问密码**，
 *     远程可以**退出登录**。
 *     密码存在数据目录的 `password` 文件里（默认 `~/.pop-agent/password`），
 *     改完立即生效、不用重启；启动时 `-P` 给的也会写进去。登录态是一张 7 天的 cookie，
 *     没有退出入口的话「在别人电脑上登过一次」就只能等它过期。
 *
 * 「插件」不在这里：它是跟「模型 / 技能 / 推送」并列的一级面板（SidebarMenu 的 plugins）。
 *
 * 「要不要保存按钮」= 这条设置在不在服务端：在服务端就得有明确的提交动作，纯本机偏好则相反
 * （多一个保存步骤只会让人忘了按）。
 */
export function SettingsPanel() {
	/**
	 * 打开时停在**排序里的第一页**（用户 2026-10-29：「哪个在最左边第一个，到时点开设置时就显示它」）。
	 * 初始 state 用惰性求值读一次存储；之后拖拽改了顺序也不强行跳页 ——
	 * 用户正在看的那一页不能因为排序而自己跑掉，只有在下次打开时才会停在新的第一页。
	 */
	const [tab, setTab] = useState<SettingsTab>(() => consumePendingSettingsTab() ?? defaultSettingsTab());
	const [order, setOrder] = useSettingsTabOrder();
	useEffect(() => onSettingsTabRequest((next) => setTab(next)), []);
	const t = useT();
	/** 标签文案（顺序由 `order` 决定，见 `settings-tabs.ts`） */
	const labels: Record<SettingsTab, string> = {
		agents: t("引擎", "Engines"),
		ui: t("界面", "Interface"),
		/* 「通用」改名「对话」（用户 2026-10-29）：这一页只管对话区里那些东西，
		 * 叫「通用」反而看不出里头有什么。id 仍叫 `general`（长存的热键）。 */
		general: t("对话", "Chat"),
		appearance: t("外观", "Appearance"),
		/* 「主题」从「外观」里拆出来单独一页（用户 2026-10-29）：6 套色板是独立的一件事，
		 * 跟字号 / 宽度挤在同一页时，往下滚很久才看到。 */
		theme: t("主题", "Theme"),
		language: t("语言", "Language"),
		shortcuts: t("快捷键", "Shortcuts"),
	};
	/* 兜底：存储里没有当前页（老版本存的 / 手动改过）时回落到第一页，避免空白面板 */
	const activeTab: SettingsTab = order.includes(tab) ? tab : (order[0] ?? "agents");
	return (
		<div className="settings-stack">
			<SettingsTabStrip
				order={order}
				active={activeTab}
				label={(id) => labels[id]}
				onSelect={(id) => setTab(id)}
				onOrderChange={setOrder}
			/>
			{activeTab === "agents" ? (
				<EnabledEnginesSettings />
			) : activeTab === "general" ? (
				<GeneralSettings />
			) : activeTab === "appearance" ? (
				<AppearanceSettings />
			) : activeTab === "theme" ? (
				<ThemeSettings />
			) : activeTab === "language" ? (
				<LanguageSettings />
			) : activeTab === "shortcuts" ? (
				<ShortcutsPane />
			) : (
				<UiSettings />
			)}
		</div>
	);
}

/**
 * 语言：English / 中文（**英文是默认**；浏览器是中文的首次打开用中文）。
 *
 * 立刻生效、不用保存 —— 和主题同一类：只改这台机器上的显示。
 * 选项做成两张大卡而不是下拉：只有两种语言，看得见「现在选的是哪个」比少占一行更重要。
 */
function LanguageSettings() {
	const t = useT();
	const { language, setLanguage } = useLanguage();
	return (
		<>
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("语言", "Language")}</span>
					<span className="settings-sub">{t("界面文字用哪种语言", "Which language the interface uses")}</span>
				</div>
				<div className="settings-langs">
					{LANGUAGES.map((item) => (
						<label
							key={item.id}
							className={`settings-lang${language === item.id ? " settings-lang-on" : ""}`}
							title={item.label}
						>
							<input
								type="radio"
								name="settings-language"
								value={item.id}
								checked={language === item.id}
								onChange={() => setLanguage(item.id as Language)}
							/>
							<span className="settings-lang-name">{item.label}</span>
							<span className="settings-lang-hint">
								{item.id === "en"
									? t("默认", "Default")
									: t("浏览器是中文时默认", "Default when your browser is Chinese")}
							</span>
						</label>
					))}
				</div>
				<div className="settings-hint">
					{t(
						"点一下立即生效，不用保存。选择存在本机（localStorage），刷新后保持，不影响服务端和其它设备；默认英文，浏览器语言是中文的首次打开用中文。",
						"Takes effect immediately, nothing to save. The choice is stored on this machine (localStorage) and survives reloads; it does not touch the server or your other devices. English is the default — a Chinese browser gets Chinese on first launch.",
					)}
				</div>
			</div>
		</>
	);
}

/**
 * 对话：输入框上方那排的开关 + 它们的配置 + 对话区里的统计 / 过程。
 *
 * 2026-10-29 用户把「用量 / 对话窗口 / 过程」三块从「界面」搬到这里（当时叫「通用」、随后改名「对话」）：
 * 这三块全是“对话里长什么样”的事，跟左边栏 / 顶栏 / 底栏那种“外框”不是一类。
 * 顺序按“从输入框往外看”：输入框上方那排（对话窗口）→ 那排里的内容（快捷短语 / 想想）→
 * 对话区里的过程卡片 → 对话里的统计（用量）。
 *
 * 两类设置的保存方式不同，并排放着也不乱：快捷短语 / 想想走服务端（带「保存」按钮），
 * 其余全是本机偏好（勾一下就生效）。
 */
function GeneralSettings() {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);

	// ---- 想想 ----
	const thinkCount = snapshot?.settings.thinkCount ?? 5;
	const thinkTimeoutSec = snapshot?.settings.thinkTimeoutSec ?? 10;
	const [thinkDraft, setThinkDraft] = useState({ count: thinkCount, timeoutSec: thinkTimeoutSec });
	const [thinkDirty, setThinkDirty] = useState(false);

	useEffect(() => {
		if (thinkDirty) return;
		setThinkDraft({ count: thinkCount, timeoutSec: thinkTimeoutSec });
	}, [thinkCount, thinkTimeoutSec, thinkDirty]);

	const saveThink = () => {
		setSettings({ thinkCount: thinkDraft.count, thinkTimeoutSec: thinkDraft.timeoutSec });
		setThinkDirty(false);
	};

	return (
		<>
			{/* 勾选控件放最前：它是下面两块的“总开关”（不显示那排，下面的内容也就无所谓了） */}
			<ComposerSettings />
			{/*
			 * 「快捷短语」这一块 **2026-11-23 撤掉**（用户：「设置对话里的就不需要了」）：
			 * 短语的编辑已经并进「提示词」那个模板库里（模板下面就是快捷指令，带输入框），
			 * 少一个入口就不用两处维护同一份数据。
			 */}
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("想想", "Think")}</span>
					<span className="settings-sub">{t("下一步建议", "Next-step suggestions")}</span>
					<button
						type="button"
						className="btn btn-tiny settings-head-action"
						onClick={saveThink}
						disabled={!thinkDirty}
					>
						{t("保存", "Save")}
					</button>
				</div>
				<div className="settings-row">
					<label className="settings-field">
						<span>{t("一次生成", "Generate")}</span>
						<input
							className="settings-number"
							type="number"
							inputMode="numeric"
							min={1}
							max={5}
							value={thinkDraft.count}
							onChange={(event) => {
								const value = Number(event.target.value);
								if (!Number.isFinite(value)) return;
								setThinkDraft((draft) => ({ ...draft, count: Math.min(5, Math.max(1, Math.round(value))) }));
								setThinkDirty(true);
							}}
						/>
						<span>{t("条", "items")}</span>
					</label>
					<label className="settings-field">
						<span>{t("最多等", "Wait up to")}</span>
						<input
							className="settings-number"
							type="number"
							inputMode="numeric"
							min={5}
							max={180}
							step={5}
							value={thinkDraft.timeoutSec}
							onChange={(event) => {
								const value = Number(event.target.value);
								if (!Number.isFinite(value)) return;
								setThinkDraft((draft) => ({
									...draft,
									timeoutSec: Math.min(180, Math.max(5, Math.round(value))),
								}));
								setThinkDirty(true);
							}}
						/>
						<span>{t("秒", "s")}</span>
					</label>
				</div>
				<div className="settings-hint">
					{t(
						"「想想」用一次隐藏回合让模型出建议（不进对话）。超过这个时间还没出结果就中断，可以再点一次。",
						"Think runs a hidden turn to get suggestions (it never enters the conversation). If it takes longer than this, the turn is aborted and you can click again.",
					)}
				</div>
			</div>

			{/* 这两块原在「界面」tab（用户 2026-10-29：「这几块都移动到对话里去」）：
			 * 说的都是对话区本身，跟顶栏 / 侧栏同为“本机偏好、点一下生效”。
			 * 「标注」排在它们前面：它管的是「选字之后那一小下」，比过程卡片更靠近正文。 */}
			<AnnotationSettings />
			<ProcessSettings />
			<WorktreeSettings />
		</>
	);
}

type WorktreePrefsValue = NonNullable<SettingsView["worktreePrefs"]>;

const DEFAULT_WORKTREE_PREFS: WorktreePrefsValue = {
	autoMode: "smart",
	subagentAutoIsolate: true,
	autoGc: true,
	deleteMergedBranch: true,
};

let wtSettingsSeq = 0;

function WorktreeSettings() {
	const t = useT();
	const current = useAppSelector((state) => state.snapshot?.settings.worktreePrefs) ?? DEFAULT_WORKTREE_PREFS;

	const updatePrefs = (patch: Partial<WorktreePrefsValue>) => {
		const next: WorktreePrefsValue = { ...current, ...patch };
		void send({
			id: `req-wt-${Date.now()}-${++wtSettingsSeq}`,
			type: "set_settings",
			payload: { worktreePrefs: next },
		});
	};

	const modeOptions: Array<{
		id: WorktreePrefsValue["autoMode"];
		label: string;
		hint: string;
	}> = [
		{
			id: "smart",
			label: t("智能并发", "Smart"),
			hint: t("主仓忙碌或有改动时自动隔离（推荐）", "Auto-isolate when main is busy or dirty (recommended)"),
		},
		{
			id: "always",
			label: t("始终隔离", "Always"),
			hint: t("每次新会话自动创建独立 Worktree", "Create an isolated worktree for every new session"),
		},
		{
			id: "off",
			label: t("仅手动", "Manual"),
			hint: t("仅通过 Worktree 菜单手动创建", "Create only via the Worktree menu"),
		},
	];

	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("Worktree 自动隔离", "Worktree Automation")}</span>
				<span className="settings-sub">
					{t("并行会话与写子代理的 Git 隔离策略（服务端同步）", "Git isolation policy for concurrent sessions and writers")}
				</span>
			</div>
			<div className="settings-langs settings-langs-3" role="radiogroup" aria-label={t("自动隔离模式", "Auto isolation mode")}>
				{modeOptions.map((item) => (
					<label
						key={item.id}
						className={`settings-lang${current.autoMode === item.id ? " settings-lang-on" : ""}`}
					>
						<input
							type="radio"
							name="settings-worktree-auto-mode"
							value={item.id}
							checked={current.autoMode === item.id}
							onChange={() => updatePrefs({ autoMode: item.id })}
						/>
						<span className="settings-lang-name">{item.label}</span>
						<span className="settings-lang-hint">{item.hint}</span>
					</label>
				))}
			</div>
			<div className="wt-prefs-toggles">
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={current.subagentAutoIsolate}
						onChange={(event) => updatePrefs({ subagentAutoIsolate: event.target.checked })}
					/>
					{t("并行写子代理自动隔离到独立 Worktree", "Auto-isolate parallel writing subagents into worktrees")}
				</label>
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={current.autoGc}
						onChange={(event) => updatePrefs({ autoGc: event.target.checked })}
					/>
					{t("后台每小时自动回收已合并/空闲 Worktree", "Auto-reclaim merged/idle worktrees hourly")}
				</label>
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={current.deleteMergedBranch}
						onChange={(event) => updatePrefs({ deleteMergedBranch: event.target.checked })}
					/>
					{t("合入主分支清理时同时删除已合并分支", "Delete merged branch when cleaning up after merge")}
				</label>
			</div>
		</div>
	);
}

/**
 * 标注：在对话里**选中一段文字**后浮出来的那颗小工具栏（添加到会话 / 标注 / 在临时会话中提问）
 * 要不要弹。纯本机偏好，勾一下立即生效（见 `ui-prefs.ts` 的 `SELECTION_TOOLBAR_KEY`）。
 *
 * 只管「弹不弹」：已经标好的引用 + 编号、输入框里那行「N 条注释」都不受影响 ——
 * 那已经是会话的内容了，把开关关掉不该让历史里的标注一夜之间消失。
 */
function AnnotationSettings() {
	const t = useT();
	const [on, setOn] = useStoredBool(SELECTION_TOOLBAR_KEY, true);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("标注", "Annotations")}</span>
				<span className="settings-sub">
					{t("选中文字后浮出的小工具栏", "The toolbar that pops up on text selection")}
				</span>
			</div>
			<div className="settings-checks">
				<label className="settings-toggle settings-check">
					<input type="checkbox" checked={on} onChange={(event) => setOn(event.target.checked)} />
					<span className="settings-check-icon" aria-hidden="true">
						✍️
					</span>
					{t("开启选中标注", "Enable selection annotations")}
				</label>
			</div>
			<div className="settings-hint">
				{t(
					"打开时，在对话里选中一段文字会浮出「添加到会话 / 标注 / 在临时会话中提问」；关掉后选字就只是选字（复制、搜索都不受打扰）。已标好的内容照旧显示。只存本机，手机和桌面各记各的。",
					"On: selecting text in the conversation shows Add to session / Annotate / Ask in the side chat. Off: selecting text is just selecting (copying stays unobstructed). Existing annotations are kept. Stored per device.",
				)}
			</div>
		</div>
	);
}

/** 过程：对话区里那两类卡片默认展开与否（原「对话」tab，现并入「对话」页的最后一组） */
function ProcessSettings() {
	const t = useT();
	const [thinkingOpen, setThinkingOpen] = useStoredBool(THINKING_OPEN_KEY, false);
	const [toolOpen, setToolOpen] = useStoredBool(TOOL_OPEN_KEY, false);
	const [autoCollapse, setAutoCollapse] = useStoredBool(PROCESS_AUTO_COLLAPSE_KEY, true);
	const [autoFoldRunning, setAutoFoldRunning] = useStoredBool(PROCESS_AUTO_FOLD_RUNNING_KEY, true);
	return (
		<>
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("过程", "Process")}</span>
					<span className="settings-sub">{t("思考块 + 工具卡", "Thinking blocks + tool cards")}</span>
				</div>
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={autoFoldRunning}
						onChange={(event) => setAutoFoldRunning(event.target.checked)}
					/>
					{t("会话过程折叠", "Collapse session process")}
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={autoCollapse} onChange={(event) => setAutoCollapse(event.target.checked)} />
					{t("会话完成折叠", "Collapse when the session completes")}
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={!thinkingOpen} onChange={(event) => setThinkingOpen(!event.target.checked)} />
					{t("会话思考折叠", "Collapse thinking blocks")}
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={!toolOpen} onChange={(event) => setToolOpen(!event.target.checked)} />
					{t("会话工具折叠", "Collapse tool cards")}
				</label>
			</div>
		</>
	);
}

/**
 * 界面：顶栏名称 / 高度 + 左侧栏 + 顶栏 + 底栏 —— 都是“外框”这类事。
 *
 * 分组跟界面上那几块一一对应，用户找东西的顺序也是这个：先看左边那一栏（侧栏里有几条会话）、
 * 再看上面、再看下面。
 * 全是本机偏好，点一下立刻生效、不用保存。
 *
 * 2026-10-29 用户把「用量 / 对话窗口 / 过程」三块搬到了「对话」tab（说的都是对话区自己长什么样）；
 * 同一天又把「对话里图片的最大宽度」搬到了「外观」，紧跟在「聊天字体大小」下面 ——
 * 那也是"读对话时字和图多大"的事，跟字号是一类，不该留在"壳子"里。
 */
function UiSettings() {
	return (
		<>
			{/* 顶栏名称：挨着顶栏，所以放在「左侧栏」上面（原在「外观」） */}
			<BrandSettings />
			{/* 「顶栏高度」设置已去掉（用户 2026-11-24：「这个设置不要了，固定不可改」）：
			 * 顶栏现在就固定为标准大小（见 appbar-scale.ts 的 initAppbarScale） */}
			{/* 三处字号并排：聊天正文 → 侧栏项目名 → 侧栏会话名。
			    都是「字多大」这一类，放一起才不用在 tab 里来回找；同一套档位卡片。 */}
			<SidebarSettings />
			<AppbarSettings />
			<AppbarPartsSettings />
			<StatusbarSettings />
		</>
	);
}

/**
 * 「可用 Agent」白名单与显示顺序：决定前台顶栏/底栏切换器、多引擎 PK、@ 委派、
 * 角色表单、定时任务、跨引擎分叉与手机端抽屉里显示哪些 Agent 以及展示顺序。
 * 写服务端 `settings.enabledEngines` + `settings.engineOrder`，多端实时同步。
 */
function engineVersionText(version: string | null | undefined): string {
	if (!version) return "";
	return /^\d/.test(version) ? `v${version}` : version;
}

/** 六点拖拽把手图标（⋮⋮） */
function DragGripIcon() {
	return (
		<svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
			<circle cx="3.5" cy="3.5" r="1.25" />
			<circle cx="8.5" cy="3.5" r="1.25" />
			<circle cx="3.5" cy="8" r="1.25" />
			<circle cx="8.5" cy="8" r="1.25" />
			<circle cx="3.5" cy="12.5" r="1.25" />
			<circle cx="8.5" cy="12.5" r="1.25" />
		</svg>
	);
}

function EnabledEnginesSettings() {
	const t = useT();
	const snapshot = useAppSelector((state) => state.snapshot);
	const allEngines = snapshot?.engines ?? [];
	const activeEngine = snapshot?.engine ?? "";
	const liveVersion = snapshot?.versions?.engine ?? null;
	const allowlist = snapshot?.settings.enabledEngines ?? [];
	const savedOrder = snapshot?.settings.engineOrder;
	const [statusMap, setStatusMap] = useState<Record<string, EngineInstallStatus>>({});
	const [statusLoaded, setStatusLoaded] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const [guideEngine, setGuideEngine] = useState<{ name: string; label: string } | null>(null);
	const [installState, setInstallState] = useState<AgentInstallState>(() => getAgentInstallState());
	const [dragName, setDragName] = useState<string | null>(null);
	const [dropTarget, setDropTarget] = useState<{ name: string; position: "before" | "after" } | null>(null);
	const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);

	const orderSyncKey = `${(savedOrder ?? []).join(",")}|${allowlist.join(",")}`;
	useEffect(() => {
		setOptimisticOrder(null);
	}, [orderSyncKey]);

	const orderedEngines = useMemo(
		() => orderEngines(allEngines, optimisticOrder ?? savedOrder, allowlist),
		[allEngines, optimisticOrder, savedOrder, allowlist],
	);

	const loadStatus = async () => {
		setRefreshing(true);
		try {
			const res = await fetch("/api/engines");
			if (!res.ok) return;
			const body = (await res.json()) as { engines?: EngineInstallStatus[] };
			if (!body?.engines) return;
			const next: Record<string, EngineInstallStatus> = {};
			for (const item of body.engines) next[item.name] = item;
			setStatusMap(next);
			setStatusLoaded(true);
		} catch {
			// ignore
		} finally {
			setRefreshing(false);
		}
	};

	useEffect(() => {
		void loadStatus();
	}, [allEngines.length]);

	useEffect(() => onAgentInstallChanged(() => void loadStatus()), []);
	useEffect(() => subscribeAgentInstall(setInstallState), []);

	if (allEngines.length === 0) {
		return (
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("可用引擎", "Enabled Engines")}</span>
					<span className="settings-sub">{t("正在读取可用引擎…", "Loading available engines…")}</span>
				</div>
			</div>
		);
	}

	const isChecked = (name: string) => allowlist.length === 0 || allowlist.includes(name);
	const currentOrder = orderedEngines.map((eng) => eng.name);
	const installedNames = orderedEngines
		.filter((eng) => statusMap[eng.name]?.installed === true)
		.map((eng) => eng.name);

	const commitReorder = (dragged: string, target: string, position: "before" | "after") => {
		const nextOrder = reorderEngineList(currentOrder, dragged, target, position);
		if (nextOrder === currentOrder) return;
		setOptimisticOrder(nextOrder);
		const enabledSet = new Set(allowlist.length === 0 ? currentOrder : allowlist);
		const allSelected = nextOrder.every((name) => enabledSet.has(name));
		const nextEnabled = allSelected ? [] : nextOrder.filter((name) => enabledSet.has(name));
		setSettings({ engineOrder: nextOrder, enabledEngines: nextEnabled });
	};

	const toggleEngine = (name: string, checked: boolean) => {
		const currentSet = new Set(allowlist.length === 0 ? currentOrder : allowlist);
		if (checked) {
			currentSet.add(name);
		} else {
			if (currentSet.size <= 1) {
				showToast({ text: t("至少保留一个可用引擎", "Keep at least one engine enabled") });
				return;
			}
			currentSet.delete(name);
		}
		const nextEnabled = currentOrder.filter((item) => currentSet.has(item));
		const allSelected = nextEnabled.length === currentOrder.length;
		const hasCustomOrder =
			(savedOrder?.length ?? 0) > 0 || currentOrder.some((item, idx) => item !== allEngines[idx]?.name);
		setSettings({
			enabledEngines: allSelected ? [] : nextEnabled,
			...(hasCustomOrder ? { engineOrder: currentOrder } : {}),
		});
	};

	const selectInstalled = () => {
		if (installedNames.length === 0) return;
		const allSelected = orderedEngines.every((e) => installedNames.includes(e.name));
		const hasCustomOrder =
			(savedOrder?.length ?? 0) > 0 || currentOrder.some((item, idx) => item !== allEngines[idx]?.name);
		setSettings({
			enabledEngines: allSelected ? [] : installedNames,
			...(hasCustomOrder ? { engineOrder: currentOrder } : {}),
		});
	};

	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("可用引擎", "Enabled Engines")}</span>
				<span className="settings-sub">
					{t("勾选的才会显示在前台和手机端，拖动可调整显示顺序", "Only checked engines appear in Web and Mobile · Drag to reorder")}
					{installedNames.length > 0 ? (
						<>
							{" · "}
							<button type="button" className="settings-agent-quick" onClick={selectInstalled}>
								{t(`仅勾选本机已装 (${installedNames.length})`, `Select installed (${installedNames.length})`)}
							</button>
						</>
					) : null}
					{" · "}
					<button
						type="button"
						className="settings-agent-quick"
						disabled={refreshing}
						onClick={() => void loadStatus()}
					>
						{refreshing ? t("检测中…", "Checking…") : t("重新检测", "Re-check")}
					</button>
				</span>
			</div>
			<div
				className="settings-agent-list"
				onDragOver={(event) => {
					if (!dragName) return;
					event.preventDefault();
					event.dataTransfer.dropEffect = "move";
				}}
			>
				{orderedEngines.map((eng) => {
					const checked = isChecked(eng.name);
					const isDragging = dragName === eng.name;
					const isDropBefore =
						dropTarget?.name === eng.name && dropTarget.position === "before" && dragName !== eng.name;
					const isDropAfter =
						dropTarget?.name === eng.name && dropTarget.position === "after" && dragName !== eng.name;
					const st = statusMap[eng.name];
					const installed = st?.installed;
					const primaryCmd = st?.commands?.[0]?.command ?? null;
					const uninstallCmd = st?.uninstallCommand ?? null;
					const ver = engineVersionText((eng.name === activeEngine ? liveVersion : null) ?? eng.version ?? null);
					const runningItem = installState.items.find(
						(item) => item.status === "running" && item.engine.name === eng.name,
					);
					const queuedList = installState.items.filter((item) => item.status === "queued");
					const queuedIndex = queuedList.findIndex((item) => item.engine.name === eng.name);
					const queuedItem = queuedIndex >= 0 ? queuedList[queuedIndex] : null;
					return (
						<div
							className={`settings-agent-row${checked ? " settings-agent-row-on" : ""}${isDragging ? " is-dragging" : ""}${isDropBefore ? " is-drop-before" : ""}${isDropAfter ? " is-drop-after" : ""}`}
							key={eng.name}
							draggable
							onDragStart={(event) => {
								const target = event.target as HTMLElement | null;
								if (target?.closest("button, input, a")) {
									event.preventDefault();
									return;
								}
								setDragName(eng.name);
								setDropTarget(null);
								event.dataTransfer.effectAllowed = "move";
								event.dataTransfer.setData("text/plain", eng.name);
							}}
							onDragOver={(event) => {
								event.preventDefault();
								event.dataTransfer.dropEffect = "move";
								if (!dragName || dragName === eng.name) {
									if (dropTarget !== null) setDropTarget(null);
									return;
								}
								const rect = event.currentTarget.getBoundingClientRect();
								const position: "before" | "after" =
									event.clientY < rect.top + rect.height / 2 ? "before" : "after";
								setDropTarget((prev) =>
									prev && prev.name === eng.name && prev.position === position
										? prev
										: { name: eng.name, position },
								);
							}}
							onDragLeave={(event) => {
								if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
									setDropTarget((prev) => (prev?.name === eng.name ? null : prev));
								}
							}}
							onDrop={(event) => {
								event.preventDefault();
								const dragged = dragName || event.dataTransfer.getData("text/plain");
								const rect = event.currentTarget.getBoundingClientRect();
								const position: "before" | "after" =
									event.clientY < rect.top + rect.height / 2 ? "before" : "after";
								setDragName(null);
								setDropTarget(null);
								if (dragged && dragged !== eng.name) {
									commitReorder(dragged, eng.name, position);
								}
							}}
							onDragEnd={() => {
								setDragName(null);
								setDropTarget(null);
							}}
						>
							<span
								className="settings-agent-grip"
								title={t("拖动调整显示顺序", "Drag to reorder")}
								aria-hidden="true"
							>
								<DragGripIcon />
							</span>
							<label className="settings-agent-main">
								<input
									className="settings-agent-check"
									type="checkbox"
									checked={checked}
									onChange={(event) => toggleEngine(eng.name, event.target.checked)}
								/>
								<div className="settings-agent-body">
									<div className="settings-agent-top">
										<EngineLogo engine={eng.name} size={20} />
										<span className="settings-agent-label">{t(eng.label)}</span>
										{ver ? <span className="settings-agent-version">{ver}</span> : null}
										{statusLoaded && installed === true ? (
											<span className="settings-agent-pill settings-agent-pill-ok">
												{t("已安装", "Installed")}
											</span>
										) : null}
										{statusLoaded && installed === false ? (
											<span className="settings-agent-pill">{t("未安装", "Not installed")}</span>
										) : null}
										{runningItem ? (
											<button
												type="button"
												className="settings-agent-running-btn"
												title={t("点击查看终端进度", "Click to view terminal progress")}
												onClick={(event) => {
													event.preventDefault();
													event.stopPropagation();
													setAgentInstallMinimized(false);
												}}
											>
												<span className="agent-install-pill-dot" aria-hidden="true" />
												{runningItem.mode === "uninstall"
													? t("卸载中…", "Uninstalling…")
													: t("安装中…", "Installing…")}
											</button>
										) : queuedItem ? (
											<span className="settings-agent-queued-wrap">
												<span className="settings-agent-queued-tag">
													{t(`排队 #${queuedIndex + 1}`, `Queued #${queuedIndex + 1}`)}
												</span>
												<button
													type="button"
													className="settings-agent-cancel-btn"
													onClick={(event) => {
														event.preventDefault();
														event.stopPropagation();
														cancelQueuedInstall(queuedItem.id);
													}}
												>
													{t("取消", "Cancel")}
												</button>
											</span>
										) : statusLoaded && installed === true && uninstallCmd ? (
											<button
												type="button"
												className="settings-agent-uninstall-btn"
												title={t(`打开终端执行：${uninstallCmd}`, `Run in terminal: ${uninstallCmd}`)}
												onClick={(event) => {
													event.preventDefault();
													event.stopPropagation();
													requestAgentInstall({
														engine: { name: eng.name, label: eng.label },
														mode: "uninstall",
														command: uninstallCmd,
													});
												}}
											>
												{t("卸载", "Uninstall")}
											</button>
										) : statusLoaded && installed === false ? (
											<button
												type="button"
												className="settings-agent-install-btn"
												title={
													primaryCmd
														? t(`打开终端执行：${primaryCmd}`, `Run in terminal: ${primaryCmd}`)
														: t(`查看 ${eng.label} 安装指引`, `View install guide for ${eng.label}`)
												}
												onClick={(event) => {
													event.preventDefault();
													event.stopPropagation();
													if (primaryCmd) {
														requestAgentInstall({
															engine: { name: eng.name, label: eng.label },
															mode: "install",
															command: primaryCmd,
															afterInstall: st?.afterInstall
																? t(st.afterInstall, st.afterInstallEn ?? st.afterInstall)
																: undefined,
														});
													} else {
														setGuideEngine({ name: eng.name, label: eng.label });
													}
												}}
											>
												{primaryCmd ? t("安装", "Install") : t("安装方式", "Guide")}
											</button>
										) : null}
									</div>
									{eng.description ? <div className="settings-agent-desc">{t(eng.description)}</div> : null}
								</div>
							</label>
						</div>
					);
				})}
			</div>
			{guideEngine ? (
				<EngineInstallDialog
					engine={guideEngine}
					onClose={() => setGuideEngine(null)}
					onInstalled={() => void loadStatus()}
				/>
			) : null}
		</div>
	);
}

/**
 * 对话里的图片：最大宽度几档（默认 400）。
 *
 * 为什么给几档按钮而不是输入框：这是「看着舒不舒服」的事，试一下就知道，
 * 没人想记一个像素值。320 以下截图里的字开始糊、720 以上又回到「占满气泡」，所以中间留四档 + 原尺寸。
 * 用 `.settings-lang*` 那套卡片（跟「聊天内容宽度」同一个样式）：选中态一眼看得见。
 */
const CHAT_IMAGE_OPTIONS: { value: number; label: string; labelEn: string }[] = [
	{ value: 320, label: "小", labelEn: "S" },
	{ value: 400, label: "中", labelEn: "M" },
	{ value: 520, label: "大", labelEn: "L" },
	{ value: 720, label: "特大", labelEn: "XL" },
	{ value: 0, label: "原尺寸", labelEn: "Natural" },
];

function ChatImageSettings() {
	const t = useT();
	const [width, setWidth] = useStoredNumber(CHAT_IMAGE_WIDTH_KEY, CHAT_IMAGE_WIDTH_DEFAULT, 0, 4000);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("图片", "Images")}</span>
				<span className="settings-sub">{t("对话里图片的最大显示宽度", "Max width of images in the chat")}</span>
			</div>
			<div className="settings-langs settings-langs-5 settings-langs-compact">
				{CHAT_IMAGE_OPTIONS.map((option) => (
					<label
						key={option.value}
						className={`settings-lang${width === option.value ? " settings-lang-on" : ""}`}
						title={option.value > 0 ? `${option.value}px` : t("不额外收窄，按图片本身大小", "No extra cap")}
					>
						<input
							type="radio"
							name="settings-chat-image-width"
							value={option.value}
							checked={width === option.value}
							onChange={() => setWidth(option.value)}
						/>
						<span className="settings-lang-name">{t(option.label, option.labelEn)}</span>
						<span className="settings-lang-hint">
							{option.value > 0 ? `${option.value}px` : t("不设上限", "No cap")}
						</span>
					</label>
				))}
			</div>
			<div className="settings-hint">
				{t(
					"截图先按设备像素比折回真实大小，再套这个上限；点图仍可看原图。改完立刻生效，不用保存。",
					"Screenshots are first scaled back to their real size, then capped by this width. Click an image for the original. Applies immediately, nothing to save.",
				)}
			</div>
		</div>
	);
}

/**
 * 侧栏：每个项目默认摆几个会话（其余折成一行「还有 N 个…」）。
 *
 * 为什么可调：侧栏就那么点高，而「看几条算够」跟屏幕高度、项目数都相关 ——
 * 10 是个好默认，不是个好硬编码。输入框直接夹到 1–50（手动改 localStorage 也不会弄出一张长图）。
 */
function SidebarSettings() {
	const t = useT();
	const [count, setCount] = useStoredNumber(
		SESSIONS_PER_PROJECT_KEY,
		SESSIONS_PER_PROJECT_DEFAULT,
		SESSIONS_PER_PROJECT_MIN,
		SESSIONS_PER_PROJECT_MAX,
	);
	const [showBots, setShowBots] = useStoredBool(SIDEBAR_BOTS_KEY, SIDEBAR_BOTS_DEFAULT);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("左侧栏", "Left sidebar")}</span>
				<span className="settings-sub">{t("每个项目摆多少会话", "Sessions per project")}</span>
			</div>
			<div className="settings-row">
				<label className="settings-field">
					<span>{t("每个项目显示", "Show")}</span>
					<input
						className="settings-number"
						type="number"
						inputMode="numeric"
						min={SESSIONS_PER_PROJECT_MIN}
						max={SESSIONS_PER_PROJECT_MAX}
						value={count}
						onChange={(event) => {
							const value = Number(event.target.value);
							if (Number.isFinite(value)) setCount(value);
						}}
					/>
					<span>{t("条", "sessions")}</span>
				</label>
			</div>
			<div className="settings-hint">
				{t(
					`默认 ${SESSIONS_PER_PROJECT_DEFAULT} 条，范围 ${SESSIONS_PER_PROJECT_MIN}–${SESSIONS_PER_PROJECT_MAX}。超出的折成一行「还有 N 个…」，点一下全展开。改完立刻生效，不用保存。`,
					`Default ${SESSIONS_PER_PROJECT_DEFAULT}, range ${SESSIONS_PER_PROJECT_MIN}–${SESSIONS_PER_PROJECT_MAX}. The rest collapse into one “and N more…” row that expands on click. Applies immediately, nothing to save.`,
				)}
			</div>
			<div className="settings-checks">
				<label className="settings-toggle settings-check">
					<input type="checkbox" checked={showBots} onChange={(event) => setShowBots(event.target.checked)} />
					{t("左侧栏 Bots", "Sidebar Bots")}
				</label>
			</div>
			<div className="settings-hint">
				{t(
					"取消勾选后隐藏左侧栏 Bots 区块，已创建的 Bot 与对话不受影响。",
					"Hide the Bots section in the sidebar; existing bots and chats are kept.",
				)}
			</div>
		</div>
	);
}

/** 顶栏：勾上才在顶部那一排显示（纯本机偏好，点一下立刻生效、不用保存） */
function AppbarSettings() {
	const t = useT();
	const [visible, setVisible] = useAppbarItems();
	// 「临时会话」不是面板（它是个动作：在右侧新开一条聊天），单独一个 key；默认不勾
	const [tempChat, setTempChat] = useStoredBool(APPBAR_TEMPCHAT_KEY, APPBAR_TEMPCHAT_DEFAULT);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("顶栏", "Top bar")}</span>
				<span className="settings-sub">{t("那一排入口显示哪些", "Which entries that row shows")}</span>
			</div>
			<div className="settings-checks">
				{APPBAR_TOGGLES.map((item) => (
					<label className="settings-toggle settings-check" key={item}>
						<input
							type="checkbox"
							checked={visible[item]}
							onChange={(event) => setVisible(item, event.target.checked)}
						/>
						{/* 图标跟顶栏上那颗是同一个（面板走 PanelIcon），勾的就是你看到的那个按钮 */}
						<span className="settings-check-icon" aria-hidden="true">
							<PanelIcon name={item} />
						</span>
						{t(APPBAR_ITEM_LABEL[item], APPBAR_ITEM_LABEL_EN[item])}
					</label>
				))}
				{/* 「临时会话」排在这一排的最后：它不属于「打开哪个面板」那一类，
				    图标直接用顶栏那颗 💬（`TempChatButton`），勾的就是你看到的那个按钮 */}
				<label className="settings-toggle settings-check">
					<input type="checkbox" checked={tempChat} onChange={(event) => setTempChat(event.target.checked)} />
					<span className="settings-check-icon" aria-hidden="true">
						💬
					</span>
					{t("临时会话", "Temp session")}
				</label>
			</div>
		</div>
	);
}

/**
 * 顶栏入口的「长什么样」：文案 / 图标各一个开关（纯本机偏好，点一下立刻生效）。
 *
 * 单独一张卡而不是塞进上面那张：上面那张回答「显不显示这一项」，这张回答「显示了长什么样」，
 * 两个问题一份清单混在一起，勾起来会分不清自己刚关掉的是入口还是它的字。
 * 只作用于顶栏；侧栏底部那排 / 弹窗 tab 不受影响。
 */
function AppbarPartsSettings() {
	const t = useT();
	const [shown, setShown] = usePrefFlags(APPBAR_PARTS, APPBAR_PART_KEY);
	// 图标位里的那个单字：中文是「文 / 图」，英文换成同样一眼能认出的字形
	const icons: Record<AppbarPart, string> = { label: t("文", "T"), icon: t("图", "▣") };
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("顶栏文字与图标", "Top bar labels & icons")}</span>
				<span className="settings-sub">{t("每个入口显示什么", "What each entry shows")}</span>
			</div>
			<div className="settings-checks">
				{APPBAR_PARTS.map((part) => (
					<label className="settings-toggle settings-check" key={part}>
						<input type="checkbox" checked={shown[part]} onChange={(event) => setShown(part, event.target.checked)} />
						<span className="settings-check-icon" aria-hidden="true">
							{icons[part]}
						</span>
						{t(APPBAR_PART_LABEL[part], APPBAR_PART_LABEL_EN[part])}
					</label>
				))}
			</div>
			<div className="settings-hint">
				{t(
					"只影响顶栏那一排。两个都不勾时仍然画图标 —— 一排看不见的按钮就等于把入口弄丢了。",
					"Top bar row only. With both off the icon still shows: a row of invisible buttons would just lose the entries.",
				)}
			</div>
		</div>
	);
}

/** 底部：所有状态栏项目的显隐与顺序（纯本机偏好）。设置入口始终保留。 */
function StatusbarSettings() {
	const t = useT();
	const [visible, setVisible] = usePrefFlags(STATUSBAR_TOGGLES, STATUSBAR_ITEM_KEY, statusbarItemDefault);
	const [order, setOrder] = useStatusbarOrder();
	const [dragging, setDragging] = useState<StatusbarToggle | null>(null);
	const [dragOver, setDragOver] = useState<StatusbarToggle | null>(null);
	const icons: Record<StatusbarToggle, string> = {
		settings: "⚙️",
		approval: "🔓",
		engine: "◉",
		queued: "⏳",
		running: "◌",
		context: "◔",
		history: "📜",
		prompt: "🧾",
		terminal: "🖥️",
		top: "⬆️",
	};
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("底部", "Bottom")}</span>
				<span className="settings-sub">{t("显隐与从左到右的顺序", "Visibility and left-to-right order")}</span>
			</div>
			<div className="statusbar-settings-list">
				{order.map((item) => (
					<div
						className={`statusbar-setting-row${dragging === item ? " is-dragging" : ""}${dragOver === item && dragging !== item ? " is-drag-over" : ""}`}
						key={item}
						draggable
						onDragStart={(event) => {
							setDragging(item);
							setDragOver(null);
							event.dataTransfer.effectAllowed = "move";
							event.dataTransfer.setData("text/plain", item);
						}}
						onDragOver={(event) => {
							event.preventDefault();
							event.dataTransfer.dropEffect = "move";
							if (dragging !== item) setDragOver(item);
						}}
						onDragLeave={() => {
							if (dragOver === item) setDragOver(null);
						}}
						onDrop={(event) => {
							event.preventDefault();
							const dragged = event.dataTransfer.getData("text/plain") as StatusbarToggle;
							const from = order.indexOf(dragged);
							const to = order.indexOf(item);
							if (from >= 0 && to >= 0) setOrder(moveStatusbarItem(order, from, to));
							setDragging(null);
							setDragOver(null);
						}}
						onDragEnd={() => {
							setDragging(null);
							setDragOver(null);
						}}
					>
						<span className="statusbar-setting-grip" aria-hidden="true">
							⠿
						</span>
						<label className="settings-toggle settings-check">
							<input
								type="checkbox"
								checked={item === "settings" ? true : visible[item]}
								disabled={item === "settings"}
								onChange={(event) => setVisible(item, event.target.checked)}
							/>
							<span className="settings-check-icon" aria-hidden="true">
								{icons[item]}
							</span>
							{t(STATUSBAR_ITEM_LABEL[item], STATUSBAR_ITEM_LABEL_EN[item])}
						</label>
					</div>
				))}
			</div>
			<div className="settings-hint">
				{t(
					"拖动左侧的点状把手可以改变状态栏从左到右的顺序；取消勾选即可隐藏对应项目。「设置」始终保留，避免把自己关掉后找不回来。",
					"Drag the dotted handle to change the left-to-right order. Uncheck an item to hide it. Settings always stays available so you cannot lock yourself out.",
				)}
			</div>
		</div>
	);
}

/** 对话窗口：输入框上方那一排按钮（项目 / 分支 / Worktree / 模型 / 思考强度 / 指挥 / 提示词 / 想想 / 快捷指令）的显隐 —— 都是本机偏好 */
function ComposerSettings() {
	const t = useT();
	const [visible, setVisible] = usePrefFlags(COMPOSER_TOGGLES, COMPOSER_ITEM_KEY, composerItemDefault);
	// 裸回车是发还是换行（2026-11-24 用户：「这里要可以设置一个键哎」）
	const [enterSend, setEnterSend] = useStoredBool(COMPOSER_ENTER_SEND_KEY, COMPOSER_ENTER_SEND_DEFAULT);
	const [shortcutMap, saveShortcuts] = useShortcuts();
	const mac = isMacPlatform();
	const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
	const [shortcutNotice, setShortcutNotice] = useState<string | null>(null);

	useEffect(() => {
		if (!recordingId) return;
		setDesktopMenuShortcutsPaused(true);
		let loneCode: string | null = null;
		const apply = (combo: string): void => {
			if (isReservedCombo(combo)) {
				setShortcutNotice(
					t(
						`「${formatCombo(combo, mac)}」会被浏览器先吃掉，请换个组合`,
						`${formatCombo(combo, mac)} is reserved by the browser — pick another combo`,
					),
				);
				return;
			}
			const conflict = findConflict(shortcutMap, combo, recordingId);
			if (conflict) {
				const label = shortcutLabel(conflict);
				setShortcutNotice(
					t(
						`「${formatCombo(combo, mac)}」已给「${label.zh}」使用，请先清掉或换一个`,
						`${formatCombo(combo, mac)} is already used by “${label.en}”`,
					),
				);
				return;
			}
			saveShortcuts({ ...shortcutMap, [recordingId]: combo });
			setRecordingId(null);
			setShortcutNotice(null);
		};
		const onKey = (event: KeyboardEvent) => {
			noteModifierKeys(event);
			event.preventDefault();
			event.stopPropagation();
			if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
				setRecordingId(null);
				setShortcutNotice(null);
				loneCode = null;
				return;
			}
			if (isLoneModifierEvent(event)) {
				loneCode = event.code ?? "";
				return;
			}
			loneCode = null;
			const combo = comboFromEvent(event);
			if (combo) apply(combo);
		};
		const onKeyUp = (event: KeyboardEvent) => {
			noteModifierKeys(event);
			if (loneCode === null || (event.code ?? "") !== loneCode) return;
			loneCode = null;
			event.preventDefault();
			event.stopPropagation();
			const combo = loneModifierCombo(event);
			if (combo) apply(combo);
		};
		const onPointerDown = (event: PointerEvent) => {
			if ((event.target as Element | null)?.closest?.(".shortcut-row")) return;
			setRecordingId(null);
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			setDesktopMenuShortcutsPaused(false);
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [recordingId, shortcutMap, saveShortcuts, mac, t]);

	const sendKeyText = shortcutMap.sendMessage ? formatCombo(shortcutMap.sendMessage, mac) : t("未设置", "Unbound");
	const composerShortcutItems: readonly { id: ShortcutId; label: string; labelEn: string; hint: string; hintEn: string }[] = [
		{
			id: "sendMessage",
			label: "发送消息",
			labelEn: "Send message",
			hint: "空闲时发送；回合进行中按引擎能力插队或排队（与「快捷键」页同步）",
			hintEn: "Sends when idle; steers or queues when running (synced with Shortcuts)",
		},
		{
			id: "steerMessage",
			label: "插队",
			labelEn: "Steer",
			hint: "回合进行中立即插队（与「快捷键」页同步）",
			hintEn: "Steers into the running turn (synced with Shortcuts)",
		},
	];
	// 2026-11-23：「模型 / 思考强度」从状态栏并进这一组（它们已经挪到输入框上方了）
	const icons: Record<ComposerToggle, string> = {
		project: "📁",
		branch: "⎇",
		worktree: "🌿",
		model: "▣",
		thinking: "⚡",
		commander: "🧭",
		templates: "✏️",
		think: "💡",
		quick: "💬", // 跟「思考强度」的 ⚡ 区分开（那个表示档位，这个表示一句快捷话）
	};
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("对话窗口", "Composer")}</span>
				<span className="settings-sub">{t("输入框上方那一排", "The row above the input")}</span>
			</div>
			<div className="settings-checks">
				{COMPOSER_TOGGLES.map((item) => (
					<label className="settings-toggle settings-check" key={item}>
						<input
							type="checkbox"
							checked={visible[item]}
							onChange={(event) => setVisible(item, event.target.checked)}
						/>
						<span className="settings-check-icon" aria-hidden="true">
							{icons[item]}
						</span>
						{t(COMPOSER_ITEM_LABEL[item], COMPOSER_ITEM_LABEL_EN[item])}
					</label>
				))}
			</div>
			<div className="settings-hint">
				{t(
					"这些选项都只存本机 —— 手机、平板、桌面各一份，同一条设置在不同设备上可以不一样。项目 / 分支 / Worktree / 指挥默认隐藏，需要时可随时勾选开启。快捷指令的短语内容在本页「快捷短语」里改（那份是多设备一致的），这里只管要不要在输入框上方显示。",
					"These options are saved on this device only — phone, tablet and desktop can differ. Project / Branch / Worktree / Commander are hidden by default and can be enabled anytime. The phrase text itself is edited under Quick phrases on this page (shared across devices); this only controls whether the row is shown.",
				)}
			</div>

			{/* 回车键与发送快捷键 */}
			<div className="settings-head" style={{ marginTop: 14 }}>
				<span>{t("发送与回车键", "Send & Enter key")}</span>
				<span className="settings-sub">{t("控制回车行为与发送 / 插队快捷键", "Configure Enter behavior and Send / Steer shortcuts")}</span>
			</div>
			<div className="settings-checks">
				<label className="settings-toggle settings-check">
					<input type="checkbox" checked={enterSend} onChange={(event) => setEnterSend(event.target.checked)} />
					<span className="settings-check-icon" aria-hidden="true">
						⏎
					</span>
					{t("回车发送（Shift+回车 换行）", "Enter sends (Shift+Enter for a new line)")}
				</label>
			</div>
			<div className="shortcuts-list" style={{ marginTop: 8 }}>
				{composerShortcutItems.map((item) => {
					const combo = shortcutMap[item.id];
					const isRec = recordingId === item.id;
					return (
						<div className={`shortcut-row${isRec ? " shortcut-row-rec" : ""}`} key={item.id}>
							<div className="shortcut-info">
								<span className="shortcut-name">{t(item.label, item.labelEn)}</span>
								<span className="shortcut-hint">{t(item.hint, item.hintEn)}</span>
							</div>
							<div className="shortcut-keys">
								<button
									type="button"
									className={`shortcut-combo${isRec ? " shortcut-combo-rec" : ""}${combo ? "" : " shortcut-combo-empty"}`}
									onClick={() => {
										setShortcutNotice(null);
										setRecordingId(isRec ? null : item.id);
									}}
								>
									{isRec
										? t("按下组合键 / 单键…", "Press a combo…")
										: combo
											? formatCombo(combo, mac)
											: t("未设置", "Unbound")}
								</button>
								<button
									type="button"
									className="shortcut-clear"
									disabled={!combo}
									onClick={() => {
										setRecordingId(null);
										setShortcutNotice(null);
										saveShortcuts({ ...shortcutMap, [item.id]: null });
									}}
									title={t("清除这个快捷键（不设置）", "Clear shortcut")}
									aria-label={t(`清除「${item.label}」的快捷键`, `Clear ${item.labelEn} shortcut`)}
								>
									✕
								</button>
							</div>
						</div>
					);
				})}
			</div>
			{shortcutNotice ? (
				<div className="shortcut-notice" role="status" style={{ marginTop: 6 }}>
					{shortcutNotice}
				</div>
			) : null}
			<div className="settings-hint">
				{t(
					`中文输入法选词或按回车上屏英文时不会触发发送；取消「回车发送」后回车仅换行，改用「发送消息」快捷键（当前：${sendKeyText}）发送。`,
					`IME confirmation Enter never submits; when “Enter sends” is off, Enter inserts a new line and “Send message” (${sendKeyText}) submits.`,
				)}
			</div>
		</div>
	);
}

/**
 * 顶栏自称：logo 与名字的**显示 / 隐藏**、名字显示什么（产品名 / 引擎名），以及换 logo。
 *
 * **自定义改名已经去掉**（用户 2026-11-24：「重命名可以不要了」）：不再提供输入框和「恢复默认」，
 * 而真正要改名字的人（换品牌 / 白标）本来就得改代码里的 `brand.ts`。
 * 以前存过的自定义名字**仍按原样显示**（不在这次里清数据）：想连它一起作废就说一声。
 *
 * 后来补了一个二选一（同日：「设置中可以设置，是显示品牌名，还是显示引擎名」）：
 * 选「引擎名」时顶栏跟着当前 agent 变（PiAgent / CodexAgent …），多开或切引擎时
 * 一眼能看出「现在跟我说话的是谁」。这是**本机偏好**（与主题同一类），默认仍是产品名。
 */
function BrandSettings() {
	const t = useT();
	const {
		shown,
		mode,
		custom,
		logo,
		customLogo,
		logoShown,
		setShown,
		setMode,
		setName,
		setLogo,
		setLogoShown,
		reset,
	} = useBrandName();
	/**
	 * 改名输入框的本地草稿。
	 *
	 * 为什么不直接绑 `custom`：`setName` 会清洗（折空白 + 截断 + 去首尾空格），
	 * 严格受控的话用户敲一个尾部空格就被自己拽回去了、光标也跳。草稿只负责显示，
	 * 真正落盘走 setName，外部（另一个窗口 / 重置）改了再用 effect 对回来。
	 */
	const [draft, setDraft] = useState(custom);
	useEffect(() => setDraft(custom), [custom]);
	/** 「更换 logo」那个隐藏的文件选择框 */
	const fileRef = useRef<HTMLInputElement | null>(null);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("顶栏名称", "Top-bar name")}</span>
				<span className="settings-sub">
					{t("顶栏那个 logo 和它后面那串名字", "The logo in the top bar and the name after it")}
				</span>
			</div>
			{/* 显示 logo 开关 + 预览 + 更换 logo 放同一行（窄屏自动换行） */}
			<div className="brand-logo-row">
				<label className="settings-toggle">
					<input type="checkbox" checked={logoShown} onChange={(event) => setLogoShown(event.target.checked)} />
					{t("在顶栏显示 logo", "Show the logo in the top bar")}
				</label>
				<img className="brand-logo-preview" src={logo || DEFAULT_BRAND_LOGO} alt="" aria-hidden="true" />
				{mode === "brand" ? (
					<>
						<button
							type="button"
							className="btn btn-tiny"
							onClick={() => fileRef.current?.click()}
							title={t(
								"选一张图片当顶栏 logo（会缩到 192px 存在本机）",
								"Pick an image as the top-bar logo (scaled to 192px, stored on this device)",
							)}
						>
							{t("更换 logo", "Change logo")}
						</button>
						{customLogo ? (
							<button type="button" className="btn btn-tiny" onClick={() => setLogo("")}>
								{t("用回默认 logo", "Use default logo")}
							</button>
						) : null}
					</>
				) : (
					<span className="settings-sub">
						{t("引擎模式下自动使用当前引擎图标（切回「产品名」可自定义）", "Follows the current engine icon in Engine mode")}
					</span>
				)}
				<input
					ref={fileRef}
					className="brand-logo-file"
					type="file"
					accept="image/*"
					aria-label={t("选择 logo 图片", "Choose a logo image")}
					onChange={(event) => {
						const file = event.target.files?.[0];
						// 同一个文件连选两次也要能触发 change：读完就把 value 清空
						event.target.value = "";
						if (!file) return;
						void readLogoFile(file)
							.then((dataUrl) => setLogo(dataUrl))
							.catch((error: unknown) => {
								showToast({
									text: error instanceof Error ? error.message : t("这张图用不了", "That image did not work"),
								});
							});
					}}
				/>
			</div>
			{/* 「在顶栏显示名称」+ 紧凑分段切换（产品名 / 引擎名）+ 自定义输入框 放同一行 */}
			<div className="brand-name-row">
				<label className="settings-toggle">
					<input type="checkbox" checked={shown} onChange={(event) => setShown(event.target.checked)} />
					{t("在顶栏显示名称", "Show the name in the top bar")}
				</label>
				<div className="brand-mode-seg" role="radiogroup" aria-label={t("名称来源", "Name source")}>
					<label className={`brand-mode-opt${mode === "brand" ? " brand-mode-opt-on" : ""}`}>
						<input type="radio" name="brand-mode" checked={mode === "brand"} onChange={() => setMode("brand")} />
						<span>{t("产品名", "Product name")}</span>
					</label>
					<label className={`brand-mode-opt${mode === "engine" ? " brand-mode-opt-on" : ""}`}>
						<input type="radio" name="brand-mode" checked={mode === "engine"} onChange={() => setMode("engine")} />
						<span>{t("引擎名", "Engine name")}</span>
					</label>
				</div>
				{mode === "brand" ? (
					<>
						<input
							className="settings-input brand-name-input"
							type="text"
							value={draft}
							placeholder={BRAND_NAME}
							maxLength={BRAND_NAME_MAX}
							aria-label={t("自定义顶栏名称", "Custom top-bar name")}
							title={t(`留空就用默认的产品名 ${BRAND_NAME}`, `Leave empty to use the product name ${BRAND_NAME}`)}
							onChange={(event) => {
								setDraft(event.target.value);
								setName(event.target.value);
							}}
						/>
						{custom !== "" ? (
							<button
								type="button"
								className="btn btn-tiny"
								onClick={() => {
									setDraft("");
									reset();
								}}
							>
								{t("恢复默认", "Reset")}
							</button>
						) : null}
					</>
				) : null}
			</div>
		</div>
	);
}

/**
 * 一处字号的调节器：**滑杆（连续）+ 四个快捷档**（聊天正文 / 侧栏项目名 / 侧栏会话名三处共用）。
 *
 * 为什么两样都给：档位好按、但"我就想 15.5px"只能靠滑杆；反过来只有滑杆又要拖着找"标准"。
 * 滑杆是主路径（步长 2px，只出双数），四个档只是"一键回到常用值"，正好等于滑杆上某个刻度时高亮。
 * 两者改的是**同一个值**，所以不存在"卡片和滑杆各说一套"。
 */
function FontSizeControl({
	name,
	layer,
	value,
	onChange,
}: {
	/** 滑杆的 id（label 的 htmlFor 用，三处各自唯一） */
	name: string;
	/** 哪一处（决定快捷档表：项目名那一套的「标准」比别处大一档） */
	layer: FontLayer;
	/** 当前字号（像素） */
	value: number;
	onChange: (px: number) => void;
}) {
	const t = useT();
	const preset = presetOfPx(value, layer);
	const presets = FONT_LADDERS[layer];
	const minPx = fontMinPx(layer);
	const maxPx = fontMaxPx(layer);
	return (
		<>
			<div className="settings-font-slider">
				<span className="settings-font-label">{t("自定义", "Custom")}</span>
				{/* 滑杆 + 两端刻度：没有刻度时"还能不能更小/更大"要靠拖到头才知道 */}
				<div className="settings-font-track">
					<input
						id={name}
						type="range"
						min={minPx}
						max={maxPx}
						step={FONT_STEP_PX}
						value={value}
						aria-label={t(`字号（${minPx}–${maxPx} 像素）`, `Font size (${minPx}–${maxPx} px)`)}
						aria-valuetext={`${value}px`}
						// 拖的时候立刻生效：侧栏 / 正文就在旁边，能直接看到大小对不对
						onChange={(event) => onChange(Number(event.target.value))}
					/>
					<div className="settings-font-bounds" aria-hidden="true">
						<span>{minPx}px</span>
						<span>{maxPx}px</span>
					</div>
				</div>
				<span className="settings-font-value mono">{value}px</span>
			</div>
			<div className="settings-langs settings-langs-4 settings-langs-compact">
				{presets.map((item) => (
					<label
						key={item.id}
						className={`settings-lang${preset === item.id ? " settings-lang-on" : ""}`}
						title={t(`一键设为 ${item.px}px`, `Set to ${item.px}px`)}
					>
						<input
							type="radio"
							// 三个面板各一组：名字带上滑杆 id，互不干扰
							name={`${name}-preset`}
							value={item.id}
							checked={preset === item.id}
							onChange={() => onChange(item.px)}
						/>
						<span className="settings-lang-name" style={{ fontSize: `${Math.min(item.px, 22)}px` }}>
							{t(item.label, item.labelEn)}
						</span>
						<span className="settings-lang-hint">{item.px}px</span>
					</label>
				))}
			</div>
		</>
	);
}

/**
 * 聊天内容宽度的滑杆 + 四档快捷卡。
 *
 * 2026-10-30 用户：「也加一个滑动条吧，但最大只能是满屏」——
 * 所以右端就是 `chatWidthCap()` 量出来的**满屏**（对话区可用宽度）：拖到最右 = 满宽（存 0）。
 * 四档卡片保留（点一下就到位，省得拖着找），与字号 / 顶栏高度那几块同一套版式。
 */
function ChatWidthControl({ value, onChange }: { value: number; onChange: (px: number) => void }) {
	const t = useT();
	// 打开面板时量一次：面板本身是浮层，对话区还在 DOM 里，量得到真值
	const [cap, setCap] = useState(chatWidthCap);
	useEffect(() => {
		// 开面板之后又转过屏 / 改过侧栏宽度：重开后重新量（不必监听 resize，面板是每次重渲染的）
		setCap(chatWidthCap());
	}, []);
	/** `0` 与「已经拖到上限」都是满宽：两种状态在界面上必须长得一样 */
	const full = value <= 0 || value >= cap;
	const sliderValue = full ? cap : value;
	return (
		<>
			<div className="settings-font-slider">
				<span className="settings-font-label">{t("自定义", "Custom")}</span>
				<div className="settings-font-track">
					<input
						id="settings-chat-width"
						type="range"
						min={CHAT_WIDTH_MIN_PX}
						max={cap}
						step={CHAT_WIDTH_STEP_PX}
						value={sliderValue}
						aria-label={t(
							`内容宽度（${CHAT_WIDTH_MIN_PX}px 到满宽）`,
							`Content width (${CHAT_WIDTH_MIN_PX}px to full)`,
						)}
						aria-valuetext={full ? t("满宽", "Full width") : `${sliderValue}px`}
						// 拖的时候立刻生效：正文就在浮层后面，能直接看到一行有多长
						onChange={(event) => {
							const next = Number(event.target.value);
							// 拖到右端 = 满宽（存 0 = 不限制）：这样“最大只能是满屏”是滑杆本身就保证的
							onChange(next >= cap ? 0 : next);
						}}
					/>
					<div className="settings-font-bounds" aria-hidden="true">
						<span>{CHAT_WIDTH_MIN_PX}px</span>
						<span>{t("满宽", "Full width")}</span>
					</div>
				</div>
				<span className="settings-font-value mono">{full ? t("满宽", "Full") : `${value}px`}</span>
			</div>
			<div className="settings-langs settings-langs-4 settings-langs-compact">
				{CHAT_WIDTHS.map((item) => (
					<label
						key={item.id}
						className={`settings-lang${item.px === value ? " settings-lang-on" : ""}`}
						title={item.px > 0 ? `${item.px}px` : t("铺满整个对话区", "Fill the whole area")}
					>
						<input
							type="radio"
							name="settings-chat-width"
							value={item.id}
							checked={item.px === value}
							onChange={() => onChange(item.px)}
						/>
						<span className="settings-lang-name">{t(item.label, item.labelEn)}</span>
						<span className="settings-lang-hint">{item.px > 0 ? `${item.px}px` : t("默认", "Default")}</span>
					</label>
				))}
			</div>
		</>
	);
}

/** 一张主题卡：三色预览 + 名字 + 一句说明。点一下立刻切换（没有「保存」） */
function ThemeCard({ theme, active, onPick }: { theme: ThemeDef; active: boolean; onPick: () => void }) {
	const t = useT();
	return (
		<button
			type="button"
			className={`theme-card${active ? " theme-card-on" : ""}`}
			aria-pressed={active}
			title={`${t(theme.name, theme.nameEn)} — ${t(theme.hint, theme.hintEn)}`}
			onClick={onPick}
		>
			{/* 预览块直接用色板里的三种颜色画，不额外维护一套缩略图 */}
			<span className="theme-preview" style={{ background: theme.swatch[0] }}>
				<span className="theme-preview-bar" style={{ background: theme.swatch[1] }} />
				<span className="theme-preview-bar theme-preview-bar-short" style={{ background: theme.swatch[1] }} />
				<span className="theme-preview-dot" style={{ background: theme.swatch[2] }} />
			</span>
			<span className="theme-name">
				{t(theme.name, theme.nameEn)}
				{active ? (
					<span className="theme-check" aria-hidden="true">
						✓
					</span>
				) : null}
			</span>
			<span className="theme-hint">{t(theme.hint, theme.hintEn)}</span>
		</button>
	);
}

/**
 * 右侧终端（xterm）的字号：8–24px，默认 12。
 *
 * 只影响 `TerminalPanel` 里的那一路终端；改完**立刻生效**（终端里也能 ⌘/Ctrl + 滚轮 / `=` `-` 调，
 * 两边写的是同一份本机偏好，所以不会出现「设置里改了、终端里滚一下又变回去」）。
 * 滑杆和数字走同一套 `settings-font-slider` 样式，跟上面三处字号看起来是一家的。
 */
function TerminalFontSettings() {
	const t = useT();
	const [px, setPx] = useStoredNumber(TERMINAL_FONT_KEY, TERMINAL_FONT_DEFAULT, TERMINAL_FONT_MIN, TERMINAL_FONT_MAX);
	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("命令行字号（终端）", "Command-line font size (terminal)")}</span>
				<span className="settings-sub">
					{t(
						"右侧终端面板里的字（也能在终端里用 ⌘/Ctrl + 滚轮调）",
						"Text inside the terminal panel (or ⌘/Ctrl + wheel in it)",
					)}
				</span>
			</div>
			<div className="settings-font-slider">
				<span className="settings-font-label">{t("字号", "Size")}</span>
				<div className="settings-font-track">
					<input
						id="settings-terminal-font"
						type="range"
						min={TERMINAL_FONT_MIN}
						max={TERMINAL_FONT_MAX}
						step={1}
						value={px}
						aria-label={t(
							`命令行字号（${TERMINAL_FONT_MIN}–${TERMINAL_FONT_MAX} 像素）`,
							`Command-line font size (${TERMINAL_FONT_MIN}–${TERMINAL_FONT_MAX} px)`,
						)}
						aria-valuetext={`${px}px`}
						onChange={(event) => setPx(Number(event.target.value))}
					/>
					<div className="settings-font-bounds" aria-hidden="true">
						<span>{TERMINAL_FONT_MIN}px</span>
						<span>{TERMINAL_FONT_MAX}px</span>
					</div>
				</div>
				<span className="settings-font-value mono">{px}px</span>
			</div>
			<div className="settings-hint">
				{t(
					"只存本机，立即生效。终端里 ⌘/Ctrl + 滚轮、⌘/Ctrl + = / - 也能调，⌘/Ctrl + 0 恢复 14px。",
					"Stored on this device and applied immediately. You can also use ⌘/Ctrl + wheel or ⌘/Ctrl + = / - inside the terminal; ⌘/Ctrl + 0 resets to 14px.",
				)}
			</div>
		</div>
	);
}

function AppearanceSettings() {
	const t = useT();
	const { font, width, setFont, setWidth } = useChatDisplay();
	// 侧栏项目名 / 会话名的大小：跟聊天字号同一套档位、同样立刻生效（侧栏就在旁边，看得见）
	const sidebarFonts = useSidebarFonts();
	return (
		<>
			{/* 终端字号排在三处字号**前面**（用户 2026-10-30：「在聊天字体大小上面加一个」）：
			 * 它调的是右侧终端面板（xterm）的字，跟下面三处一样都是「字多大」这一类，只是管的地方不同。 */}
			<TerminalFontSettings />
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("聊天字体大小", "Chat font size")}</span>
					<span className="settings-sub">
						{t("只影响对话正文（代码块、表格跟着缩放）", "Affects message text only (code and tables scale with it)")}
					</span>
				</div>
				<FontSizeControl name="settings-chat-font" layer="chat" value={font} onChange={setFont} />
			</div>
			{/* 图片宽度紧跟在字号后面：都是「读对话时的画面大小」，跟字号是一类 */}
			<ChatImageSettings />
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("侧栏项目名大小", "Sidebar project name size")}</span>
					<span className="settings-sub">
						{t("项目列表里那一行文件夹名", "The folder name rows in the project list")}
					</span>
				</div>
				<FontSizeControl
					name="settings-side-project-font"
					layer="project"
					value={sidebarFonts.project}
					onChange={sidebarFonts.setProject}
				/>
			</div>
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("侧栏会话名大小", "Sidebar session name size")}</span>
					<span className="settings-sub">
						{t(
							"会话标题；时间、置顶项目名等跟着按比例缩",
							"Session titles; timestamps and the pinned project label scale with them",
						)}
					</span>
				</div>
				<FontSizeControl
					name="settings-side-session-font"
					layer="session"
					value={sidebarFonts.session}
					onChange={sidebarFonts.setSession}
				/>
			</div>
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("聊天内容宽度", "Chat content width")}</span>
					<span className="settings-sub">
						{t("对话列的最大宽度（窄屏自动铺满）", "Max width of the conversation column (narrow screens fill it)")}
					</span>
				</div>
				<ChatWidthControl value={width} onChange={setWidth} />
			</div>
			{/* 色板不在这里了：2026-10-29 用户要求单独一页「主题」（见下面的 ThemeSettings）。
			 * 这一页只管“字多大 / 多宽 / 顶栏多高”这类尺寸。 */}
			<div className="settings-hint">
				{t(
					"点一下立即生效，不用保存。选择存在本机（localStorage），刷新后保持，不影响服务端和其它设备；首次是标准字号 + 标准宽度。",
					"Takes effect immediately, nothing to save. Stored on this machine (localStorage); it survives reloads and does not touch the server or other devices. The first run uses the standard size and standard width.",
				)}
			</div>
		</>
	);
}

/**
 * 主题：6 套色板，按浅色 / 深色分两组卡片（从「外观」拆出来的一页）。
 *
 * 2026-10-29 用户：「这块移出来，在设置里加一个叫主题的」。
 * 拆的理由：配色跟字号 / 内容宽度 / 顶栏高度是两种心思 —— 一个是“整个界面什么颜色”，
 * 一个是“字多大、多宽”，挤在一页里得滚很久才看到色卡，而色卡是开着窗口边点边看的东西。
 *
 * 点一下就换，不用保存：跟字号同一套“本机偏好 + 立即生效”的做法（`use-theme.ts` 写 localStorage）。
 */
function ThemeSettings() {
	const t = useT();
	const { theme, setTheme } = useTheme();
	// 主题名与它那句说明来自 theme.ts（专有名词，不翻）；分组名与底部说明要翻
	const groups = [
		{ mode: "light" as const, label: t("浅色", "Light"), hint: t("白天 / 亮环境", "Daylight / bright rooms") },
		{ mode: "dark" as const, label: t("深色", "Dark"), hint: t("夜里 / 暗环境", "Night / dim rooms") },
	];
	return (
		<>
			{groups.map((group) => (
				<div className="settings-panel" key={group.mode}>
					<div className="settings-head">
						<span>{group.label}</span>
						<span className="settings-sub">{group.hint}</span>
					</div>
					<div className="theme-grid">
						{THEMES.filter((item) => modeOf(item.id) === group.mode).map((item) => (
							<ThemeCard key={item.id} theme={item} active={theme.id === item.id} onPick={() => setTheme(item.id)} />
						))}
					</div>
				</div>
			))}
			<div className="settings-hint">
				{t(
					"点一下立即生效，不用保存。选择存在本机（localStorage），刷新后保持，不影响服务端和其它设备；首次使用是「清亮白」。",
					"Takes effect immediately, nothing to save. Stored on this machine (localStorage); it survives reloads and does not touch the server or other devices. The first run uses the bright default theme.",
				)}
			</div>
		</>
	);
}
