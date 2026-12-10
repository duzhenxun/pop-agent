/**
 * 会话分享敏感信息扫描与脱敏模块（零外部依赖，纯函数，不修改原对象）。
 *
 * 覆盖范围：
 *   - `private_key`：PEM 私钥块（完整或截断）；
 *   - `api_key`：OpenAI / DeepSeek / Anthropic / Stripe / PopAgent / GitHub / GitLab / Slack /
 *     AWS / Google / HuggingFace / npm / PyPI / 阿里云 / 腾讯云 / 钉钉 / 飞书 / 企微 Webhook 等密钥；
 *     同时识别标题或回复中被截断的短 `sk-` 片段（如 `sk-1w34asf`、`sk-1w34...`）；
 *   - `auth_token`：JWT、Authorization / Bearer / Basic 头、Cookie 头、带密码的连接串 URL；
 *   - `secret_config`：URL 查询参数密钥、.env / JSON / YAML / CLI 中的密钥与密码配置项；
 *   - `local_path`：本机家目录路径（`/Users/<name>`、`/home/<name>`、`C:\Users\<name>` → `~`）；
 *   - `pii`（可选开关）：邮箱、中国大陆手机号、18 位身份证号；
 *   - `custom`（可选）：用户自定义的敏感词 / 内部域名 / 公司名。
 *
 * 安全与性能细节：
 *   - 跳过已内联的 `data:image/...;base64,...` 图片串，既不破坏图片，也不扫描数 MB Base64；
 *   - 通用配置字段会跳过常见占位符（如 `YOUR_API_KEY`、`${TOKEN}`、`process.env.X`、`***`），减少误杀；
 *   - 扫描预览只返回二次打码后的短摘要（如 `sk-1w…32a`），不在预览列表中再次回显完整明文。
 */
import type { CanvasDoc, CanvasEdge, CanvasNode, MessageBlock, UiMessage } from "../protocol.js";
import type { ShareSnapshot } from "./share-store.js";

export type RedactCategory =
	| "private_key"
	| "api_key"
	| "auth_token"
	| "secret_config"
	| "local_path"
	| "pii"
	| "custom";

export type RedactOptions = {
	/** 是否脱敏密钥/Token/密码/私钥/本机路径（默认 true） */
	redactSecrets?: boolean;
	/** 是否同时脱敏邮箱/手机号/身份证号（默认 false） */
	redactPii?: boolean;
	/** 用户自定义的额外脱敏词列表 */
	customTerms?: string[];
};

export type RedactSample = {
	/** 脱敏前内容的二次打码短摘要（便于用户辨认命中了哪一条，又不直接回显完整明文） */
	preview: string;
	/** 脱敏后的替换文本 */
	replacement: string;
	/** 命中位置说明（如「标题」「第 1 条消息」「右侧画布」） */
	location: string;
};

export type RedactCategorySummary = {
	category: RedactCategory;
	label: string;
	labelEn: string;
	count: number;
	samples: RedactSample[];
};

export type RedactReport = {
	total: number;
	byCategory: RedactCategorySummary[];
};

const CATEGORY_META: Record<RedactCategory, { label: string; labelEn: string; order: number }> = {
	private_key: { label: "私钥 / 证书", labelEn: "Private keys", order: 1 },
	api_key: { label: "API 密钥", labelEn: "API keys", order: 2 },
	auth_token: { label: "认证令牌 / 凭证", labelEn: "Auth tokens", order: 3 },
	secret_config: { label: "配置密码 / 密钥字段", labelEn: "Config secrets", order: 4 },
	local_path: { label: "本机用户路径", labelEn: "Local paths", order: 5 },
	pii: { label: "个人隐私（邮箱/手机/证件）", labelEn: "Personal info", order: 6 },
	custom: { label: "自定义脱敏词", labelEn: "Custom terms", order: 7 },
};

const MAX_SAMPLES_PER_CATEGORY = 6;
const MAX_CUSTOM_TERMS = 50;

/** 内联 data URI 图片段：脱敏时原样跳过 */
const DATA_URI_SPLIT_RE = /(data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+)/g;

