export type EngineProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export type EngineProviderModel = {
	id: string;
	name?: string;
};

export type EngineProviderRecord = {
	id: string;
	name?: string;
	api: EngineProviderApi;
	baseUrl: string;
	keyHint?: string;
	hasKey: boolean;
	apiKeyEnv?: string;
	models: EngineProviderModel[];
	active?: boolean;
	useBuiltinCatalog?: boolean;
	readOnly?: boolean;
	source?: "native" | "profile";
};

export type EngineProviderInput = {
	id: string;
	previousId?: string;
	name?: string;
	api: EngineProviderApi;
	baseUrl: string;
	apiKey?: string;
	apiKeyEnv?: string;
	models: EngineProviderModel[];
	setAsDefault?: boolean;
	defaultModelId?: string;
	useBuiltinCatalog?: boolean;
};

export type EngineLoginOption = {
	id: string;
	command: string;
	label: string;
	labelEn?: string;
	description?: string;
	descriptionEn?: string;
};

export type EngineSubscriptionEntry = {
	id: string;
	name: string;
	nameEn?: string;
	command: string;
	subscription: boolean;
	connected: boolean;
	providerId?: string;
	description?: string;
	descriptionEn?: string;
};

export type EngineBuiltinCatalogEntry = {
	id: string;
	name: string;
	api: EngineProviderApi;
	baseUrl: string;
	apiKeyEnv?: string;
	useBuiltinCatalog?: boolean;
	needsExtraConfig?: boolean;
	keyless?: boolean;
	loginCommand?: string;
	defaultModels?: EngineProviderModel[];
	badge?: string;
	badgeEn?: string;
};

export type EngineProviderConfigSummary = {
	engine: string;
	editable: boolean;
	configPath: string | null;
	note?: string;
	noteEn?: string;
	loginCommand?: string;
	loginLabel?: string;
	loginLabelEn?: string;
	loginOptions?: EngineLoginOption[];
	subscriptions?: EngineSubscriptionEntry[];
	builtinCatalog?: EngineBuiltinCatalogEntry[];
	defaultModel: string | null;
	needsReloadOnChange: boolean;
	providers: EngineProviderRecord[];
};

export type PiImportSource = {
	id: string;
	name: string;
	api: EngineProviderApi;
	rawApi?: string;
	baseUrl: string;
	hasKey: boolean;
	keyHint?: string;
	models: EngineProviderModel[];
	isOAuth: boolean;
	importable: boolean;
	useBuiltinCatalog?: boolean;
	modeBadge?: string;
	modeBadgeEn?: string;
	blockedReason?: string;
	blockedReasonEn?: string;
};

type SummaryResponse =
	| { ok: true; summary: EngineProviderConfigSummary }
	| { ok: false; error?: { message?: string } };

export async function fetchEngineProviders(engine: string): Promise<EngineProviderConfigSummary | null> {
	try {
		const res = await fetch(`/api/engine-providers?engine=${encodeURIComponent(engine)}`);
		if (!res.ok) return null;
		const body = (await res.json()) as SummaryResponse;
		return body.ok ? body.summary : null;
	} catch {
		return null;
	}
}

