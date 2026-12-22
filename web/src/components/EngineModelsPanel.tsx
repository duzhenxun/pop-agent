/**
 * 非 pi 引擎的「模型」面板：**和 pi 一样的左右两栏**（左 = 供应商，右 = 详情）。
 *
 * 为什么要单独一个文件：`ProvidersPanel` 已经是 pi 的 provider 编辑器（写 models-store.json /
 * auth.json 的那一整套），非 pi 引擎既没有那份配置、也不该去改它。但「左边挑一个、右边看细节」
 * 这个**布局**是共用的，所以这里只借用它的类名（`prov-shell` / `prov-list` / `prov-detail`），
 * 逻辑上完全独立：左栏把引擎报上来的模型按**供应商前缀**分组，右栏看这一组的模型 + 测速。
 *
 * 分组口径（见 `model-groups.ts`）：
 *   - claude → `anthropic/opus`、opencode / dsh → `provider/model`：天然按前缀分；
 *   - codex → 裸 slug（`deepseek-flash`）：全部落在「引擎自己」这一组里。
 *
 * 测速（`capabilities.modelProbe`）是本面板唯一会**替用户花钱**的动作：真跑一个最小回合，
 * 所以按个确认、顺序跑、可随时停。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { onAgentInstallChanged, requestAgentInstall } from "../agent-install.ts";
import {
	deleteEngineProvider,
	fetchEngineProviders,
	reloadEngineAfterConfig,
	type EngineBuiltinCatalogEntry,
	type EngineProviderConfigSummary,
	type EngineProviderModel,
	type EngineProviderRecord,
} from "../engine-providers-api.ts";
import {
	fetchEngineQuota,
	getCachedEngineQuota,
	lookupModelSpec,
	probeModel,
	resetModelSpec,
	saveModelSpec,
	type EngineQuotaView,
} from "../ws.ts";
import { groupEngineModels, modelShortLabel } from "../engine-model-groups.ts";
import type { ModelOption, Snapshot } from "../types.ts";
import { useT } from "../use-language.ts";
import { useArmed } from "../use-armed.ts";
import {
	EngineModelDetailEditor,
	EngineProviderAddView,
	EngineProviderForm,
	type EngineProviderFormHandle,
} from "./EngineProviderEditor.tsx";
import { EngineQuotaSection } from "./EngineQuotaSection.tsx";

type SpecForm = {
	contextWindow: string;
	maxTokens: string;
	input: string;
	output: string;
	cacheRead: string;
	cacheWrite: string;
};

function formFromModel(model: ModelOption): SpecForm {
	const num = (value: number | undefined): string => (value === undefined ? "" : String(value));
	return {
		contextWindow: num(model.contextWindow),
		maxTokens: num(model.maxTokens),
		input: num(model.cost?.input),
		output: num(model.cost?.output),
		cacheRead: num(model.cost?.cacheRead),
		cacheWrite: num(model.cost?.cacheWrite),
	};
}

function formatSpecTokens(value: number): string {
	const trim = (text: string) => text.replace(/\.?0+$/, "");
	if (value < 1000) return String(value);
	if (value < 1_000_000) return `${trim((value / 1000).toFixed(1))}K`;
	return `${trim((value / 1_000_000).toFixed(2))}M`;
}

function formatRate(value: number): string {
	return `$${Number(value.toFixed(4))}`;
}

const QUOTA_TAB_ID = "__quota__";
const ADD_PROVIDER_TAB_ID = "__add_provider__";
const CONFIG_PREFIX = "__cfg__:";
const QUOTA_ENGINES = new Set(["agy", "codex"]);

export function EngineModelsPanel(props: {
	snapshot: Snapshot | null;
	engineOption?: { badge?: string; label?: string };
}) {
	const t = useT();
	const snapshot = props.snapshot;
	const engine = snapshot?.engine ?? "";
	const models: ModelOption[] = snapshot?.models ?? [];
	/** 当前模型是 id 字符串（`provider/model`），行上要标「当前」就得自己比 */
	const currentModelId = snapshot?.model ?? null;
	const groups = groupEngineModels(models, {
		name: engine,
		label: props.engineOption?.label ?? engine.toUpperCase(),
	});
	const canProbe = snapshot?.engineCapabilities.modelProbe === true;

	/** 账户剩余额度：agy 始终展示入口；codex 仅在探测为 ChatGPT 订阅账号（supported=true）时展示入口 */
	const [quotaState, setQuotaState] = useState<{
		engine: string;
		supported: boolean;
		quota: EngineQuotaView | null;
		loading: boolean;
		error: string | null;
	}>(() => {
		const initialCached = QUOTA_ENGINES.has(engine) ? getCachedEngineQuota(engine) : null;
		return {
			engine,
			supported: engine === "agy" || initialCached !== null,
			quota: initialCached,
			loading: false,
			error: null,
		};
	});

	const loadQuota = useCallback(
		async (targetEngine: string, force: boolean) => {
			if (!QUOTA_ENGINES.has(targetEngine)) {
				setQuotaState({ engine: targetEngine, supported: false, quota: null, loading: false, error: null });
				return;
			}
			const localCached = getCachedEngineQuota(targetEngine);
			setQuotaState((prev) => ({
				engine: targetEngine,
				supported: prev.engine === targetEngine ? prev.supported : targetEngine === "agy" || localCached !== null,
				quota: prev.engine === targetEngine ? (prev.quota ?? localCached) : localCached,
				loading: true,
				error: null,
			}));
			const result = await fetchEngineQuota(force);
			const needsFollowUp = !force && result.ok && result.supported === true && result.quota?.refreshing === true;
			setQuotaState((prev) => {
				if (prev.engine !== targetEngine) return prev;
				if (!result.ok) {
					return {
						...prev,
						loading: false,
						error: result.message ?? t("获取额度失败", "Failed to load quota"),
					};
				}
				const supported = result.supported === true;
				return {
					engine: targetEngine,
					supported,
					quota: supported ? (result.quota ?? null) : null,
					loading: needsFollowUp,
					error: null,
				};
			});
			// SWR 秒出：服务端已返回旧缓存并在后台拉新，前端无感跟进复用同一条 inflight 请求更新最新数据
			if (needsFollowUp) {
				const fresh = await fetchEngineQuota(true);
				setQuotaState((prev) => {
					if (prev.engine !== targetEngine) return prev;
					if (!fresh.ok) {
						// 已有旧缓存可看时，静默失败不盖掉旧数据
						return { ...prev, loading: false };
					}
					const supported = fresh.supported === true;
					return {
						engine: targetEngine,
						supported,
						quota: supported ? (fresh.quota ?? prev.quota) : null,
						loading: false,
						error: null,
					};
				});
			}
		},
		[t],
	);

	useEffect(() => {
		if (!QUOTA_ENGINES.has(engine)) {
			setQuotaState({ engine, supported: false, quota: null, loading: false, error: null });
			return;
		}
		void loadQuota(engine, false);
	}, [engine, loadQuota]);

	const hasQuota =
		engine === "agy" || (engine === "codex" && quotaState.engine === "codex" && quotaState.supported);

	/** 原生服务商配置摘要（8 个可编辑引擎 + Copilot/Cursor/Antigravity 登录描述） */
	const [providerSummary, setProviderSummary] = useState<EngineProviderConfigSummary | null>(null);
	const [reloadingEngine, setReloadingEngine] = useState(false);
	/** 左栏里展开的已配置服务商 id（与 Pi 一致：点服务商展开其下模型） */
	const [expandedConfigId, setExpandedConfigId] = useState<string | null>(null);
	/** 右栏选中的单模型编辑目标（与 Pi 截图 1 一致：`模型 <provider>`） */
	const [editingConfigModel, setEditingConfigModel] = useState<{ providerId: string; modelId: string } | null>(null);
	/** 「新建服务商」表单态（来自「添加服务商 → 官方内置」预填或「自己输入」新建） */
	const [creatingMode, setCreatingMode] = useState<null | "custom" | { preset: EngineBuiltinCatalogEntry }>(null);
	const provFormRef = useRef<EngineProviderFormHandle>(null);

	useEffect(() => {
		let cancelled = false;
		setProviderSummary(null);
		setExpandedConfigId(null);
		setEditingConfigModel(null);
		setCreatingMode(null);
		if (!engine) return;
		void fetchEngineProviders(engine).then((res) => {
			if (!cancelled) {
				setProviderSummary(res);
				const defaultProv = res?.providers.find((item) => item.active) ?? res?.providers[0];
				if (defaultProv) setExpandedConfigId(defaultProv.id);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [engine]);

	const handleReloadEngine = useCallback(async () => {
		if (!engine || reloadingEngine) return;
		setReloadingEngine(true);
		const res = await reloadEngineAfterConfig(engine);
		setReloadingEngine(false);
		if (res.ok) setProviderSummary(res.summary);
	}, [engine, reloadingEngine]);

	// 终端登录（如 `freehand login` / `copilot` / `grok login`）结束后自动刷新服务商与运行模型
	useEffect(() => {
		if (!engine) return;
		return onAgentInstallChanged(() => {
			void reloadEngineAfterConfig(engine).then((res) => {
				if (res.ok) setProviderSummary(res.summary);
			});
		});
	}, [engine]);

	/** 右栏看的是哪一组（`__quota__` / `__add_provider__` / `__cfg__:<id>` / 引擎运行模型分组） */
	const [selected, setSelected] = useState<string | null>(null);
	const subscriptions = providerSummary?.subscriptions ?? [];
	const connectedSubscriptions = subscriptions.filter((sub) => sub.connected);
	const connectedSubProviderIds = new Set(
		connectedSubscriptions
			.map((sub) => (sub.providerId ?? sub.id).toLowerCase())
			.filter(Boolean),
	);
	const hasConfiguredProviders = providerSummary?.editable === true && providerSummary.providers.length > 0;
	const configuredIdSet = new Set([
		...(hasConfiguredProviders ? providerSummary!.providers.map((item) => item.id.toLowerCase()) : []),
		...connectedSubProviderIds,
	]);
	const configuredBareModelIds = new Set(
		hasConfiguredProviders
			? providerSummary!.providers.flatMap((prov) => prov.models.map((mod) => mod.id.toLowerCase()))
			: [],
	);
	const liveGroupById = new Map(groups.map((group) => [group.id.toLowerCase(), group]));
	// 左栏去重：已在「服务商」区展示的同 id 分组（或模型已被完全覆盖的裸 slug 引擎分组）不再重复出现
	const extraGroups =
		configuredIdSet.size > 0
			? groups.filter((group) => {
					if (configuredIdSet.has(group.id.toLowerCase())) return false;
					if (
						hasConfiguredProviders &&
						group.id === engine &&
						group.models.length > 0 &&
						group.models.every((model) => configuredBareModelIds.has(model.id.toLowerCase()))
					) {
						return false;
					}
					return true;
				})
			: groups;
	const regularConfiguredProviders = hasConfiguredProviders
		? providerSummary!.providers.filter((prov) => !connectedSubProviderIds.has(prov.id.toLowerCase()))
		: [];
	const canOpenAdd = providerSummary?.editable === true || subscriptions.length > 0;
	const quotaSelected =
		!creatingMode &&
		hasQuota &&
		(selected === QUOTA_TAB_ID ||
			(selected === null && !hasConfiguredProviders && groups.length === 0 && providerSummary?.editable !== true));
	const addSelected = !creatingMode && canOpenAdd && selected === ADD_PROVIDER_TAB_ID;
	const configuredId =
		!creatingMode && providerSummary?.editable === true && selected?.startsWith(CONFIG_PREFIX)
			? selected.slice(CONFIG_PREFIX.length)
			: null;
	const selectedConfigProvider = configuredId
		? (providerSummary?.providers.find((item) => item.id === configuredId) ?? null)
		: null;
	// 默认选中优先级：激活/默认配置服务商 → 首个配置服务商 → 首个运行模型分组 → 添加服务商 → 账户额度
	const autoConfigProvider =
		!creatingMode && selected === null && hasConfiguredProviders
			? (providerSummary!.providers.find((item) => item.active) ?? providerSummary!.providers[0] ?? null)
			: null;
	const activeConfigProvider = selectedConfigProvider ?? autoConfigProvider;
	const activeLiveGroup = activeConfigProvider
		? (liveGroupById.get(activeConfigProvider.id.toLowerCase()) ?? null)
		: null;
	const autoAddView =
		!creatingMode &&
		selected === null &&
		groups.length === 0 &&
		providerSummary?.editable === true &&
		providerSummary.providers.length === 0;
	const showingAdd = addSelected || autoAddView;
	const current =
		creatingMode || quotaSelected || showingAdd || activeConfigProvider
			? null
			: (groups.find((group) => group.id === selected) ?? extraGroups[0] ?? groups[0] ?? null);
	const matchedConfigProvider =
		providerSummary?.editable && current
			? (providerSummary.providers.find(
					(item) => !item.readOnly && item.id.toLowerCase() === current.id.toLowerCase(),
				) ?? null)
			: null;
	const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null);
	const deleteMatchedArm = useArmed();
	const deleteFormArm = useArmed();
	const probeBatchArm = useArmed();

	const handleDeleteMatchedProvider = async (prov: EngineProviderRecord) => {
		if (deletingProviderId) return;
		setDeletingProviderId(prov.id);
		const res = await deleteEngineProvider(engine, prov.id);
		setDeletingProviderId(null);
		if (res.ok) {
			setProviderSummary(res.summary);
			setSelected(null);
			if (res.summary.needsReloadOnChange) await handleReloadEngine();
		}
	};
	/** 左栏里展开模型的那一组（pi 的交互：点一下选中并展开，再点只收起） */
	const [expanded, setExpanded] = useState<string | null>(null);
	/** 整列服务商可以收起（与 pi 的左栏同一个开关） */
	const [listOpen, setListOpen] = useState(true);
	/** 左栏宽度（可拖，存 localStorage —— 纯界面偏好，不进快照） */
	const [listWidth, setListWidth] = useState(() => {
		const stored = Number(localStorage.getItem("pop-agent:engine-model-list-width"));
		return Number.isFinite(stored) && stored >= 140 && stored <= 420 ? stored : 190;
	});
	useEffect(() => {
		localStorage.setItem("pop-agent:engine-model-list-width", String(listWidth));
	}, [listWidth]);
	const resizing = useRef(false);
	const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		resizing.current = true;
		const startX = event.clientX;
		const startWidth = listWidth;
		const onMove = (moveEvent: PointerEvent) => {
			if (!resizing.current) return;
			setListWidth(Math.min(420, Math.max(140, startWidth + (moveEvent.clientX - startX))));
		};
		const onUp = () => {
			resizing.current = false;
			document.removeEventListener("pointermove", onMove);
			document.removeEventListener("pointerup", onUp);
		};
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", onUp);
	};

	/** 测速：modelId → 结果；一次只测一个（并发只会打出 429，测出来也不可信） */
	const [probeResults, setProbeResults] = useState<Record<string, { ok: boolean; text: string; detail: string }>>({});
	const [probingModel, setProbingModel] = useState<string | null>(null);
	const [probeBatch, setProbeBatch] = useState<{ done: number; total: number } | null>(null);
	const probeAbort = useRef<AbortController | null>(null);

	/** 行内规格/价格编辑器：一次只展开一个模型 */
	const [editingId, setEditingId] = useState<string | null>(null);
	const [form, setForm] = useState<SpecForm>({
		contextWindow: "",
		maxTokens: "",
		input: "",
		output: "",
		cacheRead: "",
		cacheWrite: "",
	});
	const [busySpec, setBusySpec] = useState<"lookup" | "save" | "reset" | null>(null);
	const [specFeedback, setSpecFeedback] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		setSelected(null);
		setExpanded(null);
	}, [engine]);

	useEffect(() => {
		setEditingId(null);
		setSpecFeedback(null);
	}, [engine, current?.id]);

	const openEditor = (model: ModelOption) => {
		if (editingId === model.id) {
			setEditingId(null);
			setSpecFeedback(null);
			return;
		}
		setEditingId(model.id);
		setForm(formFromModel(model));
		setSpecFeedback(null);
	};

	const setField = <K extends keyof SpecForm>(key: K, value: SpecForm[K]) => {
		setForm((prev) => ({ ...prev, [key]: value }));
		setSpecFeedback(null);
	};

	const runLookup = async (modelId: string) => {
		if (busySpec) return;
		setBusySpec("lookup");
		setSpecFeedback(null);
		const res = await lookupModelSpec(modelId);
		setBusySpec(null);
		if (!res.ok || !res.spec) {
			setSpecFeedback({ ok: false, text: res.message ?? t("没查到该模型规格", "Model spec not found") });
			return;
		}
		const { spec } = res;
		setForm({
			contextWindow: spec.contextWindow === null ? "" : String(spec.contextWindow),
			maxTokens: spec.maxTokens === null ? "" : String(spec.maxTokens),
			input: spec.cost ? String(spec.cost.input ?? "") : "",
			output: spec.cost ? String(spec.cost.output ?? "") : "",
			cacheRead: spec.cost ? String(spec.cost.cacheRead ?? "") : "",
			cacheWrite: spec.cost ? String(spec.cost.cacheWrite ?? "") : "",
		});
		setSpecFeedback({
			ok: true,
			text:
				spec.source === "models.dev"
					? t("已从 models.dev 填入，请确认后保存", "Filled from models.dev — review and save")
					: t("已从内置模型表填入，请确认后保存", "Filled from built-in catalog — review and save"),
		});
	};

	const runSave = async (modelId: string) => {
		if (busySpec) return;
		setBusySpec("save");
		setSpecFeedback(null);
		const res = await saveModelSpec(modelId, {
			contextWindow: form.contextWindow,
			maxTokens: form.maxTokens,
			cost: {
				input: form.input,
				output: form.output,
				cacheRead: form.cacheRead,
				cacheWrite: form.cacheWrite,
			},
		});
		setBusySpec(null);
		if (!res.ok) {
			setSpecFeedback({ ok: false, text: res.message ?? t("保存失败", "Failed to save") });
			return;
		}
		setSpecFeedback({ ok: true, text: t("已保存并生效", "Saved and applied") });
	};

	const runReset = async (modelId: string) => {
		if (busySpec) return;
		setBusySpec("reset");
		setSpecFeedback(null);
		const res = await resetModelSpec(modelId);
		setBusySpec(null);
		if (!res.ok) {
			setSpecFeedback({ ok: false, text: res.message ?? t("恢复失败", "Failed to reset") });
			return;
		}
		setEditingId(null);
		setSpecFeedback(null);
	};

	const runProbe = async (ids: string[]) => {
		if (ids.length === 0 || probingModel !== null) return;
		const controller = new AbortController();
		probeAbort.current = controller;
		setProbeResults({});
		setProbeBatch({ done: 0, total: ids.length });
		let done = 0;
		for (const id of ids) {
			if (controller.signal.aborted) break;
			setProbingModel(id);
			const body = await probeModel(id, controller.signal);
			// 优先显示「生成速度」（首字之后那段）；样本太短时退回端到端均速 —— 不拿噪声充数
			const speed = body.tps ?? body.averageTps ?? null;
			const firstToken = body.ttftMs === null || body.ttftMs === undefined ? null : formatMs(body.ttftMs);
			const full = body.ok
				? [
						t(firstToken ? `首字 ${firstToken}` : "首字 ?", firstToken ? `first ${firstToken}` : "first ?"),
						t(
							speed === null ? "速度 ?" : `${speed} tok/s${body.tps === null ? "（均速）" : ""}`,
							speed === null ? "speed ?" : `${speed} tok/s${body.tps === null ? " (avg)" : ""}`,
						),
					].join(" · ")
				: t(`失败：${body.message ?? "未知错误"}`, `Failed: ${body.message ?? "unknown error"}`);
			// 单元格窄：只放前面一截，完整原因（引擎原话可能是长 JSON）挂在 title 上
			const text = full.length > 42 ? `${full.slice(0, 40)}…` : full;
			setProbeResults((results) => ({ ...results, [id]: { ok: body.ok, text, detail: full } }));
			done += 1;
			setProbeBatch({ done, total: ids.length });
		}
		setProbingModel(null);
		setProbeBatch(null);
		probeAbort.current = null;
	};

	const engineLabel = props.engineOption?.label ?? engine;
	const loginOptions = providerSummary?.loginOptions ?? [];
	const openLoginTerminal = (command?: string) => {
		const cmd = command ?? providerSummary?.loginCommand;
		if (!cmd) return;
		requestAgentInstall({
			engine: { name: engine, label: engineLabel },
			mode: "login",
			command: cmd,
		});
	};
	const activeModelTarget: { provider: EngineProviderRecord; model: EngineProviderModel } | null = (() => {
		if (!editingConfigModel || !providerSummary?.editable) return null;
		const prov = providerSummary.providers.find((p) => p.id === editingConfigModel.providerId);
		if (!prov) return null;
		const mod = prov.models.find((m) => m.id === editingConfigModel.modelId);
		return mod ? { provider: prov, model: mod } : null;
	})();
	const findLiveModel = (providerId: string, modelId: string): ModelOption | null =>
		models.find((m) => m.id === `${providerId}/${modelId}` || m.id === modelId) ?? null;

	return (
		<div className="prov-page">
			<div className="prov-global-bar">
				<span className="mono prov-global-path">
					{providerSummary?.configPath ?? `${engineLabel}`}
				</span>
				{providerSummary?.editable ? (
					<span className="side-panel-count">
						{t("已配置", "Configured")} {providerSummary.providers.length}
						{models.length > 0 ? ` · ${models.length} ${t("个模型", "models")}` : ""}
					</span>
				) : models.length > 0 ? (
					<span className="side-panel-count">
						{models.length} {t("个模型", "models")}
					</span>
				) : null}
				<span className="topbar-spacer" />
				{providerSummary?.needsReloadOnChange || (!canOpenAdd && providerSummary?.loginCommand) ? (
					<div className="engine-prov-head-actions">
						{!canOpenAdd && providerSummary?.loginCommand ? (
							<button
								type="button"
								className="btn btn-tiny"
								title={t(`打开终端执行：${providerSummary.loginCommand}`, `Run in terminal: ${providerSummary.loginCommand}`)}
								onClick={() => openLoginTerminal()}
							>
								{t(providerSummary.loginLabel ?? "终端登录", providerSummary.loginLabelEn ?? "Terminal login")}
							</button>
						) : null}
						{providerSummary?.needsReloadOnChange ? (
							<button
								type="button"
								className="btn btn-tiny"
								disabled={reloadingEngine}
								title={t("重启该引擎子进程以立即加载最新模型配置", "Reload this engine process to pick up updated models")}
								onClick={() => void handleReloadEngine()}
							>
								{reloadingEngine ? t("重载中…", "Reloading…") : t("重载引擎", "Reload")}
							</button>
						) : null}
					</div>
				) : null}
			</div>

			<div className="prov-shell engine-models" style={{ "--prov-list-width": `${listWidth}px` } as React.CSSProperties}>
				<aside className="prov-list">
					<button
						type="button"
						className="prov-list-head prov-list-toggle"
						aria-expanded={listOpen}
						title={
							listOpen
								? t("收起服务商列表", "Collapse the provider list")
								: t("展开服务商列表", "Expand the provider list")
						}
						onClick={() => setListOpen((open) => !open)}
					>
						<span className="prov-list-toggle-label">
							<span className={`sidebar-title-caret${listOpen ? " sidebar-title-caret-open" : ""}`} aria-hidden="true" />
							{t("服务商", "Providers")}
						</span>
					</button>

					<div className={`prov-list-body${listOpen ? "" : " prov-list-body-closed"}`}>
						<div className="prov-list-scroll">
							{hasQuota ? (
								<div className={`prov-block${quotaSelected ? " prov-block-on" : ""}`}>
									<button
										type="button"
										className={`prov-item${quotaSelected ? " prov-item-on" : ""}`}
										onClick={() => {
											setCreatingMode(null);
											setEditingConfigModel(null);
											setSelected(QUOTA_TAB_ID);
										}}
										title={t("查看当前账户的剩余额度与刷新倒计时", "View account quota and reset countdown")}
									>
										<span className="prov-item-name">
											<span className="prov-quota-icon" aria-hidden="true">
												◔
											</span>
											<span className="prov-item-label">{t("账户剩余额度", "Account quota")}</span>
										</span>
									</button>
								</div>
							) : null}

							{connectedSubscriptions.length + regularConfiguredProviders.length + extraGroups.length === 0 ? (
								<div className="side-panel-hint">
									{canOpenAdd
										? t("还没有服务商，点下面添加", "No providers yet — add one below")
										: t("引擎还没报上来模型：先登录或新建会话", "No models yet — sign in or start a session")}
								</div>
							) : null}

							{/* 1. 已连接订阅（与 Pi 左栏完全一致：置顶 + 「订阅」徽标 + 绿色「● 已连接」） */}
							{connectedSubscriptions.map((sub) => {
								const linkedProv = providerSummary?.providers.find(
									(p) => p.id.toLowerCase() === (sub.providerId ?? sub.id).toLowerCase(),
								);
								const linkedLive = liveGroupById.get((sub.providerId ?? sub.id).toLowerCase());
								const rowId = linkedProv?.id ?? sub.providerId ?? sub.id;
								const isSelected =
									!creatingMode &&
									!showingAdd &&
									((linkedProv && activeConfigProvider?.id === linkedProv.id && !activeModelTarget) ||
										(!linkedProv && current?.id.toLowerCase() === rowId.toLowerCase()));
								const rowModels = linkedProv?.models ?? [];
								const isOpen = expandedConfigId === rowId && (rowModels.length > 0 || (linkedLive?.models.length ?? 0) > 0);
								return (
									<div className={`prov-block${isSelected ? " prov-block-on" : ""}`} key={`sub-${sub.id}`}>
										<button
											type="button"
											className={`prov-item${isSelected ? " prov-item-on" : ""}`}
											aria-expanded={rowModels.length > 0 || (linkedLive?.models.length ?? 0) > 0 ? isOpen : undefined}
											title={sub.command}
											onClick={() => {
												setCreatingMode(null);
												setEditingConfigModel(null);
												if (linkedProv) setSelected(`${CONFIG_PREFIX}${linkedProv.id}`);
												else if (linkedLive) setSelected(linkedLive.id);
												else openLoginTerminal(sub.command);
												setExpandedConfigId(isOpen ? null : rowId);
											}}
										>
											<span className="prov-item-name">
												{rowModels.length > 0 || (linkedLive?.models.length ?? 0) > 0 ? (
													<span className={`prov-caret${isOpen ? " prov-caret-open" : ""}`} aria-hidden="true" />
												) : (
													<span className="prov-caret prov-caret-empty" aria-hidden="true" />
												)}
												<span className="prov-item-label">{t(sub.name, sub.nameEn ?? sub.name)}</span>
												<span className="prov-sub-badge">{t("订阅", "Sub")}</span>
											</span>
											<span className="prov-item-state prov-item-state-on">{t("已连接", "Connected")}</span>
										</button>
										{isOpen ? (
											<div className="prov-models-inline">
												{rowModels.length > 0
													? rowModels.map((mod) => {
															const isModSel =
																activeModelTarget?.provider.id === linkedProv?.id &&
																activeModelTarget?.model.id === mod.id;
															return (
																<div
																	className={`prov-inline-row${isModSel ? " prov-inline-row-on" : ""}`}
																	key={mod.id}
																>
																	<button
																		type="button"
																		className="prov-inline-open"
																		title={mod.id}
																		onClick={() => {
																			if (!linkedProv) return;
																			setCreatingMode(null);
																			setSelected(`${CONFIG_PREFIX}${linkedProv.id}`);
																			setEditingConfigModel({ providerId: linkedProv.id, modelId: mod.id });
																		}}
																	>
																		<span className="prov-inline-name">{mod.name ?? mod.id}</span>
																	</button>
																</div>
															);
														})
													: (linkedLive?.models ?? []).map((model) => (
															<button
																type="button"
																key={model.id}
																className="prov-inline-row"
																title={model.id}
																onClick={() => {
																	setCreatingMode(null);
																	setEditingConfigModel(null);
																	if (linkedLive) setSelected(linkedLive.id);
																}}
															>
																<span className="prov-inline-name">{modelShortLabel(model)}</span>
																{model.id === currentModelId ? (
																	<span className="prov-sub-badge">{t("当前", "current")}</span>
																) : null}
															</button>
														))}
											</div>
										) : null}
									</div>
								);
							})}

							{/* 2. 已配置服务商（与 Pi 一致：同一列表不加割裂分组标题） */}
							{regularConfiguredProviders.map((prov) => {
								const isSelected = !creatingMode && !showingAdd && activeConfigProvider?.id === prov.id && !activeModelTarget;
								const isOpen = expandedConfigId === prov.id && prov.models.length > 0;
								const lg = liveGroupById.get(prov.id.toLowerCase());
								return (
									<div className={`prov-block${isSelected ? " prov-block-on" : ""}`} key={prov.id}>
										<button
											type="button"
											className={`prov-item${isSelected ? " prov-item-on" : ""}`}
											aria-expanded={prov.models.length > 0 ? isOpen : undefined}
											title={prov.baseUrl || prov.id}
											onClick={() => {
												setCreatingMode(null);
												setEditingConfigModel(null);
												setSelected(`${CONFIG_PREFIX}${prov.id}`);
												setExpandedConfigId(isOpen ? null : prov.id);
											}}
										>
											<span className="prov-item-name">
												{prov.models.length > 0 ? (
													<span className={`prov-caret${isOpen ? " prov-caret-open" : ""}`} aria-hidden="true" />
												) : (
													<span className="prov-caret prov-caret-empty" aria-hidden="true" />
												)}
												<span className="prov-item-label">{prov.name ?? prov.id}</span>
											</span>
											{prov.active ? (
												<span className="prov-item-state prov-item-state-on">{t("默认", "default")}</span>
											) : prov.models.length === 0 && lg && lg.models.length > 0 ? (
												<span className="prov-item-state prov-item-state-on">
													{lg.models.length} {t("个模型", "models")}
												</span>
											) : prov.hasKey ? null : (
												<span className="prov-item-state">{t("无 key", "No key")}</span>
											)}
										</button>
										{isOpen ? (
											<div className="prov-models-inline">
												{prov.models.map((mod) => {
													const isModSel =
														activeModelTarget?.provider.id === prov.id && activeModelTarget.model.id === mod.id;
													const isDef =
														providerSummary?.defaultModel === mod.id ||
														providerSummary?.defaultModel === `${prov.id}/${mod.id}`;
													return (
														<div
															className={`prov-inline-row${isModSel ? " prov-inline-row-on" : ""}`}
															key={mod.id}
														>
															<button
																type="button"
																className="prov-inline-open"
																title={mod.id}
																onClick={() => {
																	setCreatingMode(null);
																	setSelected(`${CONFIG_PREFIX}${prov.id}`);
																	setEditingConfigModel({ providerId: prov.id, modelId: mod.id });
																}}
															>
																<span className="prov-inline-name">{mod.name ?? mod.id}</span>
																{mod.name && mod.name !== mod.id ? (
																	<span className="prov-inline-id mono">{mod.id}</span>
																) : null}
															</button>
															{isDef ? <span className="prov-sub-badge">{t("默认", "default")}</span> : null}
														</div>
													);
												})}
											</div>
										) : null}
									</div>
								);
							})}

							{/* 3. 引擎运行态上报但未在配置文件列出的分组 */}
							{extraGroups.map((group) => {
								const active = !creatingMode && !showingAdd && current?.id === group.id;
								const open = expanded === group.id && group.models.length > 0;
								return (
									<div className={`prov-block${active ? " prov-block-on" : ""}`} key={`live-${group.id}`}>
										<button
											type="button"
											className={`prov-item${active ? " prov-item-on" : ""}`}
											aria-expanded={group.models.length > 0 ? open : undefined}
											title={group.id}
											onClick={() => {
												setCreatingMode(null);
												setEditingConfigModel(null);
												setSelected(group.id);
												setExpanded(open ? null : group.id);
											}}
										>
											<span className="prov-item-name">
												{group.models.length > 0 ? (
													<span className={`prov-caret${open ? " prov-caret-open" : ""}`} aria-hidden="true" />
												) : (
													<span className="prov-caret prov-caret-empty" aria-hidden="true" />
												)}
												<span className="prov-item-label">{group.label}</span>
											</span>
											<span className="prov-item-state prov-item-state-on">{`${group.models.length} ${t("个模型", "models")}`}</span>
										</button>
										{open ? (
											<div className="prov-models-inline">
												{group.models.map((model) => (
													<button
														type="button"
														key={model.id}
														className="prov-inline-row"
														title={model.id}
														onClick={() => {
															setCreatingMode(null);
															setEditingConfigModel(null);
															setSelected(group.id);
														}}
													>
														<span className="prov-inline-name">{modelShortLabel(model)}</span>
														{model.id === currentModelId ? (
															<span className="prov-sub-badge">{t("当前", "current")}</span>
														) : null}
													</button>
												))}
											</div>
										) : null}
									</div>
								);
							})}
						</div>
					</div>

					{canOpenAdd ? (
						<button
							type="button"
							className="btn btn-tiny prov-add"
							onClick={() => {
								setCreatingMode(null);
								setEditingConfigModel(null);
								setSelected((prev) => (prev === ADD_PROVIDER_TAB_ID ? null : ADD_PROVIDER_TAB_ID));
							}}
						>
							＋ {t("添加服务商", "Add a provider")}
						</button>
					) : null}
				</aside>

				<div
					className="prov-resizer"
					role="separator"
					aria-orientation="vertical"
					title={t("拖动调整宽度（双击复位）", "Drag to resize (double-click to reset)")}
					onPointerDown={startResize}
					onDoubleClick={() => setListWidth(190)}
				/>

				<section className={`prov-detail${!showingAdd ? " prov-detail-panel" : ""}`}>
					{activeModelTarget && providerSummary ? (
						<EngineModelDetailEditor
							engine={engine}
							engineLabel={engineLabel}
							provider={activeModelTarget.provider}
							model={activeModelTarget.model}
							liveModel={findLiveModel(activeModelTarget.provider.id, activeModelTarget.model.id)}
							configPath={providerSummary.configPath}
							defaultModel={providerSummary.defaultModel}
							needsReload={providerSummary.needsReloadOnChange}
							onUpdated={(next, nextModelId) => {
								setProviderSummary(next);
								if (nextModelId) {
									setEditingConfigModel({ providerId: activeModelTarget.provider.id, modelId: nextModelId });
								}
							}}
							onClose={() => setEditingConfigModel(null)}
							onReload={handleReloadEngine}
						/>
					) : showingAdd && providerSummary ? (
						<EngineProviderAddView
							engine={engine}
							engineLabel={engineLabel}
							summary={providerSummary}
							onUpdated={(next, selectProviderId) => {
								setProviderSummary(next);
								setCreatingMode(null);
								if (selectProviderId) {
									setSelected(`${CONFIG_PREFIX}${selectProviderId}`);
									setExpandedConfigId(selectProviderId);
								}
							}}
							onReload={handleReloadEngine}
							onOpenLogin={(cmd) => openLoginTerminal(cmd)}
							onPickBuiltin={(entry) => {
								setCreatingMode({ preset: entry });
							}}
							onPickCustom={() => {
								setCreatingMode("custom");
							}}
						/>
					) : creatingMode && providerSummary ? (
						<>
							<div className="prov-tabs">
								<strong className="prov-detail-title">
									{creatingMode === "custom"
										? t("添加服务商", "Add provider")
										: t(`配置 · ${creatingMode.preset.name}`, `Config · ${creatingMode.preset.name}`)}
								</strong>
								<span className="topbar-spacer" />
								<div className="engine-prov-head-actions">
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => {
											setCreatingMode(null);
											setSelected(ADD_PROVIDER_TAB_ID);
										}}
									>
										{t("返回", "Back")}
									</button>
									<button
										type="button"
										className="btn btn-tiny btn-primary"
										onClick={() => void provFormRef.current?.save()}
									>
										{t("保存", "Save")}
									</button>
								</div>
							</div>
							<div className="prov-detail-body">
								<EngineProviderForm
									formRef={provFormRef}
									engine={engine}
									engineLabel={engineLabel}
									needsReload={providerSummary.needsReloadOnChange}
									initial={null}
									preset={creatingMode === "custom" ? null : creatingMode.preset}
									defaultModel={providerSummary.defaultModel}
									onSaved={(next, savedId) => {
										setProviderSummary(next);
										setCreatingMode(null);
										setSelected(`${CONFIG_PREFIX}${savedId}`);
										setExpandedConfigId(savedId);
									}}
									onReload={handleReloadEngine}
								/>
							</div>
						</>
					) : (
						<>
							<div className="prov-tabs">
								<strong className="prov-detail-title">
									{quotaSelected
										? t("账户剩余额度", "Account quota")
										: activeConfigProvider
											? activeConfigProvider.readOnly
												? activeConfigProvider.name
												: t("配置", "Configuration")
											: (current?.label ?? engineLabel)}
								</strong>
								<span className="topbar-spacer" />
								{activeConfigProvider ? (
									<div className="engine-prov-head-actions">
										{activeLiveGroup && activeLiveGroup.models.length > 0 ? (
											<button
												type="button"
												className="btn btn-tiny"
												title={t("查看该服务商上报的运行模型，可测速或覆写上下文/价格", "View live reported models for speed test and spec overrides")}
												onClick={() => {
													setEditingConfigModel(null);
													setSelected(activeLiveGroup.id);
													setExpanded(activeLiveGroup.id);
												}}
											>
												{t(`运行模型 (${activeLiveGroup.models.length})`, `Live models (${activeLiveGroup.models.length})`)}
											</button>
										) : null}
										{activeConfigProvider.readOnly ? (
											(() => {
												const matchedSub = subscriptions.find(
													(s) => (s.providerId ?? s.id).toLowerCase() === activeConfigProvider.id.toLowerCase(),
												);
												const cmd = matchedSub?.command ?? providerSummary?.loginCommand;
												return cmd ? (
													<button
														type="button"
														className="btn btn-tiny btn-primary"
														title={cmd}
														onClick={() => openLoginTerminal(cmd)}
													>
														{t("重新登录", "Re-authenticate")}
													</button>
												) : null;
											})()
										) : (
											<>
												<button
													type="button"
													className="btn btn-tiny btn-primary"
													onClick={() => void provFormRef.current?.save()}
												>
													{t("保存", "Save")}
												</button>
												<button
													type="button"
													className={`btn btn-tiny btn-danger${deleteFormArm.armed ? " proj-menu-item-armed" : ""}`}
													title={
														deleteFormArm.armed
															? t("再次点击确认删除该服务商", "Click again to confirm deletion")
															: t("点击删除（需再点一次确认）", "Click to delete (confirm on second click)")
													}
													onClick={() => deleteFormArm.run(() => void provFormRef.current?.remove())}
												>
													{deleteFormArm.armed ? t("再点确认", "Confirm?") : t("删除", "Delete")}
												</button>
											</>
										)}
									</div>
								) : null}
								{quotaSelected || showingAdd || activeConfigProvider ? null : (
						<>
							<span className="side-panel-count">
								{current ? current.models.length : 0} {t("个模型", "models")}
							</span>
							{matchedConfigProvider || (canProbe && current && current.models.length > 0) ? (
								<div className="engine-prov-head-actions">
									{matchedConfigProvider ? (
										<>
											<button
												type="button"
												className="btn btn-tiny"
												onClick={() => {
													setEditingConfigModel(null);
													setSelected(`${CONFIG_PREFIX}${matchedConfigProvider.id}`);
													setExpandedConfigId(matchedConfigProvider.id);
												}}
											>
												{t("编辑配置", "Edit config")}
											</button>
											<button
												type="button"
												className={`btn btn-tiny btn-danger${deleteMatchedArm.armed ? " proj-menu-item-armed" : ""}`}
												disabled={deletingProviderId !== null}
												title={
													deleteMatchedArm.armed
														? t("再次点击确认删除该服务商", "Click again to confirm deletion")
														: t("点击删除（需再点一次确认）", "Click to delete (confirm on second click)")
												}
												onClick={() => deleteMatchedArm.run(() => void handleDeleteMatchedProvider(matchedConfigProvider))}
											>
												{deletingProviderId === matchedConfigProvider.id
													? t("删除中…", "Deleting…")
													: deleteMatchedArm.armed
														? t("再点确认", "Confirm?")
														: t("删除服务商", "Delete")}
											</button>
										</>
									) : null}
									{canProbe && current && current.models.length > 0 ? (
										<>
											<button
												type="button"
												className={`btn btn-tiny${probeBatchArm.armed ? " proj-menu-item-armed" : ""}`}
												disabled={probingModel !== null}
												title={
													probeBatchArm.armed
														? t(
																`再次点击：会对 ${current.models.length} 个模型各发一次真实请求（消耗少量额度）`,
																`Click again: sends ${current.models.length} real requests (costs a little quota)`,
															)
														: t(
																"对每个模型各发一次真实请求（会消耗少量额度），测首字延迟与出字速度",
																"Sends one real request per model (costs a little quota) and measures time-to-first-token and tokens/s",
															)
												}
												onClick={() =>
													probeBatchArm.run(() => void runProbe(current.models.map((model) => model.id)))
												}
											>
												{probeBatch
													? t(
															`测速中… ${probeBatch.done}/${probeBatch.total}`,
															`Testing… ${probeBatch.done}/${probeBatch.total}`,
														)
													: probeBatchArm.armed
														? t(`再点确认 (${current.models.length})`, `Confirm (${current.models.length})`)
														: t("⏱ 批量测速", "⏱ Test speed")}
											</button>
											{probeBatch ? (
												<button
													type="button"
													className="btn btn-tiny btn-danger"
													title={t("停止测速，已测出的结果会保留", "Stop testing and keep the results already measured")}
													onClick={() => probeAbort.current?.abort()}
												>
													■ {t("停止", "Stop")}
												</button>
											) : null}
										</>
									) : null}
								</div>
							) : null}
						</>
					)}
				</div>

				<div className="prov-detail-body">
					{quotaSelected ? (
						<EngineQuotaSection
							engine={engine}
							hideTitle
							quota={quotaState.engine === engine ? quotaState.quota : null}
							loading={quotaState.engine === engine ? quotaState.loading : false}
							error={quotaState.engine === engine ? quotaState.error : null}
							onRefresh={() => void loadQuota(engine, true)}
						/>
					) : activeConfigProvider && providerSummary ? (
						activeConfigProvider.readOnly ? (
							<div className="side-panel">
								<div className="prov-add-row" style={{ cursor: "default", alignItems: "center" }}>
									<span className="prov-add-name" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
										{activeConfigProvider.name}
										{connectedSubProviderIds.has(activeConfigProvider.id.toLowerCase()) ? (
											<span className="prov-sub-badge">{t("订阅", "Sub")}</span>
										) : null}
									</span>
									<span
										className={`prov-item-state${activeConfigProvider.hasKey ? " prov-item-state-on" : ""}`}
										style={{ marginLeft: "auto" }}
									>
										{activeConfigProvider.hasKey ? t("已连接", "Connected") : t("未连接", "Not connected")}
									</span>
								</div>
								<div className="side-panel-hint">
									{activeConfigProvider.keyHint
										? `${t("当前凭据：", "Credential: ")}${activeConfigProvider.keyHint}`
										: t("该服务商由引擎原生 OAuth / 订阅账号管理，请通过终端登录或切换账号。", "Managed by the engine's native OAuth/subscription login.")}
								</div>
								{activeConfigProvider.models.length > 0 ? (
									<div className="side-field">
										<span className="side-field-label">
											{t(`模型（${activeConfigProvider.models.length}）`, `Models (${activeConfigProvider.models.length})`)}
										</span>
										<div className="prov-checklist">
											{activeConfigProvider.models.map((mod) => (
												<div className="prov-check-row prov-check-on" key={mod.id}>
													<span className="mono">{mod.id}</span>
													{mod.name && mod.name !== mod.id ? (
														<span className="side-panel-count">{mod.name}</span>
													) : null}
												</div>
											))}
										</div>
									</div>
								) : null}
							</div>
						) : (
							<EngineProviderForm
								formRef={provFormRef}
								engine={engine}
								engineLabel={engineLabel}
								needsReload={providerSummary.needsReloadOnChange}
								initial={activeConfigProvider}
								defaultModel={providerSummary.defaultModel}
								onSaved={(next, savedId) => {
									setProviderSummary(next);
									setSelected(`${CONFIG_PREFIX}${savedId}`);
									setExpandedConfigId(savedId);
								}}
								onDeleted={(next) => {
									setProviderSummary(next);
									setEditingConfigModel(null);
									setSelected(next.providers[0] ? `${CONFIG_PREFIX}${next.providers[0].id}` : ADD_PROVIDER_TAB_ID);
								}}
								onSelectModel={(prov, mod) => {
									setExpandedConfigId(prov.id);
									setEditingConfigModel({ providerId: prov.id, modelId: mod.id });
								}}
								onReload={handleReloadEngine}
							/>
						)
					) : (
						<>
							{providerSummary?.note ? (
								<div className="engine-prov-account-banner">
									<span>{t(providerSummary.note, providerSummary.noteEn ?? providerSummary.note)}</span>
									{loginOptions.length > 0 ? (
										<div className="engine-login-banner-btns">
											{loginOptions.slice(0, 4).map((opt, idx) => (
												<button
													key={opt.id}
													type="button"
													className={`btn btn-tiny${idx === 0 ? " btn-primary" : ""}`}
													title={opt.command}
													onClick={() => openLoginTerminal(opt.command)}
												>
													{t(opt.label, opt.labelEn ?? opt.label)}
												</button>
											))}
										</div>
									) : providerSummary.loginCommand ? (
										<button type="button" className="btn btn-tiny btn-primary" onClick={() => openLoginTerminal()}>
											{t(
												providerSummary.loginLabel ?? "终端登录",
												providerSummary.loginLabelEn ?? "Terminal login",
											)}
										</button>
									) : null}
								</div>
							) : (
								<p className="prov-engine-note">
									{t(
										"模型列表来自当前引擎，上下文窗口、最大输出与价格会自动匹配内置目录；点每行「编辑」可查 models.dev 或手动覆写。",
										"Models come from the active engine; context window, max output and pricing are auto-matched from the built-in catalog. Click Edit on any model to override locally.",
									)}
								</p>
							)}
							{current === null ? (
								<div className="side-panel-hint">
									{models.length === 0
										? t(
												"引擎还没报上来任何模型：先新建一个会话（claude / opencode 要开会话才拿得到模型表），或确认引擎已装好并登录。",
												"The engine has not reported any models yet: create a conversation first (claude / opencode only expose their model table once a session exists), or check that the engine is installed and signed in.",
											)
										: t("左边挑一个供应商看模型。", "Pick a provider on the left to see its models.")}
								</div>
							) : (
								<div className="engine-model-list">
							{current.models.map((model) => {
								const result = probeResults[model.id];
								const isCurrent = model.id === currentModelId;
								const isEditing = editingId === model.id;
								const hasLimits = Boolean(model.contextWindow || model.maxTokens);
								const limitsText = hasLimits
									? `${model.contextWindow ? formatSpecTokens(model.contextWindow) : "—"} / ${model.maxTokens ? formatSpecTokens(model.maxTokens) : "—"}`
									: null;
								const limitsTitle = hasLimits
									? t(
											`上下文窗口 ${model.contextWindow?.toLocaleString() ?? "未知"} · 最大输出 ${model.maxTokens?.toLocaleString() ?? "未知"}`,
											`Context window ${model.contextWindow?.toLocaleString() ?? "unknown"} · Max output ${model.maxTokens?.toLocaleString() ?? "unknown"}`,
										)
									: undefined;
								const hasPrice = Boolean(
									model.cost &&
										(model.cost.input > 0 ||
											model.cost.output > 0 ||
											model.cost.cacheRead > 0 ||
											model.cost.cacheWrite > 0),
								);
								const priceText =
									hasPrice && model.cost ? `${formatRate(model.cost.input)} / ${formatRate(model.cost.output)}` : null;
								const priceTitle =
									hasPrice && model.cost
										? t(
												`每百万 tokens：输入 ${formatRate(model.cost.input)} · 输出 ${formatRate(model.cost.output)} · 缓存读 ${formatRate(model.cost.cacheRead)} · 缓存写 ${formatRate(model.cost.cacheWrite)}`,
												`Per 1M tokens: input ${formatRate(model.cost.input)} · output ${formatRate(model.cost.output)} · cache read ${formatRate(model.cost.cacheRead)} · cache write ${formatRate(model.cost.cacheWrite)}`,
											)
										: undefined;
								return (
									<div className="engine-model-item" key={model.id}>
										<div className={`engine-model-row${isCurrent ? " engine-model-row-on" : ""}`}>
											<span className="engine-model-name" title={model.id}>
												{modelShortLabel(model)}
											</span>
											<span className="engine-model-id mono">{model.id}</span>
											{isCurrent ? <span className="prov-sub-badge">{t("当前", "current")}</span> : null}
											{model.specSource === "override" ? (
												<span className="engine-model-override-badge">{t("自定义", "custom")}</span>
											) : null}
											<span className="engine-model-specs mono">
												{limitsText ? (
													<span className="engine-model-spec-chip" title={limitsTitle}>
														{limitsText}
													</span>
												) : null}
												{priceText ? (
													<span className="engine-model-spec-chip" title={priceTitle}>
														{priceText}
													</span>
												) : null}
												{!limitsText && !priceText ? (
													<span className="engine-model-spec-empty">{t("规格未知", "No spec")}</span>
												) : null}
											</span>
											<span className="engine-model-probe">
												<button
													type="button"
													className="btn btn-tiny"
													onClick={() => openEditor(model)}
												>
													{isEditing ? t("收起", "Close") : t("编辑", "Edit")}
												</button>
												{canProbe ? (
													probingModel === model.id ? (
														<span className="side-panel-count">{t("测速中…", "Testing…")}</span>
													) : result ? (
														<span
															className={`prov-latency${result.ok ? " prov-latency-ok" : " prov-latency-fail"}`}
															title={result.detail}
														>
															{result.text}
														</span>
													) : (
														<button
															type="button"
															className="btn btn-tiny"
															disabled={probingModel !== null}
															title={t(
																"发一次真实请求测这个模型（会消耗少量额度）",
																"Sends one real request to measure this model (costs a little quota)",
															)}
															onClick={() => void runProbe([model.id])}
														>
															{t("测速", "Test")}
														</button>
													)
												) : null}
											</span>
										</div>
										{isEditing ? (
											<div className="engine-model-editor">
												<div className="engine-model-editor-grid">
													<label className="side-field">
														<span>{t("上下文窗口（tokens）", "Context window (tokens)")}</span>
														<input
															className="mono"
															inputMode="numeric"
															placeholder="1048576"
															value={form.contextWindow}
															onChange={(event) => setField("contextWindow", event.target.value)}
														/>
													</label>
													<label className="side-field">
														<span>{t("最大输出（tokens）", "Max output (tokens)")}</span>
														<input
															className="mono"
															inputMode="numeric"
															placeholder="65536"
															value={form.maxTokens}
															onChange={(event) => setField("maxTokens", event.target.value)}
														/>
													</label>
													<label className="side-field">
														<span>{t("输入价格（$/1M）", "Input ($/1M)")}</span>
														<input
															className="mono"
															inputMode="decimal"
															placeholder="0"
															value={form.input}
															onChange={(event) => setField("input", event.target.value)}
														/>
													</label>
													<label className="side-field">
														<span>{t("输出价格（$/1M）", "Output ($/1M)")}</span>
														<input
															className="mono"
															inputMode="decimal"
															placeholder="0"
															value={form.output}
															onChange={(event) => setField("output", event.target.value)}
														/>
													</label>
													<label className="side-field">
														<span>{t("缓存读（$/1M）", "Cache read ($/1M)")}</span>
														<input
															className="mono"
															inputMode="decimal"
															placeholder="0"
															value={form.cacheRead}
															onChange={(event) => setField("cacheRead", event.target.value)}
														/>
													</label>
													<label className="side-field">
														<span>{t("缓存写（$/1M）", "Cache write ($/1M)")}</span>
														<input
															className="mono"
															inputMode="decimal"
															placeholder="0"
															value={form.cacheWrite}
															onChange={(event) => setField("cacheWrite", event.target.value)}
														/>
													</label>
												</div>
												{specFeedback ? (
													<div className={specFeedback.ok ? "side-ok" : "side-panel-hint side-error"}>
														{specFeedback.text}
													</div>
												) : null}
												<div className="engine-model-editor-actions">
													<button
														type="button"
														className="btn btn-tiny"
														disabled={busySpec !== null}
														onClick={() => void runLookup(model.id)}
													>
														{busySpec === "lookup"
															? t("查询中…", "Fetching…")
															: t("自动获取 (models.dev)", "Auto-fill (models.dev)")}
													</button>
													{model.specSource === "override" ? (
														<button
															type="button"
															className="btn btn-tiny"
															disabled={busySpec !== null}
															onClick={() => void runReset(model.id)}
														>
															{busySpec === "reset" ? t("恢复中…", "Resetting…") : t("恢复默认", "Reset default")}
														</button>
													) : null}
													<span className="topbar-spacer" />
													<button
														type="button"
														className="btn btn-tiny"
														disabled={busySpec !== null}
														onClick={() => {
															setEditingId(null);
															setSpecFeedback(null);
														}}
													>
														{t("取消", "Cancel")}
													</button>
													<button
														type="button"
														className="btn btn-tiny btn-primary"
														disabled={busySpec !== null}
														onClick={() => void runSave(model.id)}
													>
														{busySpec === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}
													</button>
												</div>
											</div>
										) : null}
									</div>
								);
							})}
								</div>
							)}
						</>
					)}
				</div>
						</>
					)}
				</section>
			</div>
		</div>
	);
}

/** 毫秒 → 人看的短文本（`1234ms` 太长时用秒） */
function formatMs(ms: number): string {
	return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}