const PLACEHOLDER_EXACT = new Set([
	"your_api_key",
	"your-api-key",
	"your_key",
	"your-key",
	"your_token",
	"your-token",
	"your_secret",
	"your-secret",
	"your_password",
	"your-password",
	"api_key",
	"apikey",
	"api_key_here",
	"token_here",
	"secret_here",
	"password_here",
	"replace_me",
	"replace-me",
	"changeme",
	"change_me",
	"change-me",
	"example",
	"placeholder",
	"redacted",
	"dummy",
	"sample",
	"fake",
	"none",
	"null",
	"undefined",
	"true",
	"false",
	"empty",
	"string",
	"number",
	"boolean",
	"object",
	"unknown",
	"optional",
	"required",
	"password",
	"passwd",
	"secret",
	"token",
]);

const EXAMPLE_EMAIL_DOMAINS = new Set([
	"example.com",
	"example.org",
	"example.net",
	"test.com",
	"localhost",
	"domain.com",
	"your-domain.com",
]);

const PLACEHOLDER_HOME_USERS = new Set(["user", "username", "yourname", "your-name", "name", "alice", "bob", "example"]);

function isAllSameChar(value: string): boolean {
	if (value.length < 2) return true;
	const first = value[0];
	for (let i = 1; i < value.length; i += 1) {
		if (value[i] !== first) return false;
	}
	return true;
}

