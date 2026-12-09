/**
 * 会话只读分享页与单文件 HTML 导出共用渲染器（全引擎通用、零外部依赖、离线可看）。
 *
 * 视觉与兼容目标：
 *   - 头图内置 PopAgent 产品 Logo 与当前 Agent 图标/名称（base64 SVG 内联，离线/严苛 CSP 均正常显示）；
 *   - 阅读布局支持「标准 900px / 宽屏 1100px / 满屏」实时切换（记入 localStorage，窄屏自动铺满）；
 *   - 兼容微信内置浏览器、iOS Safari、Android WebView：不使用 `color-mix()`，全量安全区与防横滚处理，
 *     内联脚本纯 ES5 语法，剪贴板在 `file://` 与 HTTP 局域网下自动降级复制；
 *   - 安全红线：所有纯文本均经 `escapeHtml` 转义，链接仅放行 `http:`/`https:`/`mailto:`，脚本绝不拼动态内容。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CanvasDoc, CanvasNode, CanvasNodeKind, CanvasNodeStatus, MessageBlock, UiMessage } from "../protocol.js";
import type { ShareSnapshot } from "./share-store.js";

const HANDOFF_OPEN_RE = /<pop-handoff\b([^>]*)>/;
const HANDOFF_CLOSE = "</pop-handoff>";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ASSET_ROOTS = [
	resolve(HERE, "../../web/public"),
	resolve(HERE, "../../web/dist"),
	resolve(HERE, "../../../web/public"),
	resolve(HERE, "../../../web/dist"),
];

const FALLBACK_BRAND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#2563eb"/><text x="32" y="42" text-anchor="middle" fill="#fff" font-family="sans-serif" font-size="30" font-weight="700">P</text></svg>`;

const svgDataUriCache = new Map<string, string | null>();

function readSvgAsDataUri(relPath: string): string | null {
	if (svgDataUriCache.has(relPath)) return svgDataUriCache.get(relPath) ?? null;
	for (const root of WEB_ASSET_ROOTS) {
		const full = resolve(root, relPath);
		if (!existsSync(full)) continue;
		try {
			const buf = readFileSync(full);
			const uri = `data:image/svg+xml;base64,${buf.toString("base64")}`;
			svgDataUriCache.set(relPath, uri);
			return uri;
		} catch {
			// 读失败则继续尝试下一个候选目录
		}
	}
	svgDataUriCache.set(relPath, null);
	return null;
}

function brandLogoDataUri(): string {
	return (
		readSvgAsDataUri("favicon.svg") ??
		`data:image/svg+xml;base64,${Buffer.from(FALLBACK_BRAND_SVG, "utf8").toString("base64")}`
	);
}

function engineLogoDataUri(engine: string): string | null {
	const key = engine.trim().toLowerCase();
	if (!/^[a-z0-9_-]{1,24}$/.test(key)) return null;
	return readSvgAsDataUri(`icons/engines/${key}.svg`);
}

function renderEngineBadge(engine: string, label: string, extraClass = ""): string {
	const iconUri = engineLogoDataUri(engine);
	const iconHtml = iconUri
		? `<img class="agent-ico" src="${iconUri}" alt="" width="15" height="15" />`
		: `<span class="agent-dot" aria-hidden="true"></span>`;
	return `<span class="pill ${extraClass}">${iconHtml}<span>${escapeHtml(label)}</span></span>`;
}

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function safeHref(url: string): string | null {
	const trimmed = url.trim();
	if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
	return null;
}

function safeImageSrc(url: string): string | null {
	const trimmed = url.trim();
	if (/^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) return trimmed;
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	return null;
}

function decodeNumericEntities(value: string): string {
	return value.replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)));
}

function splitHandoffBlock(text: string): {
	handoff: { label: string; turns: string | null; body: string } | null;
	rest: string;
} {
	const open = HANDOFF_OPEN_RE.exec(text);
	if (!open) return { handoff: null, rest: text };
	const attrs = open[1] ?? "";
	const bodyStart = open.index + open[0].length;
	const closeAt = text.indexOf(HANDOFF_CLOSE, bodyStart);
	const rawBody = closeAt < 0 ? text.slice(bodyStart) : text.slice(bodyStart, closeAt);
	const rest = `${text.slice(0, open.index)}${closeAt < 0 ? "" : text.slice(closeAt + HANDOFF_CLOSE.length)}`.trim();
	const labelMatch = /label="([^"]*)"/.exec(attrs);
	const fromMatch = /from="([^"]*)"/.exec(attrs);
	const turnsMatch = /turns="(\d+)"/.exec(attrs);
	const label = decodeNumericEntities(labelMatch?.[1] ?? fromMatch?.[1] ?? "其它 Agent");
	return {
		handoff: {
			label,
			turns: turnsMatch?.[1] ?? null,
			body: rawBody.replace(/<\\\/pop-handoff>/g, HANDOFF_CLOSE).trim(),
		},
		rest,
	};
}

/** 行内 Markdown 渲染（所有片段先转义，再做受控替换） */
function renderInline(raw: string): string {
	const tokens: string[] = [];
	const stash = (html: string): string => {
		const idx = tokens.length;
		tokens.push(html);
		return `@@POPSHARE${idx}@@`;
	};

	// 1. 行内代码优先提取，避免内部符号被二次解析
	let work = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

	// 2. 图片 ![alt](src)
	work = work.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, src: string) => {
		const safe = safeImageSrc(src);
		if (!safe) return escapeHtml(`[图片: ${alt || "已省略"}]`);
		return stash(
			`<figure class="md-fig"><img src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}" loading="lazy" />${
				alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ""
			}</figure>`,
		);
	});

	// 3. 链接 [label](url)
	work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
		const safe = safeHref(url);
		if (!safe) return escapeHtml(label);
		return stash(
			`<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
		);
	});

	// 4. 转义其余所有文本
	work = escapeHtml(work);

	// 5. 裸露 http(s) 链接
	work = work.replace(
		/(^|[\s(（])(https?:\/\/[^\s<>"'）)]+)/g,
		(_m, prefix: string, url: string) =>
			`${prefix}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`,
	);

	// 6. 粗体 / 斜体 / 删除线
	work = work.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
	work = work.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
	work = work.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s).,，。！？；：]|$)/g, "$1<em>$2</em>");

	return work.replace(/@@POPSHARE(\d+)@@/g, (_m, idx: string) => tokens[Number(idx)] ?? "");
}

function isTableDivider(line: string): boolean {
	return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

/** 轻量安全 Markdown → HTML（块级 + 行内） */
export function renderMarkdownSafe(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";

		// Fenced 代码块
		const fence = /^(`{3,}|~{3,})\s*([\w.+-]*)\s*$/.exec(line);
		if (fence) {
			const marker = fence[1]!;
			const lang = fence[2] ?? "";
			const codeLines: string[] = [];
			i += 1;
			while (i < lines.length && !(lines[i] ?? "").startsWith(marker)) {
				codeLines.push(lines[i] ?? "");
				i += 1;
			}
			if (i < lines.length) i += 1;
			const langTag = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : "<span>code</span>";
			out.push(
				`<div class="code-wrap"><div class="code-head">${langTag}<button type="button" class="code-copy" data-copy>复制</button></div><pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`,
			);
			continue;
		}

		// 空行
		if (line.trim() === "") {
			i += 1;
			continue;
		}

		// 标题
		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			const level = heading[1]!.length;
			out.push(`<h${level}>${renderInline(heading[2]!)}</h${level}>`);
			i += 1;
			continue;
		}

		// 分隔线
		if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
			out.push("<hr />");
			i += 1;
			continue;
		}

		// 表格
		if (line.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? "")) {
			const headerCells = splitTableCells(line);
			i += 2;
			const rows: string[][] = [];
			while (i < lines.length && (lines[i] ?? "").trim() !== "" && (lines[i] ?? "").includes("|")) {
				rows.push(splitTableCells(lines[i] ?? ""));
				i += 1;
			}
			const thead = `<thead><tr>${headerCells.map((c) => `<th>${renderInline(c)}</th>`).join("")}</tr></thead>`;
			const tbody =
				rows.length > 0
					? `<tbody>${rows
							.map((r) => `<tr>${headerCells.map((_h, idx) => `<td>${renderInline(r[idx] ?? "")}</td>`).join("")}</tr>`)
							.join("")}</tbody>`
					: "";
			out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
			continue;
		}

		// 引用块
		if (/^\s*>\s?/.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
				quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
				i += 1;
			}
			out.push(`<blockquote>${renderMarkdownSafe(quoteLines.join("\n"))}</blockquote>`);
			continue;
		}

		// 无序列表
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInline((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))}</li>`);
				i += 1;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}

		// 有序列表
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInline((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i += 1;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}

		// 普通段落
		const para: string[] = [];
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!/^(`{3,}|~{3,})/.test(lines[i] ?? "") &&
			!/^#{1,6}\s+/.test(lines[i] ?? "") &&
			!/^\s*>\s?/.test(lines[i] ?? "") &&
			!/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
			!/^\s*\d+\.\s+/.test(lines[i] ?? "")
		) {
			para.push(lines[i] ?? "");
			i += 1;
		}
		out.push(`<p>${para.map((l) => renderInline(l)).join("<br />")}</p>`);
	}

	return out.join("\n");
}

function formatDateTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderUserText(text: string): string {
	const { handoff, rest } = splitHandoffBlock(text);
	const parts: string[] = [];
	if (handoff) {
		const summary = handoff.turns
			? `带入了来自 ${handoff.label} 的 ${handoff.turns} 轮对话记录`
			: `带入了来自 ${handoff.label} 的对话记录`;
		parts.push(
			`<details class="handoff-card"><summary><span class="sum-caret" aria-hidden="true">▸</span><span>📎 ${escapeHtml(summary)}</span></summary><pre class="handoff-body">${escapeHtml(handoff.body)}</pre></details>`,
		);
	}
	if (rest) {
		const images: Array<{ alt: string; src: string }> = [];
		const stripped = rest
			.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt: string, src: string) => {
				const safe = safeImageSrc(src);
				if (!safe) return full;
				images.push({ alt, src: safe });
				return "";
			})
			.trim();
		if (stripped) {
			const linked = escapeHtml(stripped).replace(
				/(https?:\/\/[^\s<>"'）)]+)/g,
				'<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>',
			);
			parts.push(`<div class="user-text">${linked}</div>`);
		}
		if (images.length > 0) {
			parts.push(
				`<div class="user-images">${images
					.map(
						(img) =>
							`<img src="${escapeHtml(img.src)}" alt="${escapeHtml(img.alt)}" title="${escapeHtml(img.alt)}" loading="lazy" />`,
					)
					.join("")}</div>`,
			);
		}
	}
	return parts.join("\n");
}

