import { useMemo } from "react";
import { engineLogoSrc } from "../brand.ts";
import { suggestActionsForFiles, type DroppedFileHint } from "../file-drop-actions.ts";
import type { BackgroundTaskPreset } from "../newchat-modes.ts";
import type { EngineOption } from "../types.ts";
import { useLanguage, useT } from "../use-language.ts";

const BG_PRESETS: readonly { value: BackgroundTaskPreset; zh: string; en: string; hintZh: string; hintEn: string }[] = [
	{
		value: "auto",
		zh: "自动判断",
		en: "Auto",
		hintZh: "由 Agent 自动判断常驻服务/监听或一次性后台任务",
		hintEn: "Let the agent choose daemon or one-shot job",
	},
	{
		value: "daemon",
		zh: "常驻监听",
		en: "Daemon",
		hintZh: "dev server、隧道或消息/日志长连接持续监听，命中即通知不退出",
		hintEn: "Persistent server, tunnel, or continuous watcher with notify_on_match",
	},
	{
		value: "job",
		zh: "一次性后台",
		en: "One-shot job",
		hintZh: "耗时构建、全量测试或批量脚本后台执行，跑完自动通知",
		hintEn: "Long-running build, test suite, or script running asynchronously",
	},
];

/**
 * 新会话页输入框正下方的轻模式与拖放动作条：
 *  1. 模式开关行：
 *     - ④ 「先画方案」：开启后发送首条消息自动打开右侧无限画布并先拆方案；
 *     - ② 「多引擎 PK」：开启后就地展开引擎多选胶囊（至少 2 个），发送即并行独立作答并汇总对比；
 *     - ⑤ 「后台任务」：开启后可选择自动/常驻监听/一次性后台，发送即以 `background_task` 异步启动并展开右侧后台页签；
 *  2. ③ 拖放文件智能动作条（仅当拖入/附加文件时浮现）：按图片 / 日志 / 代码 / 文档给出 3 颗动作胶囊。
 */
