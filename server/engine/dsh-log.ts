/**
 * DSH 会话日志（v4）的只读解析 —— 侧栏标题、历史回放、token 统计都靠它。
 *
 * 为什么必须自己读文件：ACP 明确不支持 `session/load`（不回放历史），
 * 所以「打开一条历史会话」只能读 DSH 自己落盘的日志。这里只**读**，从不写。
 *
 * 布局（dsh 0.2.0-rc.2，实测）：
 *   <DSH_HOME>/sessions/<projectKey(cwd)>/session-<uuid>/session.v4.jsonl.zstd
 * 每个写批次追加**一个 zstd 帧** → 必须多帧解压（`zstdDecompressSync` 只解首帧）。
 * 帧内是 JSONL：第一行 `{type:"session",version:4,id,cwd,createdAt…}`，之后逐行事件
 * `{type, seq, time, data}`。
 *
 * 事件面（v4 实测，只列 UI 用得到的）：
 *   user/message      data:{content:[{type:"text",text}], source:{kind}, id}
 *   assistant/message data:{turn,step,message:{role,content:[reasoning|text|tool-call],id},usage,stream}
 *   tool/result       data:{turn,step,message:{toolCallId,content:[{type:"text",text}],isError}}
 *   session/title     data:{title,source}
 *   turn/start|end、step/start|end、session 等结构性事件（不进 UI）
 *
 * ⚠️ `user/message` 里大量是**系统注入**（runtime-context / skill-catalog / goal …）：
 * 只有 `source.kind === "user"` 才是真的用户发言，其余一律不进对话区、也不拿来取标题。
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

type DshLogEvent = {
	type: string;
	seq?: number;
	time?: number;
	data?: Record<string, unknown>;
};

type DshSessionHeader = {
	id?: string;
	cwd?: string;
	createdAt?: number;
	version?: number;
	[key: string]: unknown;
};

export type DshSessionLog = { header: DshSessionHeader | null; events: DshLogEvent[] };

/** projectKey(cwd) —— 镜像 DSH 的会话目录命名：分隔符 → "-"，其它非法字符 → ~XXXX（大写 hex） */
export function projectKey(cwd: string): string {
	let readable = "";
	let separatorRun = false;
	for (let i = 0; i < cwd.length; i += 1) {
		const code = cwd.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch === "/" || ch === "\\" || ch === ":") {
			if (!separatorRun) readable += "-";
			separatorRun = true;
		} else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
			readable += ch;
			separatorRun = false;
		} else {
			readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
			separatorRun = false;
		}
	}
	return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

/** 多帧 zstd 解压：按魔数切帧；切错了就向后合并重试（数据体里可能误命中魔数） */
function zstdDecompressAll(buf: Buffer): string {
	const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
	const starts: number[] = [];
	for (let i = 0; i + 4 <= buf.length; i += 1) {
		if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) {
			starts.push(i);
		}
	}
	let out = "";
	let index = 0;
	while (index < starts.length) {
		const from = starts[index];
		let next = index + 1;
		let decompressed: Buffer | null = null;
		while (next <= starts.length) {
			const to = next < starts.length ? starts[next] : buf.length;
			try {
				decompressed = zstdDecompressSync(buf.subarray(from, to));
				break;
			} catch {
				next += 1;
			}
		}
		if (decompressed) {
			out += decompressed.toString("utf8");
			index = next;
		} else {
			index += 1;
		}
	}
	return out || buf.toString("utf8");
}

/** 读一个会话日志文件 → { header, events }（坏行跳过，不因为一行报废整份历史） */
export function readSessionLog(file: string): DshSessionLog {
	const raw = readFileSync(file);
	const text = file.endsWith(".zstd") ? zstdDecompressAll(raw) : raw.toString("utf8");
	let header: DshSessionHeader | null = null;
	const events: DshLogEvent[] = [];
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let value: Record<string, unknown>;
		try {
			value = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (value?.type === "session") {
			header = value as DshSessionHeader;
			continue;
		}
		if (typeof value?.type === "string") events.push(value as DshLogEvent);
	}
	return { header, events };
}

