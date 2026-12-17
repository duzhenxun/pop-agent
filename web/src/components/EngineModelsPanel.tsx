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
	const provFormRef = useRef<EngineProviderFormHandle>(null);

	useEffect(() => {
		let cancelled = false;
		setProviderSummary(null);
		setExpandedConfigId(null);
		setEditingConfigModel(null);
		if (!engine) return;
		void fetchEngineProviders(engine).then((res) => {
			if (!cancelled) {
				setProviderSummary(res);
				if (res?.providers[0]) setExpandedConfigId(res.providers[0].id);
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
	const quotaSelected = hasQuota && selected === QUOTA_TAB_ID;
	const addSelected = providerSummary?.editable === true && selected === ADD_PROVIDER_TAB_ID;
	const configuredId =
		providerSummary?.editable === true && selected?.startsWith(CONFIG_PREFIX)
			? selected.slice(CONFIG_PREFIX.length)
			: null;
	const selectedConfigProvider = configuredId
		? (providerSummary?.providers.find((item) => item.id === configuredId) ?? null)
		: null;
	const autoConfigProvider =
		selected === null && groups.length === 0 && providerSummary?.editable === true
			? (providerSummary.providers[0] ?? null)
			: null;
	const activeConfigProvider = selectedConfigProvider ?? autoConfigProvider;
	const autoAddView =
		selected === null &&
		groups.length === 0 &&
		providerSummary?.editable === true &&
		providerSummary.providers.length === 0;
	const showingAdd = addSelected || autoAddView;
	const current =
		quotaSelected || showingAdd || activeConfigProvider
			? null
			: (groups.find((group) => group.id === selected) ?? groups[0] ?? null);
	const matchedConfigProvider =
		providerSummary?.editable && current
			? (providerSummary.providers.find((item) => item.id === current.id) ?? null)
			: null;
	const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null);
	const handleDeleteMatchedProvider = async (prov: EngineProviderRecord) => {
		if (deletingProviderId) return;
		if (
			!window.confirm(
				t(
					`确定从 ${engineLabel} 原生配置中删除服务商「${prov.id}」吗？`,
					`Remove provider "${prov.id}" from ${engineLabel} config?`,
				),
			)
		) {
			return;
		}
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
	const openLoginTerminal = () => {
		if (!providerSummary?.loginCommand) return;
		requestAgentInstall({
			engine: { name: engine, label: engineLabel },
			mode: "login",
			command: providerSummary.loginCommand,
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
						{t("已配置服务商", "Providers")} {providerSummary.providers.length}
					</span>
				) : null}
				<span className="topbar-spacer" />
				{providerSummary?.loginCommand || providerSummary?.needsReloadOnChange ? (
					<div className="engine-prov-head-actions">
						{providerSummary?.loginCommand ? (
							<button
								type="button"
								className="btn btn-tiny"
								title={t(`打开终端执行：${providerSummary.loginCommand}`, `Run in terminal: ${providerSummary.loginCommand}`)}
								onClick={openLoginTerminal}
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
					<div className="prov-list-scroll">
					{hasQuota ? (
						<div className="prov-quota-nav">
							<button
								type="button"
								className={`prov-item${quotaSelected ? " prov-item-on" : ""}`}
								onClick={() => {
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

					{providerSummary?.editable && providerSummary.providers.length > 0 ? (
						<div className="engine-prov-nav-section">
							<div className="prov-list-head">{t("服务商", "Providers")}</div>
							{providerSummary.providers.map((prov) => {
								const isSelected = activeConfigProvider?.id === prov.id && !activeModelTarget;
								const isOpen = expandedConfigId === prov.id && prov.models.length > 0;
								return (
									<div className={`prov-block${isSelected ? " prov-block-on" : ""}`} key={prov.id}>
										<button
											type="button"
											className={`prov-item${isSelected ? " prov-item-on" : ""}`}
											aria-expanded={isOpen}
											title={prov.baseUrl || prov.id}
											onClick={() => {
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
											<span className={`prov-item-state${prov.active || prov.hasKey ? " prov-item-state-on" : ""}`}>
												{prov.active
													? t("默认", "default")
													: prov.hasKey
														? t("已配", "set")
														: `${prov.models.length}`}
											</span>
										</button>
										{isOpen ? (
											<div className="prov-models-inline">
												{prov.models.map((mod) => {
													const isModSel =
														activeModelTarget?.provider.id === prov.id && activeModelTarget.model.id === mod.id;
													const isDef =
														providerSummary.defaultModel === mod.id ||
														providerSummary.defaultModel === `${prov.id}/${mod.id}`;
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
						</div>
					) : null}

					<button
						type="button"
						className="prov-list-head prov-list-toggle"
						title={
							listOpen
								? t("收起引擎模型列表", "Collapse engine models")
								: t("展开引擎模型列表", "Expand engine models")
						}
						onClick={() => setListOpen((open) => !open)}
					>
						<span className="prov-list-toggle-label">
							<span className={`sidebar-title-caret${listOpen ? " sidebar-title-caret-open" : ""}`} aria-hidden="true" />
							{t("引擎模型", "Engine models")}
						</span>
					</button>
					<div className={`prov-list-body${listOpen ? "" : " prov-list-body-closed"}`}>
						<div className="prov-list-items">
							{groups.length === 0 ? (
								<div className="side-panel-hint">
									{t(
										"引擎还没报上来模型：先配置服务商或新建一个会话",
										"No live models reported yet — configure a provider or start a session",
									)}
								</div>
							) : null}
							{groups.map((group) => {
								const active = current?.id === group.id;
								const open = expanded === group.id && group.models.length > 0;
								return (
									<div className={`prov-block${active ? " prov-block-on" : ""}`} key={group.id}>
										<button
											type="button"
											className={`prov-item${active ? " prov-item-on" : ""}`}
											aria-expanded={open}
											title={group.id}
											onClick={() => {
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
											<span className="prov-item-state">{`${group.models.length} ${t("个模型", "models")}`}</span>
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
					</div>

					{providerSummary?.editable ? (
						<button
							type="button"
							className="btn btn-tiny prov-add"
							onClick={() => {
								setEditingConfigModel(null);
								setSelected(ADD_PROVIDER_TAB_ID);
							}}
						>
							+ {t("添加服务商", "Add provider")}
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

				<section className="prov-detail">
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
					) : (
						<>
							<div className="prov-tabs">
								<strong className="prov-detail-title">
									{quotaSelected
										? t("账户剩余额度", "Account quota")
										: showingAdd
											? t("添加服务商", "Add provider")
											: activeConfigProvider
												? t("配置", "Configuration")
												: (current?.label ?? engineLabel)}
								</strong>
								<span className="topbar-spacer" />
								{activeConfigProvider ? (
									<div className="engine-prov-head-actions">
										<button
											type="button"
											className="btn btn-tiny btn-primary"
											onClick={() => void provFormRef.current?.save()}
										>
											{t("保存", "Save")}
										</button>
										<button
											type="button"
											className="btn btn-tiny btn-danger"
											onClick={() => void provFormRef.current?.remove()}
										>
											{t("删除", "Delete")}
										</button>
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
												className="btn btn-tiny btn-danger"
												disabled={deletingProviderId !== null}
												onClick={() => void handleDeleteMatchedProvider(matchedConfigProvider)}
											>
												{deletingProviderId === matchedConfigProvider.id
													? t("删除中…", "Deleting…")
													: t("删除服务商", "Delete")}
											</button>
										</>
									) : null}
									{canProbe && current && current.models.length > 0 ? (
										<>
											<button
												type="button"
												className="btn btn-tiny"
												disabled={probingModel !== null}
												title={t(
													"对每个模型各发一次真实请求（会消耗少量额度），测首字延迟与出字速度",
													"Sends one real request per model (costs a little quota) and measures time-to-first-token and tokens/s",
												)}
												onClick={() => {
													if (
														!window.confirm(
															t(
																`会对 ${current.models.length} 个模型各发一次真实请求（消耗少量额度），继续？`,
																`This sends one real request per model (${current.models.length} total) and spends a little quota. Continue?`,
															),
														)
													)
														return;
													void runProbe(current.models.map((model) => model.id));
												}}
											>
												{probeBatch
													? t(
															`测速中… ${probeBatch.done}/${probeBatch.total}`,
															`Testing… ${probeBatch.done}/${probeBatch.total}`,
														)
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
					) : showingAdd && providerSummary ? (
						<>
							{providerSummary.note ? (
								<p className="prov-engine-note">{t(providerSummary.note, providerSummary.noteEn ?? providerSummary.note)}</p>
							) : null}
							<EngineProviderAddView
								engine={engine}
								engineLabel={engineLabel}
								summary={providerSummary}
								onUpdated={(next, selectProviderId) => {
									setProviderSummary(next);
									if (selectProviderId) setSelected(`${CONFIG_PREFIX}${selectProviderId}`);
								}}
								onReload={handleReloadEngine}
							/>
						</>
					) : activeConfigProvider && providerSummary ? (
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
					) : (
						<>
							{providerSummary?.note ? (
								<div className="engine-prov-account-banner">
									<span>{t(providerSummary.note, providerSummary.noteEn ?? providerSummary.note)}</span>
									{providerSummary.loginCommand ? (
										<button type="button" className="btn btn-tiny btn-primary" onClick={openLoginTerminal}>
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
