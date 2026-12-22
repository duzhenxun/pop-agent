import { useEffect, useState } from "react";
import { setNewSessionModel, useAppSelector } from "../store.ts";
import type { ChatSurface } from "../chat-surface.ts";
import type { ModelOption } from "../types.ts";
import { setModel, setSettings } from "../ws.ts";
import { fetchEngineModels, getCachedEngineModels } from "../bots/engine-models.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { ThinkingPicker } from "./ThinkingPicker.tsx";
import { useT } from "../use-language.ts";
import { PanelIcon } from "./PanelIcon.tsx";

/**
 * 「这一轮怎么跑」的两颗：**模型 + 思考强度**。
 *
 * 落点（**2026-11-23 统一**）：输入框上方那排、**提示词前面**，主对话 / 手机 / 临时聊天都一样。
 *
 * 来龙去脉：2026-10-28 曾把桌面端挪到底部状态栏（跟引擎、放行同一类：都是「这一步怎么跑」），
 * 手机端与临时聊天留在输入框上方 —— 也就是一份 UI 三个落点。2026-11-23 用户重新定：
 * 「放提示词前面」，于是状态栏那两颗撤掉，三处合一（见 `Composer` 的 `chipsHere`）。
 * 理由：模型与强度是**每轮都可能改**的，贴着输入框比沉在底部更顺手。
 *
 * 抽成组件仍然有意义：占位（模型列表还没到）、回退、项目默认模型这些逻辑只写一遍；
 * `part` 参数保留着（以前状态栏要把模型 / 强度拆成两个可排序项），现在两份都在同一排。
 */
