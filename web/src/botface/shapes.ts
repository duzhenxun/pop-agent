/**
 * botface/shapes.ts —— 多几何核心轮廓 + Hermes 风格确定性对称符文（Sigil）引擎。
 *
 * 设计目标：
 *   - 7 种高辨识度几何能量核心（星核球 / 方圆核 / 六棱晶 / 菱晶核 / 护盾核 / 三棱核 / 符文核），
 *     全部以极坐标光滑半平面 / 超椭圆解析采样，面积均衡、顶点圆润，且叠加微弱等离子沸腾波纹；
 *   - 基于 FNV-1a 32-bit Hash + xorshift32 PRNG 在 5×5 归一化网格上生成左右严格镜像的对称符文，
 *     结果按 seed 缓存，零每帧分配；
 *   - `shapeForBotIdentity` 按角色职责语义与确定性哈希分配轮廓，总指挥固定为经典圆球核心，
 *     其余子代理天然分化为不同几何体，避免同色系角色撞脸。
 */

export type BotShapeId =
	| "circle" // 经典星环黑洞球核（默认，总指挥专用）
	| "squircle" // L5 超椭圆方圆核（通用/策划/写作）
	| "hexagon" // 六棱晶核（架构/数据/工程）
	| "diamond" // 倒角菱晶核（调研/探索/分析）
	| "shield" // 圆润护盾核（审校/安全/质检）
	| "triangle" // 圆角三棱核（创意/设计/执行）
	| "sigil"; // 赫尔墨斯风格对称符文星核

export const BOT_SHAPE_OPTIONS: readonly { id: BotShapeId; zh: string; en: string }[] = [
	{ id: "circle", zh: "星核球", en: "Orb" },
	{ id: "squircle", zh: "方圆核", en: "Squircle" },
	{ id: "hexagon", zh: "六棱晶", en: "Hexagon" },
	{ id: "diamond", zh: "菱晶核", en: "Diamond" },
	{ id: "shield", zh: "护盾核", en: "Shield" },
	{ id: "triangle", zh: "三棱核", en: "Triangle" },
	{ id: "sigil", zh: "符文核", en: "Sigil" },
];

const VALID_SHAPES = new Set<string>(BOT_SHAPE_OPTIONS.map((o) => o.id));

/** 非主代理回退轮廓池（不含 circle，避免全员撞成清一色圆球） */
const FALLBACK_SHAPES: readonly BotShapeId[] = [
	"squircle",
	"hexagon",
	"diamond",
	"shield",
	"triangle",
	"sigil",
];

export function isBotShapeId(value: unknown): value is BotShapeId {
	return typeof value === "string" && VALID_SHAPES.has(value);
}

/** FNV-1a 32-bit 确定性字符串哈希 */
export function fnv1a32(input: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/** xorshift32 轻量确定性伪随机数生成器，输出 [0, 1) */
function createXorshift32(seed: number): () => number {
	let s = seed >>> 0;
	if (s === 0) s = 0x9e3779b9;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) / 0x100000000;
	};
}

type HalfPlane = readonly [nx: number, ny: number, dist: number];

const HEXAGON_PLANES: readonly HalfPlane[] = Array.from({ length: 6 }, (_, k) => {
	const ang = (k * Math.PI) / 3;
	return [Math.cos(ang), Math.sin(ang), 0.96] as const;
});

const DIAMOND_PLANES: readonly HalfPlane[] = [
	[Math.cos(Math.PI / 4), Math.sin(Math.PI / 4), 0.89],
	[Math.cos((3 * Math.PI) / 4), Math.sin((3 * Math.PI) / 4), 0.89],
	[Math.cos(-Math.PI / 4), Math.sin(-Math.PI / 4), 0.89],
	[Math.cos((-3 * Math.PI) / 4), Math.sin((-3 * Math.PI) / 4), 0.89],
];

const SHIELD_PLANES: readonly HalfPlane[] = [
	[0, -1, 0.93],
	[Math.cos(-Math.PI / 4), Math.sin(-Math.PI / 4), 1.09],
	[Math.cos((-3 * Math.PI) / 4), Math.sin((-3 * Math.PI) / 4), 1.09],
	[Math.cos(0.06), Math.sin(0.06), 0.99],
	[-Math.cos(0.06), Math.sin(0.06), 0.99],
	[Math.cos(0.78), Math.sin(0.78), 0.91],
	[-Math.cos(0.78), Math.sin(0.78), 0.91],
];

const TRIANGLE_PLANES: readonly HalfPlane[] = [
	[0, 1, 0.8],
	[Math.cos(-Math.PI / 6), Math.sin(-Math.PI / 6), 0.8],
	[Math.cos((-5 * Math.PI) / 6), Math.sin((-5 * Math.PI) / 6), 0.8],
];