export function NewChatModeBar({
	engines,
	planWithCanvas,
	onTogglePlanWithCanvas,
	bgTaskMode,
	bgTaskPreset,
	onToggleBgTaskMode,
	onChangeBgTaskPreset,
	pkMode,
	pkEngines,
	onTogglePkMode,
	onTogglePkEngine,
	droppedFiles,
	onSelectFileAction,
	onDismissDroppedFiles,
}: {
	engines: readonly EngineOption[];
	planWithCanvas: boolean;
	onTogglePlanWithCanvas: () => void;
	bgTaskMode: boolean;
	bgTaskPreset: BackgroundTaskPreset;
	onToggleBgTaskMode: () => void;
	onChangeBgTaskPreset: (preset: BackgroundTaskPreset) => void;
	pkMode: boolean;
	pkEngines: readonly string[];
	onTogglePkMode: () => void;
	onTogglePkEngine: (engineName: string) => void;
	droppedFiles: readonly DroppedFileHint[];
	onSelectFileAction: (prompt: string) => void;
	onDismissDroppedFiles: () => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	const canPk = engines.length >= 2;
	const fileActions = useMemo(() => suggestActionsForFiles(droppedFiles, language), [droppedFiles, language]);
	const activeBgPreset = BG_PRESETS.find((item) => item.value === bgTaskPreset) ?? BG_PRESETS[0]!;

	const droppedLabel = useMemo(() => {
		if (droppedFiles.length === 0) return "";
		if (droppedFiles.length === 1) return droppedFiles[0]!.name;
		return t(`${droppedFiles.length} 个文件`, `${droppedFiles.length} files`);
	}, [droppedFiles, t]);

	return (
		<div className="newchat-modes-wrap">
			<div className="newchat-modes-row">
				<button
					type="button"
					className={`newchat-mode-pill${planWithCanvas ? " newchat-mode-pill-active" : ""}`}
					aria-pressed={planWithCanvas}
					onClick={onTogglePlanWithCanvas}
					title={t(
						"开启后发消息将先在右侧无限画布拆解步骤与风险，确认后再动手",
						"Plan steps & risks on the right-side infinite canvas first before editing",
					)}
				>
					<span aria-hidden="true">🗺️</span>
					<span>{planWithCanvas ? t("先画方案 · 已开启", "Canvas plan · On") : t("先画方案", "Plan on canvas")}</span>
				</button>

				<button
					type="button"
					className={`newchat-mode-pill${bgTaskMode ? " newchat-mode-pill-active" : ""}`}
					aria-pressed={bgTaskMode}
					onClick={onToggleBgTaskMode}
					title={t(
						"开启后发消息将通过后台任务异步启动（常驻服务、消息监听或耗时脚本），并在右侧「后台任务」实时看日志",
						"Run this request asynchronously via background_task (daemon/watcher/job) and open the Background Tasks panel",
					)}
				>
					<span aria-hidden="true">⚙️</span>
					<span>
						{bgTaskMode
							? t(`后台任务 · ${activeBgPreset.zh}`, `Background · ${activeBgPreset.en}`)
							: t("后台任务", "Background task")}
					</span>
				</button>

				{canPk ? (
					<button
						type="button"
						className={`newchat-mode-pill${pkMode ? " newchat-mode-pill-active" : ""}`}
						aria-pressed={pkMode}
						onClick={onTogglePkMode}
						title={t(
							"开启后同一问题将同时发给选中的多个引擎并行独立作答，并自动汇总对比",
							"Send the same prompt to multiple engines in parallel and compare their answers",
						)}
					>
						<span aria-hidden="true">⚖️</span>
						<span>
							{pkMode
								? t(`多引擎 PK · 已选 ${pkEngines.length}`, `Multi-engine PK · ${pkEngines.length}`)
								: t("多引擎 PK", "Multi-engine PK")}
						</span>
					</button>
				) : null}
			</div>

			{bgTaskMode ? (
				<div
					className="newchat-pk-bar"
					role="group"
					aria-label={t("选择后台任务运行方式", "Choose background task mode")}
				>
					<span className="newchat-pk-hint">{t("运行方式：", "Mode:")}</span>
					{BG_PRESETS.map((preset) => {
						const checked = bgTaskPreset === preset.value;
						return (
							<button
								type="button"
								key={preset.value}
								className={`newchat-pk-engine${checked ? " newchat-pk-engine-on" : ""}`}
								aria-pressed={checked}
								title={t(preset.hintZh, preset.hintEn)}
								onClick={() => onChangeBgTaskPreset(preset.value)}
							>
								<span>{t(preset.zh, preset.en)}</span>
							</button>
						);
					})}
					<span className="newchat-pk-hint">
						· {t(activeBgPreset.hintZh, activeBgPreset.hintEn)}
					</span>
				</div>
			) : null}

			{pkMode && canPk ? (
				<div className="newchat-pk-bar" role="group" aria-label={t("选择参与 PK 的引擎", "Choose engines for PK")}>
					<span className="newchat-pk-hint">{t("勾选 2 个以上引擎并行对比：", "Pick 2+ engines:")}</span>
					{engines.map((engine) => {
						const checked = pkEngines.includes(engine.name);
						const logo = engineLogoSrc(engine.name);
						return (
							<button
								type="button"
								key={engine.name}
								className={`newchat-pk-engine${checked ? " newchat-pk-engine-on" : ""}`}
								aria-pressed={checked}
								onClick={() => onTogglePkEngine(engine.name)}
							>
								{logo ? <img className="newchat-pk-logo" src={logo} alt="" aria-hidden="true" /> : null}
								<span>{engine.label || engine.name}</span>
							</button>
						);
					})}
				</div>
			) : null}

			{fileActions.length > 0 ? (
				<div className="newchat-drop-actions" role="region" aria-label={t("文件快捷动作", "File quick actions")}>
					<span className="newchat-drop-file-tag" title={droppedFiles.map((f) => f.name).join("\n")}>
						<span aria-hidden="true">📎</span>
						<span className="newchat-drop-file-name">{droppedLabel}</span>
					</span>
					{fileActions.map((action) => (
						<button
							type="button"
							key={action.id}
							className="newchat-chip newchat-chip-file"
							onClick={() => onSelectFileAction(action.prompt)}
							title={action.prompt}
						>
							<span className="newchat-chip-label">{action.label}</span>
						</button>
					))}
					<button
						type="button"
						className="newchat-drop-dismiss"
						onClick={onDismissDroppedFiles}
						title={t("收起建议", "Dismiss")}
						aria-label={t("收起文件动作建议", "Dismiss file suggestions")}
					>
						✕
					</button>
				</div>
			) : null}
		</div>
	);
}