function renderBlock(role: UiMessage["role"], block: MessageBlock): string {
	if (block.kind === "text") {
		if (role === "user") return renderUserText(block.text);
		return `<div class="md">${renderMarkdownSafe(block.text)}</div>`;
	}
	if (block.kind === "thinking") {
		return `<details class="blk-thinking"><summary><span class="sum-caret" aria-hidden="true">▸</span><span>💭 思考过程（${block.text.length.toLocaleString()} 字）</span></summary><pre>${escapeHtml(block.text)}</pre></details>`;
	}
	if (block.kind === "tool") {
		const statusLabel =
			block.status === "ok"
				? "成功"
				: block.status === "failed"
					? "失败"
					: block.status === "interrupted"
						? "中断"
						: "运行中";
		const statusClass = `tool-st-${block.status}`;
		const args = block.argsFull || block.argsSummary;
		return `<details class="blk-tool" data-tool><summary><span class="sum-caret" aria-hidden="true">▸</span><span class="tool-name">🔧 ${escapeHtml(block.name)}</span><span class="tool-args">${escapeHtml(block.argsSummary)}</span><span class="tool-st ${statusClass}">${statusLabel}${block.exitCode !== undefined ? ` (${block.exitCode})` : ""}</span></summary><div class="tool-body">${
			args ? `<div class="tool-sec"><div class="tool-sec-label">参数</div><pre>${escapeHtml(args)}</pre></div>` : ""
		}${
			block.outputExcerpt
				? `<div class="tool-sec"><div class="tool-sec-label">输出${block.truncated ? "（已截断）" : ""}</div><pre>${escapeHtml(block.outputExcerpt)}</pre></div>`
				: ""
		}</div></details>`;
	}
	return `<div class="blk-error"><strong>${escapeHtml(block.code)}</strong> ${escapeHtml(block.message)}</div>`;
}

const KIND_ICON: Record<CanvasNodeKind, string> = {
	task: "▸",
	milestone: "🏁",
	risk: "⚠️",
	doc: "📄",
	decision: "🧭",
};

const STATUS_LABEL: Record<CanvasNodeStatus, string> = {
	todo: "待办",
	doing: "进行中",
	done: "已完成",
	blocked: "阻塞",
};

function renderCanvasNode(node: CanvasNode, depsByTarget: Map<string, string[]>, titleById: Map<string, string>): string {
	const icon = KIND_ICON[node.kind ?? "task"] ?? "▸";
	const deps = depsByTarget.get(node.id) ?? [];
	const depText =
		deps.length > 0 ? `<div class="cv-deps">依赖：${deps.map((id) => escapeHtml(titleById.get(id) ?? id)).join("、")}</div>` : "";
	const detailHtml = node.detail
		? `<div class="cv-detail">${escapeHtml(node.detail).replace(/\n/g, "<br />")}</div>`
		: "";
	const subHtml =
		node.sub && node.sub.nodes.length > 0
			? `<ul class="cv-sub">${node.sub.nodes
					.map(
						(child) =>
							`<li class="cv-st-${child.status}"><span class="cv-badge">${STATUS_LABEL[child.status]}</span>${escapeHtml(child.title)}</li>`,
					)
					.join("")}</ul>`
			: "";
	return `<div class="cv-node cv-kind-${node.kind ?? "task"} cv-st-${node.status}"><div class="cv-node-head"><span class="cv-title">${icon} ${escapeHtml(node.title)}</span><span class="cv-badge">${STATUS_LABEL[node.status]}</span></div>${detailHtml}${depText}${subHtml}</div>`;
}