/** 只读文件头（第一帧的前几 KB）—— 扫侧栏时不必解整份日志 */
export function readSessionHeader(file: string): DshSessionHeader | null {
	if (!file.endsWith(".zstd")) {
		const text = readFileSync(file, "utf8");
		const first = text.split("\n").find((line) => line.trim() !== "");
		try {
			return first ? (JSON.parse(first) as DshSessionHeader) : null;
		} catch {
			return null;
		}
	}
	const handle = readFileSync(file);
	const chunk = handle.subarray(0, Math.min(handle.length, 16 * 1024));
	const text = zstdDecompressAll(chunk);
	const first = text.split("\n").find((line) => line.trim() !== "");
	try {
		return first ? (JSON.parse(first) as DshSessionHeader) : null;
	} catch {
		return null;
	}
}

/** 系统注入的 user/message？白名单铁律：`source.kind !== "user"` 一律不算用户发言 */
export function isInternalUserMessage(data: Record<string, unknown> | undefined): boolean {
	if (!data) return false;
	const source = data.source as { kind?: unknown } | undefined;
	if (source && typeof source.kind === "string") return source.kind !== "user";
	// 老版本没有 source：靠文本特征兜底
	const content = data.content as Array<{ type?: string; text?: string }> | undefined;
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) =>
			typeof block?.text === "string" &&
			(block.text.includes("<system-reminder>") ||
				block.text.includes("<goal_round") ||
				block.text.startsWith("Current runtime context") ||
				block.text.includes("Current DSH file policy:")),
	);
}

function textOf(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => {
			const item = block as { type?: string; text?: string };
			return item?.type === "text" && typeof item.text === "string" ? item.text : "";
		})
		.join("");
}

/** 会话标题：日志里最后一条 `session/title`（DSH 自己也会写 fallback 标题） */
export function sessionTitle(log: DshSessionLog): string | null {
	let title: string | null = null;
	for (const event of log.events) {
		if (event.type !== "session/title") continue;
		const value = (event.data as { title?: unknown } | undefined)?.title;
		if (typeof value === "string" && value.trim() !== "") title = value.trim();
	}
	return title;
}

/** 从 DSH v4 日志读取最新一条 `system/message`（模型实际收到的完整系统提示词） */
export function extractDshSystemPrompt(log: DshSessionLog): string | null {
	let latest: string | null = null;
	for (const event of log.events) {
		if (event.type !== "system/message") continue;
		const message = event.data?.message as { content?: unknown } | undefined;
		const text = textOf(message?.content).trim();
		if (text !== "") latest = text;
	}
	return latest;
}

/** 首条真实用户发言（标题兜底） */
export function firstUserText(log: DshSessionLog, maxChars = 30): string | null {
	for (const event of log.events) {
		if (event.type !== "user/message") continue;
		if (isInternalUserMessage(event.data)) continue;
		const text = textOf(event.data?.content).trim().replace(/\s+/g, " ");
		if (text !== "") return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
	}
	return null;
}