function isLikelyPlaceholder(rawValue: string): boolean {
	const value = rawValue.trim();
	if (!value) return true;
	if (value.includes("***") || value.includes("[已脱敏")) return true;
	if (/^[\s*xX._-]+$/.test(value)) return true;
	if (isAllSameChar(value)) return true;
	if (/^(?:\$\{?|<|\{\{|\[|%[({])/.test(value)) return true;
	if (/^(?:process\.env\.|os\.environ|os\.getenv|env\.|config\.|settings\.|req\.|ctx\.)/i.test(value)) return true;
	const lower = value.toLowerCase();
	if (PLACEHOLDER_EXACT.has(lower)) return true;
	if (/^(?:your|my|test|demo|fake|mock|sample|dummy)[_-](?:api[_-]?)?(?:key|token|secret|pass(?:word)?)$/i.test(lower)) {
		return true;
	}
	return false;
}

function maskPreview(raw: string, category: RedactCategory): string {
	const single = raw.replace(/\s+/g, " ").trim();
	if (category === "private_key") {
		const header = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.exec(single)?.[0];
		return header ?? "-----BEGIN PRIVATE KEY-----";
	}
	if (category === "local_path" || category === "custom") {
		return single.length <= 32 ? single : `${single.slice(0, 20)}…${single.slice(-8)}`;
	}
	if (category === "pii") {
		if (single.includes("@")) {
			const [local, domain] = single.split("@");
			const head = (local ?? "").slice(0, 2);
			return `${head}***@${domain ?? "***"}`;
		}
		if (single.length >= 11) {
			return `${single.slice(0, 3)}****${single.slice(-2)}`;
		}
	}
	if (single.length <= 8) return `${single.slice(0, 3)}…`;
	if (single.length <= 16) return `${single.slice(0, 5)}…${single.slice(-2)}`;
	return `${single.slice(0, 6)}…${single.slice(-3)}`;
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeCustomRedactTerms(raw: unknown): string[] {
	const list: string[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (typeof item === "string") list.push(item);
		}
	} else if (typeof raw === "string") {
		list.push(...raw.split(/[\r\n,，]+/));
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of list) {
		const trimmed = entry.trim();
		if (trimmed.length < 2) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
		if (out.length >= MAX_CUSTOM_TERMS) break;
	}
	// 长词优先，避免短词先替换导致长词残缺
	out.sort((a, b) => b.length - a.length);
	return out;
}

type HitRecorder = (category: RedactCategory, rawMatch: string, replacement: string, location: string) => void;

class ReportCollector {
	private counts = new Map<RedactCategory, number>();
	private samples = new Map<RedactCategory, RedactSample[]>();
	private sampleKeys = new Map<RedactCategory, Set<string>>();

	record: HitRecorder = (category, rawMatch, replacement, location) => {
		this.counts.set(category, (this.counts.get(category) ?? 0) + 1);
		const list = this.samples.get(category) ?? [];
		if (list.length >= MAX_SAMPLES_PER_CATEGORY) return;
		const preview = maskPreview(rawMatch, category);
		const dedupeKey = `${location}|${preview}|${replacement}`;
		let keys = this.sampleKeys.get(category);
		if (!keys) {
			keys = new Set<string>();
			this.sampleKeys.set(category, keys);
		}
		if (keys.has(dedupeKey)) return;
		keys.add(dedupeKey);
		list.push({ preview, replacement, location });
		this.samples.set(category, list);
	};

	build(): RedactReport {
		const byCategory: RedactCategorySummary[] = [];
		let total = 0;
		for (const [category, count] of this.counts.entries()) {
			if (count <= 0) continue;
			total += count;
			const meta = CATEGORY_META[category];
			byCategory.push({
				category,
				label: meta.label,
				labelEn: meta.labelEn,
				count,
				samples: this.samples.get(category) ?? [],
			});
		}
		byCategory.sort((a, b) => CATEGORY_META[a.category].order - CATEGORY_META[b.category].order);
		return { total, byCategory };
	}
}

type RegexRule = {
	category: RedactCategory;
	regex: RegExp;
	replace: (...args: string[]) => { value: string; matchedSecret?: string } | null;
};

const SECRET_RULES: RegexRule[] = [
	// 1. 私钥 PEM（完整块与截断块）
	{
		category: "private_key",
		regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
		replace: (full) => ({ value: "[已脱敏:私钥]", matchedSecret: full }),
	},
	{
		category: "private_key",
		regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?:[\r\n]+[A-Za-z0-9+/=]{16,})+/g,
		replace: (full) => ({ value: "[已脱敏:私钥]", matchedSecret: full }),
	},

	// 2. 常见平台 API 密钥与 Webhook Token
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(pop_(?:share|dev|relay|key|tok)_)([A-Za-z0-9_-]{8,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])((?:sk|pk|rk)_(?:live|test)_)([A-Za-z0-9_-]{8,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(sk-(?:proj-|ant-|or-v1-|svcacct-))([A-Za-z0-9_-]{8,}(?:\.{3}|…)?)/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(sk-)([A-Za-z0-9_-]{12,}(?:\.{3}|…)?)/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	// 标题或助手回复中被截断的短 sk- 片段（要求含数字，避免误杀 sk-learn / sk-primary 等英文词）
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(sk-)((?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{4,11}(?:\.{3}|…)?)(?![A-Za-z0-9_-])/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])((?:pk|rk)-)([A-Za-z0-9_-]{16,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(github_pat_|gh[pousr]_)([A-Za-z0-9_]{12,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(glpat-)([A-Za-z0-9_-]{12,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(xox[baprs]-)([A-Za-z0-9-]{10,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(AKIA|ASIA|AIDA|AROA)([0-9A-Z]{16})(?![A-Za-z0-9])/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(AIza)([0-9A-Za-z_-]{30,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(hf_|npm_|pypi-)([A-Za-z0-9_-]{18,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(LTAI)([0-9A-Za-z]{12,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(AKID)([0-9A-Za-z]{20,})/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	{
		category: "api_key",
		regex: /(?<![A-Za-z0-9_-])(SEC)([0-9a-f]{40,})(?![0-9a-f])/g,
		replace: (full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: full }),
	},
	// Webhook URL 中的 access_token / key / hook id
	{
		category: "api_key",
		regex: /(https:\/\/oapi\.dingtalk\.com\/robot\/send\?[^"'`\s]*?access_token=)([A-Za-z0-9_-]{8,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "api_key",
		regex: /(https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?[^"'`\s]*?key=)([A-Za-z0-9_-]{8,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "api_key",
		regex: /(https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/)([A-Za-z0-9_-]{8,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "api_key",
		regex: /(https:\/\/hooks\.slack\.com\/services\/)([A-Za-z0-9/_-]{12,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "api_key",
		regex: /(https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/)([A-Za-z0-9_-]{20,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},

	// 3. 认证令牌：JWT / Authorization / Bearer / Cookie / 带密码连接串
	{
		category: "auth_token",
		regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g,
		replace: (full) => ({ value: "eyJ***.***.***", matchedSecret: full }),
	},
	{
		category: "auth_token",
		regex: /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "auth_token",
		regex: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/g,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "auth_token",
		regex: /((?:^|[\r\n]|(?:-H|--header)\s+["']?)\s*(?:Cookie|Set-Cookie)\s*:\s*)([^\r\n"']{8,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "auth_token",
		regex: /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|ftp|sftp|https?):\/\/[^:\s/@"'`<>]+:)([^@\s"'`<>]{2,})(@)/gi,
		replace: (_full, prefix, secret, at) =>
			isLikelyPlaceholder(secret) ? null : { value: `${prefix}***${at}`, matchedSecret: secret },
	},

	// 4. 配置项 / 查询参数中的密钥与密码
	{
		category: "secret_config",
		regex: /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|client[_-]?secret|app[_-]?secret|signature|auth)=)([^&\s"'`<>#]{6,})/gi,
		replace: (_full, prefix, secret) => (isLikelyPlaceholder(secret) ? null : { value: `${prefix}***`, matchedSecret: secret }),
	},
	{
		category: "secret_config",
		regex: /(\b[A-Z][A-Z0-9_]{0,40}(?:API_?KEY|ACCESS_?KEY|SECRET_?KEY|PRIVATE_?KEY|ACCESS_?TOKEN|REFRESH_?TOKEN|AUTH_?TOKEN|BOT_?TOKEN|APP_?SECRET|CLIENT_?SECRET|WEBHOOK_?SECRET|SIGNING_?SECRET|PASSWORD|PASSWD|SECRET|TOKEN)\s*[:=]\s*["']?)([^"'\s,;\r\n}\])]{6,})(["']?)/g,
		replace: (_full, prefix, secret, quote) => {
			if (isLikelyPlaceholder(secret)) return null;
			// 跳过代码表达式（如函数调用或属性访问）
			if (/[()]/.test(secret)) return null;
			return { value: `${prefix}***${quote}`, matchedSecret: secret };
		},
	},
	{
		category: "secret_config",
		regex: /((?:["']?(?:api[_-]?key|api[_-]?secret|access[_-]?key(?:[_-]?secret)?|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|db[_-]?password|mysql[_-]?password|redis[_-]?password|password|passwd)["']?\s*[:=]\s*)|(?:--(?:api-key|token|password|passwd|secret)\s+))(["'])([^"'\r\n]{6,})\2/gi,
		replace: (_full, prefix, quote, secret) => {
			if (isLikelyPlaceholder(secret)) return null;
			return { value: `${prefix}${quote}***${quote}`, matchedSecret: secret };
		},
	},
	{
		category: "secret_config",
		regex: /(\b(?:api[_-]?key|api[_-]?secret|access[_-]?key(?:[_-]?secret)?|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|db[_-]?password|mysql[_-]?password|redis[_-]?password|password|passwd)\s*[:=]\s*)([A-Za-z0-9._~+/=-]{8,})(?=[\s,;}\]]|$)/gi,
		replace: (_full, prefix, secret) => {
			if (isLikelyPlaceholder(secret)) return null;
			// 避免误杀纯英文驼峰标识符或类型引用（要求至少含数字、符号或长度较长）
			if (/^[A-Za-z]+$/.test(secret) && secret.length < 16) return null;
			return { value: `${prefix}***`, matchedSecret: secret };
		},
	},
	{
		category: "secret_config",
		regex: /((?:密码|口令|密钥|秘钥|私钥|令牌)\s*(?:[:：=]|是)\s*["'`]?)([A-Za-z0-9._~+/=@!#$%^&*-]{8,})(["'`]?)/g,
		replace: (_full, prefix, secret, quote) => {
			if (isLikelyPlaceholder(secret)) return null;
			if (/^[A-Za-z]+$/.test(secret) && secret.length < 16) return null;
			return { value: `${prefix}***${quote ?? ""}`, matchedSecret: secret };
		},
	},

	// 5. 本机用户家目录路径（macOS / Linux / Windows）
	{
		category: "local_path",
		regex: /\/(?:Users|home)\/([^/\s"'`<>:;,)]+)/g,
		replace: (full, user) => {
			const lower = user.toLowerCase();
			if (isLikelyPlaceholder(user) || PLACEHOLDER_HOME_USERS.has(lower)) return null;
			return { value: "~", matchedSecret: full };
		},
	},
	{
		category: "local_path",
		regex: /[A-Za-z]:\\Users\\([^\\\s"'`<>:;,)]+)/g,
		replace: (full, user) => {
			const lower = user.toLowerCase();
			if (isLikelyPlaceholder(user) || PLACEHOLDER_HOME_USERS.has(lower)) return null;
			return { value: "~", matchedSecret: full };
		},
	},
];

const PII_RULES: RegexRule[] = [
	{
		category: "pii",
		regex: /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![A-Za-z0-9._%+-])/g,
		replace: (full, _local, domain) => {
			if (EXAMPLE_EMAIL_DOMAINS.has(domain.toLowerCase())) return null;
			return { value: "***@***", matchedSecret: full };
		},
	},
	// 18 位中国大陆身份证号（先于 11 位手机号，避免被部分命中）
	{
		category: "pii",
		regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
		replace: (full) => ({ value: "[已脱敏:证件号]", matchedSecret: full }),
	},
	// 11 位中国大陆手机号
	{
		category: "pii",
		regex: /(?<!\d)(1[3-9]\d)\d{8}(?!\d)/g,
		replace: (full, prefix) => ({ value: `${prefix}********`, matchedSecret: full }),
	},
];

function redactSegment(
	segment: string,
	rules: RegexRule[],
	customRegex: RegExp | null,
	location: string,
	onHit?: HitRecorder,
): string {
	let text = segment;
	for (const rule of rules) {
		rule.regex.lastIndex = 0;
		text = text.replace(rule.regex, (...rawArgs) => {
			const offsetIdx = rawArgs.findLastIndex((v) => typeof v === "number");
			const matchAndGroups = (offsetIdx >= 0 ? rawArgs.slice(0, offsetIdx) : rawArgs).map((v) =>
				typeof v === "string" ? v : "",
			);
			const res = rule.replace(...matchAndGroups);
			if (!res) return matchAndGroups[0] ?? "";
			onHit?.(rule.category, res.matchedSecret ?? matchAndGroups[0] ?? "", res.value, location);
			return res.value;
		});
	}
	if (customRegex) {
		customRegex.lastIndex = 0;
		text = text.replace(customRegex, (full) => {
			onHit?.("custom", full, "[已脱敏]", location);
			return "[已脱敏]";
		});
	}
	return text;
}

function buildActiveRules(options: RedactOptions): { rules: RegexRule[]; customRegex: RegExp | null } {
	const rules: RegexRule[] = [];
	if (options.redactSecrets !== false) rules.push(...SECRET_RULES);
	if (options.redactPii === true) rules.push(...PII_RULES);
	const customTerms = normalizeCustomRedactTerms(options.customTerms);
	const customRegex =
		customTerms.length > 0 ? new RegExp(customTerms.map(escapeRegExp).join("|"), "gi") : null;
	return { rules, customRegex };
}

function redactTextWithState(
	text: string,
	rules: RegexRule[],
	customRegex: RegExp | null,
	location: string,
	onHit?: HitRecorder,
): string {
	if (!text) return text;
	if (rules.length === 0 && !customRegex) return text;
	if (!text.includes("data:image/")) {
		return redactSegment(text, rules, customRegex, location, onHit);
	}
	const parts = text.split(DATA_URI_SPLIT_RE);
	let changed = false;
	for (let i = 0; i < parts.length; i += 1) {
		// 奇数索引是正则捕获到的 data:image/...;base64,...，原样保留
		if (i % 2 === 1) continue;
		const part = parts[i] ?? "";
		const next = redactSegment(part, rules, customRegex, location, onHit);
		if (next !== part) {
			parts[i] = next;
			changed = true;
		}
	}
	return changed ? parts.join("") : text;
}

/** 对单段文本执行敏感信息脱敏，返回脱敏后文本与命中统计 */
export function redactText(
	text: string,
	options: RedactOptions = {},
	location = "正文",
): { text: string; report: RedactReport } {
	const { rules, customRegex } = buildActiveRules(options);
	const collector = new ReportCollector();
	const redacted = redactTextWithState(text, rules, customRegex, location, collector.record);
	return { text: redacted, report: collector.build() };
}

function redactCanvasEdges(
	edges: readonly CanvasEdge[],
	run: (value: string, loc: string) => string,
): CanvasEdge[] {
	return edges.map((edge) =>
		edge.label ? { ...edge, label: run(edge.label, "右侧画布") } : { ...edge },
	);
}

function redactCanvasNodes(
	nodes: readonly CanvasNode[],
	run: (value: string, loc: string) => string,
): CanvasNode[] {
	return nodes.map((node) => ({
		...node,
		title: run(node.title, "右侧画布"),
		...(node.detail !== undefined ? { detail: run(node.detail, "右侧画布") } : {}),
		...(node.artifacts
			? {
					artifacts: node.artifacts.map((art) => ({
						...art,
						label: run(art.label, "右侧画布"),
						...(art.detail !== undefined ? { detail: run(art.detail, "右侧画布") } : {}),
					})),
				}
			: {}),
		...(node.sub
			? {
					sub: {
						nodes: redactCanvasNodes(node.sub.nodes, run),
						edges: redactCanvasEdges(node.sub.edges, run),
					},
				}
			: {}),
	}));
}

function redactCanvas(
	canvas: CanvasDoc | null,
	run: (value: string, loc: string) => string,
): CanvasDoc | null {
	if (!canvas) return null;
	return {
		...canvas,
		goal: run(canvas.goal, "右侧画布"),
		nodes: redactCanvasNodes(canvas.nodes, run),
		edges: redactCanvasEdges(canvas.edges, run),
	};
}

function redactMessages(
	messages: readonly UiMessage[],
	run: (value: string, loc: string) => string,
): UiMessage[] {
	return messages.map((msg, idx) => {
		const roleLabel = msg.role === "user" ? "用户" : "助手";
		const baseLoc = `第 ${idx + 1} 条消息（${roleLabel}）`;
		const blocks: MessageBlock[] = msg.blocks.map((block) => {
			if (block.kind === "text") {
				return { kind: "text", text: run(block.text, baseLoc) };
			}
			if (block.kind === "thinking") {
				return { kind: "thinking", text: run(block.text, `${baseLoc} · 思考`) };
			}
			if (block.kind === "tool") {
				const toolLoc = `${baseLoc} · 工具 ${block.name}`;
				return {
					...block,
					argsSummary: run(block.argsSummary, toolLoc),
					...(block.argsFull !== undefined ? { argsFull: run(block.argsFull, toolLoc) } : {}),
					outputExcerpt: run(block.outputExcerpt, toolLoc),
				};
			}
			return {
				...block,
				message: run(block.message, `${baseLoc} · 错误`),
			};
		});
		return {
			...msg,
			blocks,
		};
	});
}

/**
 * 对完整分享快照做只读拷贝并脱敏（标题、原会话标题、工作区路径、消息正文/思考/工具/错误、画布）。
 * 不会修改传入的原始 `snapshot`、`messages` 或 `canvas` 对象。
 */
export function redactShareSnapshot(
	snapshot: ShareSnapshot,
	options: RedactOptions = {},
): { snapshot: ShareSnapshot; report: RedactReport } {
	const { rules, customRegex } = buildActiveRules(options);
	const collector = new ReportCollector();
	const run = (value: string, location: string): string =>
		redactTextWithState(value, rules, customRegex, location, collector.record);

	const redactedTitle = run(snapshot.title, "标题");
	const redactedSessionTitle =
		snapshot.sessionTitle !== undefined
			? snapshot.sessionTitle === snapshot.title
				? redactedTitle
				: run(snapshot.sessionTitle, "原会话标题")
			: undefined;
	const redactedWorkspace = snapshot.workspace !== undefined ? run(snapshot.workspace, "工作区路径") : undefined;
	const redactedWorkspaceName =
		snapshot.workspaceName !== undefined ? run(snapshot.workspaceName, "工作区名称") : undefined;

	const redactedMessages = redactMessages(snapshot.messages, run);
	const redactedCanvas = redactCanvas(snapshot.canvas, run);

	return {
		snapshot: {
			...snapshot,
			title: redactedTitle,
			...(redactedSessionTitle !== undefined ? { sessionTitle: redactedSessionTitle } : {}),
			...(redactedWorkspace !== undefined ? { workspace: redactedWorkspace } : {}),
			...(redactedWorkspaceName !== undefined ? { workspaceName: redactedWorkspaceName } : {}),
			messages: redactedMessages,
			canvas: redactedCanvas,
		},
		report: collector.build(),
	};
}
