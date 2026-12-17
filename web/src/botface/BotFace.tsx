/**
 * botface/BotFace.tsx —— 3D 发光核心 + 多几何轮廓 + 对称符文 + 环绕粒子星环组件（Canvas 2D）。
 *
 * 特性：
 *   - 接入全局唯一休眠单时钟（`clock.ts`）：共享单个 `IntersectionObserver` 视口裁剪 +
 *     `visibilitychange` 页面休眠，视口外与切后台零绘制、零 CPU 占用；
 *   - 智能帧率预算：主大核心 / 活跃动效 / 悬停跑平滑 50–60fps，列表静止小头像自动降频 22fps；
 *   - 支持 7 种几何核心轮廓（`shape`）与确定性对称符文（`sigilSeed`），默认 `"circle"` 完全向后兼容；
 *   - 12 路弹簧物理全链路驱动（星环转速、交叉思考环、日冕辉光、等离子湍流、视线与眨眼），
 *     中途打断切换状态丝滑连续；
 *   - 点击核心或进入 `success` 状态时引爆超新星粒子与双层 3D 能量冲击波；
 *   - 完整尊重系统 `prefers-reduced-motion` 静态降级。
 */
import { useEffect, useRef } from "react";
import { subscribeBotFaceClock } from "./clock.ts";
import type { BotShapeId } from "./shapes.ts";
import { anyMoving, SPRINGS, Spring } from "./spring.ts";
import { IDLE_SLEEP_MS, STATE_EXPRESSION, type BotFaceState } from "./state.ts";
import {
	createVfxWorld,
	emitSupernova,
	renderCoreBot,
	stepVfxWorld,
} from "./vfx.ts";

export type BotFaceProps = {
	state: BotFaceState;
	/** 核心星云主色相（0–360，默认 210 冰电蓝） */
	hue?: number;
	/** 核心几何轮廓（默认 "circle"，完全向后兼容） */
	shape?: BotShapeId;
	/** 对称符文核心种子（shape === "sigil" 为发光主纹章；其余非 circle 轮廓作淡雅水纹） */
	sigilSeed?: string;
	/** 是否跟随鼠标视线与星环视差 */
	trackPointer?: boolean;
	/** 渲染宽高（px） */
	size?: number;
	/** 点击核心是否引爆粒子与回弹 */
	clickable?: boolean;
	className?: string;
};

/** 状态特殊色相偏移：出错偏绯红电弧、待确认偏琥珀脉冲，其余保持角色专属星云色相 */
function targetHueForState(baseHue: number, state: BotFaceState): number {
	if (state === "error") return 352;
	if (state === "needs-approval") return 38;
	return baseHue;
}

