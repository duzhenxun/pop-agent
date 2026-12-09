import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ProvidersPanel } from "./ProvidersPanel.tsx";
import { SettingsPanel } from "./SettingsPanel.tsx";
import { SkillsPanel } from "./SkillsPanel.tsx";
import { EngineMcpView } from "./EngineMcpView.tsx";
import { EnginePluginsView } from "./EnginePluginsView.tsx";
import { PluginsPanel } from "./PluginsPanel.tsx";
import { McpPanel } from "./McpPanel.tsx";
import { PushPanel } from "./PushPanel.tsx";
import { VoicePanel } from "./VoicePanel.tsx";
import { AgentsPanel } from "./AgentsPanel.tsx";
import { CronPanel } from "./CronPanel.tsx";
import { BugPanel } from "./BugPanel.tsx";
import { ComputerPanel } from "./ComputerPanel.tsx";
import { UploadsPanel } from "./UploadsPanel.tsx";
import { SharesPanel } from "./SharesPanel.tsx";
import { PromptsPanel } from "./PromptsPanel.tsx";
import { RemotePanel } from "./RemotePanel.tsx";
import { PanelIcon, type PanelIconName } from "./PanelIcon.tsx";
import { SortablePanelTabs } from "./SortablePanelTabs.tsx";
import { PanelOrderRow } from "./PanelOrderRow.tsx";
import { usePanelOrder } from "../panel-order.ts";
import { useAppSelector } from "../store.ts";
import { useT } from "../use-language.ts";
import { usePrefFlags } from "../use-pref-flags.ts";
import { APPBAR_PARTS, APPBAR_PART_KEY } from "../ui-prefs.ts";

export type Panel = PanelIconName | null;

/** 顶栏与弹窗里的标签文案；排列顺序统一由 usePanelOrder 提供。 */
const PANEL_LABEL: Record<Exclude<Panel, null>, string> = {
	models: "模型",
	skills: "技能",
	prompts: "提示词",
	push: "推送",
	plugins: "插件",
	mcp: "MCP",
	voice: "语音",
	agents: "子代理",
	cron: "定时任务",
	computer: "电脑控制",
	uploads: "附件",
	shares: "分享",
	remote: "远程",
	bug: "提 Bug",
	settings: "设置",
};
/** 顶栏 / 弹窗 tab 的英文名（设置面板里那几组勾选框用的是另一张，见 SettingsPanel） */
const PANEL_LABEL_EN: Record<Exclude<Panel, null>, string> = {
	models: "Models",
	skills: "Skills",
	prompts: "Prompts",
	push: "Push",
	plugins: "Plugins",
	mcp: "MCP",
	voice: "Voice",
	agents: "Subagents",
	cron: "Cron",
	computer: "Computer",
	uploads: "Attachments",
	shares: "Shares",
	remote: "Remote",
	bug: "Report a bug",
	settings: "Settings",
};

/**
 * 侧栏 / 顶栏入口（P7）：模型 / 技能 / 推送 / 插件 / 设置。
 *
 * 分期落地（用户明确："设置先放上，后面一步步开发"）：
 *   - 模型：现在就能看到「按厂家分组的可用模型 + 当前模型」；
 *     「添加模型」已可用：配 provider（base url / api key）+ 模型 id（ADR-0025 A 期）；
 *   - 技能：管理技能的入口先放上，能力待做（读 ~/.pi 下的技能目录 + 启停）；
 *   - 插件：pi 的插件包 + 本机扩展，可启停（改 pi 自己的 settings.json，对新会话生效）；
 *   - 设置：直接复用已有的设置面板（快捷短语）。
 */
