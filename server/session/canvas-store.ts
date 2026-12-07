/**
 * 画布的落盘（一条会话一份 JSON）。
 *
 * 为什么不塞进 settings.json / 快照：画布是**工作产物**（可长到几十个节点），
 * 和"界面偏好"不是一个量级；也不该每帧跟着快照序列化一遍。
 * 放 `<dataDir>/canvas/<conversationId>.json`：好查、好备份、坏了只坏一份。
 *
 * 读取是**惰性 + 缓存**：`ensure()` 第一次读盘，之后走内存；
 * 写入时先写临时文件再 rename（半截 JSON 会让画布永远打不开）。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CanvasArtifact, CanvasDoc, CanvasEdge, CanvasNode, CanvasNodeKind, CanvasNodeStatus } from "../protocol.js";
import { normalizeCanvasLayout } from "./canvas.js";

const STATUSES: readonly CanvasNodeStatus[] = ["todo", "doing", "done", "blocked"];
const KINDS: readonly CanvasNodeKind[] = ["task", "milestone", "risk", "doc", "decision"];

export type CanvasStore = {
	/** 读一份（第一次会读盘）；没有就 null */
	ensure(conversationId: string | null): CanvasDoc | null;
	/** 写回一份（落盘 + 进缓存），并把上一份压进撤销栈 */
	save(conversationId: string, doc: CanvasDoc): void;
	/** 撤回一档：把被撒掉的那份写回，并把它移到重做栈；null = 没得撒 */
	undo(conversationId: string): CanvasDoc | null;
	/** 前进一档：`undo` 的完全对称面；null = 没得前进 */
	redo(conversationId: string): CanvasDoc | null;
	/** 还能撒 / 还能前进几步（快照里用来置灰按钮） */
	history(conversationId: string | null): { undo: number; redo: number };
	/** 会话被删时清掉 */
	forget(conversationId: string): void;
};

/** 撤销栈最多存这么多步（一份 doc 最大 40 节点，50 步也就几百 KB） */
const HISTORY_LIMIT = 50;