/**
 * 基于光滑 $L^p$ 半平面交集计算圆角凸多边形的极坐标半径：
 * 保持直边利落的同时让所有尖角天然 $C^\infty$ 光滑倒圆。
 */
function smoothHalfPlaneRadius(
	cosA: number,
	sinA: number,
	planes: readonly HalfPlane[],
	p: number,
): number {
	let sum = 0;
	for (let i = 0; i < planes.length; i++) {
		const [nx, ny, d] = planes[i];
		const dot = cosA * nx + sinA * ny;
		if (dot > 0) {
			sum += Math.pow(dot / d, p);
		}
	}
	return sum > 0 ? Math.pow(sum, -1 / p) : 1;
}

/** 计算给定角度 `a`（弧度）上的归一化基础极径 */
function baseShapeRadius(shape: BotShapeId, cosA: number, sinA: number): number {
	switch (shape) {
		case "circle":
		case "sigil":
			return 1;
		case "squircle": {
			// L^5 超椭圆方圆核，微缩至 0.92 保持与圆核视觉面积均衡
			const lp = Math.pow(Math.abs(cosA), 5) + Math.pow(Math.abs(sinA), 5);
			return 0.92 * Math.pow(lp, -0.2);
		}
		case "hexagon":
			return smoothHalfPlaneRadius(cosA, sinA, HEXAGON_PLANES, 16);
		case "diamond":
			return smoothHalfPlaneRadius(cosA, sinA, DIAMOND_PLANES, 6.5);
		case "shield":
			return smoothHalfPlaneRadius(cosA, sinA, SHIELD_PLANES, 8.5);
		case "triangle":
			return smoothHalfPlaneRadius(cosA, sinA, TRIANGLE_PLANES, 4.0);
	}
}

/**
 * 极坐标采样核心几何轮廓并叠加微弱等离子沸腾波纹。
 * 返回闭环顶点数组（长度为 `steps`），可直接用 `moveTo`/`lineTo`/`closePath` 绘制。
 */
export function sampleCorePolygon(
	shape: BotShapeId,
	cx: number,
	cy: number,
	radius: number,
	time: number,
	turbulence: number,
	steps = 56,
): { x: number; y: number }[] {
	const count = Math.max(12, Math.round(steps));
	const pts: { x: number; y: number }[] = [];
	const twoPi = Math.PI * 2;
	for (let i = 0; i < count; i++) {
		const a = (i / count) * twoPi;
		const cosA = Math.cos(a);
		const sinA = Math.sin(a);
		const baseR = baseShapeRadius(shape, cosA, sinA);
		const wave =
			turbulence > 0
				? (Math.sin(a * 5 + time * 4.2) * 0.022 + Math.sin(a * 8 - time * 6.5) * 0.014) *
					turbulence
				: 0;
		const r = radius * baseR * (1 + wave);
		pts.push({
			x: cx + cosA * r,
			y: cy + sinA * r,
		});
	}
	return pts;
}

export type SigilSegment = [x1: number, y1: number, x2: number, y2: number];

export type SymmetricSigil = {
	/** 归一化 [-1, 1] 空间内的严格左右对称线段列表 */
	segments: SigilSegment[];
	/** 是否绘制外围几何星盘内框 */
	hasFrame: boolean;
};

/** 5×5 网格左半区有效节点（剔除 2 个极端斜角 (-1, ±1)，轮廓天然贴合圆形星核） */
const LEFT_GRID_NODES: readonly (readonly [number, number])[] = [
	[0, -1],
	[0, -0.5],
	[0, 0],
	[0, 0.5],
	[0, 1],
	[-0.5, -1],
	[-0.5, -0.5],
	[-0.5, 0],
	[-0.5, 0.5],
	[-0.5, 1],
	[-1, -0.5],
	[-1, 0],
	[-1, 0.5],
];

const SIGIL_CACHE_LIMIT = 256;
const sigilCache = new Map<string, SymmetricSigil>();

