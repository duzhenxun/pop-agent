import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import {
	deleteEngineProvider,
	fetchEngineRemoteModels,
	fetchPiImportSources,
	importEngineProviderFromPi,
	setEngineDefaultModel,
	testEngineProviderModel,
	upsertEngineProvider,
	type EngineBuiltinCatalogEntry,
	type EngineProviderApi,
	type EngineProviderConfigSummary,
	type EngineProviderModel,
	type EngineProviderRecord,
	type PiImportSource,
} from "../engine-providers-api.ts";
import type { ModelOption } from "../types.ts";
import { useT } from "../use-language.ts";
import { useArmed } from "../use-armed.ts";
import { lookupModelSpec, saveModelSpec } from "../ws.ts";

export type EngineProviderFormHandle = {
	save: () => Promise<void>;
	remove: () => Promise<void>;
};

const ALL_API_OPTIONS: Array<{ value: EngineProviderApi; label: string }> = [
	{ value: "openai-completions", label: "openai-completions" },
	{ value: "openai-responses", label: "openai-responses" },
	{ value: "anthropic-messages", label: "anthropic-messages" },
];

function apiOptionsForEngine(engine: string): Array<{ value: EngineProviderApi; label: string }> {
	if (engine === "claude") return [{ value: "anthropic-messages", label: "anthropic-messages" }];
	if (engine === "codex") return [{ value: "openai-responses", label: "openai-responses" }];
	if (engine === "goose" || engine === "cline") {
		return [
			{ value: "openai-completions", label: "openai-completions" },
			{ value: "anthropic-messages", label: "anthropic-messages" },
		];
	}
	return ALL_API_OPTIONS;
}

function isLocalEndpointUrl(raw: string): boolean {
	try {
		const host = new URL(raw.trim()).hostname.toLowerCase();
		return (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "::1" ||
			host.startsWith("192.168.") ||
			host.startsWith("10.") ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(host)
		);
	} catch {
		return false;
	}
}

export type EngineAddTab = "subscription" | "builtin" | "pi" | "manual";

/**
 * 添加服务商面板（1:1 复刻 Pi 的 `AddProviderPane` 布局与类名）：
 * 按当前 Agent 原生实际支持的来源动态展示 Tab：订阅服务 / 官方内置 / 从 Pi 导入 / 自己输入。
 */
