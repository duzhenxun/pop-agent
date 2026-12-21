/**
 * 「当前项目在哪个 git 分支」+「有哪些本地分支」—— 文件管理区下拉框右边那枚分支小标签用它。
 *
 * 跟着 root 走；不是 git 仓库就不显示（isRepo=false）。
 * 标签点开是分支菜单：`checkout(name)` 切分支，成功后把服务端返回的最新状态直接吃掉
 * （不再多跑一次 GET）；失败返回一句人话错误，菜单里显示、不关。
 *
 * **分支名会自己跟上**（用户 2026-11-29：「如果项目已切换到了新的分支，这里要同步，
 * 同步时给一个效果提示」）：同一个 root 的所有订阅者共用一份「分支源」，
 * 每 3 秒读一次 `/api/files/branch`（只读 `.git/HEAD`，不起进程），
 * 名字一变就 `changedAt` 打一个时间戳 —— 界面上那两颗标签据此闪一下。
 *
 * 为什么不用 SSE 推送：切分支是**仓库层面**的事，服务端并不参与（终端 / 编辑器 / 智能体都能切），
 * 盯着它等于给每个工作区挂一套 fs 监听；而 HEAD 就几十字节，读一次比一次 WS/SSE 往返还便宜。
 * 页面在后台（`document.hidden`）时不轮，回到前台立刻补一次。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { tNow } from "./use-language.ts";

type GitBranch = {
	isRepo: boolean;
	branch: string | null;
	/** 本地分支名（最近提交的排前面）；不是仓库 / 没装 git 时是空数组 */
	branches: string[];
	/** 当前工作区未提交的改动文件数（0 = 干净） */
	dirtyCount: number;
	/** 列不出分支的原因（例如机器上没装 git）：界面照常显示当前分支，只禁用下拉 */
	error?: string;
};

/** 切分支的结果：`dirty` 有值 = 服务端没切，在等界面确认 */
type CheckoutOutcome = { ok: true } | { ok: false; message: string; dirty?: { files: string[]; total: number } };

const EMPTY: GitBranch = { isRepo: false, branch: null, branches: [], dirtyCount: 0 };

/** 轮询间隔：HEAD 是一次 `fs.readFile`，3 秒一次可以忽略不计 */
const POLL_MS = 3000;
/** 未提交文件数轮询节流：避免 3 秒打一次 `git status` */
const DIRTY_POLL_MS = 6000;

/**
 * 一个 root 一份「分支源」：定时轮询 + 订阅者广播。
 *
 * 如果没有这层，一个页面上三处（输入框上方那两颗、文件区那枚、新会话选择器）会各拉一次，
 * 切个分支就是三次请求、三个不同的到达时间。
 */
type Feed = {
	state: GitBranch;
	/**
	 * 最近一次**观察到分支名变化**的时间戳（界面据此闪一下；0 = 还没变过）。
	 *
	 * 首次观察到分支名**不算变化**（那时状态还是空的），否则一次刷新页面
	 * 整个界面就闪一下，「刚切过分支」这个信号就不值钱了。
	 */
	changedAt: number;
	/** 是否已经拿到过第一次真的值（决定下一次变化算不算「变化」） */
	seen: boolean;
	listeners: Set<() => void>;
	timer: ReturnType<typeof setInterval> | null;
	inFlight: boolean;
	dirtyInFlight: boolean;
	dirtyAt: number;
};

const feeds = new Map<string, Feed>();

const branchUrl = (root: string) => `/api/files/branch?root=${encodeURIComponent(root)}`;
const statusUrl = (root: string) => `/api/files/git/status?root=${encodeURIComponent(root)}`;

/** 查未提交改动文件数（共享 feed，节流 6 秒；强制刷新时传 force） */
async function pollDirtyCount(root: string, feed: Feed, force = false): Promise<void> {
	if (feed.dirtyInFlight) return;
	if (!force && (document.hidden || Date.now() - feed.dirtyAt < DIRTY_POLL_MS)) return;
	feed.dirtyInFlight = true;
	feed.dirtyAt = Date.now();
	try {
		const response = await fetch(statusUrl(root));
		if (!response.ok || feeds.get(root) !== feed) return;
		const body = (await response.json()) as { isRepo?: unknown; entries?: Record<string, unknown> };
		const nextCount =
			body.isRepo === true && body.entries && typeof body.entries === "object" ? Object.keys(body.entries).length : 0;
		if (nextCount === feed.state.dirtyCount) return;
		feed.state = { ...feed.state, dirtyCount: nextCount };
		for (const listener of feed.listeners) listener();
	} catch {
		// 静默忽略，下次轮询再试
	} finally {
		feed.dirtyInFlight = false;
	}
}