/** 按会话 id 找它的日志文件：优先用 cwd 直算目录，否则在 sessions 下一层找 */
export function locateSessionFile(sessionRoot: string, sessionId: string, cwd?: string): string | null {
	const candidates: string[] = [];
	const names = ["session.v4.jsonl.zstd", "session.jsonl.zstd"];
	if (cwd) for (const name of names) candidates.push(join(sessionRoot, projectKey(cwd), sessionId, name));
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	// cwd 未知（历史会话还没打开过）：扫一层
	let groups;
	try {
		groups = readdirSync(sessionRoot, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const group of groups) {
		if (!group.isDirectory()) continue;
		for (const name of names) {
			const candidate = join(sessionRoot, group.name, sessionId, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * 删掉一条会话在 DSH 自己存储里的目录（`<sessions>/<projectKey>/<sessionId>/`）。
 *
 * 用途只有一个：**模型目录探针**临时开的那条会话（见 catalog-probe.ts）别留在
 * DSH 的 web / tui 历史里。做法是先按 cwd 直算、再扫一层（与 locateSessionFile 同样的
 * 两条路径）—— 目录命名细节不对也知道要删哪个，删不掉就算了，侧栏还要按临时目录过滤。
 *
 * 返回 true = 真的删掉了。
 */
export function deleteDshSession(sessionRoot: string, sessionId: string, cwd?: string): boolean {
	if (!/^[A-Za-z0-9_-]{8,120}$/.test(sessionId)) return false;
	const groups: string[] = [];
	if (cwd) groups.push(projectKey(cwd));
	try {
		for (const entry of readdirSync(sessionRoot, { withFileTypes: true })) {
			if (entry.isDirectory() && !groups.includes(entry.name)) groups.push(entry.name);
		}
	} catch {
		return false;
	}
	let removed = false;
	for (const group of groups) {
		const dir = join(sessionRoot, group, sessionId);
		if (!existsSync(dir)) continue;
		try {
			rmSync(dir, { recursive: true, force: true });
			removed = true;
			// 组目录空了就一起删（DSH 自己也会留一堆空目录，但没必要再添一个）
			try {
				rmdirSync(join(sessionRoot, group));
			} catch {
				/* 还有别的会话在里头 */
			}
		} catch {
			/* 删不掉就算了 */
		}
	}
	return removed;
}

/** 将新派生的会话 id 追加进 `<DSH_HOME>/storages/workspace.json` 对应目录（尽力而为，不影响主流程） */
function registerDshWorkspaceSession(dshHome: string | undefined, cwd: string, sessionId: string): void {
	if (!dshHome) return;
	const file = join(dshHome, "storages", "workspace.json");
	if (!existsSync(file)) return;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as {
			tables?: { workspaces?: Record<string, { path?: string; sessionIds?: string[]; updatedAt?: string }> };
		};
		const workspaces = parsed.tables?.workspaces;
		if (!workspaces) return;
		let touched = false;
		for (const row of Object.values(workspaces)) {
			if (row.path?.trim() === cwd) {
				const ids = Array.isArray(row.sessionIds) ? row.sessionIds : [];
				if (!ids.includes(sessionId)) {
					row.sessionIds = [sessionId, ...ids];
					row.updatedAt = new Date().toISOString();
					touched = true;
				}
			}
		}
		if (touched) {
			const tmp = `${file}.tmp-${process.pid}`;
			writeFileSync(tmp, JSON.stringify(parsed, null, 2), "utf8");
			renameSync(tmp, file);
		}
	} catch {
		/* workspace.json 缺失或结构变化时侧栏仍会按会话目录兜底扫描 */
	}
}

/**
 * 按 DSH v4 事件日志格式截取 `[开头 .. 点击消息所在轮次的 turn/end]` 并写出新会话 `.v4.jsonl.zstd`：
 *   - 严格闭合到 `turn/end`（满足 `@deepseek-ai/dsh-session/invariant` 的 `openTurn === null` 校验）；
 *   - 移除 `session/end-seed` 并重排连续 `seq: 0..N-1`，header 设 `isSeeded: false, delegationDepth: 0`；
 *   - 写出后可直接由 `dsh --profile acp` 的原生 `session/resume` 接管续聊。
 */
export function forkDshSessionLog(input: {
	sessionRoot: string;
	dshHome?: string;
	sourceFile: string;
	sourceSessionId: string;
	cwd: string;
	leafUiMessageId?: string;
}): { sessionId: string; sessionFile: string } {
	const log = readSessionLog(input.sourceFile);
	if (log.events.length === 0) {
		throw new Error("这条会话还没有已落盘的对话事件，不能从它派生分支");
	}

	let turnEndIndex = -1;
	if (!input.leafUiMessageId) {
		for (let i = log.events.length - 1; i >= 0; i -= 1) {
			if (log.events[i]?.type === "turn/end") {
				turnEndIndex = i;
				break;
			}
		}
	} else {
		const rawId = input.leafUiMessageId.replace(/^[au]-/, "").trim();
		let matchedIndex = -1;
		for (let i = 0; i < log.events.length; i += 1) {
			const ev = log.events[i]!;
			if (ev.type === "assistant/message") {
				const msg = ev.data?.message as { id?: string } | undefined;
				const id = msg?.id ?? `a-${ev.seq ?? i}`;
				if (id === rawId || `a-${id}` === input.leafUiMessageId) {
					matchedIndex = i;
					break;
				}
			} else if (ev.type === "user/message" && !isInternalUserMessage(ev.data)) {
				const id = typeof ev.data?.id === "string" ? ev.data.id : `u-${ev.seq ?? i}`;
				if (id === rawId || `u-${id}` === input.leafUiMessageId) {
					matchedIndex = i;
					break;
				}
			}
		}
		if (matchedIndex < 0) {
			throw new Error("找不到要分叉的那条消息（会话可能尚未落盘）");
		}
		for (let i = matchedIndex; i < log.events.length; i += 1) {
			if (log.events[i]?.type === "turn/end") {
				turnEndIndex = i;
				break;
			}
		}
	}

	if (turnEndIndex < 0) {
		throw new Error("分叉点所在轮次尚未正常结束（缺少 turn/end），暂时不能分叉");
	}

	const now = Date.now();
	const forkedSessionId = `session-${randomUUID()}`;
	const rawPrefix = log.events.slice(0, turnEndIndex + 1);
	const seqMap = new Map<number, number>();
	const filtered: DshLogEvent[] = [];
	for (const ev of rawPrefix) {
		if (ev.type === "session/end-seed") continue;
		const nextSeq = filtered.length;
		if (typeof ev.seq === "number") seqMap.set(ev.seq, nextSeq);
		filtered.push({ ...ev, seq: nextSeq });
	}
	const forkedEvents: DshLogEvent[] = [];
	for (const ev of filtered) {
		const nextSeq = forkedEvents.length;
		if (ev.type === "session-log-deepseek/delivery-accepted" && ev.data && typeof ev.data === "object") {
			if (nextSeq === 0) continue;
			const oldThrough = typeof ev.data.throughSeq === "number" ? ev.data.throughSeq : nextSeq - 1;
			const mappedThrough = seqMap.get(oldThrough) ?? Math.min(oldThrough, nextSeq - 1);
			forkedEvents.push({
				...ev,
				seq: nextSeq,
				data: {
					...ev.data,
					sessionId: forkedSessionId,
					throughSeq: Math.max(0, Math.min(mappedThrough, nextSeq - 1)),
				},
			});
			continue;
		}
		forkedEvents.push(ev.seq === nextSeq ? ev : { ...ev, seq: nextSeq });
	}

	const version = typeof log.header?.version === "number" ? log.header.version : 4;
	const header: Record<string, unknown> = {
		type: "session",
		version,
		id: forkedSessionId,
		createdAt: now,
		cwd: input.cwd,
		isSeeded: false,
		delegationDepth: 0,
		...(typeof log.header?.agentPreset === "string" ? { agentPreset: log.header.agentPreset } : {}),
	};

	/**
	 * DSH `@deepseek-ai/dsh-session-persistence-jsonl` 与 `@deepseek-ai/dsh-acp` 双重硬性契约：
	 *   1. 第一个 Zstd 帧解压后必须严格只有一行 header JSON（`assertZstdHeaderFrame`）；
	 *   2. 事件批次必须作为独立的后续 Zstd 帧拼接，且所有帧开启 checksum（`ZSTD_c_checksumFlag = 1`）；
	 *   3. `@deepseek-ai/dsh-acp` 的 `resumeSession` 会拒绝任何带 `parentSession` 的会话（视作 subagent，`session is not resumable`），
	 *      因此顶层派生会话必须省略 `parentSession`、保持 `isSeeded: false`，并将 `delivery-accepted` 水印归属改写为新会话 id。
	 */
	const zstdOpts = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };
	const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), zstdOpts);
	const eventsFrame =
		forkedEvents.length > 0
			? zstdCompressSync(
					Buffer.from(`${forkedEvents.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8"),
					zstdOpts,
				)
			: Buffer.alloc(0);
	const compressed = eventsFrame.length > 0 ? Buffer.concat([headerFrame, eventsFrame]) : headerFrame;
	const targetFile = join(input.sessionRoot, projectKey(input.cwd), forkedSessionId, "session.v4.jsonl.zstd");
	mkdirSync(dirname(targetFile), { recursive: true });
	writeFileSync(targetFile, compressed);
	registerDshWorkspaceSession(input.dshHome, input.cwd, forkedSessionId);
	return { sessionId: forkedSessionId, sessionFile: targetFile };
}

/** 同步更新 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json` 里的标题投影（尽力而为） */
function syncDshProjCacheTitle(dshHome: string | undefined, sessionId: string, title: string, seq: number): void {
	if (!dshHome) return;
	const cacheDir = join(dshHome, "storages", "session_projcache", "sessions");
	const names = sessionId.startsWith("session-")
		? [`${sessionId}.json`, `${sessionId.slice("session-".length)}.json`]
		: [`${sessionId}.json`];
	for (const name of names) {
		const file = join(cacheDir, name);
		if (!existsSync(file)) continue;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as {
				record?: { rows?: Record<string, unknown> };
			};
			const rows = parsed.record?.rows;
			if (!rows || typeof rows !== "object") continue;
			const prev = rows.title;
			rows.title = {
				...(prev && typeof prev === "object" ? (prev as Record<string, unknown>) : { ver: 1 }),
				seq,
				val: title,
			};
			const tmp = `${file}.tmp-${process.pid}`;
			writeFileSync(tmp, JSON.stringify(parsed, null, 2), "utf8");
			renameSync(tmp, file);
		} catch {
			// 损坏的缓存直接删掉，让列表扫描退回读取 `.v4.jsonl.zstd` 里的真实 `session/title`
			try {
				rmSync(file, { force: true });
			} catch {
				/* 忽略清理失败 */
			}
		}
	}
}

/**
 * 原生改名：向 DSH v4 会话日志追加一条 `session/title` 事件帧，并同步投影缓存。
 *
 * 严格遵循 `@deepseek-ai/dsh-session-title` 不变量：
 *   - `source: { kind: "user" }` 时 `messageSeqs` 必须为空数组 `[]`（同时锁定标题，避免被 DSH 自动标题覆盖）；
 *   - `seq` 必须等于当前已有事件条数；`time` 单调不减；
 *   - `.zstd` 日志按多帧追加：压缩为一个开启 `ZSTD_c_checksumFlag` 的独立帧直接 `appendFileSync`，不重写历史帧。
 */
export function renameDshSession(input: {
	sessionRoot: string;
	dshHome?: string;
	sessionId: string;
	cwd?: string;
	title: string;
}): { title: string; sessionFile: string } {
	const normalized = input.title.replace(/\s+/g, " ").trim().slice(0, 120);
	if (normalized === "") {
		throw new Error("会话名称不能为空");
	}
	const sessionFile = locateSessionFile(input.sessionRoot, input.sessionId, input.cwd);
	if (!sessionFile) {
		throw new Error("找不到这条 DSH 会话的日志文件（会话可能尚未落盘，请先发一条消息）");
	}
	const log = readSessionLog(sessionFile);
	const nextSeq = log.events.length;
	const lastTime = log.events.reduce(
		(max, ev) => (typeof ev.time === "number" && Number.isFinite(ev.time) ? Math.max(max, ev.time) : max),
		0,
	);
	const event: DshLogEvent = {
		type: "session/title",
		seq: nextSeq,
		time: Math.max(Date.now(), lastTime),
		data: {
			title: normalized,
			messageSeqs: [],
			source: { kind: "user" },
		},
	};
	const payload = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
	const frame = sessionFile.endsWith(".zstd")
		? zstdCompressSync(payload, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
		: payload;
	appendFileSync(sessionFile, frame);
	syncDshProjCacheTitle(input.dshHome, input.sessionId, normalized, nextSeq);
	return { title: normalized, sessionFile };
}