export function EngineProviderAddView({
	engine,
	engineLabel,
	summary,
	onUpdated,
	onReload,
	onOpenLogin,
	onPickBuiltin,
	onPickCustom,
}: {
	engine: string;
	engineLabel: string;
	summary: EngineProviderConfigSummary;
	onUpdated: (next: EngineProviderConfigSummary, selectProviderId?: string) => void;
	onReload: () => Promise<void>;
	onOpenLogin: (command: string) => void;
	onPickBuiltin: (entry: EngineBuiltinCatalogEntry) => void;
	onPickCustom: () => void;
}) {
	const t = useT();
	const subscriptions = summary.subscriptions ?? [];
	const builtinCatalog = summary.editable ? (summary.builtinCatalog ?? []) : [];
	const initialTab: EngineAddTab =
		subscriptions.length > 0
			? "subscription"
			: builtinCatalog.length > 0
				? "builtin"
				: summary.editable
					? "manual"
					: "subscription";
	const [tab, setTab] = useState<EngineAddTab>(initialTab);
	const [piSources, setPiSources] = useState<PiImportSource[]>([]);
	const [loadingPi, setLoadingPi] = useState(summary.editable);
	const [importingId, setImportingId] = useState<string | null>(null);
	const [setImportedDefault, setSetImportedDefault] = useState(true);
	const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		setTab(initialTab);
		setFeedback(null);
	}, [engine, initialTab]);

	useEffect(() => {
		if (!summary.editable) {
			setPiSources([]);
			setLoadingPi(false);
			return;
		}
		let cancelled = false;
		setLoadingPi(true);
		void fetchPiImportSources(engine).then((list) => {
			if (cancelled) return;
			setPiSources(list);
			setLoadingPi(false);
		});
		return () => {
			cancelled = true;
		};
	}, [engine, summary.editable]);

	const importableCount = piSources.filter((src) => src.importable).length;

	const tabs: Array<{ id: EngineAddTab; label: string; count: number }> = [
		...(subscriptions.length > 0
			? [{ id: "subscription" as const, label: t("订阅服务", "Subscriptions"), count: subscriptions.length }]
			: []),
		...(builtinCatalog.length > 0
			? [{ id: "builtin" as const, label: t("官方内置", "Built-in"), count: builtinCatalog.length }]
			: []),
		...(summary.editable
			? [
					{ id: "pi" as const, label: t("从 Pi 导入", "From Pi"), count: importableCount },
					{ id: "manual" as const, label: t("自己输入", "Custom"), count: 0 },
				]
			: []),
	];
	const activeTab: EngineAddTab = tabs.some((item) => item.id === tab) ? tab : (tabs[0]?.id ?? "manual");

	const handleImport = async (source: PiImportSource) => {
		if (importingId || !source.importable) return;
		setImportingId(source.id);
		setFeedback(null);
		const res = await importEngineProviderFromPi({
			engine,
			providerId: source.id,
			setAsDefault: setImportedDefault,
		});
		setImportingId(null);
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		setFeedback({
			ok: !res.warning,
			text:
				res.warning ??
				t(
					`已同步「${source.id}」到 ${engineLabel} 原生配置${summary.needsReloadOnChange ? "，正在重载引擎…" : "。"}`,
					`Synced "${source.id}" to ${engineLabel}${summary.needsReloadOnChange ? ", reloading engine…" : "."}`,
				),
		});
		onUpdated(res.summary, source.id);
		if (summary.needsReloadOnChange) await onReload();
	};

	const subtitleParts = [
		subscriptions.length > 0 ? t("订阅登录", "subscription") : null,
		builtinCatalog.length > 0 ? t(`${engineLabel} 目录里的`, `${engineLabel}'s catalog`) : null,
		summary.editable ? t("从 Pi 导入", "import from Pi") : null,
		summary.editable ? t("自己填", "your own") : null,
	].filter(Boolean);

	return (
		<div className="prov-add-pane">
			<div className="side-panel-head">
				<strong>{t("添加服务商", "Add a provider")}</strong>
				<span className="side-panel-count">
					{t("按来源选一种：", "Pick a source: ")}
					{subtitleParts.join(" / ")}
				</span>
			</div>

			<div className="prov-tabs" role="tablist">
				{tabs.map((item) => (
					<button
						type="button"
						role="tab"
						aria-selected={activeTab === item.id}
						key={item.id}
						className={`prov-tab${activeTab === item.id ? " prov-tab-on" : ""}`}
						onClick={() => setTab(item.id)}
					>
						{item.label}
						{item.count > 0 ? ` ${item.count}` : ""}
					</button>
				))}
			</div>

			{feedback ? (
				<div className={`engine-prov-feedback${feedback.ok ? " is-ok" : " is-err"}`}>{feedback.text}</div>
			) : null}

			{activeTab === "subscription" ? (
				<div className="prov-add-list">
					{summary.note ? (
						<div className="side-panel-hint">{t(summary.note, summary.noteEn ?? summary.note)}</div>
					) : null}
					{subscriptions.length === 0 ? (
						<div className="side-panel-hint">
							{t("该引擎暂未声明可订阅的渠道。", "This engine exposes no subscription channels.")}
						</div>
					) : null}
					{subscriptions.map((entry) => (
						<button
							type="button"
							key={entry.id}
							className="prov-add-row"
							title={entry.command}
							onClick={() => onOpenLogin(entry.command)}
						>
							<span className="prov-add-name">{t(entry.name, entry.nameEn ?? entry.name)}</span>
							<span className={`prov-sub-state${entry.connected ? " prov-sub-state-on" : ""}`}>
								{entry.connected
									? t("已登录 · 点开重新登录", "Signed in · click to re-authenticate")
									: entry.subscription
										? t(`订阅额度 · 点开登录（${entry.command}）`, `Subscription · run \`${entry.command}\``)
										: t(`终端向导 · 点开运行（${entry.command}）`, `Terminal setup · run \`${entry.command}\``)}
							</span>
						</button>
					))}
				</div>
			) : null}

			{activeTab === "builtin" ? (
				<div className="prov-add-list">
					<div className="side-panel-hint">
						{t(
							`${engineLabel} 自己的目录里还没配的服务商。点一下就能预填协议与地址（内置目录只需填一把 Key）。`,
							`Built-in providers for ${engineLabel} not configured yet — click one to prefill and add your API key.`,
						)}
					</div>
					{builtinCatalog.length === 0 ? (
						<div className="side-panel-hint">{t("目录里的都已经配好了。", "Everything in the catalog is configured.")}</div>
					) : null}
					{builtinCatalog.map((entry) => (
						<button
							type="button"
							key={entry.id}
							className="prov-add-row"
							title={entry.loginCommand ?? (entry.baseUrl || entry.id)}
							onClick={() => {
								if (entry.loginCommand) onOpenLogin(entry.loginCommand);
								else onPickBuiltin(entry);
							}}
						>
							<span className="prov-add-name">{entry.name}</span>
							<span className="prov-item-sub">
								{entry.needsExtraConfig
									? t("需额外配置", "Needs setup")
									: entry.keyless
										? t("本地免密钥", "Local keyless")
										: entry.badge
											? t(entry.badge, entry.badgeEn ?? entry.badge)
											: entry.defaultModels?.length
												? t(`${entry.defaultModels.length} 个模型`, `${entry.defaultModels.length} models`)
												: entry.api}
							</span>
						</button>
					))}
				</div>
			) : null}

			{activeTab === "pi" ? (
				<div className="prov-add-list">
					<div className="engine-prov-pi-bar">
						<span className="engine-prov-hint">
							{t(
								"服务端直接将 Pi 的 Base URL、API Key 与模型同步写入该引擎原生配置（密钥不经过浏览器）。",
								"Copies Base URL, API key, and models directly on the server into this engine's native config.",
							)}
						</span>
						<label className="engine-prov-check">
							<input
								type="checkbox"
								checked={setImportedDefault}
								onChange={(event) => setSetImportedDefault(event.target.checked)}
							/>
							<span>{t("导入后设为默认", "Set as default")}</span>
						</label>
					</div>
					{loadingPi ? (
						<div className="side-panel-hint">{t("正在读取 Pi 服务商列表…", "Loading Pi providers…")}</div>
					) : piSources.length === 0 ? (
						<div className="side-panel-hint">
							{t(
								"Pi 里还没有可导入的自定义 API 服务商，请切换到「官方内置」或「自己输入」。",
								"No custom API providers found in Pi yet — switch to Built-in or Custom.",
							)}
						</div>
					) : (
						piSources.map((src) => (
							<div className={`engine-prov-pi-card${src.importable ? "" : " is-disabled"}`} key={src.id}>
								<div className="engine-prov-pi-card-main">
									<div className="engine-prov-pi-card-top">
										<strong>{src.name}</strong>
										<span className={`engine-prov-chip${!src.importable && src.rawApi ? " is-warn" : ""}`}>
											{src.rawApi ?? src.api}
										</span>
										{src.importable && src.modeBadge ? (
											<span className="engine-prov-chip is-ok">
												{t(src.modeBadge, src.modeBadgeEn ?? src.modeBadge)}
											</span>
										) : null}
										{src.isOAuth ? (
											<span className="engine-prov-chip is-warn">{t("OAuth 订阅（无静态 Key）", "OAuth (no static key)")}</span>
										) : src.hasKey ? (
											<span className="engine-prov-chip is-ok">
												{t("已配 Key", "Key set")}
												{src.keyHint ? ` ${src.keyHint}` : ""}
											</span>
										) : (
											<span className="engine-prov-chip">{t("无 Key", "No key")}</span>
										)}
										<span className="engine-prov-chip">
											{src.models.length} {t("个模型", "models")}
										</span>
									</div>
									<div className="engine-prov-pi-url mono">{src.baseUrl}</div>
									{!src.importable && src.blockedReason ? (
										<div className="engine-prov-pi-reason">
											{t(src.blockedReason, src.blockedReasonEn ?? src.blockedReason)}
										</div>
									) : null}
								</div>
								<button
									type="button"
									className={`btn btn-tiny${src.importable ? " btn-primary" : ""}`}
									disabled={!src.importable || importingId !== null}
									title={
										!src.importable && src.blockedReason
											? t(src.blockedReason, src.blockedReasonEn ?? src.blockedReason)
											: undefined
									}
									onClick={() => void handleImport(src)}
								>
									{!src.importable
										? t("不支持导入", "Unavailable")
										: importingId === src.id
											? t("导入中…", "Importing…")
											: t("一键导入", "Import")}
								</button>
							</div>
						))
					)}
				</div>
			) : null}

			{activeTab === "manual" ? (
				<div className="prov-add-list">
					<div className="side-panel-hint">
						{t(
							"自己填 base url / api 形态 / 模型清单。适合自建网关、局域网里的模型服务。",
							"Fill in base url, API shape, and model list yourself — ideal for custom gateways or local servers.",
						)}
					</div>
					<div>
						<button type="button" className="btn btn-tiny" onClick={onPickCustom}>
							＋ {t("新建自定义服务商", "New custom provider")}
						</button>
					</div>
				</div>
			) : null}
		</div>
	);
}

