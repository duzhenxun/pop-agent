/**
 * 子代理角色名称中英文本地化展示：
 * 常见内置 / 通用 / 历史遗留英文或中文角色名按当前界面语言双向映射；
 * 未命中的用户自定义专属岗位名保持原样返回。
 */
export type TranslateFn = (zh: string, en?: string) => string;

type RoleLabelPair = { zh: string; en: string };

const ROLE_LABEL_ENTRIES: readonly { aliases: readonly string[]; zh: string; en: string }[] = [
	{ aliases: ["explore", "侦察探索"], zh: "侦察探索", en: "Explore" },
	{ aliases: ["plan", "planner", "方案规划"], zh: "方案规划", en: "Plan" },
	{ aliases: ["coder", "developer", "builder", "开发实现"], zh: "开发实现", en: "Coder" },
	{ aliases: ["qa", "tester", "质量验收"], zh: "质量验收", en: "QA" },
	{ aliases: ["ui", "designer", "界面设计"], zh: "界面设计", en: "UI" },
	{ aliases: ["ui-refiner", "前端微调"], zh: "前端微调", en: "UI Refiner" },
	{ aliases: ["readonly", "read-only", "只读调研"], zh: "只读调研", en: "Read-only" },
	{ aliases: ["execute", "executor", "读写执行", "执行专家"], zh: "读写执行", en: "Execute" },
	{ aliases: ["research", "researcher", "调研员", "深度调研"], zh: "深度调研", en: "Research" },
	{ aliases: ["general-purpose", "general", "通用助手"], zh: "通用助手", en: "General purpose" },
	{ aliases: ["subagent", "子代理"], zh: "子代理", en: "Subagent" },
	{ aliases: ["fork", "分支代理"], zh: "分支代理", en: "Fork" },
	{ aliases: ["self", "主代理"], zh: "主代理", en: "Self" },
	{ aliases: ["image-generator", "图像生成"], zh: "图像生成", en: "Image Generator" },
	{ aliases: ["reviewer", "review", "auditor", "独立审校"], zh: "独立审校", en: "Reviewer" },
	{ aliases: ["architect", "架构设计"], zh: "架构设计", en: "Architect" },
	{ aliases: ["analyst", "data-analyst", "数据分析"], zh: "数据分析", en: "Data Analyst" },
	{ aliases: ["writer", "editorial", "文案撰写"], zh: "文案撰写", en: "Writer" },
	{ aliases: ["debugger", "排错诊断"], zh: "排错诊断", en: "Debugger" },
];

function normalizeRoleKey(value: string): string {
	return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

const ROLE_LABEL_MAP = new Map<string, RoleLabelPair>();
for (const entry of ROLE_LABEL_ENTRIES) {
	const pair: RoleLabelPair = { zh: entry.zh, en: entry.en };
	for (const alias of entry.aliases) {
		ROLE_LABEL_MAP.set(normalizeRoleKey(alias), pair);
	}
}

/**
 * 将子代理角色名按当前界面语言本地化：
 *   1. 先按 `rawLabel` 查映射表；
 *   2. 若未命中且 `profileId` 存在、且 `rawLabel` 为空或与 `profileId`（含去除 `dynamic:` 前缀后）相同，则查 `profileId`；
 *   3. 仍未命中则原样返回（保留用户自定义名称或已生成的专属岗位名）。
 */
export function localizeSubagentLabel(rawLabel: string, t: TranslateFn, profileId?: string): string {
	const trimmed = rawLabel.trim();
	if (trimmed) {
		const matched = ROLE_LABEL_MAP.get(normalizeRoleKey(trimmed));
		if (matched) return t(matched.zh, matched.en);
	}
	if (profileId) {
		const cleanProfile = profileId.trim().replace(/^dynamic:/i, "");
		const normProfile = normalizeRoleKey(cleanProfile);
		const normRaw = normalizeRoleKey(trimmed);
		if (
			normProfile &&
			(!trimmed || normRaw === normProfile || normRaw === normalizeRoleKey(profileId))
		) {
			const matched = ROLE_LABEL_MAP.get(normProfile);
			if (matched) return t(matched.zh, matched.en);
		}
	}
	return trimmed || (profileId ? profileId.trim().replace(/^dynamic:/i, "") : "");
}
