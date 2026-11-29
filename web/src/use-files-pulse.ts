/**
 * 文件系统的「心跳」：文件树与 git 改动标记自己刷新。
 *
 * 用户遇到的问题（2026-11-29）：「这里的文件发生变化时，也要换成最新的」——
 * 以前只有三种触发：换分支 / 点 ↻ / 一轮对话跑完。于是智能体写到一半、在集成终端里
 * `mkdir` / `rm`、别处编辑器新建一个文件，树上的东西都得手动点一下才出现。
 *
 * 做法是**客户端轮询**而不是服务端 `fs.watch`：要监听的是一整个工作区（含 `node_modules`
 * 这种几十万文件的目录），递归监听器本身的开销、以及保存时各种 rename 抖动带来的去重，
 * 都比「每 3 秒问一次 /api/files/list（只列展开的那几层）」贵得多。展开几层就几个小 JSON。
 *
 * 同一个 root 只跑一个定时器（页面上文件树与「改动过的文件」那颗图标各要一份心跳，
 * 不该变成两份请求）；页面在后台时停，回到前台立刻补一次。
 */
import { useEffect, useState } from "react";

/** 心跳间隔：够快（改完文件 3 秒内出现），又不至于让 git status 一直跑 */
const INTERVAL_MS = 3000;

type Feed = {
	tick: number;
	listeners: Set<() => void>;
	timer: ReturnType<typeof setInterval> | null;
};

const feeds = new Map<string, Feed>();

/** 走一拍：计数 +1，把所有订阅者叫醒（`useEffect` 依赖这个数字就不会漏） */
function beat(feed: Feed): void {
	feed.tick += 1;
	for (const listener of feed.listeners) listener();
}

function feedFor(root: string): Feed {
	let feed = feeds.get(root);
	if (feed) return feed;
	feed = { tick: 0, listeners: new Set(), timer: null };
	const created = feed;
	feeds.set(root, created);
	created.timer = setInterval(() => {
		// 后台标签页不轮：没人看，没必要每 3 秒跑一次 git status
		if (!document.hidden) beat(created);
	}, INTERVAL_MS);
	return created;
}

/** 回到前台立刻补一拍（一个监听器管所有 root，跟 `use-git-branch.ts` 同一个理由） */
if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) return;
		for (const feed of feeds.values()) beat(feed);
	});
}

/**
 * 返回一个**每拍都变大**的数字：把它写进 `useEffect` 的依赖里就是「定时重拉」。
 * `enabled=false`（例如文件区收起了）时不订阅，也就不会有定时器。
 */
export function useFilesPulse(root: string | null, enabled = true): number {
	const [tick, setTick] = useState(0);

	useEffect(() => {
		if (!root || !enabled) return;
		const feed = feedFor(root);
		const listener = () => setTick(feed.tick);
		feed.listeners.add(listener);
		// 订阅时对齐当前拍数：从收起状态重新展开时不要因为「0 → N」凭空触发一次刷新
		setTick(feed.tick);
		return () => {
			feed.listeners.delete(listener);
			if (feed.listeners.size > 0) return;
			if (feed.timer !== null) clearInterval(feed.timer);
			feeds.delete(root);
		};
	}, [root, enabled]);

	return tick;
}
