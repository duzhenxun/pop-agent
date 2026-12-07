import { useCallback, useEffect, useRef, useState } from "react";
import { generateNewChatSuggestions } from "./ws.ts";

export type NewChatSuggestionItem = { label: string; prompt: string };

/**
 * 新会话页那排「AI 推荐开场」（用户 2026-12-07：「下面这些，可以 ai 自动出，每次可以不一样，按用户习惯」）。
 *
 * 三条纪律：
 *  1. **一个工作区只生成一次**：结果按 `workspace + 语言` 缓存在模块里，
 *     换工作区、或用户点「换一批」才重新生成。
 *     ⚠️ 缓存键**不含线索**：线索（最近会话 / git 状态 / 技能）是几路异步数据，
 *     它们陆续到齐时 key 会变好几次，按线索做键就会连开三四次模型调用（实测就是这样）——
 *     线索只影响**第一次**发出去的请求内容（配合下面 600ms 的等一等）。
 *  2. **不阻塞页面**：先渲染加载态，失败就是空数组 —— 调用方（`NewChatQuickBar`）
 *     退回原来那排写死的胶囊，绝不把新会话页卡成空白。
 *  3. **不叠请求**：`inFlight` 挡住并发，「换一批」连点也只飞一条。
 */
const cache = new Map<string, NewChatSuggestionItem[]>();
const MAX_CACHE = 12;

/**
 * 等线索到齐再发。
 *
 * git 状态与技能表都是挂载后才拉的：立刻发请求，多半只带得到「项目名」一条线索，
 * 生成的建议就退化成通用句子（正是这轮要改掉的东西）。600ms 足够它们回来，
 * 又短到用户感觉不出等待 —— 期间显示的是「按你的习惯推荐…」那颗呼吸胶囊。
 */
const SETTLE_MS = 600;

function remember(key: string, items: NewChatSuggestionItem[]): void {
	cache.set(key, items);
	if (cache.size <= MAX_CACHE) return;
	const oldest = cache.keys().next();
	if (!oldest.done) cache.delete(oldest.value);
}

export function useNewChatSuggestions(input: {
	workspace: string | null;
	hints: string[];
	language: "zh" | "en";
	count?: number;
}): {
	items: NewChatSuggestionItem[];
	loading: boolean;
	/** 换一批：忽略缓存重新生成 */
	refresh: () => void;
} {
	const { workspace, language, count } = input;
	// hints 每次渲染都是新数组：用拼好的字符串当依赖，内容没变就不重启那个定时器
	const hintKey = input.hints.join("\u0000");
	const key = workspace ? `${workspace}\u0001${language}` : "";
	const [items, setItems] = useState<NewChatSuggestionItem[]>(() => (key ? (cache.get(key) ?? []) : []));
	const [loading, setLoading] = useState(false);
	/**
	 * 「换一批」的计数 + 它属于哪个 key：换工作区之后不能让上一轮的计数继续生效
	 * （否则每切一次工作区都当成「用户点了换一批」，白多花一次模型调用）。
	 */
	const [token, setToken] = useState<{ key: string; n: number }>({ key: "", n: 0 });
	const fresh = token.key === key ? token.n : 0;
	const inFlight = useRef(false);
	// 定时器里要用的最新线索（不在依赖里触发重跑，只用来取当下这份）
	const hintsRef = useRef(input.hints);
	hintsRef.current = input.hints;

	useEffect(() => {
		if (!workspace || key === "") {
			setItems([]);
			return;
		}
		const cached = cache.get(key);
		if (cached && fresh === 0) {
			setItems(cached);
			return;
		}
		let cancelled = false;
		const timer = setTimeout(() => {
			if (cancelled || inFlight.current) return;
			inFlight.current = true;
			setLoading(true);
			void generateNewChatSuggestions({
				workspace,
				hints: hintsRef.current,
				language,
				...(count ? { count } : {}),
			})
				.then((result) => {
					if (cancelled) return;
					if (result.ok) {
						remember(key, result.items);
						setItems(result.items);
					} else {
						// 失败不缓存：下次进新会话页还会再试一次（期间界面用兜底那排）
						setItems([]);
					}
				})
				.finally(() => {
					inFlight.current = false;
					if (!cancelled) setLoading(false);
				});
		}, SETTLE_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
		// hintKey 入依赖只为「线索变了就重新等一下」，命中缓存时不会再发请求
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, fresh, workspace, language, hintKey]);

	const refresh = useCallback(() => {
		if (key === "") return;
		cache.delete(key);
		setToken((current) => ({ key, n: current.key === key ? current.n + 1 : 1 }));
	}, [key]);

	return { items, loading, refresh };
}
