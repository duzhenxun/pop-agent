/**
 * 「无人值守运行」的审批策略（cron 的 agent 任务用）。
 *
 * 为什么必须在审批**之前**裁决：无人值守时没人在场点按钮，
 * 让请求进排队队列 = 回合一直挂着，直到看门狗超时 —— 任务永远是「失败」，还白烧 token。
 *
 * 两条底线：
 *   1. 默认 `deny-writes`：需要审批的操作一律**拒绝**，agent 只能读、不能改；
 *   2. 裁决**绝不写盘**（返回 `"once"` 而不是 `"always"`）：不给用户的审批规则里
 *      留下「某个 3 点钟的定时任务允许过 rm」这种记录。
 *
 * 策略按会话登记，与 `state.approvalByConversation` 各管一段：
 * 后者决定「要不要问」，这里决定「问了以后谁答」。
 */
import type { ApprovalDecision } from "../protocol.js";
import type { ApprovalRequest } from "../engine/port.js";

export type UnattendedPolicy = "deny-writes" | "read-only" | "allow";

const READ_ONLY_TOOLS = new Set([
	"read",
	"read_file",
	"view_file",
	"grep",
	"find",
	"ls",
	"glob",
	"list_dir",
	"search_web",
	"web_search",
	"web_fetch",
	"fetch_url",
	"list_resources",
	"read_resource",
]);

const SHELL_TOOLS = new Set(["bash", "run_command", "commandexecution", "shell", "exec_command"]);

const SAFE_SHELL_HEADS = new Set([
	"ls",
	"pwd",
	"cat",
	"head",
	"tail",
	"wc",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"find",
	"fd",
	"stat",
	"file",
	"which",
	"date",
	"uname",
	"ps",
	"echo",
	"printf",
	"sort",
	"uniq",
	"cut",
	"tr",
	"jq",
	"awk",
	"sed",
	"git",
	"curl",
]);

const SAFE_GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "branch", "rev-parse", "ls-files"]);

/** 判断一条 shell 片段是否属于严格只读命令（禁止重定向、命令替换、写盘参数与破坏性命令） */
function isSafeReadOnlyShellCommand(raw: string): boolean {
	const command = raw.trim();
	if (command === "") return false;
	// 禁止输出重定向、命令替换、后台符与换行多条拼接
	if (/(?:>>?|\b[12]>|`|\$\(|\r|\n)/.test(command)) return false;
	// 按 && / || / ; / | 拆成单段，每段都必须在只读白名单内
	const segments = command
		.split(/(?:&&|\|\||[;|])/)
		.map((part) => part.trim())
		.filter((part) => part !== "");
	if (segments.length === 0) return false;

	for (const segment of segments) {
		const tokens = segment.split(/\s+/);
		// 跳过前置环境变量赋值（如 LC_ALL=C ls）
		let idx = 0;
		while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) idx += 1;
		const head = (tokens[idx] ?? "").toLowerCase();
		if (!SAFE_SHELL_HEADS.has(head)) return false;
		const rest = tokens.slice(idx + 1);
		if (head === "sed" && rest.some((arg) => arg === "-i" || arg.startsWith("-i"))) return false;
		if (head === "find" && rest.some((arg) => arg === "-delete" || arg === "-exec" || arg === "-execdir")) return false;
		if (head === "git") {
			// 允许 git -C <dir> <subcommand>
			let subIdx = 0;
			while (subIdx < rest.length && (rest[subIdx] === "-C" || rest[subIdx] === "--no-pager")) {
				subIdx += rest[subIdx] === "-C" ? 2 : 1;
			}
			const sub = (rest[subIdx] ?? "").toLowerCase();
			if (!SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
			if (sub === "branch" && rest.some((arg) => /^-[dDmM]|--delete|--move/.test(arg))) return false;
		}
		if (head === "curl") {
			for (let i = 0; i < rest.length; i += 1) {
				const arg = rest[i] ?? "";
				if (
					arg === "-o" ||
					arg === "-O" ||
					arg === "--output" ||
					arg === "-d" ||
					arg.startsWith("--data") ||
					arg === "-F" ||
					arg === "--form" ||
					arg === "-T" ||
					arg === "--upload-file"
				) {
					return false;
				}
				if (arg === "-X" || arg === "--request") {
					const method = (rest[i + 1] ?? "").toUpperCase();
					if (method !== "GET" && method !== "HEAD") return false;
				}
			}
		}
	}
	return true;
}

/** 审批请求是否为严格只读操作（供跨引擎交叉验证的 `read-only` 策略使用） */
export function isReadOnlyApprovalRequest(request: ApprovalRequest): boolean {
	const tool = request.toolName.trim().toLowerCase();
	if (READ_ONLY_TOOLS.has(tool)) return true;
	if (SHELL_TOOLS.has(tool)) {
		return isSafeReadOnlyShellCommand(request.argsSummary);
	}
	return false;
}

const policies = new Map<string, UnattendedPolicy>();

export function setUnattendedPolicy(conversationId: string, policy: UnattendedPolicy): void {
	policies.set(conversationId, policy);
}

export function clearUnattendedPolicy(conversationId: string): void {
	policies.delete(conversationId);
}

/** 当前会话是否处于无人值守（供测试与调试观察） */
export function unattendedPolicyOf(conversationId: string | null | undefined): UnattendedPolicy | null {
	if (!conversationId) return null;
	return policies.get(conversationId) ?? null;
}

/**
 * 引擎发来审批请求时的自动裁决；返回 `null` = 不干预，走正常的人工流程。
 *
 * 注意顺序：调用方（审批桥）**先**看会话模式是 allow → 那一步已经放行，
 * 这里只处理「模式是 ask、但这条会话是无人值守」的情况。
 */
export function unattendedDecision(request: ApprovalRequest): ApprovalDecision | null {
	const policy = unattendedPolicyOf(request.conversationId);
	if (!policy) return null;
	if (policy === "allow") return "once";
	if (policy === "read-only") return isReadOnlyApprovalRequest(request) ? "once" : "deny";
	return "deny";
}