export function SidebarMenu({
	initialPanel = null,
	variant = "full",
	placement = "footer",
	items,
	panel: controlledPanel,
	onPanelChange,
	leadingAction,
}: {
	/** 收起态由活动栏按钮指定打开哪个面板 */
	initialPanel?: Panel;
	/** full = 三个入口 + 弹窗；modal = 只渲染弹窗（收起态用） */
	variant?: "full" | "modal";
	/** footer = 侧栏底部；appbar = 顶部那一排 */
	placement?: "footer" | "appbar";
	/** 只渲染这几项（默认全要）；实际传什么由设置 → 顶栏的勾选决定（见 App.tsx 的 menuItems） */
	items?: Panel[];
	/**
	 * 受控的「当前打开哪个面板」：顶栏的子代理徽标要能被别处点开
	 * （跑着的子代理挂在徽标上，点它直接进面板），所以把这一格提到 App 里。
	 */
	panel?: Panel;
	onPanelChange?: (panel: Panel) => void;
	/**
	 * 插在「技能」那颗**左边**的一颗入口（顶栏用它放「临时会话」，见 TempChatButton）。
	 *
	 * 为什么做成「插在技能左边」而不是「排在这一排最前面」：它在语义上属于「再开一条会话」，
	 * 但位置上用户要求贴着技能（离「模型 / 技能」这组面板入口近，一眼就能看到）；
	 * 而这一排的顺序本身是**可拖**的（`panelOrder`），所以不能写成「第一颗 / 最后一颗」，
	 * 只能钉在某个面板前面 —— 那个面板就是技能。技能被设置里的勾选框关掉时，它退回排头
	 * （总比跟着一起消失强：这颗是动作，不是面板）。
	 *
	 * 传函数而不是节点：图标 / 文案这两个开关（设置 → 界面 → 顶栏文字与图标）的算法在下面，
	 * 外面拿不到，没必要复制一份。
	 */
	/** 排在所有面板入口**之前**的动作入口（目前是「临时会话」）：不跟面板顺序走 */
	leadingAction?: (parts: { showIcon: boolean; showLabel: boolean }) => ReactNode;
} = {}) {
	const t = useT();
	const [panelOrder, setPanelOrder] = usePanelOrder();
	const [uncontrolledPanel, setUncontrolledPanel] = useState<Panel>(initialPanel);
	const panel = controlledPanel !== undefined ? controlledPanel : uncontrolledPanel;
	const setPanel = (next: Panel) => {
		if (onPanelChange) onPanelChange(next);
		if (controlledPanel === undefined) setUncontrolledPanel(next);
	};
	// 整页视图支持按 Esc 返回对话（编辑输入框或上方还有独立子弹窗时不抢 Esc）
	const setPanelRef = useRef(setPanel);
	setPanelRef.current = setPanel;
	useEffect(() => {
		if (!panel) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			const target = event.target as HTMLElement | null;
			if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
			if (document.querySelector(".modal-backdrop:not(.big-modal-backdrop), .image-viewer-backdrop")) return;
			event.preventDefault();
			setPanelRef.current(null);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [panel]);
	// 只订阅当前引擎名，不再把会话层的 notices / lastError 镜像到设置与工作台页面，
	// 避免对话里的系统提示（如「已附加图片」）穿透显示到设置页。
	const engine = useAppSelector((state) => state.snapshot?.engine ?? "pi");
	const wanted = (key: Exclude<Panel, null>) => !items || items.includes(key);
	const visiblePanelOrder = panelOrder.filter(wanted);
	/**
	 * 顶栏那一排要不要画图标 / 文案（设置 → 界面 → 「顶栏文字与图标」）。
	 * 只对 `placement="appbar"` 生效；侧栏底部那排与弹窗 tab 保持原样（那是收起态 / 窄屏的兜底，越能认越好）。
	 * 两个都不勾时图标兜底：一排「点得到但看不见」的按钮等于把入口弄丢了。
	 */
	const [appbarParts] = usePrefFlags(APPBAR_PARTS, APPBAR_PART_KEY);
	const onAppbar = placement === "appbar";
	const showLabel = !onAppbar || appbarParts.label;
	const showIcon = !onAppbar || appbarParts.icon || !appbarParts.label;
	const item = (key: Exclude<Panel, null>, label: string) => (
		<button
			type="button"
			key={key}
			data-panel-key={key}
			title={label}
			className={`side-foot-btn side-foot-btn-${key}${panel === key ? " side-foot-btn-on" : ""}`}
			onClick={() => setPanel(panel === key ? null : key)}
		>
			{showIcon ? (
				<span className="side-foot-icon" aria-hidden="true">
					<PanelIcon name={key} />
				</span>
			) : null}
			{showLabel ? <span className="side-foot-label">{label}</span> : null}
		</button>
	);

	return (
		<div className={placement === "appbar" ? "appbar-menu" : "side-foot"}>
			{variant === "full" ? (
				<PanelOrderRow className="side-foot-row" order={visiblePanelOrder}>
					{/**
					 * 动作入口（临时会话）**永远是第一个**，不参与面板排序。
					 *
					 * 以前它挂在「技能」左边：技能被拖到哪儿，它就跟到哪儿（甚至跑到最右边），
					 * 用户的原话是「无论别的图标位置怎么换，它都在最左边第一个」。
					 * 这里也不带 `data-panel-key`，所以 `PanelOrderRow` 的 FLIP 动画不会把它算进去 ——
					 * 它本来就不动，跟着滑反而像丢了位置。
					 */}
					{leadingAction?.({ showIcon, showLabel })}
					{/* 与页面 Tab 共用顺序；设置里的显隐开关只过滤，不另排一份。 */}
					{visiblePanelOrder.map((key) => item(key, t(PANEL_LABEL[key], PANEL_LABEL_EN[key])))}
				</PanelOrderRow>
			) : null}

			{panel
				? createPortal(
						<div className="modal-backdrop big-modal-backdrop" role="region" aria-label={t("工作台设置", "Workspace")}>
							<div className="modal big-modal">
								{/* 手机端整页顶栏（桌面端隐藏）：← 返回 + 当前页图标与标题 */}
								<div className="big-page-header">
									<button
										type="button"
										className="big-page-back"
										onClick={() => setPanel(null)}
										aria-label={t("返回", "Back")}
									>
										<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
											<path d="M10.2 3.2 5.4 8l4.8 4.8" strokeLinecap="round" strokeLinejoin="round" />
										</svg>
										<span>{t("返回", "Back")}</span>
									</button>
									<span className="big-page-title">
										<span className="big-page-title-icon" aria-hidden="true">
											<PanelIcon name={panel} />
										</span>
										<span className="big-page-title-text">{t(PANEL_LABEL[panel], PANEL_LABEL_EN[panel])}</span>
									</span>
									<span className="big-page-spacer" aria-hidden="true" />
								</div>

								{/* 左侧整页导航栏（桌面端竖排含「← 返回对话」+ 拖拽排序；手机端折叠为顶部分类条） */}
								<div className="big-page-aside">
									<button
										type="button"
										className="big-page-aside-back"
										onClick={() => setPanel(null)}
										title={t("返回对话 (Esc)", "Back to chat (Esc)")}
									>
										<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
											<path d="M10.2 3.2 5.4 8l4.8 4.8" strokeLinecap="round" strokeLinejoin="round" />
										</svg>
										<span>{t("返回对话", "Back to chat")}</span>
									</button>
									<SortablePanelTabs
										order={panelOrder}
										active={panel}
										label={(key) => t(PANEL_LABEL[key], PANEL_LABEL_EN[key])}
										onSelect={setPanel}
										onOrderChange={setPanelOrder}
									/>
								</div>

								<div className="big-modal-main">
									<div className="big-modal-topbar">
										<span className="big-modal-topbar-icon" aria-hidden="true">
											<PanelIcon name={panel} />
										</span>
										<span className="big-modal-topbar-title">{t(PANEL_LABEL[panel], PANEL_LABEL_EN[panel])}</span>
										<button
											type="button"
											className="big-modal-topbar-close"
											onClick={() => setPanel(null)}
											title={t("返回对话 (Esc)", "Back to chat (Esc)")}
											aria-label={t("返回对话", "Back to chat")}
										>
											✕
										</button>
									</div>

									<div className="big-modal-body">
										{panel === "models" ? <ProvidersPanel /> : null}

										{panel === "skills" ? <SkillsPanel /> : null}
										{panel === "prompts" ? <PromptsPanel onClose={() => setPanel(null)} /> : null}
										{panel === "push" ? <PushPanel /> : null}
										{/* 插件 / MCP 是**按引擎**的：pi 用它自己的面板（package / 暴露方式那一套），
										    其它引擎各用一份「引擎给什么就画什么」的视图（见 EnginePluginsView / EngineMcpView） */}
										{panel === "plugins" ? (
											engine === "pi" ? (
												<PluginsPanel />
											) : (
												<EnginePluginsView engine={engine} />
											)
										) : null}
										{panel === "mcp" ? (
											engine === "pi" ? (
												<McpPanel />
											) : (
												<EngineMcpView engine={engine} />
											)
										) : null}
										{panel === "voice" ? <VoicePanel /> : null}
										{panel === "agents" ? <AgentsPanel /> : null}
										{panel === "cron" ? <CronPanel /> : null}
										{panel === "computer" ? <ComputerPanel /> : null}
										{panel === "uploads" ? <UploadsPanel /> : null}
										{panel === "shares" ? <SharesPanel onClose={() => setPanel(null)} /> : null}
										{panel === "remote" ? <RemotePanel /> : null}
										{panel === "bug" ? <BugPanel /> : null}
										{panel === "settings" ? <SettingsPanel /> : null}
									</div>
								</div>
							</div>
						</div>,
						document.body,
					)
				: null}
		</div>
	);
}
