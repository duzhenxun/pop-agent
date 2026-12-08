import { useCallback, useEffect, useRef, useState } from "react";
import { generateNewChatSuggestions } from "./ws.ts";

export type NewChatSuggestionItem = { label: string; prompt: string };

/**
 * 新会话页那排「AI 推荐开场」（用户 2026-12-07：「下面这些，可以 ai 自动出，每次可以不一样，按用户习惯」）。
 *
 * 四条纪律：
 *  1. **一个工作区只生成一次**：结果按 `workspace + 语言` 缓存在模块里，
 *     换工作区、或用户点「换一批」才重新生成。
 *     ⚠️ 缓存键**不含线索**：线索（最近会话 / git 状态 / 技能）是几路异步数据，
 *     它们陆续到齐时 key 会变好几次，按线索做键就会连开三四次模型调用（实测就是这样）——
 *     线索只影响**第一次**发出去的请求内容（配合下面 600ms 的等一等）。
 *  2. **不阻塞页面**：先渲染加载态，失败就是空数组 —— 调用方（`NewChatQuickBar`）
 *     退回原来那排写死的胶囊，绝不把新会话页卡成空白。
 *  3. **不叠请求，且不丢点击**：同一时刻只飞一条；飞的时候又点了「换一批」不会白点，
 *     记下来等它落地再补一次（以前这里直接 return，连点几下看起来完全没反应）。
 *  4. **「换一批」要真不一样**：把当前这排的按钮文字当 `avoid` 发给服务端，
 *     模型才知道「换角度」；否则同样的线索只会再给一遍换了措辞的四句，看着像没反应。
 */
const cache = new Map<string, NewChatSuggestionItem[]>();
const MAX_CACHE = 12;

/**
 * 等线索到齐再发（**只用于第一次**）。
 *
 * git 状态与技能表都是挂载后才拉的：立刻发请求，多半只带得到「项目名」一条线索，
 * 生成的建议就退化成通用句子（正是这轮要改掉的东西）。600ms 足够它们回来，
 * 又短到用户感觉不出等待 —— 期间显示的是「按你的习惯推荐…」那颗呼吸胶囊。
 *
 * 用户主动点「换一批」不走这个等待：线索早就在手上了，多等 600ms 就是「点了没反应」。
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
	// 定时器 / 回调里要用的最新值（不在依赖里触发重跑，只用来取当下这份）
	const hintsRef = useRef(input.hints);
	hintsRef.current = input.hints;
	const itemsRef = useRef(items);
	itemsRef.current = items;
	/** 已经发出去过的「换一批」计数：同一次换一批不因为线索晚到再打一遍模型 */
	const servedFresh = useRef<{ key: string; n: number }>({ key: "", n: 0 });
	const inFlight = useRef(false);
	/** 请求在飞时又点了「换一批」：落地后补一次，别把这次点击吞掉 */
	const pending = useRef(false);
	/** 每次发请求 +1：回来的响应按它判断是不是过期（换工作区 / 后一波已经接手） */
	const seq = useRef(0);

	/** 真正发一次请求。`force` = 用户点的「换一批」 */
	const fire = useCallback(
		(force: boolean) => {
			if (!workspace || key === "") return;
			if (inFlight.current) {
				// 不叠请求，但也不丢点击：等这一条落地再补
				if (force) pending.current = true;
				return;
			}
			inFlight.current = true;
			pending.current = false;
			const id = ++seq.current;
			setLoading(true);
			void generateNewChatSuggestions({
				workspace,
				hints: hintsRef.current,
				language,
				...(count ? { count } : {}),
				// 换一批带上「已经给过的」，否则模型只是换个说法再给一遍同样的四句
				...(force && itemsRef.current.length > 0 ? { avoid: itemsRef.current.map((item) => item.label) } : {}),
			})
				.then((result) => {
					if (id !== seq.current) return;
					if (result.ok) {
						remember(key, result.items);
						setItems(result.items);
						return;
					}
					// 失败：手里已经有一排就别清掉（清了会连「换一批」按钮一起消失，用户连重试都点不到）
					if (itemsRef.current.length === 0) setItems([]);
				})
				.finally(() => {
					inFlight.current = false;
					if (id !== seq.current) return;
					setLoading(false);
					if (pending.current) {
						pending.current = false;
						fire(true);
					}
				});
		},
		[workspace, key, language, count],
	);

	useEffect(() => {
		if (!workspace || key === "") {
			setItems([]);
			servedFresh.current = { key: "", n: 0 };
			return;
		}
		const served = servedFresh.current.key === key ? servedFresh.current.n : 0;
		if (fresh > 0) {
			// 这一轮「换一批」已经发过了（线索晚到会再触发一次 effect）：别再打一遍模型
			if (fresh === served) return;
			servedFresh.current = { key, n: fresh };
			fire(true);
			return;
		}
		const cached = cache.get(key);
		if (cached) {
			setItems(cached);
			return;
		}
		const timer = setTimeout(() => fire(false), SETTLE_MS);
		return () => clearTimeout(timer);
		// hintKey 入依赖只为「线索变了就重新等一下」，命中缓存时不会再发请求
	}, [key, fresh, workspace, hintKey, fire]);

	const refresh = useCallback(() => {
		if (key === "") return;
		cache.delete(key);
		// 点了就立刻给反应：按钮转起来、旧胶囊淡下去，而不是干等模型几秒
		setLoading(true);
		setToken((current) => ({ key, n: current.key === key ? current.n + 1 : 1 }));
	}, [key]);

	return { items, loading, refresh };
}
