/**
 * 识别并精简系统自动注入到对话流里的「用户角色」回流消息：
 *   1. 后台任务通知（完成 / 异常退出 / 自动停止 / 持续监听触发，见 server/session/background-task-exec.ts）
 *   2. `@` 其他 Agent 的回流结果（单引擎委派 / 多引擎并行委派 / 分工 / 交叉验证 / 同题 PK，见 server/session/cross-engine-verify.ts）
 *
 * 只在前端展示层解析，不改发给模型的完整正文 —— 因此历史会话与新消息会立刻以「默认单行折叠、点开看全文」呈现。
 */

export type SystemRelayTone = "bg-task" | "bg-error" | "agent-reply";

export type SystemRelayMeta = {
	kind: "bg-task" | "agent-reply";
	tone: SystemRelayTone;
	tagZh: string;
	tagEn: string;
	summaryZh: string;
	summaryEn: string;
};

function clip(text: string, max = 46): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= max) return clean;
	return `${clean.slice(0, max - 1)}…`;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitAgentLabels(labelsRaw: string): string[] {
	return labelsRaw
		.split(/[、,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

/** 格式化「哪个 Agent 返回」的短标签，超过 2 个引擎时收成「A 等 N 个返回」避免胶囊过宽 */
function formatAgentTag(labels: readonly string[]): { zh: string; en: string } {
	if (labels.length === 0) {
		return { zh: "Agent 返回", en: "Agent Reply" };
	}
	if (labels.length === 1) {
		return { zh: `${labels[0]} 返回`, en: `${labels[0]} Reply` };
	}
	if (labels.length === 2) {
		return { zh: `${labels[0]}、${labels[1]} 返回`, en: `${labels[0]}, ${labels[1]}` };
	}
	return {
		zh: `${labels[0]} 等 ${labels.length} 个返回`,
		en: `${labels[0]} +${labels.length - 1}`,
	};
}

/** 剥离已知引擎名（含带空格的名称，如 `@Claude Code`）与常规 `@token` */
function stripAtEngineTokens(text: string, agentLabels: readonly string[]): string {
	let cleaned = text;
	// 先按长度降序剥离已知带空格/特殊字符的引擎显示名，避免 `@Claude Code` 残留 `Code`
	const sortedLabels = [...agentLabels].sort((a, b) => b.length - a.length);
	for (const label of sortedLabels) {
		const re = new RegExp(`(?:^|\\s)@${escapeRegExp(label)}(?=$|\\s|[，。！？、,:;；])`, "gi");
		cleaned = cleaned.replace(re, " ");
	}
	return cleaned
		.replace(/(?:^|\s)@[A-Za-z0-9_-]+(?=\s|$)/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** 从跨引擎回流正文中提取精简的一句话任务摘要（兼容换行输入如 `@Codex\n帮我写架构`） */
function extractAgentTaskSummary(
	lines: string[],
	agentLabels: readonly string[],
	fallbackZh: string,
	fallbackEn: string,
): { zh: string; en: string } {
	for (let i = 1; i < Math.min(lines.length, 6); i++) {
		const line = lines[i] ?? "";
		const m = line.match(/^(?:用户发起指令|委派任务|验证重点|原问题)[：:]\s*(.*)$/);
		if (!m) continue;
		const firstCandidate = stripAtEngineTokens(m[1] ?? "", agentLabels);
		if (firstCandidate) {
			const short = clip(firstCandidate, 44);
			return { zh: short, en: short };
		}
		// 首行只有 `@引擎` 后紧跟换行：往后续非空行继续取第一句（遇到空行或 `###` 章节即止）
		for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
			const nextLine = (lines[j] ?? "").trim();
			if (nextLine === "" || nextLine.startsWith("### ") || nextLine === "---") break;
			const nextCandidate = stripAtEngineTokens(nextLine, agentLabels);
			if (nextCandidate) {
				const short = clip(nextCandidate, 44);
				return { zh: short, en: short };
			}
		}
	}
	return { zh: fallbackZh, en: fallbackEn };
}

/** 从后台任务通知正文中提取简短状态与耗时（例如 `1m29s` / `exit 1`） */
function extractBgStatusNote(lines: string[]): { elapsed?: string; exit?: string } {
	for (const line of lines.slice(1, 5)) {
		const m = line.match(/^-\s*状态[：:]\s*(.+)$/);
		if (!m) continue;
		const body = m[1] ?? "";
		const elapsedMatch = body.match(/耗时\s*([^\s·]+)/);
		const exitMatch = body.match(/exit\s+(-?\d+)/i);
		return {
			elapsed: elapsedMatch?.[1],
			exit: exitMatch ? `exit ${exitMatch[1]}` : undefined,
		};
	}
	return {};
}

/**
 * 解析系统自动回流消息；普通用户消息返回 `null`。
 * 严格校验服务端固定首尾结构与后续结构行，防止误折普通用户输入。
 */
export function parseSystemRelayMessage(raw: string): SystemRelayMeta | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[")) return null;
	const lines = trimmed.split(/\r?\n/);
	const first = lines[0]?.trim() ?? "";

	// 1. 单个后台任务结束（已完成 / 异常退出 / 已自动停止）
	// 严格校验尾部 `（id，模式）` 及第 2 行 `- 状态：` 固定结构，防误判普通用户发 `[后台任务已完成] 「...」问句`
	const singleBg = first.match(
		/^\[(后台任务已完成|后台任务异常退出|后台任务已自动停止)\]\s*「(.+)」\s*[（(][^）)]+[）)]\s*$/,
	);
	if (singleBg && /^-\s*状态[：:]/.test(lines[1]?.trim() ?? "")) {
		const statusTitle = singleBg[1]!;
		const label = clip(singleBg[2]!, 38);
		const note = extractBgStatusNote(lines);
		if (statusTitle === "后台任务异常退出") {
			const suffix = note.exit ? ` · ${note.exit}` : "";
			return {
				kind: "bg-task",
				tone: "bg-error",
				tagZh: "后台任务 · 异常",
				tagEn: "Task Failed",
				summaryZh: `${label}${suffix}`,
				summaryEn: `${label}${suffix}`,
			};
		}
		if (statusTitle === "后台任务已自动停止") {
			return {
				kind: "bg-task",
				tone: "bg-task",
				tagZh: "后台任务",
				tagEn: "Background",
				summaryZh: `${label} · 已停止`,
				summaryEn: `${label} · stopped`,
			};
		}
		const suffix = note.elapsed ? ` · ${note.elapsed}` : "";
		return {
			kind: "bg-task",
			tone: "bg-task",
			tagZh: "后台任务",
			tagEn: "Background",
			summaryZh: `${label}${suffix}`,
			summaryEn: `${label}${suffix}`,
		};
	}

	// 2. 多个后台任务合并完成通知
	// 仅在存在标准 `N. 「任务名」（id，模式）· 状态` 列表头行时认定为系统通知，且只按列表头行判断是否异常（不扫日志正文）
	const batchBg = first.match(/^\[后台任务完成通知\]\s*以下\s*(\d+)\s*个后台任务已结束[（(]/);
	if (batchBg) {
		const count = Number(batchBg[1] || "0");
		const names: string[] = [];
		let hasTaskHeader = false;
		let hasFailed = false;
		for (const line of lines.slice(1)) {
			const item = line.match(/^\d+\.\s*「(.+)」\s*[（(][^）)]+[）)]\s*·\s*(.+)$/);
			if (!item) continue;
			hasTaskHeader = true;
			if (names.length < 2 && item[1]) names.push(item[1].trim());
			const statusPart = item[2] ?? "";
			if (/^(?:异常退出|失败)/.test(statusPart.trim())) {
				hasFailed = true;
			}
		}
		if (hasTaskHeader) {
			const summaryZh =
				names.length > 0
					? count > names.length
						? `${clip(names.join("、"), 34)} 等 ${count} 个`
						: clip(names.join("、"), 42)
					: `${count} 个任务已完成`;
			const summaryEn = names.length > 0 ? summaryZh : `${count} tasks finished`;
			return {
				kind: "bg-task",
				tone: hasFailed ? "bg-error" : "bg-task",
				tagZh: hasFailed ? "后台任务 · 异常" : "后台任务",
				tagEn: hasFailed ? "Task Failed" : "Background",
				summaryZh,
				summaryEn,
			};
		}
	}

	// 3. 持续监听后台任务触发通知（notify_on_match）
	const triggerBg = first.match(/^\[后台任务触发通知\]\s*「(.+)」\s*[（(][^）)]*持续运行中[）)]\s*$/);
	if (
		triggerBg &&
		lines.some((line) => /^-\s*收到新事件[：:]/.test(line.trim()) || line.includes("该后台任务仍在持续运行中"))
	) {
		const label = clip(triggerBg[1]!, 36);
		return {
			kind: "bg-task",
			tone: "bg-task",
			tagZh: "后台通知",
			tagEn: "Task Event",
			summaryZh: `${label} · 新事件`,
			summaryEn: `${label} · new event`,
		};
	}

	// 4. 跨引擎单代理委派完成
	const singleDelegate = first.match(/^\[跨引擎子代理委派完成\]\s*已完成对\s*(.+?)\s*的子代理委派任务[（(]/);
	if (
		singleDelegate &&
		lines.some((line) => line.startsWith("### 委派 ") || line.includes("请你作为当前主会话引擎"))
	) {
		const labels = splitAgentLabels(singleDelegate[1]!);
		const tag = formatAgentTag(labels);
		const summary = extractAgentTaskSummary(lines, labels, "委派任务已完成", "Delegated task finished");
		return {
			kind: "agent-reply",
			tone: "agent-reply",
			tagZh: tag.zh,
			tagEn: tag.en,
			summaryZh: summary.zh,
			summaryEn: summary.en,
		};
	}

	// 5. 跨引擎多代理委派 / 分工 / 交叉验证 / 同题 PK 汇总
	// 贪婪匹配括号内引擎名列表直到「的各自独立任务/委派任务/独立验证/独立作答」，兼容引擎名自身含括号（如 `Claude (Opus)`）
	const multiAgent = first.match(
		/^\[(跨引擎子代理委派汇总|跨引擎子代理分工汇总|跨引擎交叉验证汇总|多引擎同题对比 PK)\]\s*已并行完成\s*\d+\s*个引擎[（(](.+)[）)]的(?:各自独立任务|委派任务|独立验证|独立作答)/,
	);
	if (multiAgent) {
		const header = multiAgent[1]!;
		const labels = splitAgentLabels(multiAgent[2]!);
		const tag = formatAgentTag(labels);
		const fallback =
			header === "跨引擎交叉验证汇总"
				? { zh: "交叉验证结果", en: "Cross-verify result" }
				: header === "多引擎同题对比 PK"
					? { zh: "多引擎对比结果", en: "Multi-engine PK result" }
					: header === "跨引擎子代理分工汇总"
						? { zh: "分工任务已完成", en: "Split tasks finished" }
						: { zh: "委派任务已完成", en: "Delegated tasks finished" };
		const summary = extractAgentTaskSummary(lines, labels, fallback.zh, fallback.en);
		return {
			kind: "agent-reply",
			tone: "agent-reply",
			tagZh: tag.zh,
			tagEn: tag.en,
			summaryZh: summary.zh,
			summaryEn: summary.en,
		};
	}

	return null;
}