function canonicalSegKey(x1: number, y1: number, x2: number, y2: number): string {
	const a = `${x1},${y1}`;
	const b = `${x2},${y2}`;
	return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * 基于 FNV-1a 32-bit Hash + xorshift32 PRNG 在归一化 `[-1, 1]` 5×5 网格生成
 * 赫尔墨斯风格左右严格对称符文核心（左半区 3~5 条折线镜像 + 精细中轴脊柱）。
 */
export function buildSymmetricSigil(seed: string): SymmetricSigil {
	const key = seed || "hermes-sigil";
	const cached = sigilCache.get(key);
	if (cached) return cached;

	const rand = createXorshift32(fnv1a32(key));
	const seen = new Set<string>();
	const segments: SigilSegment[] = [];

	const addSegment = (x1: number, y1: number, x2: number, y2: number) => {
		if (x1 === x2 && y1 === y2) return;
		const k = canonicalSegKey(x1, y1, x2, y2);
		if (seen.has(k)) return;
		seen.add(k);
		segments.push([x1, y1, x2, y2]);
	};

	const addMirrored = (x1: number, y1: number, x2: number, y2: number) => {
		addSegment(x1, y1, x2, y2);
		// 严格水平镜像到右半区（中轴重合线段自动去重）
		addSegment(-x1, y1, -x2, y2);
	};

	// 1. 精细中轴脊柱（x = 0）
	const spineTop = rand() < 0.72 ? -1 : -0.5;
	const spineBottom = rand() < 0.72 ? 1 : 0.5;
	addSegment(0, spineTop, 0, spineBottom);

	// 2. 左半区生成 3~5 条几何折线并严格水平镜像
	const polylineCount = 3 + Math.floor(rand() * 3);
	for (let p = 0; p < polylineCount; p++) {
		// 至少一个端点落在严格左侧 (x < 0)，保证展开对称羽翼
		const startIdx = Math.floor(rand() * LEFT_GRID_NODES.length);
		let [cx, cy] = LEFT_GRID_NODES[startIdx];
		const stepCount = rand() < 0.58 ? 2 : 1;

		for (let s = 0; s < stepCount; s++) {
			// 优选邻近格点（距离 0.5 ~ 1.15），构成利落几何折线而非杂乱长穿线
			const candidates: (readonly [number, number])[] = [];
			for (const node of LEFT_GRID_NODES) {
				const dx = node[0] - cx;
				const dy = node[1] - cy;
				const dist = Math.hypot(dx, dy);
				if (dist < 0.45 || dist > 1.15) continue;
				// 如果起点在中轴，尽量向外翼展开
				if (cx === 0 && node[0] === 0 && s === 0) continue;
				candidates.push(node);
			}
			const pool = candidates.length > 0 ? candidates : LEFT_GRID_NODES;
			const next = pool[Math.floor(rand() * pool.length)];
			if (next[0] === cx && next[1] === cy) continue;
			addMirrored(cx, cy, next[0], next[1]);
			cx = next[0];
			cy = next[1];
		}
	}

	// 兜底保证至少存在一对对称翼笔划
	if (segments.length < 3) {
		addMirrored(0, -0.5, -0.5, 0);
		addMirrored(-0.5, 0, 0, 0.5);
	}

	const hasFrame = rand() < 0.58;
	const result: SymmetricSigil = { segments, hasFrame };

	if (sigilCache.size >= SIGIL_CACHE_LIMIT) {
		const oldest = sigilCache.keys().next().value;
		if (oldest !== undefined) sigilCache.delete(oldest);
	}
	sigilCache.set(key, result);
	return result;
}

const SHIELD_RE =
	/安全|审校|质检|审计|校验|审查|风控|防线|护卫|\b(?:qa|review|reviewer|audit|auditor|security|verify|verifier|check|checker|guard)\b/i;
const DIAMOND_RE =
	/调研|探索|侦察|研究|搜索|洞察|情报|探针|\b(?:research|researcher|explore|explorer|scout|discover|search|probe)\b/i;
const HEXAGON_RE =
	/数据|分析|架构|后端|工程|规划|系统|引擎|基建|\b(?:data|analyst|analytics|arch|architect|backend|engineer|hexagon|plan|planner|infra|system)\b/i;
const TRIANGLE_RE =
	/设计|前端|文案|创意|视觉|美术|交互|动效|\b(?:ui|ux|design|designer|frontend|creative|copywriter|art|visual|motion)\b/i;
const SQUIRCLE_RE =
	/策划|写作|产品|运营|文档|编辑|统筹|助理|\b(?:product|writer|ops|doc|docs|pm|edit|editor|general)\b/i;

/**
 * 为指定 Bot 身份确定几何轮廓：
 *   1. 若传入合法的 `explicitShape` 直接采用；
 *   2. 主总指挥 `__main__` 固定返回经典 `"circle"`；
 *   3. 否则先按职责语义匹配（盾/菱/六棱/三角/方圆），未命中则用 FNV-1a 确定性散列到非圆池，
 *      确保同色系多角色一眼可区分。
 */
export function shapeForBotIdentity(
	id: string,
	name?: string,
	explicitShape?: string,
): BotShapeId {
	if (isBotShapeId(explicitShape)) return explicitShape;
	if (id === "__main__") return "circle";

	const text = `${id} ${name ?? ""}`.trim();
	if (SHIELD_RE.test(text)) return "shield";
	if (DIAMOND_RE.test(text)) return "diamond";
	if (HEXAGON_RE.test(text)) return "hexagon";
	if (TRIANGLE_RE.test(text)) return "triangle";
	if (SQUIRCLE_RE.test(text)) return "squircle";

	const seed = (name && name.trim()) || id || "bot";
	return FALLBACK_SHAPES[fnv1a32(seed) % FALLBACK_SHAPES.length];
}