export function BotFace({
	state,
	hue = 210,
	shape = "circle",
	sigilSeed,
	trackPointer = true,
	size = 160,
	clickable = true,
	className,
}: BotFaceProps) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const stateRef = useRef(state);
	stateRef.current = state;
	const hueRef = useRef(hue);
	hueRef.current = hue;
	const shapeRef = useRef<BotShapeId>(shape);
	shapeRef.current = shape;
	const sigilSeedRef = useRef(sigilSeed);
	sigilSeedRef.current = sigilSeed;
	const reducedDrawRef = useRef<(() => void) | null>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
		const px = Math.max(16, Math.round(size * dpr));
		canvas.width = px;
		canvas.height = px;

		const reduceMotion =
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		const world = createVfxWorld(size);

		const initExpr = STATE_EXPRESSION[stateRef.current];
		const gazeX = new Spring(SPRINGS.gentle, 0);
		const gazeY = new Spring(SPRINGS.gentle, 0);
		const eyeOpen = new Spring(SPRINGS.blink, initExpr.eyeOpen);
		const sleepy = new Spring(SPRINGS.sleepy, initExpr.sleepy);
		const lean = new Spring(SPRINGS.gentle, initExpr.leanDeg);
		const squash = new Spring(SPRINGS.bouncy, 1);
		const blinkAmt = new Spring(SPRINGS.blink, 1);
		const orbitSpeed = new Spring(SPRINGS.gentle, initExpr.orbitSpeed);
		const glow = new Spring(SPRINGS.gentle, initExpr.glow);
		const dualRing = new Spring(SPRINGS.gentle, initExpr.dualRing);
		const turbulence = new Spring(SPRINGS.gentle, initExpr.turbulence);
		const hueSpring = new Spring(
			SPRINGS.gentle,
			targetHueForState(hueRef.current, stateRef.current),
		);

		const springs = [
			gazeX,
			gazeY,
			eyeOpen,
			sleepy,
			lean,
			squash,
			blinkAmt,
			orbitSpeed,
			glow,
			dualRing,
			turbulence,
			hueSpring,
		];

		const pointer = { x: 0, y: 0, seen: false };
		let hovered = false;
		let springsMoving = false;
		let isAutoSleeping = false;
		let lastInput = performance.now();
		let nextBlinkAt = performance.now() + 2200 + Math.random() * 3800;
		let blinkPhase = 0;
		let prevState: BotFaceState | null = stateRef.current;
		let prevStateAt = performance.now();
		let lastWander = 0;
		let wanderTarget = { x: 0, y: 0 };

		const onMove = (e: PointerEvent) => {
			const rect = canvas.getBoundingClientRect();
			const cx = rect.left + rect.width * 0.5;
			const cy = rect.top + rect.height * 0.5;
			const dx = e.clientX - cx;
			const dy = e.clientY - cy;
			const dist = Math.hypot(dx, dy) || 1;
			const gain = Math.min(1, dist / (rect.width * 1.35));
			pointer.x = (dx / dist) * gain;
			pointer.y = (dy / dist) * gain;
			pointer.seen = true;
			lastInput = performance.now();
		};
		const onDocLeave = () => {
			pointer.seen = false;
		};
		const onCanvasEnter = () => {
			hovered = true;
			lastInput = performance.now();
		};
		const onCanvasLeave = () => {
			hovered = false;
		};
		const onPointerDown = () => {
			squash.value = 0.78;
			squash.velocity = -7.5;
			glow.value = Math.min(1.6, glow.value + 0.45);
			emitSupernova(world, size <= 64 ? 16 : 34);
			lastInput = performance.now();
		};

		const hasPointer = trackPointer && !reduceMotion;
		if (hasPointer) {
			window.addEventListener("pointermove", onMove, { passive: true });
			document.addEventListener("pointerleave", onDocLeave);
		}
		if (!reduceMotion) {
			canvas.addEventListener("pointerenter", onCanvasEnter, { passive: true });
			canvas.addEventListener("pointerleave", onCanvasLeave, { passive: true });
		}
		if (clickable && !reduceMotion) {
			canvas.addEventListener("pointerdown", onPointerDown);
		}

		if (reduceMotion) {
			const drawStatic = () => {
				const expr = STATE_EXPRESSION[stateRef.current];
				renderCoreBot(ctx, px, px, world, {
					timeSec: 0,
					hue: targetHueForState(hueRef.current, stateRef.current),
					glow: expr.glow,
					dualRing: expr.dualRing,
					turbulence: 0,
					squash: 1,
					leanDeg: expr.leanDeg,
					gazeX: 0,
					gazeY: 0,
					eyeOpen: expr.eyeOpen,
					sleepy: expr.sleepy,
					mood: expr.mood,
					shape: shapeRef.current,
					sigilSeed: sigilSeedRef.current,
				});
			};
			reducedDrawRef.current = drawStatic;
			drawStatic();
			return () => {
				reducedDrawRef.current = null;
				if (hasPointer) {
					window.removeEventListener("pointermove", onMove);
					document.removeEventListener("pointerleave", onDocLeave);
				}
				if (clickable) canvas.removeEventListener("pointerdown", onPointerDown);
			};
		}

		reducedDrawRef.current = null;

		const onFrame = (dt: number, timeSec: number) => {
			const now = performance.now();
			const current = stateRef.current;
			const expr = STATE_EXPRESSION[current];

			if (current !== prevState) {
				const tooSoon = now - prevStateAt < 220;
				if (
					!tooSoon ||
					current === "error" ||
					current === "needs-approval" ||
					current === "success"
				) {
					prevState = current;
					prevStateAt = now;
					if (expr.bounce > 0) {
						squash.value = 1 - 0.26 * expr.bounce;
						squash.velocity = -5.5 * expr.bounce;
					}
					if (current === "success") {
						emitSupernova(world, size <= 64 ? 18 : 36);
					}
				}
			}

			const idleMs = now - lastInput;
			const autoSleep = trackPointer && idleMs > IDLE_SLEEP_MS && current === "idle";
			isAutoSleeping = autoSleep;
			const effState: BotFaceState = autoSleep ? "sleeping" : current;
			const exprEff = STATE_EXPRESSION[effState];

			eyeOpen.seek(exprEff.eyeOpen);
			sleepy.seek(exprEff.sleepy);
			lean.seek(exprEff.leanDeg);
			squash.seek(1);
			orbitSpeed.seek(exprEff.orbitSpeed);
			glow.seek(exprEff.glow);
			dualRing.seek(exprEff.dualRing);
			turbulence.seek(exprEff.turbulence);
			hueSpring.seek(targetHueForState(hueRef.current, effState));

			if (exprEff.gazeTarget === "up-left") {
				if (now - lastWander > 1300 + Math.random() * 1100) {
					const angle = -Math.PI * 0.72 + (Math.random() - 0.5) * 0.9;
					wanderTarget = { x: Math.cos(angle) * 0.75, y: Math.sin(angle) * 0.7 };
					lastWander = now;
				}
				gazeX.seek(wanderTarget.x);
				gazeY.seek(wanderTarget.y);
			} else if (exprEff.gazeTarget === "down") {
				gazeX.seek(Math.sin(timeSec * 3.1) * 0.22);
				gazeY.seek(0.45);
			} else if (exprEff.gazeTarget === "approval") {
				gazeX.seek(0);
				gazeY.seek(-0.12);
			} else if (hasPointer && pointer.seen) {
				gazeX.seek(pointer.x);
				gazeY.seek(pointer.y);
			} else {
				gazeX.seek(0);
				gazeY.seek(0);
			}

			if (exprEff.blink) {
				if (blinkPhase <= 0 && now > nextBlinkAt) {
					blinkPhase = 1;
					const doubleBlink = Math.random() < 0.24;
					nextBlinkAt = now + (doubleBlink ? 240 : 2200 + Math.random() * 3800);
				}
				if (blinkPhase > 0) {
					blinkPhase -= dt * 9.5;
					if (blinkPhase < 0) blinkPhase = 0;
				}
				const t = 1 - Math.abs(blinkPhase * 2 - 1);
				blinkAmt.seek(1 - t * 0.96);
			} else {
				blinkAmt.seek(1);
			}

			springsMoving = anyMoving(springs, dt);
			stepVfxWorld(world, dt, orbitSpeed.value, exprEff.pulseInterval);

			renderCoreBot(ctx, px, px, world, {
				timeSec,
				hue: hueSpring.value,
				glow: glow.value,
				dualRing: dualRing.value,
				turbulence: turbulence.value,
				squash: squash.value,
				leanDeg: lean.value,
				gazeX: gazeX.value,
				gazeY: gazeY.value,
				eyeOpen: eyeOpen.value * blinkAmt.value,
				sleepy: sleepy.value,
				mood: exprEff.mood,
				shape: shapeRef.current,
				sigilSeed: sigilSeedRef.current,
			});
		};

		// 智能帧率预算：主大核心 / 活跃动效 / 悬停跑平滑 ~50-60fps，小头像静止自动降频 ~22fps
		const wantHighFps = () => {
			const current = stateRef.current;
			const isActiveState =
				current === "working" ||
				current === "thinking" ||
				current === "needs-approval" ||
				current === "success" ||
				current === "error";
			if (hovered || world.sparks.length > 0 || world.pulses.length > 0) {
				return true;
			}
			if (hasPointer && pointer.seen && performance.now() - lastInput < 650) {
				return true;
			}
			if (size >= 80) {
				return !isAutoSleeping && current !== "sleeping";
			}
			return isActiveState || springsMoving;
		};

		const unsubscribe = subscribeBotFaceClock(canvas, onFrame, {
			highFps: wantHighFps,
		});

		return () => {
			unsubscribe();
			if (hasPointer) {
				window.removeEventListener("pointermove", onMove);
				document.removeEventListener("pointerleave", onDocLeave);
			}
			canvas.removeEventListener("pointerenter", onCanvasEnter);
			canvas.removeEventListener("pointerleave", onCanvasLeave);
			if (clickable) canvas.removeEventListener("pointerdown", onPointerDown);
		};
	}, [size, trackPointer, clickable]);

	// reduced-motion 静态模式下，状态/色相/轮廓/符文变化时即时重绘单帧
	useEffect(() => {
		reducedDrawRef.current?.();
	}, [state, hue, shape, sigilSeed]);

	return (
		<canvas
			ref={canvasRef}
			width={size}
			height={size}
			className={className}
			role="img"
			aria-label="bot-core"
			style={{
				width: size,
				height: size,
				display: "block",
				cursor: clickable ? "pointer" : "default",
				touchAction: "none",
				flexShrink: 0,
			}}
		/>
	);
}