/**
 * 服务商配置表单（1:1 参考 Pi 的 `ProviderForm` 布局）：
 *   - 单列全宽 `.side-panel` + `.side-field`
 *   - 模型勾选清单（全选 / 全不选 / ⏱ 批量测速 / ⬇️ 从 API 获取 / 手动回车添加）
 *   - 支持通过 `formRef` 把「保存 / 删除」放在顶部 `.prov-tabs` 栏
 */
export function EngineProviderForm({
	formRef,
	engine,
	engineLabel,
	needsReload,
	initial,
	preset,
	defaultModel,
	onSaved,
	onDeleted,
	onSelectModel,
	onReload,
}: {
	formRef?: Ref<EngineProviderFormHandle>;
	engine: string;
	engineLabel: string;
	needsReload: boolean;
	initial: EngineProviderRecord | null;
	preset?: EngineBuiltinCatalogEntry | null;
	defaultModel?: string | null;
	onSaved: (next: EngineProviderConfigSummary, savedId: string) => void;
	onDeleted?: (next: EngineProviderConfigSummary) => void;
	onSelectModel?: (provider: EngineProviderRecord, model: EngineProviderModel) => void;
	onReload: () => Promise<void>;
}) {
	const t = useT();
	const apiOptions = apiOptionsForEngine(engine);
	const defaultApiForEngine: EngineProviderApi = apiOptions[0]?.value ?? "openai-completions";
	const seedApi = initial?.api ?? preset?.api;
	const initialApi: EngineProviderApi =
		seedApi && apiOptions.some((o) => o.value === seedApi) ? seedApi : defaultApiForEngine;
	const isBuiltinCatalog = initial?.useBuiltinCatalog === true || preset?.useBuiltinCatalog === true;

	const [id, setId] = useState(initial?.id ?? preset?.id ?? "");
	const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? preset?.baseUrl ?? "");
	const [api, setApi] = useState<EngineProviderApi>(initialApi);
	const [apiKey, setApiKey] = useState("");
	const [apiKeyEnv, setApiKeyEnv] = useState(initial?.apiKeyEnv ?? preset?.apiKeyEnv ?? "");
	const [modelRows, setModelRows] = useState<Array<{ id: string; name?: string; on: boolean }>>(() =>
		(initial?.models ?? preset?.defaultModels ?? []).map((m) => ({ id: m.id, name: m.name, on: true })),
	);
	const [manualId, setManualId] = useState("");
	const [setAsDefault, setSetAsDefault] = useState(!initial || initial.active === true);
	const [fetching, setFetching] = useState(false);
	const [fetchError, setFetchError] = useState<string | null>(null);
	const [fetchedCount, setFetchedCount] = useState(0);
	const [latency, setLatency] = useState<Record<string, { ok: boolean; text: string }>>({});
	const [batchBusy, setBatchBusy] = useState(false);
	const [batchDone, setBatchDone] = useState(0);
	const [batchTotal, setBatchTotal] = useState(0);
	const batchAbort = useRef<AbortController | null>(null);
	const [settingDefaultId, setSettingDefaultId] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
	const formIdentity = `${engine}:${initial?.id ?? (preset ? `preset:${preset.id}` : "__new__")}`;
	const prevIdentityRef = useRef(formIdentity);

	useEffect(() => () => batchAbort.current?.abort(), []);

	// 仅在真正切换引擎、服务商或内置预设时重置表单，避免后台刷新 summary 引用冲掉用户未保存的输入
	useEffect(() => {
		if (prevIdentityRef.current === formIdentity) return;
		prevIdentityRef.current = formIdentity;
		setId(initial?.id ?? preset?.id ?? "");
		setBaseUrl(initial?.baseUrl ?? preset?.baseUrl ?? "");
		setApi(initialApi);
		setApiKey("");
		setApiKeyEnv(initial?.apiKeyEnv ?? preset?.apiKeyEnv ?? "");
		setModelRows((initial?.models ?? preset?.defaultModels ?? []).map((m) => ({ id: m.id, name: m.name, on: true })));
		setManualId("");
		setSetAsDefault(!initial || initial.active === true);
		setFetchError(null);
		setFetchedCount(0);
		setLatency({});
		setFeedback(null);
	}, [formIdentity, initial, preset, initialApi]);

	const activeRows = modelRows.filter((row) => row.on);
	const isLocalBase = isLocalEndpointUrl(baseUrl);
	const showEnvField =
		engine === "dsh" ||
		engine === "goose" ||
		engine === "codex" ||
		engine === "kimi" ||
		engine === "qwen" ||
		engine === "freehand";

	const toggleRow = (targetId: string, on: boolean) => {
		setModelRows((rows) => rows.map((row) => (row.id === targetId ? { ...row, on } : row)));
	};
	const removeRow = (targetId: string) => {
		setModelRows((rows) => rows.filter((row) => row.id !== targetId));
	};
	const setAll = (on: boolean) => {
		setModelRows((rows) => rows.map((row) => ({ ...row, on })));
	};
	const addManual = () => {
		const trimmed = manualId.trim();
		if (!trimmed) return;
		const [rawId, rawName] = trimmed.split("|");
		const mid = (rawId ?? "").trim();
		if (!mid) return;
		const mname = (rawName ?? "").trim() || undefined;
		setModelRows((rows) => {
			if (rows.some((r) => r.id === mid)) {
				return rows.map((r) => (r.id === mid ? { ...r, on: true } : r));
			}
			return [...rows, { id: mid, name: mname, on: true }];
		});
		setManualId("");
	};

	const fetchModelIds = async () => {
		if (fetching || !baseUrl.trim()) return;
		setFetching(true);
		setFetchError(null);
		setFetchedCount(0);
		const res = await fetchEngineRemoteModels({
			engine,
			providerId: initial?.id ?? (id.trim() || undefined),
			baseUrl: baseUrl.trim(),
			api,
			apiKey: apiKey.trim() || undefined,
		});
		setFetching(false);
		if (!res.ok) {
			setFetchError(res.message);
			return;
		}
		if (res.models.length === 0) {
			setFetchError(t("这个地址没有返回可用的模型", "This endpoint returned no usable models"));
			return;
		}
		setModelRows((current) => {
			const known = new Set(current.map((r) => r.id));
			const added = res.models
				.filter((m) => !known.has(m.id))
				.map((m) => ({ id: m.id, name: m.name, on: false }));
			return [...current, ...added];
		});
		setFetchedCount(res.models.length);
		setFeedback({
			ok: true,
			text: t(
				`已从 API 获取 ${res.models.length} 个模型：勾选要用的，再点右上角「保存」`,
				`Fetched ${res.models.length} models — tick the ones you need, then click Save`,
			),
		});
	};

	const runBatchTest = async () => {
		const ids = activeRows.map((r) => r.id);
		if (ids.length === 0 || !baseUrl.trim() || batchAbort.current) return;
		const controller = new AbortController();
		batchAbort.current = controller;
		setBatchBusy(true);
		setBatchDone(0);
		setBatchTotal(ids.length);
		setLatency({});
		let done = 0;
		for (const mid of ids) {
			if (controller.signal.aborted) break;
			const res = await testEngineProviderModel(
				{
					engine,
					providerId: initial?.id ?? (id.trim() || undefined),
					baseUrl: baseUrl.trim(),
					api,
					apiKey: apiKey.trim() || undefined,
					modelId: mid,
				},
				controller.signal,
			);
			if (controller.signal.aborted) break;
			setLatency((cur) => ({
				...cur,
				[mid]: res.ok
					? {
							ok: true,
							text: [res.latencyMs !== undefined ? `${res.latencyMs}ms` : null, res.message ?? null]
								.filter(Boolean)
								.join(" · ") || "OK",
						}
					: { ok: false, text: res.message ?? t("失败", "Failed") },
			}));
			done += 1;
			setBatchDone(done);
		}
		batchAbort.current = null;
		setBatchBusy(false);
	};

	const submit = async () => {
		const trimmedId = id.trim();
		const trimmedUrl = baseUrl.trim();
		const models: EngineProviderModel[] = activeRows.map((r) =>
			r.name && r.name !== r.id ? { id: r.id, name: r.name } : { id: r.id },
		);
		if (!trimmedId) {
			setFeedback({ ok: false, text: t("请填写 provider 标识（如 deepseek / openrouter）", "Enter a provider ID") });
			return;
		}
		const builtinMode = isBuiltinCatalog;
		if (!builtinMode && !trimmedUrl) {
			setFeedback({ ok: false, text: t("请填写 base url", "Enter a base URL") });
			return;
		}
		if (!builtinMode && models.length === 0) {
			setFeedback({ ok: false, text: t("请至少勾选或添加一个模型 ID", "Tick or add at least one model ID") });
			return;
		}
		setFeedback(null);
		const res = await upsertEngineProvider(engine, {
			id: trimmedId,
			previousId: initial?.id,
			name: initial?.name ?? preset?.name ?? trimmedId,
			api,
			baseUrl: trimmedUrl,
			apiKey: apiKey.trim() || undefined,
			apiKeyEnv: apiKeyEnv.trim() || undefined,
			models,
			setAsDefault,
			defaultModelId: models[0]?.id,
			...(builtinMode ? { useBuiltinCatalog: true } : {}),
		});
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		setApiKey("");
		setFeedback({
			ok: true,
			text: t(
				`已保存到 ${engineLabel} 原生配置${needsReload ? "，正在重载引擎…" : "。"}`,
				`Saved to ${engineLabel} native config${needsReload ? ", reloading engine…" : "."}`,
			),
		});
		onSaved(res.summary, trimmedId);
		if (needsReload) await onReload();
	};

	const handleDelete = async () => {
		if (!initial) return;
		setFeedback(null);
		const res = await deleteEngineProvider(engine, initial.id);
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		onDeleted?.(res.summary);
		if (needsReload) await onReload();
	};

	const handleSetDefault = async (modelId: string) => {
		if (!initial || settingDefaultId) return;
		setSettingDefaultId(modelId);
		setFeedback(null);
		const res = await setEngineDefaultModel(engine, initial.id, modelId);
		setSettingDefaultId(null);
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		setFeedback({
			ok: true,
			text: t(`已将「${modelId}」设为默认模型`, `Set "${modelId}" as default`),
		});
		onSaved(res.summary, initial.id);
		if (needsReload) await onReload();
	};

	useImperativeHandle(formRef, () => ({ save: submit, remove: handleDelete }));

	const keyOnlyBuiltin = Boolean(preset?.useBuiltinCatalog && !initial && !preset.needsExtraConfig);

	return (
		<div className="side-panel">
			{keyOnlyBuiltin ? (
				<>
					<div className="side-panel-hint">
						{t(
							`「${preset?.name ?? id}」是 ${engineLabel} 原生内置目录服务商，协议与模型表由引擎自带。直接填入 API Key 保存即可，无需填写 base url 或模型列表。`,
							`“${preset?.name ?? id}” is a built-in ${engineLabel} catalog provider. Paste an API key and save — no base URL or model list needed.`,
						)}
					</div>
					<label className="side-field">
						<span>{t("API Key（填一把就能用）", "API Key (just add a key)")}</span>
						<input
							type="password"
							autoComplete="off"
							value={apiKey}
							onChange={(event) => setApiKey(event.target.value)}
							placeholder="sk-…"
						/>
					</label>
					{showEnvField ? (
						<label className="side-field">
							<span>{t("环境变量名（可选，留空自动管理）", "Env var name (optional)")}</span>
							<input
								className="mono"
								value={apiKeyEnv}
								onChange={(event) => setApiKeyEnv(event.target.value)}
								placeholder="API_KEY"
							/>
						</label>
					) : null}
					{feedback ? (
						<div className={feedback.ok ? "side-ok" : "side-panel-hint side-error"}>{feedback.text}</div>
					) : null}
				</>
			) : (
				<>
					<label className="side-field">
				<span>{t("provider（小写，作为服务商标识）", "provider (lowercase identifier)")}</span>
				<input
					value={id}
					onChange={(event) => setId(event.target.value)}
					placeholder="deepseek / openrouter / my-endpoint"
				/>
			</label>
			<label className="side-field">
				<span>base url</span>
				<input
					value={baseUrl}
					onChange={(event) => setBaseUrl(event.target.value)}
					placeholder="https://api.deepseek.com/v1"
				/>
			</label>
			<label className="side-field">
				<span>{t("api 形态", "API shape")}</span>
				<select
					value={api}
					disabled={apiOptions.length <= 1}
					onChange={(event) => setApi(event.target.value as EngineProviderApi)}
				>
					{apiOptions.map((opt) => (
						<option key={opt.value} value={opt.value}>
							{opt.label}
						</option>
					))}
				</select>
			</label>
			<label className="side-field">
				<span>
					API Key
					{initial?.hasKey
						? t(
								`（已有 ${initial.keyHint ?? "••••"}，留空即不修改）`,
								` (saved ${initial.keyHint ?? "••••"} — leave blank to keep)`,
							)
						: isLocalBase
							? t("（本地服务可留空）", " (optional for local server)")
							: t("（新增服务商必填）", " (required for new provider)")}
				</span>
				<input
					type="password"
					autoComplete="off"
					value={apiKey}
					onChange={(event) => setApiKey(event.target.value)}
					placeholder="sk-…"
				/>
			</label>
			{showEnvField ? (
				<label className="side-field">
					<span>{t("环境变量名（可选，留空自动管理）", "Env var name (optional)")}</span>
					<input
						className="mono"
						value={apiKeyEnv}
						onChange={(event) => setApiKeyEnv(event.target.value)}
						placeholder="DEEPSEEK_API_KEY"
					/>
				</label>
			) : null}

			<div className="side-field">
				<span className="prov-field-head">
					{t("模型（勾选的才保存）", "Models (only ticked ones are saved)")}
					<span className="side-panel-count">
						{activeRows.length}/{modelRows.length}
					</span>
					<span className="prov-check-actions">
						<button
							type="button"
							className="msg-action"
							onClick={() => setAll(true)}
							disabled={modelRows.every((r) => r.on)}
						>
							{t("全选", "Select all")}
						</button>
						<button
							type="button"
							className="msg-action"
							onClick={() => setAll(false)}
							disabled={modelRows.every((r) => !r.on)}
						>
							{t("全不选", "Select none")}
						</button>
					</span>
					<button
						type="button"
						className="btn btn-tiny"
						style={{ marginLeft: "auto" }}
						disabled={batchBusy || activeRows.length === 0 || baseUrl.trim() === ""}
						onClick={() => void runBatchTest()}
					>
						{batchBusy ? t("测速中…", "Testing…") : t("⏱ 批量测速", "⏱ Test speed")}
					</button>
					{batchBusy ? (
						<button
							type="button"
							className="btn btn-tiny btn-danger"
							onClick={() => batchAbort.current?.abort()}
						>
							■ {t("停止", "Stop")} {batchDone}/{batchTotal}
						</button>
					) : null}
					<button
						type="button"
						className="btn btn-tiny"
						disabled={fetching || baseUrl.trim() === ""}
						onClick={() => void fetchModelIds()}
						title={t("调用 GET /models 拉取远端模型列表", "Call GET /models to fetch remote models")}
					>
						{fetching ? t("获取中…", "Fetching…") : t("⬇️ 从 API 获取", "⬇️ Fetch from API")}
					</button>
				</span>

				{modelRows.length === 0 ? (
					<div className="side-panel-hint">
						{t("还没有模型：点「从 API 获取」，或在下面手填一个 id", "No models yet — fetch from API or add an id below")}
					</div>
				) : (
					<div className="prov-checklist">
						{modelRows.map((row) => {
							const isDef = initial ? defaultModel === row.id || defaultModel === `${initial.id}/${row.id}` : false;
							const lat = latency[row.id];
							return (
								<div className={`prov-check-row${row.on ? " prov-check-on" : ""}`} key={row.id}>
									<label className="prov-check-label">
										<input
											type="checkbox"
											checked={row.on}
											onChange={(event) => toggleRow(row.id, event.target.checked)}
										/>
										<span className="mono">{row.id}</span>
										{isDef ? <span className="prov-sub-badge">{t("默认", "default")}</span> : null}
									</label>
									{lat ? (
										<span
											className={`prov-latency prov-check-latency${lat.ok ? " prov-latency-ok" : " prov-latency-fail"}`}
											title={lat.text}
										>
											{lat.text}
										</span>
									) : null}
									{initial && onSelectModel ? (
										<button
											type="button"
											className="msg-action"
											onClick={() => onSelectModel(initial, { id: row.id, name: row.name })}
										>
											{t("详情", "Edit")}
										</button>
									) : null}
									{initial && !isDef ? (
										<button
											type="button"
											className="msg-action"
											disabled={settingDefaultId !== null}
											onClick={() => void handleSetDefault(row.id)}
										>
											{t("默认", "Default")}
										</button>
									) : null}
									<button type="button" className="msg-action" onClick={() => removeRow(row.id)}>
										{t("移除", "Remove")}
									</button>
								</div>
							);
						})}
					</div>
				)}

				<div className="prov-add-row">
					<input
						value={manualId}
						onChange={(event) => setManualId(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								addManual();
							}
						}}
						placeholder={t("手动加一个模型 id，回车添加", "Add a model id by hand, press Enter")}
					/>
					<button type="button" className="btn btn-tiny" onClick={addManual} disabled={manualId.trim() === ""}>
						{t("添加", "Add")}
					</button>
				</div>
			</div>

			<label className="side-check">
				<input
					type="checkbox"
					checked={setAsDefault}
					onChange={(event) => setSetAsDefault(event.target.checked)}
				/>
				<span>{t("保存后设为该引擎默认模型", "Set as default model on save")}</span>
			</label>

			{fetchError ? (
				<div className="side-panel-hint side-error">
					{t("获取失败：", "Fetch failed: ")}
					{fetchError}
				</div>
			) : null}
			{fetchedCount > 0 ? (
				<div className="side-panel-hint">
					{t(`已从接口取回 ${fetchedCount} 个模型：勾上要用的，再点右上角「保存」`, `Fetched ${fetchedCount} models — tick what you need, then Save`)}
				</div>
			) : null}
			{feedback ? (
				<div className={feedback.ok ? "side-ok" : "side-panel-hint side-error"}>{feedback.text}</div>
			) : null}
				</>
			)}
		</div>
	);
}

