/**
 * botface/spring.ts —— 弹簧求解器（自包含，无依赖）。
 *
 * 为什么不用 CSS transition / 动画库：
 *   - 眼睛跟随光标时目标每帧都在变，CSS transition 会不断重启、看起来是「黏」的；
 *   - 弹簧天生支持**中途改目标**（保留速度连续），这正是「活的」手感的来源；
 *   - 参数只有 (k, c) 两个数，改起来心里有数。
 *
 * 这套 (k, c) 取值参考了公开发表的动效规范，但都是通用物理量，不是任何项目私有的东西。
 */

export type SpringConfig = {
	/** 刚度：越大越"急" */
	k: number;
	/** 阻尼：越小越"弹"（ζ<1 会过冲） */
	c: number;
};

/** 阻尼比 ζ = c / (2·√(k·m))，m 固定为 1。1 = 临界阻尼（不过冲） */
export function dampingRatio({ k, c }: SpringConfig): number {
	return c / (2 * Math.sqrt(k));
}

/** 常用档位：按「用途」选，不要随手编新的 (k, c) */
export const SPRINGS = {
	/** 光标跟随 / 身体倾斜：不过冲，最稳（300ms 到 90%） */
	gentle: { k: 170, c: 26 },
	/** 小控件位移、标签宽度：轻微过冲，感觉"利索" */
	snappy: { k: 400, c: 28 },
	/** 点击挤压回弹：明显过冲，很弹（只在角色反馈上用） */
	bouncy: { k: 320, c: 16 },
	/** 眨眼：快开快合 */
	blink: { k: 520, c: 30 },
	/** 入睡 / 醒来：慢而柔，不要弹 */
	sleepy: { k: 60, c: 14 },
} as const satisfies Record<string, SpringConfig>;

/**
 * 单自由度弹簧。
 *
 * 语义：`value` 现在是 x，`target` 是希望到的位置。
 * 每次 `step` 推进 dt 秒，返回 true 表示「还在动」（值或速度没停）。
 */
export class Spring {
	value: number;
	velocity = 0;
	target: number;

	constructor(
		public config: SpringConfig,
		initial = 0,
	) {
		this.value = initial;
		this.target = initial;
	}

	/** 直接跳到位、清掉速度（用于初始化 / reduced-motion） */
	snap(value: number): void {
		this.value = value;
		this.target = value;
		this.velocity = 0;
	}

	/**
	 * 只改目标、**不动速度** —— 这就是"打断也很顺"的关键。
	 * 不要把弹簧 snap 掉再重新触发，那样每次打断都会僵一下。
	 */
	seek(target: number): void {
		this.target = target;
	}

	/**
	 * 推进 dt 秒。内部按 ≤1/120s 细分，掉帧时单步太大也不会炸。
	 */
	step(dt: number): boolean {
		// 单帧最多推进 1/20s：切后台回来 dt 可能是几秒，一步算下去弹簧会飞出去
		const clamped = Math.min(Math.max(dt, 0), 1 / 20);
		let remaining = clamped;
		const substep = 1 / 120;
		while (remaining > 0) {
			const h = Math.min(substep, remaining);
			remaining -= h;
			// 半隐式欧拉：先积分速度再积分位置，比显式欧拉稳定得多
			const accel = -this.config.k * (this.value - this.target) - this.config.c * this.velocity;
			this.velocity += accel * h;
			this.value += this.velocity * h;
		}
		// 都贴住目标了就算停：省掉无意义的每帧计算（和一点浮点抖动）
		if (Math.abs(this.value - this.target) < 0.001 && Math.abs(this.velocity) < 0.001) {
			this.value = this.target;
			this.velocity = 0;
			return false;
		}
		return true;
	}
}

/** 一组弹簧一起推进，任何一条还在动就返回 true */
export function anyMoving(springs: readonly Spring[], dt: number): boolean {
	let moving = false;
	for (const s of springs) {
		// 注意不要短路：每条都必须 step，否则停下的那条会停在中途
		if (s.step(dt)) moving = true;
	}
	return moving;
}
