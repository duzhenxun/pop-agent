/**
 * 流式回合的「实时数字」：已生成多少 token、最近几秒跑多快（token/s）。
 *
 * 为什么放前端算：
 *   - 正文走 `message_delta` 增量（ADR-0004 §3），快照不逐字推 —— 服务端**没有**
 *     逐字的推送点，而这两种数字要的就是「一直变」，所以采样点只能在收增量的这一侧；
 *   - token 数在流式期间拿不到真值（引擎的 usage 只在一条消息**结束**时完整），
 *     窗口内只能按字符估算；结束后的真实用量照旧由消息尾注显示，这个估算不落盘。
 *
 * 采样用**定时器**而不是「每个 delta 都记账」：一段回复可能几千个 delta，
 * 每个都扫一遍全文是 O(n²)；每 250ms 量一次既够闪，也只采样几十次。
 */
import { useEffect, useRef, useState } from "react";

/** 采样间隔：≈4 次/秒（用于无新 delta 时的速率自然衰减刷新） */
const LIVE_TICK_MS = 250;
/** 增量到来的最小记样间隔：快速回复（<250ms）也能及时攒出第二条样本报出 t/s */
const MIN_SAMPLE_GAP_MS = 100;
/** 计算速率的最短时间跨度：避免单帧几毫秒把速率放大成几千，又能覆盖快速短回复 */
const MIN_RATE_SPAN_MS = 150;
/** 速率的滑动窗口：取最近 4 秒 —— 太短会跳，太长会被「停下来想事」拖住不降 */
const LIVE_RATE_WINDOW_MS = 4000;

/** 一条采样：这一刻累计生成了多少 token */
type StreamSample = { ts: number; tokens: number };

/**
 * 纯函数：字符数 → token 估算。
 *
 * 中日韩/全角字符大约 1 字 1 token，拉丁字母与符号大约 4 字符 1 token；
 * 混排时按两类分别累计再加起来，比「字数 ÷ 4」靠谱得多（中文会被低估四倍）。
 */
function estimateTokens(text: string): number {
	let wide = 0;
	let narrow = 0;
	for (let index = 0; index < text.length; index += 1) {
		// 0x2E80 之后是 CJK 部首 / 假名 / 汉字 / 全角符号（含 emoji 代理对的一半，量级上算宽字符）
		if (text.charCodeAt(index) >= 0x2e80) wide += 1;
		else narrow += 1;
	}
	return wide + Math.round(narrow / 4);
}

/**
 * 纯函数：滑动窗口内的速率（token/秒）。
 *
 * 窗口里锚点越老、末点越新 → 生成停下时（tokens 不再涨、末点继续前移）
 * 速率会自己衰减到 0，不需要额外判定「是不是卡住了」。
 */
export function liveRate(samples: readonly StreamSample[], now = Date.now(), windowMs = LIVE_RATE_WINDOW_MS): number {
	const from = now - windowMs;
	const inWindow = samples.filter((sample) => sample.ts >= from);
	if (inWindow.length < 2) return 0;
	const first = inWindow[0];
	const last = inWindow[inWindow.length - 1];
	if (!first || !last) return 0;
	const span = (last.ts - first.ts) / 1000;
	if (span * 1000 < MIN_RATE_SPAN_MS) return 0;
	const delta = last.tokens - first.tokens;
	return delta > 0 ? delta / span : 0;
}

/** 纯函数：速率文案（`223.4 t/s`）；0 表示这几秒没在吐字，显示「—」而不是假的 0.0 */
export function formatRate(rate: number): string {
	if (!Number.isFinite(rate) || rate <= 0) return "—";
	const value = rate >= 100 ? Math.round(rate) : Math.round(rate * 10) / 10;
	return `${value} t/s`;
}

/**
 * 挂着就等于「这条消息正在流式输出」：
 *   1. 按新增前缀增量 O(delta) 估算 token，首字到达当帧立即返回 `tokens > 0`（不等 250ms 定时器）；
 *   2. 首字到达前不把漫长的 TTFT 等待塞进样本，保证 `t/s` 反映真实的出字速度；
 *   3. 后台每 250ms 继续补样，模型停下来调工具时速率自动平滑衰减回 0。
 */
export function useLiveStats(text: string): { tokens: number; rate: number } {
	const samples = useRef<StreamSample[]>([]);
	const cache = useRef<{ text: string; tokens: number }>({ text: "", tokens: 0 });
	const [, bump] = useState(0);

	if (text !== cache.current.text) {
		const nextTokens = text.startsWith(cache.current.text)
			? cache.current.tokens + estimateTokens(text.slice(cache.current.text.length))
			: estimateTokens(text);
		cache.current = { text, tokens: nextTokens };
	}

	const currentTokens = cache.current.tokens;
	const now = Date.now();
	if (currentTokens > 0) {
		const list = samples.current;
		const last = list[list.length - 1];
		if (!last) {
			list.push({ ts: now, tokens: currentTokens });
		} else if (currentTokens !== last.tokens && now - last.ts >= MIN_SAMPLE_GAP_MS) {
			list.push({ ts: now, tokens: currentTokens });
			const cutoff = now - LIVE_RATE_WINDOW_MS - LIVE_TICK_MS;
			while (list.length > 2 && (list[0]?.ts ?? 0) < cutoff) list.shift();
		}
	}

	useEffect(() => {
		const tick = () => {
			const tokens = cache.current.tokens;
			if (tokens <= 0) return;
			const tickNow = Date.now();
			const list = samples.current;
			list.push({ ts: tickNow, tokens });
			// 只留一个窗口（多留一条边界样本，窗口刚好铺满时还能算出速率）
			const cutoff = tickNow - LIVE_RATE_WINDOW_MS - LIVE_TICK_MS;
			while (list.length > 2 && (list[0]?.ts ?? 0) < cutoff) list.shift();
			bump((value) => value + 1);
		};
		const timer = setInterval(tick, LIVE_TICK_MS);
		return () => {
			clearInterval(timer);
			samples.current = [];
		};
	}, []);

	return { tokens: currentTokens, rate: liveRate(samples.current, now) };
}