/**
 * 单模型详情编辑页（1:1 参考 Pi 的 `ModelEditor` 截图布局）：
 *   - 顶部栏：`模型 <provider>` + 右侧 `[保存] [测试] [设为默认] [移除] [关闭]`
 *   - 正文：`ID` / `Name`、`模型规格`（上下文窗口 / 最大输出）、`每百万 tokens 价格`、`填入模型信息`
 *   - 保存同步写回原生配置文件（id / name）+ 工作台模型规格覆写（上下文窗口 / 价格）
 */
export function EngineModelDetailEditor({
	engine,
	engineLabel,
	provider,
	model,
	liveModel,
	configPath,
	defaultModel,
	needsReload,
	onUpdated,
	onClose,
	onReload,
}: {
	engine: string;
	engineLabel: string;
	provider: EngineProviderRecord;
	model: EngineProviderModel;
	liveModel?: ModelOption | null;
	configPath: string | null;
	defaultModel: string | null;
	needsReload: boolean;
	onUpdated: (next: EngineProviderConfigSummary, nextModelId?: string) => void;
	onClose: () => void;
	onReload: () => Promise<void>;
}) {
	const t = useT();
	const [id, setId] = useState(model.id);
	const [name, setName] = useState(model.name ?? liveModel?.label ?? "");
	const [contextWindow, setContextWindow] = useState(
		liveModel?.contextWindow !== undefined ? String(liveModel.contextWindow) : "",
	);
	const [maxTokens, setMaxTokens] = useState(liveModel?.maxTokens !== undefined ? String(liveModel.maxTokens) : "");
	const [inputCost, setInputCost] = useState(liveModel?.cost?.input !== undefined ? String(liveModel.cost.input) : "");
	const [outputCost, setOutputCost] = useState(liveModel?.cost?.output !== undefined ? String(liveModel.cost.output) : "");
	const [cacheReadCost, setCacheReadCost] = useState(
		liveModel?.cost?.cacheRead !== undefined ? String(liveModel.cost.cacheRead) : "",
	);
	const [cacheWriteCost, setCacheWriteCost] = useState(
		liveModel?.cost?.cacheWrite !== undefined ? String(liveModel.cost.cacheWrite) : "",
	);
	const [busy, setBusy] = useState<"save" | "test" | "lookup" | "remove" | "default" | null>(null);
	const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
	const removeArm = useArmed();
	const modelIdentity = `${engine}:${provider.id}:${model.id}`;
	const prevModelIdentityRef = useRef(modelIdentity);

	// 仅在真正切换模型时重置表单，避免快照刷新冲掉正在编辑的内容
	useEffect(() => {
		if (prevModelIdentityRef.current === modelIdentity) return;
		prevModelIdentityRef.current = modelIdentity;
		setId(model.id);
		setName(model.name ?? liveModel?.label ?? "");
		setContextWindow(liveModel?.contextWindow !== undefined ? String(liveModel.contextWindow) : "");
		setMaxTokens(liveModel?.maxTokens !== undefined ? String(liveModel.maxTokens) : "");
		setInputCost(liveModel?.cost?.input !== undefined ? String(liveModel.cost.input) : "");
		setOutputCost(liveModel?.cost?.output !== undefined ? String(liveModel.cost.output) : "");
		setCacheReadCost(liveModel?.cost?.cacheRead !== undefined ? String(liveModel.cost.cacheRead) : "");
		setCacheWriteCost(liveModel?.cost?.cacheWrite !== undefined ? String(liveModel.cost.cacheWrite) : "");
		setFeedback(null);
	}, [modelIdentity, model.id, model.name, liveModel]);

	const isDefault = defaultModel === model.id || defaultModel === `${provider.id}/${model.id}`;

	const parseOptionalNumber = (raw: string): number | undefined => {
		const s = raw.trim();
		if (!s) return undefined;
		const n = Number(s);
		return Number.isFinite(n) && n >= 0 ? n : undefined;
	};

	const handleSave = async () => {
		const trimmedId = id.trim();
		if (!trimmedId) {
			setFeedback({ ok: false, text: t("模型 ID 不能为空", "Model ID is required") });
			return;
		}
		setBusy("save");
		setFeedback(null);

		const nextModels = provider.models.map((m) =>
			m.id === model.id ? { id: trimmedId, ...(name.trim() && name.trim() !== trimmedId ? { name: name.trim() } : {}) } : m,
		);
		if (!nextModels.some((m) => m.id === trimmedId)) {
			nextModels.push({ id: trimmedId, ...(name.trim() && name.trim() !== trimmedId ? { name: name.trim() } : {}) });
		}

		const res = await upsertEngineProvider(engine, {
			id: provider.id,
			previousId: provider.id,
			name: provider.name,
			api: provider.api,
			baseUrl: provider.baseUrl,
			apiKeyEnv: provider.apiKeyEnv,
			models: nextModels,
			setAsDefault: isDefault,
			defaultModelId: isDefault ? trimmedId : undefined,
			...(provider.useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
		});
		if (!res.ok) {
			setBusy(null);
			setFeedback({ ok: false, text: res.message });
			return;
		}

		const cw = parseOptionalNumber(contextWindow);
		const mt = parseOptionalNumber(maxTokens);
		const ci = parseOptionalNumber(inputCost);
		const co = parseOptionalNumber(outputCost);
		const cr = parseOptionalNumber(cacheReadCost);
		const cwCost = parseOptionalNumber(cacheWriteCost);
		const hasSpec = cw !== undefined || mt !== undefined || ci !== undefined || co !== undefined || cr !== undefined || cwCost !== undefined;
		if (hasSpec) {
			const specKey = liveModel?.id ?? `${provider.id}/${trimmedId}`;
			await saveModelSpec(specKey, {
				...(cw !== undefined ? { contextWindow: cw } : {}),
				...(mt !== undefined ? { maxTokens: mt } : {}),
				...(ci !== undefined || co !== undefined || cr !== undefined || cwCost !== undefined
					? {
							cost: {
								input: ci ?? 0,
								output: co ?? 0,
								cacheRead: cr ?? 0,
								cacheWrite: cwCost ?? 0,
							},
						}
					: {}),
			});
		}

		setBusy(null);
		setFeedback({ ok: true, text: t("已保存模型信息", "Model saved") });
		onUpdated(res.summary, trimmedId);
		if (needsReload) await onReload();
	};

	const handleTest = async () => {
		if (!provider.baseUrl) {
			setFeedback({ ok: false, text: t("该服务商未配置 Base URL，无法直连测试", "Base URL is required to test") });
			return;
		}
		setBusy("test");
		setFeedback(null);
		const res = await testEngineProviderModel({
			engine,
			providerId: provider.id,
			baseUrl: provider.baseUrl,
			api: provider.api,
			modelId: id.trim() || model.id,
		});
		setBusy(null);
		setFeedback({
			ok: res.ok,
			text: res.ok
				? `${t("测试通过", "Passed")}${res.latencyMs !== undefined ? ` · ${res.latencyMs}ms` : ""}${res.message ? ` · ${res.message}` : ""}`
				: `${t("测试失败：", "Test failed: ")}${res.message ?? ""}`,
		});
	};

	const handleLookup = async () => {
		const target = id.trim() || model.id;
		setBusy("lookup");
		setFeedback(null);
		const res = await lookupModelSpec(target);
		setBusy(null);
		if (!res.ok || !res.spec) {
			setFeedback({ ok: false, text: res.message ?? t("models.dev 未查到该模型规格", "No catalog entry found in models.dev") });
			return;
		}
		if (res.spec.contextWindow !== null) setContextWindow(String(res.spec.contextWindow));
		if (res.spec.maxTokens !== null) setMaxTokens(String(res.spec.maxTokens));
		if (res.spec.cost) {
			setInputCost(String(res.spec.cost.input));
			setOutputCost(String(res.spec.cost.output));
			setCacheReadCost(String(res.spec.cost.cacheRead));
			setCacheWriteCost(String(res.spec.cost.cacheWrite));
		}
		setFeedback({ ok: true, text: t("已从 models.dev 填入规格，点右上角「保存」生效", "Filled from models.dev — click Save to apply") });
	};

	const handleSetDefault = async () => {
		setBusy("default");
		setFeedback(null);
		const res = await setEngineDefaultModel(engine, provider.id, model.id);
		setBusy(null);
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		setFeedback({ ok: true, text: t(`已将 ${model.id} 设为 ${engineLabel} 默认模型`, `Set ${model.id} as default`) });
		onUpdated(res.summary, model.id);
		if (needsReload) await onReload();
	};

	const handleRemove = async () => {
		if (provider.models.length <= 1) {
			setFeedback({ ok: false, text: t("服务商至少保留 1 个模型；如需清空请直接删除该服务商", "Keep at least 1 model, or delete the provider instead") });
			return;
		}
		setBusy("remove");
		const nextModels = provider.models.filter((m) => m.id !== model.id);
		const res = await upsertEngineProvider(engine, {
			id: provider.id,
			previousId: provider.id,
			name: provider.name,
			api: provider.api,
			baseUrl: provider.baseUrl,
			apiKeyEnv: provider.apiKeyEnv,
			models: nextModels,
		});
		setBusy(null);
		if (!res.ok) {
			setFeedback({ ok: false, text: res.message });
			return;
		}
		onUpdated(res.summary);
		onClose();
		if (needsReload) await onReload();
	};

	return (
		<>
			<div className="prov-tabs engine-model-detail-head">
				<strong className="prov-detail-title">
					{t("模型", "Model")} <span className="engine-prov-hint">{provider.name ?? provider.id}</span>
				</strong>
				{isDefault ? <span className="prov-sub-badge">{t("默认", "default")}</span> : null}
				<span className="topbar-spacer" />
				<div className="engine-prov-head-actions">
					<button type="button" className="btn btn-tiny btn-primary" disabled={busy !== null} onClick={() => void handleSave()}>
						{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}
					</button>
					<button type="button" className="btn btn-tiny" disabled={busy !== null} onClick={() => void handleTest()}>
						{busy === "test" ? t("测试中…", "Testing…") : t("测试", "Test")}
					</button>
					{!isDefault ? (
						<button type="button" className="btn btn-tiny" disabled={busy !== null} onClick={() => void handleSetDefault()}>
							{busy === "default" ? t("设置中…", "Setting…") : t("设为默认", "Set default")}
						</button>
					) : null}
					<button
						type="button"
						className={`btn btn-tiny btn-danger${removeArm.armed ? " proj-menu-item-armed" : ""}`}
						disabled={busy !== null}
						title={
							removeArm.armed
								? t(`再次点击确认移除模型 ${model.id}`, `Click again to remove ${model.id}`)
								: t("点击移除（需再点一次确认）", "Click to remove (confirm on second click)")
						}
						onClick={() => removeArm.run(() => void handleRemove())}
					>
						{removeArm.armed ? t("再点确认", "Confirm?") : t("移除", "Remove")}
					</button>
					<button type="button" className="btn btn-tiny" onClick={onClose}>
						{t("关闭", "Close")}
					</button>
				</div>
			</div>

			<div className="prov-detail-body">
				<div className="side-panel model-editor">
					<div className="side-field-row">
						<label className="side-field">
							<span>{t("ID（必填）", "ID (required)")}</span>
							<input className="mono" value={id} onChange={(event) => setId(event.target.value)} />
						</label>
						<label className="side-field">
							<span>Name</span>
							<input value={name} onChange={(event) => setName(event.target.value)} placeholder={id} />
						</label>
					</div>

					<div className="side-field">
						<span>{t("模型规格", "Model specs")}</span>
						<div className="side-field-row">
							<label className="side-field">
								<span>{t("上下文窗口（tokens）", "Context window (tokens)")}</span>
								<input
									className="mono"
									inputMode="numeric"
									placeholder="128000"
									value={contextWindow}
									onChange={(event) => setContextWindow(event.target.value)}
								/>
							</label>
							<label className="side-field">
								<span>{t("最大输出 tokens", "Max output tokens")}</span>
								<input
									className="mono"
									inputMode="numeric"
									placeholder="32768"
									value={maxTokens}
									onChange={(event) => setMaxTokens(event.target.value)}
								/>
							</label>
						</div>
					</div>

					<div className="side-field">
						<span>{t("每百万 tokens 价格（全天价；留空 = 未提供）", "Price per 1M tokens (leave blank if unknown)")}</span>
						<div className="side-field-row">
							<label className="side-field">
								<span>{t("输入", "Input")}</span>
								<input
									className="mono"
									inputMode="decimal"
									placeholder="0"
									value={inputCost}
									onChange={(event) => setInputCost(event.target.value)}
								/>
							</label>
							<label className="side-field">
								<span>{t("输出", "Output")}</span>
								<input
									className="mono"
									inputMode="decimal"
									placeholder="0"
									value={outputCost}
									onChange={(event) => setOutputCost(event.target.value)}
								/>
							</label>
							<label className="side-field">
								<span>{t("缓存读", "Cache read")}</span>
								<input
									className="mono"
									inputMode="decimal"
									placeholder="0"
									value={cacheReadCost}
									onChange={(event) => setCacheReadCost(event.target.value)}
								/>
							</label>
							<label className="side-field">
								<span>{t("缓存写", "Cache write")}</span>
								<input
									className="mono"
									inputMode="decimal"
									placeholder="0"
									value={cacheWriteCost}
									onChange={(event) => setCacheWriteCost(event.target.value)}
								/>
							</label>
						</div>
					</div>

					<div>
						<button type="button" className="btn btn-tiny" disabled={busy !== null} onClick={() => void handleLookup()}>
							{busy === "lookup" ? t("查询中…", "Fetching…") : t("填入模型信息", "Auto-fill specs")}
						</button>
					</div>

					{feedback ? (
						<div className={feedback.ok ? "side-ok" : "side-panel-hint side-error"}>{feedback.text}</div>
					) : null}

					{configPath ? (
						<div className="side-panel-hint">
							{t(`保存会直接写回 ${configPath}`, `Saving writes directly to ${configPath}`)}
						</div>
					) : null}
				</div>
			</div>
		</>
	);
}