export async function upsertEngineProvider(
	engine: string,
	payload: EngineProviderInput,
): Promise<{ ok: true; summary: EngineProviderConfigSummary } | { ok: false; message: string }> {
	try {
		const res = await fetch("/api/engine-providers/upsert", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ engine, payload }),
		});
		const body = (await res.json()) as SummaryResponse;
		if (!res.ok || !body.ok) {
			return { ok: false, message: (!body.ok ? body.error?.message : undefined) ?? `HTTP ${res.status}` };
		}
		return { ok: true, summary: body.summary };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function deleteEngineProvider(
	engine: string,
	providerId: string,
): Promise<{ ok: true; summary: EngineProviderConfigSummary } | { ok: false; message: string }> {
	try {
		const res = await fetch(`/api/engine-providers/${encodeURIComponent(engine)}/${encodeURIComponent(providerId)}`, {
			method: "DELETE",
		});
		const body = (await res.json()) as SummaryResponse;
		if (!res.ok || !body.ok) {
			return { ok: false, message: (!body.ok ? body.error?.message : undefined) ?? `HTTP ${res.status}` };
		}
		return { ok: true, summary: body.summary };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function setEngineDefaultModel(
	engine: string,
	providerId: string,
	modelId: string,
): Promise<{ ok: true; summary: EngineProviderConfigSummary } | { ok: false; message: string }> {
	try {
		const res = await fetch("/api/engine-providers/default", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ engine, providerId, modelId }),
		});
		const body = (await res.json()) as SummaryResponse;
		if (!res.ok || !body.ok) {
			return { ok: false, message: (!body.ok ? body.error?.message : undefined) ?? `HTTP ${res.status}` };
		}
		return { ok: true, summary: body.summary };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function fetchPiImportSources(engine?: string): Promise<PiImportSource[]> {
	try {
		const url = engine
			? `/api/engine-providers/pi-sources?engine=${encodeURIComponent(engine)}`
			: "/api/engine-providers/pi-sources";
		const res = await fetch(url);
		if (!res.ok) return [];
		const body = (await res.json()) as { ok: boolean; sources?: PiImportSource[] };
		return body.ok && Array.isArray(body.sources) ? body.sources : [];
	} catch {
		return [];
	}
}

export async function importEngineProviderFromPi(options: {
	engine: string;
	providerId: string;
	setAsDefault?: boolean;
}): Promise<{ ok: true; summary: EngineProviderConfigSummary; warning?: string } | { ok: false; message: string }> {
	try {
		const res = await fetch("/api/engine-providers/import-from-pi", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(options),
		});
		const body = (await res.json()) as SummaryResponse & { warning?: string };
		if (!res.ok || !body.ok) {
			return { ok: false, message: (!body.ok ? body.error?.message : undefined) ?? `HTTP ${res.status}` };
		}
		return { ok: true, summary: body.summary, ...(body.warning ? { warning: body.warning } : {}) };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function reloadEngineAfterConfig(
	engine: string,
): Promise<{ ok: true; summary: EngineProviderConfigSummary } | { ok: false; message: string }> {
	try {
		const res = await fetch("/api/engine-providers/reload", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ engine }),
		});
		const body = (await res.json()) as SummaryResponse;
		if (!res.ok || !body.ok) {
			return { ok: false, message: (!body.ok ? body.error?.message : undefined) ?? `HTTP ${res.status}` };
		}
		return { ok: true, summary: body.summary };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function fetchEngineRemoteModels(input: {
	engine: string;
	providerId?: string;
	baseUrl: string;
	api: EngineProviderApi;
	apiKey?: string;
}): Promise<{ ok: true; models: Array<{ id: string; name?: string }> } | { ok: false; message: string }> {
	try {
		const res = await fetch("/api/engine-providers/remote-models", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		const body = (await res.json()) as {
			ok?: boolean;
			models?: Array<{ id: string; name?: string }>;
			error?: { message?: string };
		};
		if (!res.ok || !body.ok || !Array.isArray(body.models)) {
			return { ok: false, message: body.error?.message ?? `HTTP ${res.status}` };
		}
		return { ok: true, models: body.models };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function testEngineProviderModel(
	input: {
		engine: string;
		providerId?: string;
		baseUrl: string;
		api: EngineProviderApi;
		apiKey?: string;
		modelId: string;
	},
	signal?: AbortSignal,
): Promise<{ ok: boolean; latencyMs?: number; message?: string }> {
	try {
		const res = await fetch("/api/engine-providers/test-model", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
			signal,
		});
		const body = (await res.json()) as {
			ok?: boolean;
			latencyMs?: number;
			message?: string;
			error?: { message?: string };
		};
		if (!res.ok) {
			return { ok: false, message: body.error?.message ?? body.message ?? `HTTP ${res.status}` };
		}
		return {
			ok: body.ok === true,
			latencyMs: body.latencyMs,
			message: body.message ?? body.error?.message,
		};
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