/** 只读分支（便宜）：变了就更新 state 并打 changedAt，然后把所有订阅者叫醒 */
async function pollBranch(root: string, feed: Feed): Promise<void> {
	if (document.hidden || feed.inFlight) return;
	feed.inFlight = true;
	let branchChanged = false;
	try {
		const response = await fetch(branchUrl(root));
		if (!response.ok) return;
		const body = (await response.json()) as { isRepo?: unknown; branch?: unknown };
		const isRepo = body.isRepo === true;
		const branch = typeof body.branch === "string" ? body.branch : null;
		if (isRepo !== feed.state.isRepo || branch !== feed.state.branch) {
			branchChanged = true;
			// `branches` 保留上一次的清单：轮询只负责「现在在哪个分支」，
			// 清单要 spawn git，留给打开菜单时刷（见下面的 `refresh`）
			feed.state = { ...feed.state, isRepo, branch, dirtyCount: isRepo ? feed.state.dirtyCount : 0 };
			// 第一次拿到值只是「基线」，不算切换（见`Feed.seen`的注释）
			if (feed.seen) feed.changedAt = Date.now();
			feed.seen = true;
			for (const listener of feed.listeners) listener();
		}
		if (isRepo) void pollDirtyCount(root, feed, branchChanged);
	} catch {
		// 拿不到就当没变（服务端重启中之类）：下一次轮询还会再问
	} finally {
		feed.inFlight = false;
	}
}

/** 取（或建）一个 root 的分支源，并在必要时起定时器 */
function feedFor(root: string): Feed {
	let feed = feeds.get(root);
	if (feed) return feed;
	feed = {
		state: EMPTY,
		changedAt: 0,
		seen: false,
		listeners: new Set(),
		timer: null,
		inFlight: false,
		dirtyInFlight: false,
		dirtyAt: 0,
	};
	const created = feed;
	feeds.set(root, created);
	created.timer = setInterval(() => void pollBranch(root, created), POLL_MS);
	return created;
}

/**
 * 回到前台时把所有分支源各补一次（一个监听器管所有 root）。
 * 不在 `feedFor` 里挂：那样每建一个源就多一个 `document` 监听，换几次项目就漏几次。
 */
if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) return;
		for (const [root, feed] of feeds) {
			void pollBranch(root, feed);
			if (feed.state.isRepo) void pollDirtyCount(root, feed, true);
		}
	});
}

/** 没人看的时候把定时器停掉（换项目 / 关掉文件区就不要再打请求） */
function releaseFeed(root: string): void {
	const feed = feeds.get(root);
	if (!feed || feed.listeners.size > 0) return;
	if (feed.timer !== null) clearInterval(feed.timer);
	feeds.delete(root);
}

/** 拉一次完整清单（含 branches，会 spawn git）：首次进来、打开菜单、点刷新、切完分支后 */
async function loadBranches(root: string, feed: Feed): Promise<void> {
	try {
		const response = await fetch(`/api/files/git?root=${encodeURIComponent(root)}`);
		const body = (await response.json()) as Partial<GitBranch>;
		if (feeds.get(root) !== feed) return; // 期间被释放了
		const isRepo = body.isRepo === true;
		feed.state = {
			isRepo,
			branch: body.branch ?? null,
			branches: Array.isArray(body.branches) ? body.branches : [],
			dirtyCount: isRepo ? feed.state.dirtyCount : 0,
			error: typeof body.error === "string" ? body.error : undefined,
		};
		// 这里**不**打`changedAt`：清单是「打开菜单 / 点刷新」要的，它回来得晚，
		// 如果它也叫「变化」就会让标签多闪一下。变化与否交给轮询判断（它比的是上一次的值）。
		feed.seen = true;
		for (const listener of feed.listeners) listener();
		if (isRepo) void pollDirtyCount(root, feed, true);
	} catch {
		// 拿不到就当不是仓库（不显示分支）
	}
}

