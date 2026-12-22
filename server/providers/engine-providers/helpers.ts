import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { EngineProviderApi, EngineProviderInput, EngineProviderModel } from "./types.js";

/** 把绝对路径里的家目录缩写成 `~`，用于界面展示 */
export function displayPath(absPath: string): string {
	const home = homedir();
	if (absPath === home) return "~";
	if (absPath.startsWith(`${home}/`) || absPath.startsWith(`${home}\\`)) {
		return `~${absPath.slice(home.length)}`;
	}
	return absPath;
}

/** 密钥脱敏提示（与 Pi 面板保持一致：`前4…后4` 或 `****`） */
export function maskKey(raw: string | undefined | null): string | undefined {
	const value = (raw ?? "").trim();
	if (!value) return undefined;
	if (value.length <= 8) return "••••";
	return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** 校验并清洗 provider id（允许字母、数字、点、下划线、连字符） */
export function normalizeProviderId(raw: string): string {
	return raw.trim().replace(/\s+/g, "-");
}

export function isValidProviderId(id: string): boolean {
	return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id);
}

/** 把 provider id 转成合法的环境变量名（如 `my-proxy` → `POP_AGENT_MY_PROXY_API_KEY`） */
export function envVarNameFor(engine: string, providerId: string): string {
	const clean = `${engine}_${providerId}`
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return `POP_AGENT_${clean}_API_KEY`;
}

export function normalizeApi(raw: unknown): EngineProviderApi {
	if (raw === "anthropic-messages" || raw === "anthropic") return "anthropic-messages";
	if (raw === "openai-responses" || raw === "responses") return "openai-responses";
	return "openai-completions";
}

export function normalizeModels(models: unknown): EngineProviderModel[] {
	if (!Array.isArray(models)) return [];
	const out: EngineProviderModel[] = [];
	const seen = new Set<string>();
	for (const entry of models) {
		if (typeof entry === "string") {
			const id = entry.trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			out.push({ id });
			continue;
		}
		if (entry && typeof entry === "object") {
			const rec = entry as { id?: unknown; name?: unknown };
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const name = typeof rec.name === "string" && rec.name.trim() !== "" ? rec.name.trim() : undefined;
			out.push(name && name !== id ? { id, name } : { id });
		}
	}
	return out;
}

export function validateProviderInput(
	raw: unknown,
): { ok: true; value: EngineProviderInput } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object") return { ok: false, error: "请求体不能为空" };
	const obj = raw as Record<string, unknown>;
	const id = normalizeProviderId(typeof obj.id === "string" ? obj.id : "");
	if (!id || !isValidProviderId(id)) {
		return { ok: false, error: "服务商标识只允许字母、数字、点、下划线和连字符（1~64 位）" };
	}
	const previousId =
		typeof obj.previousId === "string" && obj.previousId.trim() !== ""
			? normalizeProviderId(obj.previousId)
			: undefined;
	const name = typeof obj.name === "string" && obj.name.trim() !== "" ? obj.name.trim() : undefined;
	const useBuiltinCatalog = obj.useBuiltinCatalog === true;
	const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : "";
	if (!useBuiltinCatalog && (!baseUrl || !/^https?:\/\//i.test(baseUrl))) {
		return { ok: false, error: "Base URL 必须以 http:// 或 https:// 开头" };
	}
	const api = normalizeApi(obj.api);
	const apiKey = typeof obj.apiKey === "string" && obj.apiKey.trim() !== "" ? obj.apiKey.trim() : undefined;
	const apiKeyEnv =
		typeof obj.apiKeyEnv === "string" && /^[A-Z_][A-Z0-9_]*$/i.test(obj.apiKeyEnv.trim())
			? obj.apiKeyEnv.trim()
			: undefined;
	const models = normalizeModels(obj.models);
	if (!useBuiltinCatalog && models.length === 0) {
		return { ok: false, error: "至少需要填写一个模型 ID" };
	}
	const setAsDefault = obj.setAsDefault === true;
	const defaultModelId =
		typeof obj.defaultModelId === "string" && obj.defaultModelId.trim() !== "" ? obj.defaultModelId.trim() : undefined;
	return {
		ok: true,
		value: {
			id,
			previousId,
			name,
			api,
			baseUrl,
			apiKey,
			apiKeyEnv,
			models,
			setAsDefault,
			defaultModelId,
			...(useBuiltinCatalog ? { useBuiltinCatalog: true } : {}),
		},
	};
}