export function ModelChips({
	surface,
	part = "both",
}: {
	surface?: ChatSurface;
	/** 状态栏可把模型和思考强度拆成两个可排序的项目；输入框上方默认仍然一起画。 */
	part?: "model" | "thinking" | "both";
}) {
	const t = useT();
	// hook 不能条件调用：这一面自己带快照时也照样订阅（代价只是这一片的订阅，不是全量 state）
	const appSnapshot = useAppSelector((state) => state.snapshot);
	const newSession = useAppSelector((state) => state.newSession);
	const isNewSessionScreen = !surface && newSession !== null;
	const newSessionBotId = newSession?.botId ?? null;
	const newSessionGroupId = newSession?.groupId ?? null;
	const snapshot = surface ? surface.snapshot : appSnapshot;
	const activeConvId = snapshot?.active.conversationId ?? null;
	const activeBotProfile = newSessionBotId
		? snapshot?.subagentProfiles.find((item) => item.id === newSessionBotId)
		: activeConvId
			? snapshot?.subagentProfiles.find((item) => item.id === snapshot.settings.botPrefs?.sessionBotMap[activeConvId])
			: undefined;
	const isGroupContext =
		!surface &&
		Boolean(newSessionGroupId || (activeConvId && snapshot?.settings.botPrefs?.sessionGroupMap?.[activeConvId]));
	const isBotContext = !surface && (Boolean(activeBotProfile) || isGroupContext);
	const botEngineName = activeBotProfile
		? (activeConvId ? snapshot?.settings.botPrefs?.sessionEngineMap?.[activeConvId] : undefined) ||
			activeBotProfile.engine ||
			"pi"
		: "pi";

	const [extModels, setExtModels] = useState<Record<string, ModelOption[]>>({});
	useEffect(() => {
		if (!isBotContext || isGroupContext) return;
		if (botEngineName === "pi" || botEngineName === snapshot?.engine) return;
		const cached = getCachedEngineModels(botEngineName);
		if (cached && cached.models.length > 0) {
			setExtModels((prev) => ({ ...prev, [botEngineName]: cached.models }));
			return;
		}
		let cancelled = false;
		void fetchEngineModels(botEngineName, false).then((res) => {
			if (!cancelled && res.models.length > 0) {
				setExtModels((prev) => ({ ...prev, [botEngineName]: res.models }));
			}
		});
		return () => {
			cancelled = true;
		};
	}, [isBotContext, isGroupContext, botEngineName, snapshot?.engine]);

	const availableModels = (() => {
		if (!isBotContext) return snapshot?.models ?? [];
		if (isGroupContext || botEngineName === "pi") {
			return (snapshot?.botModels?.length ?? 0) > 0 ? (snapshot?.botModels ?? []) : (snapshot?.models ?? []);
		}
		if (botEngineName === snapshot?.engine) return snapshot?.models ?? [];
		return extModels[botEngineName] ?? [];
	})();
	const canSwitchModel = isBotContext ? availableModels.length > 0 : Boolean(snapshot?.engineCapabilities.modelSwitch);
	// 当前项目 = 新会话页优先取新会话选中的工作区；已有会话取当前会话工作区；缺省退回文件树根
	const activeWorkspace = isNewSessionScreen
		? (newSession.workspace ?? snapshot?.files?.root ?? "")
		: (snapshot?.conversations.find((item) => item.id === snapshot.active.conversationId)?.workspace ??
			snapshot?.files?.root ??
			"");
	const defaultModels = snapshot?.settings.defaultModels ?? {};
	/** 在新会话页按与服务端一致的降级顺位解析「实际会用到的模型」，保证所见即所得 */
	const resolveNewSessionModel = (): string | null => {
		if (!isNewSessionScreen) return snapshot?.model ?? null;
		const availableIds = new Set(availableModels.map((item) => item.id));
		const pickValid = (id: string | null | undefined): string | null => {
			const clean = id?.trim();
			if (!clean) return null;
			return availableIds.size === 0 || availableIds.has(clean) ? clean : null;
		};
		if (newSessionBotId) {
			return pickValid(newSession.model) ?? pickValid(activeBotProfile?.model) ?? snapshot?.model ?? null;
		}
		const explicit = pickValid(newSession.model);
		if (explicit) return explicit;
		const projectDefault = activeWorkspace ? pickValid(defaultModels[activeWorkspace]) : null;
		if (projectDefault) return projectDefault;
		// 该项目最近一次会话用过的有效模型（与服务端 piOpener.projectModel 口径一致）
		if (activeWorkspace && snapshot?.piProjects) {
			let latestAt = -1;
			let latestModel: string | null = null;
			for (const project of snapshot.piProjects) {
				for (const session of project.sessions) {
					const ws = session.cwd || project.cwd;
					if (ws !== activeWorkspace || !session.model) continue;
					if (session.updatedAt > latestAt) {
						const valid = pickValid(session.model);
						if (valid) {
							latestAt = session.updatedAt;
							latestModel = valid;
						}
					}
				}
			}
			if (latestModel) return latestModel;
		}
		return pickValid(snapshot?.model) ?? snapshot?.model ?? null;
	};
	const displayedModel = isNewSessionScreen ? resolveNewSessionModel() : (snapshot?.model ?? null);
	/** 点行尾的图钉：把这个模型设成**当前项目的**默认（新会话按它起步） */
	const setProjectDefault = (modelId: string | null) => {
		if (!activeWorkspace) return;
		// 临时聊天不写主对话的「项目默认模型」：它没有会话，也不该改别人那一份偏好
		if (surface) {
			surface.setProjectDefaultModel?.(activeWorkspace, modelId);
			return;
		}
		const next = { ...defaultModels };
		if (modelId) next[activeWorkspace] = modelId;
		else delete next[activeWorkspace];
		setSettings({ defaultModels: next });
	};
	return (
		<>
			{/* 模型槽位**永远在**：列表没到 / 引擎暂时取不到时显示占位，
			    免得用户以为功能坏了（"怎么又不见了" 就是清空列表造成的） */}
			{part !== "thinking" && snapshot && availableModels.length > 0 && canSwitchModel ? (
				<ModelPicker
					models={availableModels}
					// 面板里停用的模型不在选择器里出现（空白名单 = 全开；enabledModels 仅属于 pi / botEngine）
					enabledAllowlist={isBotContext || (snapshot.engine ?? "pi") === "pi" ? (snapshot.enabledModels ?? []) : []}
					current={displayedModel}
					defaultModel={defaultModels[activeWorkspace] ?? null}
					onSetDefault={setProjectDefault}
					onSwitch={
						surface
							? surface.switchModel
							: isNewSessionScreen
								? (modelId) => setNewSessionModel(modelId)
								: (modelId) => setModel(modelId, snapshot?.active.conversationId ?? null)
					}
				/>
			) : part !== "thinking" ? (
				<span
					className="tool-chip tool-static mono"
					title={
						snapshot?.model
							? t("这个会话使用的模型", "The model this conversation uses")
							: t("还没打开会话，模型列表要等会话就绪", "No conversation yet — the model list appears once one is open")
					}
				>
					<span className="model-trigger-icon" aria-hidden="true">
						<PanelIcon name="models" />
					</span>
					<span>{snapshot?.model ?? t("模型未就绪", "Model not ready")}</span>
				</span>
			) : null}
			{/* 思考强度：只有该模型支持推理（档位列表非空）时才画，不支持就整颗不出现 */}
			{part !== "model" ? (
				<ThinkingPicker level={snapshot?.thinkingLevel ?? null} levels={snapshot?.thinkingLevels ?? []} />
			) : null}
		</>
	);
}