function renderCanvasSection(canvas: CanvasDoc): string {
	if (canvas.nodes.length === 0) return "";
	const doneCount = canvas.nodes.filter((n) => n.status === "done").length;
	const titleById = new Map(canvas.nodes.map((n) => [n.id, n.title]));
	const depsByTarget = new Map<string, string[]>();
	for (const edge of canvas.edges) {
		const list = depsByTarget.get(edge.to) ?? [];
		list.push(edge.from);
		depsByTarget.set(edge.to, list);
	}
	return `<section class="canvas-sec"><details open><summary class="canvas-head"><span class="canvas-head-l"><span class="sum-caret" aria-hidden="true">▸</span><span>🗺️ 计划画布：${escapeHtml(canvas.goal)}</span></span><span class="canvas-stat">${doneCount} / ${canvas.nodes.length} 已完成</span></summary><div class="cv-grid">${canvas.nodes
		.map((node) => renderCanvasNode(node, depsByTarget, titleById))
		.join("")}</div></details></section>`;
}

export function renderShareHtml(
	snapshot: ShareSnapshot,
	mode: { offlineDownload?: boolean } = {},
): string {
	const brandUri = brandLogoDataUri();
	const heroAgentBadge = renderEngineBadge(snapshot.engine, snapshot.engineLabel, "pill-hero-agent");
	const userTurns = snapshot.messages.filter((m) => m.role === "user" && !m.steer).length;
	const hasTools = snapshot.messages.some((m) => m.blocks.some((b) => b.kind === "tool"));
	const expiryLabel = mode.offlineDownload
		? "离线单文件副本"
		: snapshot.expiresAt === null
			? "长期有效（可随时撤销）"
			: `有效期至 ${formatDateTime(snapshot.expiresAt)}`;

	const messageHtml = snapshot.messages
		.map((message, index) => {
			const next = snapshot.messages[index + 1];
			const blocksHtml = message.blocks.map((block) => renderBlock(message.role, block)).join("\n");
			const headHtml =
				message.role === "assistant"
					? `<header class="msg-head">${
							message.carriedFrom
								? renderEngineBadge(message.carriedFrom.engine, message.carriedFrom.label, "pill-carried")
								: renderEngineBadge(snapshot.engine, snapshot.engineLabel, "pill-engine")
						}${message.model ? `<span class="msg-model">${escapeHtml(message.model)}</span>` : ""}${
							message.stopped ? `<span class="pill pill-warn">已停止</span>` : ""
						}<span class="msg-time">${formatDateTime(message.endedAt ?? message.ts)}</span></header>`
					: `<header class="msg-head msg-head-user">${message.steer ? `<span class="pill pill-warn">插队</span>` : ""}<span class="msg-time">${formatDateTime(message.ts)}</span></header>`;

			const article = `<article class="msg msg-${message.role}${message.carriedFrom ? " msg-carried" : ""}">${headHtml}<div class="msg-bubble">${blocksHtml}</div></article>`;

			const showDivider =
				Boolean(message.carriedFrom) && (!next || next.carriedFrom?.engine !== message.carriedFrom?.engine);
			if (!showDivider || !message.carriedFrom) return article;

			const dividerText = next?.carriedFrom
				? `🌿 以上来自 ${message.carriedFrom.label} · 以下来自 ${next.carriedFrom.label}`
				: `🌿 以上来自 ${message.carriedFrom.label}（分叉带入） · 以下由 ${snapshot.engineLabel} 继续`;
			return `${article}\n<div class="handoff-divider"><span>${escapeHtml(dividerText)}</span></div>`;
		})
		.join("\n");

	const canvasHtml = snapshot.canvas ? renderCanvasSection(snapshot.canvas) : "";

	return `<!doctype html>
<html lang="zh-CN" data-layout="standard">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="format-detection" content="telephone=no, email=no" />
<meta name="robots" content="noindex, nofollow" />
<link rel="icon" type="image/svg+xml" href="${brandUri}" />
<title>${escapeHtml(snapshot.title)} · ${escapeHtml(snapshot.engineLabel)} · PopAgent</title>
<style>
:root{
	--page-max:900px;
	--bg:#f6f8fb;
	--bg-card:#ffffff;
	--bg-muted:#f1f5f9;
	--hero-bg:linear-gradient(135deg,#eef5ff 0%,#ffffff 55%,#f4f7ff 100%);
	--text:#0f172a;
	--text-dim:#475569;
	--border:#e2e8f0;
	--accent:#2563eb;
	--accent-soft:rgba(37,99,235,0.09);
	--accent-border:rgba(37,99,235,0.28);
	--user-bg:#eff6ff;
	--user-border:#bfdbfe;
	--code-bg:#0f172a;
	--code-text:#e2e8f0;
	--ok:#15803d;
	--ok-border:rgba(21,128,61,0.34);
	--warn:#b45309;
	--warn-border:rgba(180,83,9,0.36);
	--err:#b91c1c;
	--err-soft:rgba(185,28,28,0.08);
	--err-border:rgba(185,28,28,0.34);
}
[data-theme="dark"]{
	--bg:#0b1120;
	--bg-card:#111827;
	--bg-muted:#1e293b;
	--hero-bg:linear-gradient(135deg,#13213e 0%,#111827 58%,#172033 100%);
	--text:#f1f5f9;
	--text-dim:#94a3b8;
	--border:#243044;
	--accent:#60a5fa;
	--accent-soft:rgba(96,165,250,0.14);
	--accent-border:rgba(96,165,250,0.34);
	--user-bg:#172554;
	--user-border:#1e40af;
	--code-bg:#020617;
	--code-text:#e2e8f0;
	--ok:#4ade80;
	--ok-border:rgba(74,222,128,0.34);
	--warn:#fbbf24;
	--warn-border:rgba(251,191,36,0.36);
	--err:#f87171;
	--err-soft:rgba(248,113,113,0.12);
	--err-border:rgba(248,113,113,0.36);
}
[data-layout="standard"]{--page-max:900px}
[data-layout="wide"]{--page-max:1100px}
[data-layout="full"]{--page-max:100%}
*{box-sizing:border-box}
html,body{margin:0;padding:0;overflow-x:hidden;-webkit-text-size-adjust:100%}
body{background:var(--bg);color:var(--text);font:14.5px/1.68 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
a{color:var(--accent);text-decoration:none;word-break:break-all}
a:hover{text-decoration:underline}
button{-webkit-tap-highlight-color:transparent;touch-action:manipulation}
.wrap{width:100%;max-width:var(--page-max);margin:0 auto;padding:18px 18px 64px;padding-left:max(18px,env(safe-area-inset-left));padding-right:max(18px,env(safe-area-inset-right));padding-bottom:max(64px,env(safe-area-inset-bottom));transition:max-width .18s ease}
.hero{background:var(--hero-bg);border:1px solid var(--border);border-radius:16px;padding:16px 18px;margin-bottom:18px;box-shadow:0 1px 3px rgba(15,23,42,0.04)}
.hero-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding-bottom:12px;margin-bottom:12px;border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.hero h1{margin:0 0 8px;font-size:20px;line-height:1.35;word-break:break-word;overflow-wrap:break-word}
.meta{display:flex;flex-wrap:wrap;gap:6px 10px;font-size:12.5px;color:var(--text-dim);align-items:center}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:500;background:var(--bg-muted);color:var(--text-dim);border:1px solid var(--border);line-height:1.4;max-width:100%}
.pill-engine,.pill-carried,.pill-hero-agent{color:var(--accent);border-color:var(--accent-border);background:var(--accent-soft)}
.pill-hero-agent{font-weight:600;padding:2px 10px}
.pill-warn{color:var(--warn);border-color:var(--warn-border)}
.agent-ico{width:15px;height:15px;border-radius:4px;display:block;flex:none}
.agent-dot{width:7px;height:7px;border-radius:50%;background:var(--accent);display:inline-block;flex:none}
.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.seg{display:inline-flex;align-items:center;background:var(--bg-muted);border:1px solid var(--border);border-radius:9px;padding:2px;gap:2px}
.seg-btn{cursor:pointer;border:none;background:transparent;color:var(--text-dim);border-radius:7px;padding:4px 9px;font:inherit;font-size:12px;line-height:1.25;white-space:nowrap}
.seg-btn:hover{color:var(--text)}
.seg-btn.is-on{background:var(--bg-card);color:var(--accent);font-weight:600;box-shadow:0 1px 2px rgba(15,23,42,0.08)}
.btn{cursor:pointer;border:1px solid var(--border);background:var(--bg-card);color:var(--text);border-radius:8px;padding:5px 10px;font:inherit;font-size:12px;line-height:1.3;white-space:nowrap}
.btn:hover{border-color:var(--accent);color:var(--accent)}
details>summary{list-style:none}
details>summary::-webkit-details-marker{display:none}
.sum-caret{display:inline-block;font-size:11px;opacity:.7;transition:transform .14s ease;flex:none}
details[open]>summary .sum-caret{transform:rotate(90deg)}
.canvas-sec{background:var(--bg-card);border:1px solid var(--border);border-radius:14px;padding:12px 16px;margin-bottom:18px}
.canvas-head{cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600;font-size:14px}
.canvas-head-l{display:flex;align-items:center;gap:6px;min-width:0;word-break:break-word}
.canvas-stat{flex:none;font-size:12px;color:var(--text-dim);font-weight:400}
.cv-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;margin-top:12px}
.cv-node{border:1px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--bg);min-width:0}
.cv-node.cv-st-done{border-color:var(--ok-border)}
.cv-node.cv-kind-risk{border-color:var(--warn-border)}
.cv-node-head{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;font-weight:600;font-size:13px;word-break:break-word}
.cv-badge{flex:none;font-size:11px;padding:1px 6px;border-radius:999px;background:var(--bg-muted);color:var(--text-dim);font-weight:500}
.cv-st-done .cv-badge{color:var(--ok)}.cv-st-doing .cv-badge{color:var(--accent)}.cv-st-blocked .cv-badge{color:var(--err)}
.cv-detail,.cv-deps{margin-top:6px;font-size:12px;color:var(--text-dim);line-height:1.5;word-break:break-word}
.cv-sub{margin:8px 0 0;padding-left:16px;font-size:12px;color:var(--text-dim)}.cv-sub li{margin:2px 0}.cv-sub .cv-badge{margin-right:6px}
.messages{display:flex;flex-direction:column;gap:14px}
.msg{display:flex;flex-direction:column;gap:5px;min-width:0}
.msg-user{align-items:flex-end}
.msg-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:12px;color:var(--text-dim);padding:0 4px}
.msg-model{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;opacity:.85;word-break:break-all}
.msg-time{font-size:11.5px;opacity:.75}
.msg-bubble{max-width:100%;min-width:0;border-radius:14px;padding:12px 16px;border:1px solid var(--border);background:var(--bg-card);overflow-wrap:break-word;word-break:break-word}
.msg-user .msg-bubble{max-width:86%;background:var(--user-bg);border-color:var(--user-border)}
.user-text{white-space:pre-wrap;word-break:break-word}
.user-images{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.user-images img,.md-fig img{max-width:100%;height:auto;max-height:420px;border-radius:8px;border:1px solid var(--border);display:block}
.md-fig{margin:10px 0}.md-fig figcaption{font-size:12px;color:var(--text-dim);margin-top:4px}
.md>:first-child{margin-top:0}.md>:last-child{margin-bottom:0}
.md h1,.md h2,.md h3,.md h4{margin:14px 0 6px;line-height:1.35}
.md h1{font-size:1.28em}.md h2{font-size:1.16em}.md h3{font-size:1.05em}
.md p{margin:8px 0}.md ul,.md ol{margin:8px 0;padding-left:20px}.md li{margin:3px 0}
.md blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid var(--accent);background:var(--bg-muted);border-radius:0 8px 8px 0;color:var(--text-dim)}
.md code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.88em;background:var(--bg-muted);padding:1px 5px;border-radius:4px;word-break:break-word}
.code-wrap{margin:10px 0;border-radius:10px;overflow:hidden;border:1px solid var(--border);background:var(--code-bg);color:var(--code-text);max-width:100%}
.code-head{display:flex;justify-content:space-between;align-items:center;padding:5px 10px;font-size:11.5px;color:#94a3b8;border-bottom:1px solid rgba(255,255,255,.08)}
.code-copy{cursor:pointer;border:1px solid rgba(255,255,255,.18);background:transparent;color:#cbd5e1;border-radius:6px;padding:2px 9px;font-size:11.5px}
.code-copy:hover{border-color:#60a5fa;color:#fff}
.code-wrap pre{margin:0;padding:10px 12px;overflow-x:auto;-webkit-overflow-scrolling:touch;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}
.code-wrap pre code{background:none;padding:0;color:inherit;word-break:normal;white-space:pre}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:10px 0;max-width:100%}
table{border-collapse:collapse;width:100%;font-size:13px;min-width:320px}
th,td{border:1px solid var(--border);padding:6px 10px;text-align:left;vertical-align:top}
th{background:var(--bg-muted)}
.blk-thinking,.blk-tool,.handoff-card{margin:8px 0;border:1px solid var(--border);border-radius:10px;background:var(--bg);max-width:100%}
.blk-thinking summary,.blk-tool summary,.handoff-card summary{cursor:pointer;padding:7px 10px;font-size:12.5px;color:var(--text-dim);display:flex;align-items:center;gap:7px;min-width:0}
.blk-thinking pre,.handoff-body,.tool-body pre{margin:0;padding:8px 10px;border-top:1px solid var(--border);font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word;max-height:360px;overflow:auto;-webkit-overflow-scrolling:touch;color:var(--text-dim)}
.tool-name{font-weight:600;color:var(--text);flex:none}
.tool-args{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.tool-st{flex:none;font-size:11.5px;font-weight:500}.tool-st-ok{color:var(--ok)}.tool-st-failed{color:var(--err)}.tool-st-interrupted{color:var(--warn)}
.tool-sec-label{padding:5px 10px 0;font-size:11px;color:var(--text-dim);font-weight:600;border-top:1px solid var(--border)}
.tool-sec pre{border-top:none}
.blk-error{margin:8px 0;padding:8px 12px;border-radius:8px;border:1px solid var(--err-border);background:var(--err-soft);color:var(--err);font-size:13px}
.handoff-divider{display:flex;align-items:center;gap:10px;margin:8px 0;color:var(--text-dim);font-size:12px}
.handoff-divider::before,.handoff-divider::after{content:"";flex:1;height:1px;background:var(--border)}
.handoff-divider span{padding:2px 10px;border-radius:999px;border:1px solid var(--border);background:var(--bg-card);text-align:center}
.foot{margin-top:32px;text-align:center;font-size:12px;color:var(--text-dim);display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap}
.foot-logo{width:16px;height:16px;border-radius:4px;display:block}
.back-top{position:fixed;right:max(14px,env(safe-area-inset-right));bottom:max(18px,env(safe-area-inset-bottom));width:38px;height:38px;border-radius:999px;border:1px solid var(--border);background:var(--bg-card);color:var(--text);font-size:16px;line-height:1;cursor:pointer;box-shadow:0 4px 14px rgba(15,23,42,0.14);opacity:0;pointer-events:none;transition:opacity .18s ease}
.back-top.is-show{opacity:1;pointer-events:auto}
@media (max-width:760px){
	.layout-seg{display:none}
}
@media (max-width:640px){
	body{font-size:15px}
	.wrap{padding:10px 10px 56px;padding-left:max(10px,env(safe-area-inset-left));padding-right:max(10px,env(safe-area-inset-right));padding-bottom:max(56px,env(safe-area-inset-bottom))}
	.hero{padding:12px 13px;border-radius:12px;margin-bottom:12px}
	.hero-bar{padding-bottom:10px;margin-bottom:10px;gap:8px}
	.hero h1{font-size:17px}
	.btn{padding:5px 9px;font-size:12px}
	.canvas-sec{padding:10px 12px;border-radius:12px;margin-bottom:12px}
	.cv-grid{grid-template-columns:1fr}
	.messages{gap:11px}
	.msg-bubble{padding:10px 12px;border-radius:12px}
	.msg-user .msg-bubble{max-width:94%}
	.code-wrap pre{font-size:12px;padding:9px 10px}
}
@media print{.toolbar,.code-copy,.back-top{display:none!important}.wrap{max-width:none!important;padding:0}}
</style>
</head>
<body>
<div class="wrap">
	<header class="hero">
		<div class="hero-bar">
			<div class="brand">
				${heroAgentBadge}
			</div>
			<div class="toolbar">
				<div class="seg layout-seg" role="group" aria-label="页面布局宽度">
					<button type="button" class="seg-btn is-on" data-layout-btn="standard" title="标准宽度（900px）">标准</button>
					<button type="button" class="seg-btn" data-layout-btn="wide" title="宽屏（1100px）">宽屏</button>
					<button type="button" class="seg-btn" data-layout-btn="full" title="满屏铺满（100%）">满屏</button>
				</div>
				${hasTools ? `<button type="button" class="btn" id="toggle-tools">展开工具</button>` : ""}
				<button type="button" class="btn" id="toggle-theme">深色</button>
			</div>
		</div>
		<h1>${escapeHtml(snapshot.title)}</h1>
		<div class="meta">
			${snapshot.workspaceName ? `<span class="pill">📁 ${escapeHtml(snapshot.workspaceName)}</span>` : ""}
			<span>${userTurns} 轮对话 · ${snapshot.messages.length} 条消息</span>
			<span>· ${formatDateTime(snapshot.createdAt)}</span>
			<span>· ${escapeHtml(expiryLabel)}</span>
		</div>
	</header>
	${canvasHtml}
	<main class="messages">${messageHtml}</main>
	<footer class="foot">
		<img class="foot-logo" src="${brandUri}" alt="" width="16" height="16" />
		<span>由 PopAgent（${escapeHtml(snapshot.engineLabel)}）生成的只读会话快照 · 仅作展示，不含工作台权限</span>
	</footer>
</div>
<button type="button" class="back-top" id="back-top" aria-label="回到顶部" title="回到顶部">↑</button>
<script>
(function(){
	var root=document.documentElement;
	function readStore(k){try{return window.localStorage.getItem(k);}catch(e){return null;}}
	function writeStore(k,v){try{window.localStorage.setItem(k,v);}catch(e){}}

	// 1. 浅色 / 深色主题
	var themeBtn=document.getElementById("toggle-theme");
	function applyTheme(t){
		root.setAttribute("data-theme",t);
		if(themeBtn)themeBtn.textContent=t==="dark"?"浅色":"深色";
	}
	var savedTheme=readStore("pop-share-theme");
	if(savedTheme==="dark"||savedTheme==="light"){
		applyTheme(savedTheme);
	}else if(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches){
		applyTheme("dark");
	}else{
		applyTheme("light");
	}
	if(themeBtn){
		themeBtn.addEventListener("click",function(){
			var next=root.getAttribute("data-theme")==="dark"?"light":"dark";
			applyTheme(next);
			writeStore("pop-share-theme",next);
		});
	}

	// 2. 布局宽度：标准(900px) / 宽屏(1100px) / 满屏(100%)
	var layoutBtns=document.querySelectorAll("[data-layout-btn]");
	function applyLayout(mode){
		if(mode!=="standard"&&mode!=="wide"&&mode!=="full")mode="standard";
		root.setAttribute("data-layout",mode);
		for(var i=0;i<layoutBtns.length;i++){
			var b=layoutBtns[i];
			var on=b.getAttribute("data-layout-btn")===mode;
			if(on){b.classList.add("is-on");b.setAttribute("aria-pressed","true");}
			else{b.classList.remove("is-on");b.setAttribute("aria-pressed","false");}
		}
	}
	applyLayout(readStore("pop-share-layout")||"standard");
	for(var j=0;j<layoutBtns.length;j++){
		layoutBtns[j].addEventListener("click",function(){
			var m=this.getAttribute("data-layout-btn")||"standard";
			applyLayout(m);
			writeStore("pop-share-layout",m);
		});
	}

	// 3. 展开 / 收起全部工具
	var toolsBtn=document.getElementById("toggle-tools");
	if(toolsBtn){
		var expanded=false;
		toolsBtn.addEventListener("click",function(){
			expanded=!expanded;
			var list=document.querySelectorAll("details[data-tool]");
			for(var k=0;k<list.length;k++)list[k].open=expanded;
			toolsBtn.textContent=expanded?"收起工具":"展开工具";
		});
	}

	// 4. 代码块复制（clipboard 不可用时降级 execCommand，兼容离线 file:// 与 HTTP 局域网）
	function copyText(text,done){
		if(navigator.clipboard&&navigator.clipboard.writeText){
			navigator.clipboard.writeText(text).then(done,function(){fallbackCopy(text,done);});
			return;
		}
		fallbackCopy(text,done);
	}
	function fallbackCopy(text,done){
		try{
			var ta=document.createElement("textarea");
			ta.value=text;
			ta.setAttribute("readonly","");
			ta.style.position="fixed";
			ta.style.top="-9999px";
			document.body.appendChild(ta);
			ta.select();
			document.execCommand("copy");
			document.body.removeChild(ta);
			done();
		}catch(e){}
	}
	var copyBtns=document.querySelectorAll("[data-copy]");
	for(var c=0;c<copyBtns.length;c++){
		copyBtns[c].addEventListener("click",function(){
			var btn=this;
			var wrap=btn.parentNode&&btn.parentNode.parentNode;
			var code=wrap&&wrap.querySelector("pre code");
			if(!code)return;
			copyText(code.textContent||"",function(){
				var old=btn.textContent;
				btn.textContent="已复制";
				setTimeout(function(){btn.textContent=old;},1400);
			});
		});
	}

	// 5. 回到顶部悬浮按钮
	var topBtn=document.getElementById("back-top");
	if(topBtn){
		window.addEventListener("scroll",function(){
			var y=window.pageYOffset||document.documentElement.scrollTop||0;
			if(y>420)topBtn.classList.add("is-show");
			else topBtn.classList.remove("is-show");
		},{passive:true});
		topBtn.addEventListener("click",function(){
			try{window.scrollTo({top:0,behavior:"smooth"});}catch(e){window.scrollTo(0,0);}
		});
	}
})();
</script>
</body>
</html>`;
}

/** 分享链接不存在 / 已撤销 / 已过期时的公开提示页（404 / 410） */
export function renderShareUnavailableHtml(status: "not_found" | "expired"): string {
	const brandUri = brandLogoDataUri();
	const title = status === "expired" ? "分享链接已过期" : "分享链接不存在或已撤销";
	const desc =
		status === "expired"
			? "这个会话分享链接已超过有效期，如需查看请联系分享者重新生成。"
			: "链接可能已被分享者撤销，或地址填写有误。";
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex, nofollow" />
<link rel="icon" type="image/svg+xml" href="${brandUri}" />
<title>${title} · PopAgent</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f8fb;color:#0f172a;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;padding:20px}
.box{max-width:420px;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 24px;text-align:center}
.logo{width:40px;height:40px;border-radius:10px;margin:0 auto 12px;display:block}
h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#475569;font-size:14px}
</style>
</head>
<body><div class="box"><img class="logo" src="${brandUri}" alt="PopAgent" width="40" height="40" /><h1>🔗 ${title}</h1><p>${desc}</p></div></body>
</html>`;
}