/** 原子写文本文件（先写临时文件再 rename，避免写入中途损坏原生配置） */
export function writeTextAtomic(filePath: string, content: string, mode?: number): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
	writeFileSync(tmp, content, "utf8");
	if (mode !== undefined) {
		try {
			chmodSync(tmp, mode);
		} catch {
			// ignore on platforms without chmod
		}
	}
	renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
	writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

/**
 * 去掉 JSONC 注释与尾逗号（不破坏字符串里的 `//` 如 `https://...`）。
 */
export function stripJsonComments(text: string): string {
	let out = "";
	let inString = false;
	let quote = "";
	let escaped = false;
	let i = 0;
	while (i < text.length) {
		const ch = text[i]!;
		const next = text[i + 1] ?? "";
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === quote) {
				inString = false;
			}
			i += 1;
			continue;
		}
		if (ch === '"' || ch === "'") {
			inString = true;
			quote = ch;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < text.length && text[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
			i += 2;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

export function readJsonObject(filePath: string): Record<string, unknown> {
	if (!existsSync(filePath)) return {};
	try {
		const raw = readFileSync(filePath, "utf8");
		if (raw.trim() === "") return {};
		const parsed = JSON.parse(stripJsonComments(raw));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/**
 * 严格读取 JSON/JSONC 对象（所有写操作路径专用）：
 *   - 文件不存在或为空 → 返回 `{}`；
 *   - 文件存在但语法损坏或根节点不是对象 → 直接抛错，绝不静默返回 `{}` 导致后续覆写清空整份配置。
 */
export function readJsonObjectStrict(filePath: string): Record<string, unknown> {
	if (!existsSync(filePath)) return {};
	const raw = readFileSync(filePath, "utf8");
	if (raw.trim() === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(raw));
	} catch (error) {
		throw new Error(
			`配置文件语法错误，已拒绝覆写：${displayPath(filePath)}（${error instanceof Error ? error.message : String(error)}）`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`配置文件根节点不是 JSON 对象，已拒绝覆写：${displayPath(filePath)}`);
	}
	return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 轻量无损 TOML 工具（只改目标 section 与顶层标量，原样保留文件其它段与注释）
// ---------------------------------------------------------------------------

export function formatTomlKey(segment: string): string {
	return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
}

export function formatTomlValue(value: string | number | boolean): string {
	if (typeof value === "string") return JSON.stringify(value);
	return String(value);
}

/** 剥离引号外的 `# ...` 行尾注释（保留字符串里的 `#` 与转义） */
function stripInlineCommentOutsideQuotes(raw: string): string {
	let inQuote = "";
	let escaped = false;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!;
		if (inQuote) {
			if (inQuote === '"' && escaped) {
				escaped = false;
			} else if (inQuote === '"' && ch === "\\") {
				escaped = true;
			} else if (ch === inQuote) {
				inQuote = "";
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			inQuote = ch;
			continue;
		}
		if (ch === "#") {
			return raw.slice(0, i).trim();
		}
	}
	return raw.trim();
}

function unquoteTomlValue(raw: string): string {
	const trimmed = stripInlineCommentOutsideQuotes(raw);
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			return JSON.parse(trimmed) as string;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function splitTomlHeader(headerText: string): string[] {
	const parts: string[] = [];
	let cur = "";
	let inQuote = "";
	for (let i = 0; i < headerText.length; i += 1) {
		const ch = headerText[i]!;
		if (inQuote) {
			if (ch === "\\" && i + 1 < headerText.length) {
				cur += ch + textChar(headerText, i + 1);
				i += 1;
				continue;
			}
			cur += ch;
			if (ch === inQuote) inQuote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			inQuote = ch;
			cur += ch;
			continue;
		}
		if (ch === ".") {
			parts.push(unquoteTomlValue(cur));
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim() !== "") parts.push(unquoteTomlValue(cur));
	return parts;
}

function textChar(s: string, idx: number): string {
	return s[idx] ?? "";
}

export type ParsedToml = {
	top: Record<string, string>;
	sections: Array<{ path: string[]; rawHeader: string; values: Record<string, string> }>;
};

export function parseSimpleToml(text: string): ParsedToml {
	const top: Record<string, string> = {};
	const sections: ParsedToml["sections"] = [];
	let current: ParsedToml["sections"][number] | null = null;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const headerMatch = /^\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
		if (headerMatch) {
			const rawHeader = headerMatch[1]!.trim();
			current = { path: splitTomlHeader(rawHeader), rawHeader, values: {} };
			sections.push(current);
			continue;
		}
		const kvMatch = /^([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.+)$/.exec(line);
		if (!kvMatch) continue;
		const key = unquoteTomlValue(kvMatch[1]!);
		const value = unquoteTomlValue(kvMatch[2]!);
		if (current) current.values[key] = value;
		else top[key] = value;
	}
	return { top, sections };
}

/** 更新或插入 TOML 顶层键值（放在第一个 `[section]` 之前，保留其余所有行） */
export function upsertTomlTopKey(text: string, key: string, value: string | number | boolean): string {
	const lines = text === "" ? [] : text.split(/\r?\n/);
	const rendered = `${key} = ${formatTomlValue(value)}`;
	let firstSectionIdx = lines.length;
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i]!.trim();
		if (trimmed.startsWith("[")) {
			firstSectionIdx = i;
			break;
		}
		const match = /^([A-Za-z0-9_-]+)\s*=/.exec(trimmed);
		if (match && match[1] === key) {
			lines[i] = rendered;
			return `${lines.join("\n").replace(/\n*$/, "")}\n`;
		}
	}
	lines.splice(firstSectionIdx, 0, rendered);
	return `${lines.join("\n").replace(/\n*$/, "")}\n`;
}

/** 删除 TOML 顶层键值（只匹配第一个 `[section]` 之前的行） */
export function removeTomlTopKey(text: string, key: string): string {
	if (!text) return "";
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	let inSection = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) inSection = true;
		if (!inSection) {
			const match = /^([A-Za-z0-9_-]+)\s*=/.exec(trimmed);
			if (match && match[1] === key) continue;
		}
		out.push(line);
	}
	return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "")}\n`;
}

/** 删除 TOML 指定的 `[a.b]` section（默认仅删该段；`includeChildren: true` 时连同 `[a.b.*]` 子表一起删） */
export function removeTomlSection(
	text: string,
	targetPath: string[],
	options?: { includeChildren?: boolean },
): string {
	if (!text) return "";
	const includeChildren = options?.includeChildren === true;
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	let skipping = false;
	for (const line of lines) {
		const trimmed = line.trim();
		const headerMatch = /^\[([^[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
		if (headerMatch) {
			const parsedPath = splitTomlHeader(headerMatch[1]!.trim());
			const isMatch = includeChildren
				? parsedPath.length >= targetPath.length && targetPath.every((part, idx) => parsedPath[idx] === part)
				: parsedPath.length === targetPath.length && parsedPath.every((part, idx) => parsedPath[idx] === part);
			skipping = isMatch;
			if (skipping) continue;
		}
		if (!skipping) out.push(line);
	}
	return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "")}\n`;
}

