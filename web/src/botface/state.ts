/**
 * botface/state.ts —— 「这个 bot 现在在干嘛」的状态定义与星环特效参数表。
 *
 * 状态既驱动眼神神态，也驱动外围的引力星环转速、交叉思考轨道、日冕辉光与能量脉冲波：
 *   - idle：星环舒缓公转、柔和日冕呼吸、灵动眼神跟光标
 *   - sleeping：星环熄灭微弱漂浮、核心暗淡休眠
 *   - thinking：双正交星环交叉浮现并加速旋转、视线沿星轨游移
 *   - working：高速吸积盘 + 周期性向外发射 3D 能量脉冲冲击波 + 等离子边缘沸腾
 *   - needs-approval：琥珀金雷达双脉冲波向外呼吸、视线锁定等你拍板
 *   - success：弯月笑眼 + 超新星粒子迸发 + 核心回弹
 *   - error：不稳定电磁抖动与倾斜核心
 */

export type BotFaceState =
	| "idle"
	| "sleeping"
	| "thinking"
	| "working"
	| "needs-approval"
	| "success"
	| "error";

/** 优先级：同时有多个状态时，取最高优先级表现 */
export const STATE_PRIORITY: readonly BotFaceState[] = [
	"error",
	"needs-approval",
	"working",
	"thinking",
	"success",
	"idle",
	"sleeping",
];

export function dominantState(states: readonly BotFaceState[]): BotFaceState {
	for (const s of STATE_PRIORITY) {
		if (states.includes(s)) return s;
	}
	return "idle";
}

export const STATE_LABEL: Record<BotFaceState, { zh: string; en: string }> = {
	idle: { zh: "待命", en: "Idle" },
	sleeping: { zh: "休眠", en: "Resting" },
	thinking: { zh: "思考中", en: "Thinking" },
	working: { zh: "脉冲执行", en: "Working" },
	"needs-approval": { zh: "等你确认", en: "Needs approval" },
	success: { zh: "完成", en: "Done" },
	error: { zh: "异常", en: "Failed" },
};

export type EyeMood = "normal" | "focused" | "happy" | "alert" | "glitch" | "sleep";

export type StateExpression = {
	eyeOpen: number;
	sleepy: number;
	gazeTarget: null | "up-left" | "down" | "approval";
	bounce: number;
	blink: boolean;
	leanDeg: number;
	mood: EyeMood;
	/** 星环粒子旋转角速度（rad/s） */
	orbitSpeed: number;
	/** 核心与日冕辉光强度（0–1.4） */
	glow: number;
	/** 第二条交叉思考星环显现度（0–1） */
	dualRing: number;
	/** 自动发射能量脉冲冲击波的周期（秒；0 = 不自动发射） */
	pulseInterval: number;
	/** 黑洞视界边缘等离子沸腾强度（0–1） */
	turbulence: number;
};

export const STATE_EXPRESSION: Record<BotFaceState, StateExpression> = {
	idle: {
		eyeOpen: 1,
		sleepy: 0,
		gazeTarget: null,
		bounce: 0,
		blink: true,
		leanDeg: 0,
		mood: "normal",
		orbitSpeed: 0.78,
		glow: 0.78,
		dualRing: 0.12,
		pulseInterval: 0,
		turbulence: 0.22,
	},
	sleeping: {
		eyeOpen: 0.15,
		sleepy: 1,
		gazeTarget: null,
		bounce: 0,
		blink: false,
		leanDeg: 0,
		mood: "sleep",
		orbitSpeed: 0.16,
		glow: 0.2,
		dualRing: 0,
		pulseInterval: 0,
		turbulence: 0.04,
	},
	thinking: {
		eyeOpen: 0.88,
		sleepy: 0,
		gazeTarget: "up-left",
		bounce: 0.15,
		blink: true,
		leanDeg: 0,
		mood: "normal",
		orbitSpeed: 2.55,
		glow: 1.08,
		dualRing: 1,
		pulseInterval: 1.35,
		turbulence: 0.65,
	},
	working: {
		eyeOpen: 0.94,
		sleepy: 0,
		gazeTarget: "down",
		bounce: 0.2,
		blink: true,
		leanDeg: 0,
		mood: "focused",
		orbitSpeed: 3.6,
		glow: 1.3,
		dualRing: 0.58,
		pulseInterval: 0.72,
		turbulence: 1,
	},
	"needs-approval": {
		eyeOpen: 1.12,
		sleepy: 0,
		gazeTarget: "approval",
		bounce: 0.35,
		blink: true,
		leanDeg: 0,
		mood: "alert",
		orbitSpeed: 1.45,
		glow: 1.18,
		dualRing: 0.35,
		pulseInterval: 1.05,
		turbulence: 0.48,
	},
	success: {
		eyeOpen: 0.9,
		sleepy: 0,
		gazeTarget: null,
		bounce: 0.85,
		blink: false,
		leanDeg: 0,
		mood: "happy",
		orbitSpeed: 2.1,
		glow: 1.38,
		dualRing: 0.45,
		pulseInterval: 0,
		turbulence: 0.45,
	},
	error: {
		eyeOpen: 0.82,
		sleepy: 0.32,
		gazeTarget: "down",
		bounce: 0.3,
		blink: true,
		leanDeg: -5,
		mood: "glitch",
		orbitSpeed: 0.48,
		glow: 0.92,
		dualRing: 0.2,
		pulseInterval: 1.8,
		turbulence: 0.95,
	},
};

export const MIN_DWELL_MS = 260;
export const THINKING_DELAY_MS = 300;
export const IDLE_SLEEP_MS = 25_000;