/** 会话 id 是 UUID 那类；只留安全字符，防止 `../` 这种把文件写到目录外 */
function fileNameOf(conversationId: string): string {
	return `${conversationId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;
}

function isNode(value: unknown): value is CanvasNode {
	const node = value as CanvasNode | null;
	return (
		typeof node === "object" &&
		node !== null &&
		typeof node.id === "string" &&
		typeof node.title === "string" &&
		typeof node.x === "number" &&
		typeof node.y === "number" &&
		STATUSES.includes(node.status) &&
		(node.kind === undefined || KINDS.includes(node.kind))
	);
}

const ARTIFACT_KINDS: readonly CanvasArtifact["kind"][] = ["file", "command", "note"];

function isArtifact(value: unknown): value is CanvasArtifact {
	const artifact = value as CanvasArtifact | null;
	return (
		typeof artifact === "object" &&
		artifact !== null &&
		typeof artifact.label === "string" &&
		ARTIFACT_KINDS.includes(artifact.kind)
	);
}

function isEdge(value: unknown): value is CanvasEdge {
	const edge = value as CanvasEdge | null;
	return typeof edge === "object" && edge !== null && typeof edge.from === "string" && typeof edge.to === "string";
}

/** 从盘上读一份；结构对不上就当没有（不因为一份坏文件让整条会话打不开） */
function parseDoc(raw: string): CanvasDoc | null {
	try {
		const value = JSON.parse(raw) as Partial<CanvasDoc> | null;
		if (typeof value !== "object" || value === null) return null;
		if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) return null;
		const cleanNode = (node: CanvasNode, depth: number): CanvasNode => {
			// 坏掉的产出项直接丢掉，别让一份脏数据把整张画布打不开
			let next: CanvasNode = node;
			if (Array.isArray(node.artifacts)) {
				const artifacts = node.artifacts.filter(isArtifact);
				next = artifacts.length === 0 ? { ...next, artifacts: undefined } : { ...next, artifacts };
			}
			// 子计划：最多三层，坏掉的整层丢掉（不让一份脏数据把画布打不开）
			if (node.sub !== undefined && depth < 3) {
				const sub = node.sub as { nodes?: unknown; edges?: unknown } | null;
				if (typeof sub === "object" && sub !== null && Array.isArray(sub.nodes) && Array.isArray(sub.edges)) {
					const subNodes = sub.nodes.filter(isNode).map((each) => cleanNode(each, depth + 1));
					const subEdges = sub.edges.filter(isEdge);
					next =
						subNodes.length === 0
							? { ...next, sub: undefined }
							: { ...next, sub: { nodes: subNodes, edges: subEdges } };
				} else {
					next = { ...next, sub: undefined };
				}
			} else if (node.sub !== undefined) {
				next = { ...next, sub: undefined };
			}
			return next;
		};
		const nodes = value.nodes.filter(isNode).map((node) => cleanNode(node, 0));
		// 一条节点都没有 = 等于没有画布（界面显示空状态，而不是一个空壳抬头）
		if (nodes.length === 0) return null;
		const layout = normalizeCanvasLayout(value.layout);
		return {
			goal: typeof value.goal === "string" ? value.goal : "",
			nodes,
			edges: value.edges.filter(isEdge),
			...(layout !== undefined ? { layout } : {}),
			rev: typeof value.rev === "number" && Number.isFinite(value.rev) ? value.rev : 1,
			updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now(),
		};
	} catch {
		return null;
	}
}

export function createCanvasStore(dataDir: string): CanvasStore {
	const dir = join(dataDir, "canvas");
	const cache = new Map<string, CanvasDoc | null>();
	const mtimes = new Map<string, number>();

	const mtimeOf = (conversationId: string): number => {
		try {
			return statSync(join(dir, fileNameOf(conversationId))).mtimeMs;
		} catch {
			return 0;
		}
	};
	/**
	 * 撤销 / 重做栈（一条会话一对）。
	 *
	 * 为什么放在存储层而不是前端：画布的改动有两条路——用户手改（状态 / 拖动 / 删节点 /
	 * 画线）和 agent 重排（canvas 工具整份写），两条最后都落到 `save()`。存整份快照的好处是
	 * 不必给每个动作再写一个「反操作」（删节点就很难反），而且刷新页面 / 另一个标签页也有。
	 */
	const historyByConversation = new Map<string, { undo: CanvasDoc[]; redo: CanvasDoc[] }>();

	const historyOf = (conversationId: string) => {
		let entry = historyByConversation.get(conversationId);
		if (entry === undefined) {
			entry = { undo: [], redo: [] };
			historyByConversation.set(conversationId, entry);
		}
		return entry;
	};

	/** 读盘（不进缓存）：`ensure` 没跑过时，`save` / `undo` 也得知道「上一份是什么」 */
	const load = (conversationId: string): CanvasDoc | null => {
		try {
			return parseDoc(readFileSync(join(dir, fileNameOf(conversationId)), "utf8"));
		} catch {
			// 没这个文件是最常见的情况（这条会话还没画过），不是错误
			return null;
		}
	};

	const cached = (conversationId: string): CanvasDoc | null =>
		cache.has(conversationId) ? (cache.get(conversationId) ?? null) : load(conversationId);

	/** 只落盘 + 进缓存，不碰撤销栈（`save` 与 `undo` / `redo` 共用） */
	const persist = (conversationId: string, doc: CanvasDoc): void => {
		cache.set(conversationId, doc);
		try {
			mkdirSync(dir, { recursive: true });
			const target = join(dir, fileNameOf(conversationId));
			const temp = `${target}.tmp`;
			writeFileSync(temp, JSON.stringify(doc, null, "\t"), "utf8");
			// rename 是原子的：进程半路挂了也只会留下一个 .tmp，不会留下半截正文
			renameSync(temp, target);
			mtimes.set(conversationId, mtimeOf(conversationId));
		} catch {
			// 落盘失败不影响本次使用（内存里这份还是对的），下次读盘才会回到旧值
		}
	};

	/** 内容一模一样就不算一步（否则连点两下同一个状态，得撒两次才看得出变化） */
	const sameDoc = (a: CanvasDoc, b: CanvasDoc): boolean => JSON.stringify(a) === JSON.stringify(b);

	return {
		ensure(conversationId) {
			if (conversationId === null) return null;
			const diskMtime = mtimeOf(conversationId);
			if (cache.has(conversationId) && mtimes.get(conversationId) === diskMtime) {
				return cache.get(conversationId) ?? null;
			}
			const doc = diskMtime === 0 ? null : load(conversationId);
			cache.set(conversationId, doc);
			mtimes.set(conversationId, diskMtime);
			return doc;
		},

		save(conversationId, doc) {
			const previous = cached(conversationId);
			if (previous !== null && !sameDoc(previous, doc)) {
				const entry = historyOf(conversationId);
				entry.undo.push(previous);
				if (entry.undo.length > HISTORY_LIMIT) entry.undo.shift();
				// 新的改动一发生，之前撒掉的那些就不能再「前进」回去了（和编辑器一样）
				entry.redo.length = 0;
			}
			persist(conversationId, doc);
		},

		undo(conversationId) {
			const entry = historyOf(conversationId);
			const target = entry.undo.pop();
			if (target === undefined) return null;
			const current = cached(conversationId);
			if (current !== null) {
				entry.redo.push(current);
				if (entry.redo.length > HISTORY_LIMIT) entry.redo.shift();
			}
			persist(conversationId, target);
			return target;
		},

		redo(conversationId) {
			const entry = historyOf(conversationId);
			const target = entry.redo.pop();
			if (target === undefined) return null;
			const current = cached(conversationId);
			if (current !== null) {
				entry.undo.push(current);
				if (entry.undo.length > HISTORY_LIMIT) entry.undo.shift();
			}
			persist(conversationId, target);
			return target;
		},

		history(conversationId) {
			if (conversationId === null) return { undo: 0, redo: 0 };
			const entry = historyByConversation.get(conversationId);
			return { undo: entry?.undo.length ?? 0, redo: entry?.redo.length ?? 0 };
		},

		forget(conversationId) {
			cache.delete(conversationId);
			mtimes.delete(conversationId);
			historyByConversation.delete(conversationId);
			try {
				rmSync(join(dir, fileNameOf(conversationId)), { force: true });
			} catch {
				// 删不掉就算了：只是一份没人会再读的文件
			}
		},
	};
}