/** 替换或追加一个 TOML `[a.b]` section */
export function upsertTomlSection(
	text: string,
	targetPath: string[],
	entries: Array<[string, string | number | boolean]>,
): string {
	const base = removeTomlSection(text, targetPath).trimEnd();
	const header = `[${targetPath.map(formatTomlKey).join(".")}]`;
	const body = entries.map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlValue(v)}`).join("\n");
	const block = `${header}\n${body}`;
	return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

/**
 * 无损合并一个 TOML `[a.b]` section：只更新/删除 `updates` 中给出的键（值为 `null` 表示删除该键），
 * 原样保留该段里的其他键（如 `http_headers`、`query_params`、`max_context_size`）以及 `[a.b.*]` 子表。
 */
export function mergeTomlSection(
	text: string,
	targetPath: string[],
	updates: Array<[string, string | number | boolean | null]>,
): string {
	const headerText = `[${targetPath.map(formatTomlKey).join(".")}]`;
	const lines = text === "" ? [] : text.split(/\r?\n/);
	let secStart = -1;
	let secEnd = lines.length;
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i]!.trim();
		const headerMatch = /^\[([^[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
		if (!headerMatch) continue;
		if (secStart >= 0) {
			secEnd = i;
			break;
		}
		const parsedPath = splitTomlHeader(headerMatch[1]!.trim());
		if (parsedPath.length === targetPath.length && parsedPath.every((part, idx) => parsedPath[idx] === part)) {
			secStart = i;
		}
	}
	if (secStart < 0) {
		const entries = updates.filter((pair): pair is [string, string | number | boolean] => pair[1] !== null);
		return upsertTomlSection(text, targetPath, entries);
	}
	const body = lines.slice(secStart + 1, secEnd);
	const updateMap = new Map(updates);
	const handled = new Set<string>();
	const nextBody: string[] = [];
	for (const line of body) {
		const trimmed = line.trim();
		const kvMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.*)$/.exec(trimmed);
		if (kvMatch) {
			const k = unquoteTomlValue(kvMatch[1]!);
			if (updateMap.has(k)) {
				handled.add(k);
				const nextVal = updateMap.get(k);
				if (nextVal !== null && nextVal !== undefined) {
					nextBody.push(`${formatTomlKey(k)} = ${formatTomlValue(nextVal)}`);
				}
				continue;
			}
		}
		nextBody.push(line);
	}
	while (nextBody.length > 0 && nextBody[nextBody.length - 1]!.trim() === "") nextBody.pop();
	for (const [k, v] of updates) {
		if (handled.has(k) || v === null) continue;
		nextBody.push(`${formatTomlKey(k)} = ${formatTomlValue(v)}`);
	}
	const nextLines = [
		...lines.slice(0, secStart),
		headerText,
		...nextBody,
		...(secEnd < lines.length ? ["", ...lines.slice(secEnd)] : []),
	];
	return `${nextLines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "")}\n`;
}

// ---------------------------------------------------------------------------
// 轻量无损 YAML 顶层标量读写（用于 Goose 的 config.yaml / secrets.yaml）
// ---------------------------------------------------------------------------

function matchYamlTopKey(rawLine: string): { key: string; rest: string } | null {
	if (!rawLine || rawLine.startsWith(" ") || rawLine.startsWith("\t") || rawLine.startsWith("#")) return null;
	const match = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(rawLine);
	if (!match) return null;
	return { key: unquoteTomlValue(match[1]!), rest: match[2]! };
}

function isYamlBlockScalarIndicator(rest: string): boolean {
	const cleaned = stripInlineCommentOutsideQuotes(rest);
	return /^[|>][+-]?\d*$/.test(cleaned);
}

export function readYamlTopScalars(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const entry = matchYamlTopKey(rawLine);
		if (!entry) continue;
		const cleaned = stripInlineCommentOutsideQuotes(entry.rest);
		if (cleaned === "" || isYamlBlockScalarIndicator(cleaned)) continue;
		out[entry.key] = unquoteTomlValue(entry.rest);
	}
	return out;
}

export function upsertYamlTopScalar(text: string, key: string, value: string): string {
	const lines = text === "" ? [] : text.split(/\r?\n/);
	const safeKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
	const safeValue = /^[A-Za-z0-9._/@:-]+$/.test(value) ? value : JSON.stringify(value);
	const rendered = `${safeKey}: ${safeValue}`;
	for (let i = 0; i < lines.length; i += 1) {
		const entry = matchYamlTopKey(lines[i]!);
		if (!entry || entry.key !== key) continue;
		// 若原值为块标量或带缩进子块，连同其缩进续行一并替换，避免遗留孤立行破坏 YAML
		let end = i + 1;
		while (end < lines.length) {
			const next = lines[end]!;
			if (next === "" || next.startsWith(" ") || next.startsWith("\t")) {
				end += 1;
				continue;
			}
			break;
		}
		lines.splice(i, end - i, rendered);
		return `${lines.join("\n").replace(/\n*$/, "")}\n`;
	}
	lines.unshift(rendered);
	return `${lines.join("\n").replace(/\n*$/, "")}\n`;
}

export function removeYamlTopScalar(text: string, key: string): string {
	if (!text) return "";
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	let skippingBlock = false;
	for (const raw of lines) {
		if (skippingBlock) {
			if (raw === "" || raw.startsWith(" ") || raw.startsWith("\t")) continue;
			skippingBlock = false;
		}
		const entry = matchYamlTopKey(raw);
		if (entry && entry.key === key) {
			skippingBlock = true;
			continue;
		}
		out.push(raw);
	}
	return `${out.join("\n").replace(/\n*$/, "")}\n`;
}
