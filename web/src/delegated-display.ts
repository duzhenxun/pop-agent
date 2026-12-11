import { engineBrandName } from "./brand.ts";
import type { SubagentRunView } from "./types.ts";

/** 从跨引擎子代理的 `profile`（`cross-verify:<engine>` / `delegate:<engine>`）中提取引擎名；普通子代理返回 null */
export function engineKeyFromDelegatedProfile(profile: string | undefined | null): string | null {
	if (!profile) return null;
	if (profile.startsWith("cross-verify:")) {
		const key = profile.slice("cross-verify:".length).trim().toLowerCase();
		return key !== "" ? key : null;
	}
	if (profile.startsWith("delegate:")) {
		const key = profile.slice("delegate:".length).trim().toLowerCase();
		return key !== "" ? key : null;
	}
	return null;
}

export type AgentsStripHeaderSummary = {
	kind: "delegated" | "mixed" | "subagent";
	/** 按首次出现顺序去重后的被委派引擎列表 */
	engines: Array<{ key: string; label: string }>;
	titleZh: string;
	titleEn: string;
};

/** 计算本轮子代理卡片条顶部的标题与待展示引擎图标列表 */
export function summarizeAgentsStripHeader(runs: readonly Pick<SubagentRunView, "profile" | "label">[]): AgentsStripHeaderSummary {
	const engines: Array<{ key: string; label: string }> = [];
	const seen = new Set<string>();
	let hasRegularSubagent = false;

	for (const run of runs) {
		const key = engineKeyFromDelegatedProfile(run.profile);
		if (key) {
			if (!seen.has(key)) {
				seen.add(key);
				engines.push({ key, label: engineBrandName(key, run.label) });
			}
		} else {
			hasRegularSubagent = true;
		}
	}

	if (engines.length === 0) {
		return {
			kind: "subagent",
			engines: [],
			titleZh: "子代理",
			titleEn: "Subagents",
		};
	}

	const namesZh =
		engines.length <= 3
			? engines.map((item) => item.label).join("、")
			: `${engines.slice(0, 2).map((item) => item.label).join("、")} 等 ${engines.length} 个`;
	const namesEn =
		engines.length <= 3
			? engines.map((item) => item.label).join(", ")
			: `${engines.slice(0, 2).map((item) => item.label).join(", ")} +${engines.length - 2}`;

	if (!hasRegularSubagent) {
		return {
			kind: "delegated",
			engines,
			titleZh: `委派 ${namesZh}`,
			titleEn: `Delegate ${namesEn}`,
		};
	}

	return {
		kind: "mixed",
		engines,
		titleZh: `子代理 · 委派 ${namesZh}`,
		titleEn: `Subagents · Delegate ${namesEn}`,
	};
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 规范化单张子代理卡片的主标题：
 *   - 跨引擎委派卡片左侧已有对应引擎图标，外层汇总条也有「委派 <引擎名>」，
 *     因此这里剥掉冗余的「交叉验证 · / 委派 <引擎名> · / <引擎名> ·」前缀，把空间全部留给真实任务标题；
 *   - 若没有任何任务文本，则兜底显示引擎名。
 */
export function formatDelegatedCardTitle(run: Pick<SubagentRunView, "profile" | "label" | "description">): string {
	const engineKey = engineKeyFromDelegatedProfile(run.profile);
	const raw = (run.description || "").trim();
	if (!engineKey) {
		return raw || run.label;
	}
	const engineLabel = engineBrandName(engineKey, run.label);
	let stripped = raw.replace(/^交叉验证\s*[·•]\s*/, "").trim();
	const prefixRe = new RegExp(`^(?:(?:委派|Delegate)\\s+)?${escapeRegExp(engineLabel)}(?:\\s*[·•]\\s*|$)`, "i");
	stripped = stripped.replace(prefixRe, "").trim();
	stripped = stripped.replace(/^(?:委派|Delegate)\s*[·•]\s*/i, "").trim();
	return stripped !== "" ? stripped : engineLabel;
}