export function useGitBranch(root: string | null): GitBranch & {
	/** 重新拉一次（打开分支菜单时用：别的终端里刚建的分支也能看见） */
	refresh: () => void;
	/** 最近一次分支名变化的时间戳（0 = 本页还没见过变化）：标签据此闪一下 */
	changedAt: number;
	/** 切分支：成功 `{ ok: true }`；工作区脏时带 `dirty` 回来等确认（`force` 才真切） */
	checkout: (name: string, options?: { force?: boolean }) => Promise<CheckoutOutcome>;
} {
	const [snapshot, setSnapshot] = useState<{ state: GitBranch; changedAt: number }>({ state: EMPTY, changedAt: 0 });
	/**
	 * 当前 root 的那份分支源（`refresh` 要能直接叫醒它）。
	 * 不在 effect 里改 state 重置：
	 * 旧实现把 `version` 塞进依赖，点一下刷新就 `setState(EMPTY)` —— 标签会先消失一下再回来。
	 */
	const feedRef = useRef<{ root: string; feed: Feed } | null>(null);

	useEffect(() => {
		if (!root) {
			setSnapshot({ state: EMPTY, changedAt: 0 });
			feedRef.current = null;
			return;
		}
		const feed = feedFor(root);
		feedRef.current = { root, feed };
		const listener = () => setSnapshot({ state: feed.state, changedAt: feed.changedAt });
		feed.listeners.add(listener);
		// 已经有状态（别人先订阅过了）就直接用，不闪一个「无分支」的中间帧
		listener();
		void loadBranches(root, feed);
		void pollBranch(root, feed);
		return () => {
			feed.listeners.delete(listener);
			if (feedRef.current?.feed === feed) feedRef.current = null;
			releaseFeed(root);
		};
	}, [root]);

	/** 重新拉一次完整清单（含 branches）：打开分支菜单 / 点文件名区的刷新 */
	const refresh = useCallback(() => {
		const entry = feedRef.current;
		if (entry === null || entry.root !== root) return;
		void loadBranches(entry.root, entry.feed);
		void pollBranch(entry.root, entry.feed);
		void pollDirtyCount(entry.root, entry.feed, true);
	}, [root]);

	const checkout = useCallback(
		async (name: string, options: { force?: boolean } = {}): Promise<CheckoutOutcome> => {
			if (!root) return { ok: false, message: tNow("还没有打开项目", "No project is open") };
			try {
				const response = await fetch("/api/files/git/checkout", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ root, branch: name, force: options.force === true }),
				});
				const body = (await response.json()) as Partial<GitBranch> & {
					error?: { code?: string; message?: string; files?: unknown; total?: unknown };
				};
				if (!response.ok || body.error) {
					if (body.error?.code === "files.dirty_worktree") {
						return {
							ok: false,
							message: body.error.message ?? tNow("工作区有未提交改动", "The working tree has uncommitted changes"),
							dirty: {
								files: Array.isArray(body.error.files)
									? body.error.files.filter((f): f is string => typeof f === "string")
									: [],
								total: typeof body.error.total === "number" ? body.error.total : 0,
							},
						};
					}
					return {
						ok: false,
						message: body.error?.message ?? tNow(`切换到 ${name} 失败`, `Could not switch to ${name}`),
					};
				}
				// 自己切的也走同一条路：更新状态 + 打时间戳（标签闪一下，确认「真的切过去了」）
				const feed = feeds.get(root);
				if (feed) {
					const next = body.branch ?? name;
					if (next !== feed.state.branch) feed.changedAt = Date.now();
					feed.seen = true;
					feed.state = {
						isRepo: body.isRepo === true,
						branch: next,
						branches: Array.isArray(body.branches) ? body.branches : [],
						dirtyCount: feed.state.dirtyCount,
						error: undefined,
					};
					for (const listener of feed.listeners) listener();
					if (feed.state.isRepo) void pollDirtyCount(root, feed, true);
				}
				return { ok: true };
			} catch {
				return {
					ok: false,
					message: tNow(
						"切分支的请求没发出去（服务端没响应）",
						"The switch request did not go through (no response from the server)",
					),
				};
			}
		},
		[root],
	);

	return { ...snapshot.state, changedAt: snapshot.changedAt, refresh, checkout };
}

/** 分支标签 / 分支菜单用的那份状态（含 refresh / checkout） */
export type GitBranchControl = ReturnType<typeof useGitBranch>;
