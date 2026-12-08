/**
 * 对话里候选文件路径的「真实存在性预检」与批处理缓存。
 *
 * 为什么需要这一层：以前 `Markdown.tsx` 只靠正则 `looksLikePath` 就给 `latest.json`、`foo.ts`
 * 等纯文本加上蓝色超链接，点开后才报「路径不存在或无法解析」。
 * 这里在渲染前先向服务端批量确认路径在本机真实存在且可打开：
 *  - 未确认存在前（或确实不存在）一律不加超链接，保持普通行内代码/文本；
 *  - 同一批渲染内所有候选路径通过 40ms 微批合并成一次 `POST /api/files/exists` 请求，结果按 `root + path` 缓存。
 */
import { useEffect, useState } from "react";
import { getAppState } from "./store.ts";

const cache = new Map<string, boolean>();
const listeners = new Map<string, Set<() => void>>();

type PendingItem = { key: string; root: string; path: string };
const pendingQueue = new Map<string, PendingItem>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function currentRoot(): string {
	return getAppState().snapshot?.files?.root ?? "";
}

function cacheKey(root: string, path: string): string {
	return `${root}\0${path}`;
}

function notifyKey(key: string): void {
	const subs = listeners.get(key);
	if (!subs) return;
	for (const fn of subs) fn();
}

async function flushBatch(): Promise<void> {
	flushTimer = null;
	if (pendingQueue.size === 0) return;

	// 按 root 分组请求，避免切会话瞬间串根
	const byRoot = new Map<string, PendingItem[]>();
	for (const item of pendingQueue.values()) {
		const list = byRoot.get(item.root);
		if (list) list.push(item);
		else byRoot.set(item.root, [item]);
	}
	pendingQueue.clear();

	await Promise.all(
		[...byRoot.entries()].map(async ([root, items]) => {
			for (let i = 0; i < items.length; i += 50) {
				const chunk = items.slice(i, i + 50);
				try {
					const response = await fetch("/api/files/exists", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							paths: chunk.map((entry) => entry.path),
							...(root ? { root } : {}),
						}),
					});
					if (!response.ok) {
						for (const entry of chunk) {
							cache.set(entry.key, false);
							notifyKey(entry.key);
						}
						continue;
					}
					const body = (await response.json()) as { exists?: Record<string, boolean> };
					const map = body.exists ?? {};
					for (const entry of chunk) {
						cache.set(entry.key, map[entry.path] === true);
						notifyKey(entry.key);
					}
				} catch {
					for (const entry of chunk) {
						cache.set(entry.key, false);
						notifyKey(entry.key);
					}
				}
			}
		}),
	);
}

function enqueueCheck(root: string, path: string): void {
	const key = cacheKey(root, path);
	if (cache.has(key) || pendingQueue.has(key)) return;
	pendingQueue.set(key, { key, root, path });
	if (flushTimer === null) {
		flushTimer = setTimeout(() => {
			void flushBatch();
		}, 40);
	}
}

/** 单个候选路径是否存在且可打开（未确认前返回 false） */
export function usePathExists(path: string | null | undefined): boolean {
	const root = currentRoot();
	const trimmed = path?.trim() ?? "";
	const key = trimmed ? cacheKey(root, trimmed) : "";
	const [, bump] = useState(0);

	useEffect(() => {
		if (!trimmed) return;
		if (cache.has(key)) return;
		let set = listeners.get(key);
		if (!set) {
			set = new Set();
			listeners.set(key, set);
		}
		const onReady = () => bump((v) => v + 1);
		set.add(onReady);
		enqueueCheck(root, trimmed);
		return () => {
			set?.delete(onReady);
			if (set && set.size === 0) listeners.delete(key);
		};
	}, [key, root, trimmed]);

	if (!trimmed) return false;
	return cache.get(key) === true;
}

/** 批量查询多个候选路径的存在性（用于代码块路径清单） */
export function usePathBatchExists(paths: readonly string[]): Record<string, boolean> {
	const root = currentRoot();
	const unique = [...new Set(paths.map((item) => item.trim()).filter((item) => item !== ""))];
	const signature = `${root}\0${unique.join("\n")}`;
	const [, bump] = useState(0);

	useEffect(() => {
		if (unique.length === 0) return;
		const missing = unique.filter((item) => !cache.has(cacheKey(root, item)));
		if (missing.length === 0) return;
		const onReady = () => bump((v) => v + 1);
		const registered: Array<{ key: string; set: Set<() => void> }> = [];
		for (const item of missing) {
			const key = cacheKey(root, item);
			let set = listeners.get(key);
			if (!set) {
				set = new Set();
				listeners.set(key, set);
			}
			set.add(onReady);
			registered.push({ key, set });
			enqueueCheck(root, item);
		}
		return () => {
			for (const { key, set } of registered) {
				set.delete(onReady);
				if (set.size === 0) listeners.delete(key);
			}
		};
	}, [signature, root]);

	const result: Record<string, boolean> = {};
	for (const item of unique) {
		result[item] = cache.get(cacheKey(root, item)) === true;
	}
	return result;
}
