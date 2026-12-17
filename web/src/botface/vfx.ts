/**
 * botface/vfx.ts —— 3D 发光视界核 + 穿插粒子星环 + 能量脉冲渲染引擎（Canvas 2D）。
 *
 * 视觉结构（按真实 3D 纵深从后往前 7 层叠加）：
 *   1. 深空日冕大辉光（Additive Radial Corona）
 *   2. 3D 能量脉冲冲击波（扩散椭圆环，干活/思考/待确认时向外扫描）
 *   3. 背面半圈吸积盘光带 + 背面环绕星尘粒子（z < 0，被球体自然遮挡）
 *   4. 3D 黑洞视界立体核心（支持 7 种几何轮廓 + 沸腾等离子边缘 + 对称符文核心 + 菲涅尔内环 + 玻璃高光）
 *   5. 等离子发光双眸（支持跟随、聚焦、弯月笑眼、警觉、故障抖动、休眠光丝）
 *   6. 正面半圈炽亮吸积盘 + 正交思考星环 + 正面彗尾粒子（z >= 0，横跨球核前方）
 *   7. 超新星迸发火花（点击或完成瞬间向四周喷射阻尼拖尾粒子）
 */
import {
	buildSymmetricSigil,
	sampleCorePolygon,
	type BotShapeId,
} from "./shapes.ts";
import type { EyeMood } from "./state.ts";

export type Orbiter = {
	/** 0 = 主吸积盘星环；1 = 正交交叉思考星环 */
	ring: 0 | 1;
	angle: number;
	speedMul: number;
	radiusMul: number;
	yOffset: number;
	size: number;
	alpha: number;
	hueShift: number;
};

export type PulseWave = {
	/** 0 → 1 生命周期进度 */
	progress: number;
	speed: number;
	strength: number;
	tiltRoll: number;
};

export type BurstSpark = {
	x: number;
	y: number;
	vx: number;
	vy: number;
	life: number;
	maxLife: number;
	size: number;
	hueShift: number;
};

export type VfxWorld = {
	orbiters: Orbiter[];
	pulses: PulseWave[];
	sparks: BurstSpark[];
	pulseTimer: number;
	ringPhase: number;
};

export type RenderParams = {
	timeSec: number;
	/** 主色相（0–360，默认 210 冰电蓝） */
	hue: number;
	/** 辉光强度 0–1.4 */
	glow: number;
	/** 第二条交叉思考环显现度 0–1 */
	dualRing: number;
	/** 等离子边缘湍流 0–1 */
	turbulence: number;
	/** 挤压系数（1 = 正常，<1 压扁回弹） */
	squash: number;
	/** 倾斜角（度） */
	leanDeg: number;
	/** 归一化视线偏移 -1..1 */
	gazeX: number;
	gazeY: number;
	eyeOpen: number;
	sleepy: number;
	mood: EyeMood;
	/** 核心几何轮廓（默认 "circle"，完全向后兼容） */
	shape?: BotShapeId;
	/** 对称符文种子（shape === "sigil" 为发光主纹章；其余非 circle 轮廓呈现细腻水纹） */
	sigilSeed?: string;
};

/** 按画布尺寸分级粒子数量（小图标清晰省性能，大舞台星尘饱满） */
export function createVfxWorld(sizePx: number): VfxWorld {
	const count = sizePx <= 32 ? 12 : sizePx <= 64 ? 28 : 56;
	const orbiters: Orbiter[] = [];
	for (let i = 0; i < count; i++) {
		const isSecondary = i % 4 === 3;
		orbiters.push({
			ring: isSecondary ? 1 : 0,
			angle: (i / count) * Math.PI * 2 + Math.random() * 0.5,
			speedMul: 0.72 + Math.random() * 0.65,
			radiusMul: 1.28 + Math.random() * 0.42,
			yOffset: (Math.random() - 0.5) * 0.14,
			size: 0.016 + Math.random() * 0.026,
			alpha: 0.45 + Math.random() * 0.55,
			hueShift: (Math.random() - 0.5) * 38,
		});
	}
	return { orbiters, pulses: [], sparks: [], pulseTimer: 0.2, ringPhase: 0 };
}

/** 发射一圈 3D 扩散能量冲击波 */
export function emitPulse(world: VfxWorld, strength = 1, tiltRoll = -0.32): void {
	if (world.pulses.length > 6) world.pulses.shift();
	world.pulses.push({
		progress: 0,
		speed: 0.85 + strength * 0.25,
		strength,
		tiltRoll,
	});
}

/** 引爆超新星粒子（点击互动 / 任务完成时触发） */
export function emitSupernova(world: VfxWorld, count = 28): void {
	emitPulse(world, 1.3, -0.32);
	emitPulse(world, 0.95, 0.75);
	for (let i = 0; i < count; i++) {
		const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.28;
		const spd = 0.9 + Math.random() * 2.1;
		const maxLife = 0.48 + Math.random() * 0.45;
		world.sparks.push({
			x: Math.cos(a) * 0.25,
			y: Math.sin(a) * 0.25,
			vx: Math.cos(a) * spd,
			vy: Math.sin(a) * spd,
			life: maxLife,
			maxLife,
			size: 0.022 + Math.random() * 0.032,
			hueShift: (Math.random() - 0.5) * 56,
		});
	}
}

/** 推进粒子、星环相位与脉冲波物理状态 */
export function stepVfxWorld(
	world: VfxWorld,
	dt: number,
	orbitSpeed: number,
	pulseInterval: number,
): void {
	world.ringPhase += dt * orbitSpeed;
	for (const p of world.orbiters) {
		const dir = p.ring === 0 ? 1 : -0.85;
		p.angle += dt * orbitSpeed * p.speedMul * dir;
	}

	if (pulseInterval > 0) {
		world.pulseTimer -= dt;
		if (world.pulseTimer <= 0) {
			emitPulse(world, 0.95, -0.32 + (Math.random() - 0.5) * 0.16);
			world.pulseTimer = pulseInterval;
		}
	} else {
		world.pulseTimer = 0.18;
	}

	for (let i = world.pulses.length - 1; i >= 0; i--) {
		const w = world.pulses[i];
		w.progress += dt * w.speed;
		if (w.progress >= 1) world.pulses.splice(i, 1);
	}

	for (let i = world.sparks.length - 1; i >= 0; i--) {
		const s = world.sparks[i];
		s.life -= dt;
		if (s.life <= 0) {
			world.sparks.splice(i, 1);
			continue;
		}
		const drag = Math.pow(0.06, dt);
		s.vx *= drag;
		s.vy *= drag;
		s.x += s.vx * dt;
		s.y += s.vy * dt;
	}
}

function projectOrbit(
	angle: number,
	radius: number,
	yOff: number,
	tiltY: number,
	rollRad: number,
): { x: number; y: number; z: number } {
	const lx = Math.cos(angle) * radius;
	const lz = Math.sin(angle); // >0 在球体正面，<0 在球体背面
	const ly = lz * radius * tiltY + yOff * radius;
	const cr = Math.cos(rollRad);
	const sr = Math.sin(rollRad);
	return {
		x: lx * cr - ly * sr,
		y: lx * sr + ly * cr,
		z: lz,
	};
}

/** 分 7 层绘制完整的 3D 立体发光核心与星环 */
export function renderCoreBot(
	ctx: CanvasRenderingContext2D,
	width: number,
	height: number,
	world: VfxWorld,
	p: RenderParams,
): void {
	ctx.clearRect(0, 0, width, height);
	const cx = width * 0.5;
	const cy = height * 0.51;
	// 核心基准半径：留足星环与扩散脉冲的四周空间
	const R = Math.min(width, height) * 0.255;
	const breath = Math.sin(p.timeSec * 2.2) * 0.5 + 0.5;
	const hue = ((p.hue % 360) + 360) % 360;
	const accentHue = (hue + 28) % 360;

	// 视差：星环倾角随光标视线轻微摆动，带来真实 3D 悬浮感
	const mainRoll = -0.32 + p.gazeX * 0.1 + (p.leanDeg * Math.PI) / 180;
	const mainTilt = 0.34 + p.gazeY * 0.08;
	const secRoll = 0.78 - p.gazeX * 0.1;
	const secTilt = 0.32 - p.gazeY * 0.06;

	// ---- 1. 深空外层日冕大辉光（Additive Glow） ----
	ctx.save();
	ctx.globalCompositeOperation = "lighter";
	const coronaR = R * (2.15 + breath * 0.18 + p.glow * 0.22);
	const corona = ctx.createRadialGradient(cx, cy, R * 0.3, cx, cy, coronaR);
	const glowAlpha = Math.min(0.62, 0.16 + p.glow * 0.28);
	corona.addColorStop(0, `hsla(${hue}, 95%, 62%, ${glowAlpha})`);
	corona.addColorStop(0.45, `hsla(${accentHue}, 90%, 54%, ${glowAlpha * 0.45})`);
	corona.addColorStop(1, `hsla(${hue}, 90%, 50%, 0)`);
	ctx.fillStyle = corona;
	ctx.beginPath();
	ctx.arc(cx, cy, coronaR, 0, Math.PI * 2);
	ctx.fill();

	// ---- 2. 3D 扩散能量脉冲波（Working / Thinking / Burst） ----
	for (const wave of world.pulses) {
		const ease = 1 - Math.pow(1 - wave.progress, 2.4);
		const rx = R * (1.02 + ease * 1.15);
		const ry = rx * (0.42 + (1 - ease) * 0.16);
		const alpha = (1 - wave.progress) * 0.58 * wave.strength * Math.max(0.4, p.glow);
		ctx.save();
		ctx.translate(cx, cy);
		ctx.rotate(wave.tiltRoll);
		ctx.strokeStyle = `hsla(${hue}, 100%, 76%, ${alpha.toFixed(3)})`;
		ctx.lineWidth = Math.max(1.1, R * 0.055 * (1 - wave.progress * 0.65));
		ctx.beginPath();
		ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
		ctx.stroke();
		ctx.restore();
	}
	ctx.restore();

	// 绘制半圈吸积盘光带 + 轨道粒子的辅助函数（front=false 画背面，front=true 画正面）
	const drawAccretionHalf = (front: boolean) => {
		ctx.save();
		ctx.globalCompositeOperation = "lighter";

		// 主吸积盘连续流光弧（倾斜 3D 星环）
		const ringAlpha = Math.min(0.85, 0.16 + p.glow * 0.42);
		if (ringAlpha > 0.06) {
			ctx.save();
			ctx.translate(cx, cy);
			ctx.rotate(mainRoll);
			const rx = R * 1.48;
			const ry = rx * mainTilt;
			ctx.strokeStyle = `hsla(${hue}, 95%, ${front ? 76 : 58}%, ${(front ? ringAlpha : ringAlpha * 0.45).toFixed(3)})`;
			ctx.lineWidth = Math.max(1, R * (front ? 0.065 : 0.045));
			ctx.beginPath();
			ctx.ellipse(0, 0, rx, ry, 0, front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2);
			ctx.stroke();

			// 沿星环飞驰的高亮流光彗弧
			const cometStart = world.ringPhase % (Math.PI * 2);
			const normStart = ((cometStart % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
			const inFront = normStart < Math.PI;
			if (inFront === front && p.glow > 0.35) {
				ctx.strokeStyle = `hsla(${hue}, 100%, 92%, ${Math.min(0.95, p.glow * 0.72).toFixed(3)})`;
				ctx.lineWidth = Math.max(1.2, R * 0.09);
				ctx.beginPath();
				ctx.ellipse(0, 0, rx, ry, 0, normStart, normStart + 0.75);
				ctx.stroke();
			}
			ctx.restore();
		}

		// 第二条正交思考星环（thinking / working 时浮现）
		if (p.dualRing > 0.03) {
			ctx.save();
			ctx.translate(cx, cy);
			ctx.rotate(secRoll);
			const rx2 = R * 1.36;
			const ry2 = rx2 * secTilt;
			const a2 = p.dualRing * (front ? 0.55 : 0.25);
			ctx.strokeStyle = `hsla(${accentHue}, 100%, 78%, ${a2.toFixed(3)})`;
			ctx.lineWidth = Math.max(0.9, R * 0.045);
			ctx.beginPath();
			ctx.ellipse(0, 0, rx2, ry2, 0, front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2);
			ctx.stroke();
			ctx.restore();
		}

		// 环绕星尘粒子（带运动弧线彗尾）
		for (const orb of world.orbiters) {
			if (orb.ring === 1 && p.dualRing < 0.05) continue;
			const roll = orb.ring === 0 ? mainRoll : secRoll;
			const tilt = orb.ring === 0 ? mainTilt : secTilt;
			const pos = projectOrbit(orb.angle, R * orb.radiusMul, orb.yOffset, tilt, roll);
			const isFront = pos.z >= 0;
			if (isFront !== front) continue;

			const depthScale = 0.72 + (pos.z + 1) * 0.26;
			const ringFade = orb.ring === 1 ? p.dualRing : 1;
			const alpha = orb.alpha * ringFade * Math.min(1, 0.3 + p.glow * 0.68) * (front ? 1 : 0.5);
			if (alpha < 0.04) continue;

			const px = cx + pos.x;
			const py = cy + pos.y;
			const pr = Math.max(0.8, R * orb.size * depthScale);
			const pHue = (hue + orb.hueShift + 360) % 360;

			// 粒子拖尾
			const tailAngle = orb.angle - (orb.ring === 0 ? 0.22 : -0.22) * Math.min(1.6, 0.35 + p.glow);
			const tail = projectOrbit(tailAngle, R * orb.radiusMul, orb.yOffset, tilt, roll);
			ctx.strokeStyle = `hsla(${pHue}, 100%, 78%, ${(alpha * 0.48).toFixed(3)})`;
			ctx.lineWidth = pr * 1.15;
			ctx.lineCap = "round";
			ctx.beginPath();
			ctx.moveTo(cx + tail.x, cy + tail.y);
			ctx.lineTo(px, py);
			ctx.stroke();

			// 粒子亮核
			ctx.fillStyle = `hsla(${pHue}, 100%, 92%, ${alpha.toFixed(3)})`;
			ctx.beginPath();
			ctx.arc(px, py, pr, 0, Math.PI * 2);
			ctx.fill();
		}

		ctx.restore();
	};

	// ---- 3. 背面星环与粒子 ----
	drawAccretionHalf(false);

	// ---- 4. 3D 黑洞视界立体发光核心（多几何轮廓 + 对称符文核心） ----
	const shape: BotShapeId = p.shape ?? "circle";
	ctx.save();
	ctx.translate(cx, cy);
	ctx.rotate((p.leanDeg * Math.PI) / 180);
	const sx = 2 - p.squash;
	const sy = p.squash;
	ctx.scale(sx, sy);

	// 极坐标采样核心几何轮廓并叠加微弱等离子沸腾波纹
	const coreSteps = width <= 40 ? 32 : 56;
	const tracePolygon = (pts: readonly { x: number; y: number }[]) => {
		ctx.beginPath();
		for (let i = 0; i < pts.length; i++) {
			const pt = pts[i];
			if (i === 0) ctx.moveTo(pt.x, pt.y);
			else ctx.lineTo(pt.x, pt.y);
		}
		ctx.closePath();
	};
	const sampleScaledCore = (radiusScale: number, turbScale: number) =>
		sampleCorePolygon(
			shape,
			0,
			0,
			R * radiusScale * (1 + breath * 0.025),
			p.timeSec,
			p.turbulence * turbScale,
			coreSteps,
		);

	// 4a. 外圈沸腾等离子电弧光壳
	if (p.glow > 0.25) {
		ctx.save();
		ctx.globalCompositeOperation = "lighter";
		tracePolygon(sampleScaledCore(1.06, 1.45));
		ctx.fillStyle = `hsla(${hue}, 100%, 64%, ${(0.18 + p.glow * 0.18).toFixed(3)})`;
		ctx.fill();
		ctx.restore();
	}

	// 4b. 深邃立体核心主体（挡住背面星环，中心宇宙深蓝黑 → 边缘电光色）
	const bodyPts = sampleScaledCore(1, 0.85);
	tracePolygon(bodyPts);
	const lightX = -R * 0.28 + p.gazeX * R * 0.18;
	const lightY = -R * 0.3 + p.gazeY * R * 0.18;
	const bodyGrad = ctx.createRadialGradient(lightX, lightY, R * 0.08, 0, 0, R * 1.08);
	bodyGrad.addColorStop(0, `hsl(${hue}, 62%, 22%)`);
	bodyGrad.addColorStop(0.58, `hsl(${hue}, 74%, 10%)`);
	bodyGrad.addColorStop(0.86, `hsl(${hue}, 92%, ${Math.round(28 + p.glow * 18)}%)`);
	bodyGrad.addColorStop(1, `hsl(${hue}, 100%, ${Math.round(58 + p.glow * 24)}%)`);
	ctx.fillStyle = bodyGrad;
	ctx.fill();

	// 4b.5 对称符文核心（Sigil）：在眼睛下方层级柔和辉光，绝不遮挡情绪双眸
	if (shape === "sigil" || (shape !== "circle" && p.sigilSeed)) {
		drawCoreSigil(ctx, R, hue, accentHue, breath, shape, p, bodyPts);
	}

	// 4c. 菲涅尔炽亮视界内边缘环（Event Horizon Rim）
	tracePolygon(bodyPts);
	ctx.lineJoin = "round";
	ctx.strokeStyle = `hsla(${hue}, 100%, 86%, ${Math.min(0.96, 0.32 + p.glow * 0.55).toFixed(3)})`;
	ctx.lineWidth = Math.max(1.1, R * 0.068);
	ctx.stroke();

	// 4d. 左上方立体玻璃高光折射弧（圆形用平滑圆弧，多边形沿左上方内棱贴合折光）
	ctx.save();
	ctx.strokeStyle = `rgba(255, 255, 255, ${(0.18 + p.glow * 0.18).toFixed(3)})`;
	ctx.lineWidth = Math.max(1, R * 0.06);
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	if (shape === "circle" || shape === "sigil") {
		ctx.rotate(-0.58 + p.gazeX * 0.12);
		ctx.beginPath();
		ctx.arc(0, 0, R * 0.78, -0.55, 0.55);
		ctx.stroke();
	} else {
		const specPts = sampleCorePolygon(
			shape,
			0,
			0,
			R * 0.76 * (1 + breath * 0.02),
			p.timeSec,
			p.turbulence * 0.35,
			coreSteps,
		);
		// 取左上方 ~[200°, 262°] 对应的棱边段作为高光折线
		const startIdx = Math.floor(specPts.length * 0.56);
		const endIdx = Math.floor(specPts.length * 0.73);
		ctx.beginPath();
		for (let i = startIdx; i <= endIdx; i++) {
			const pt = specPts[i % specPts.length];
			if (i === startIdx) ctx.moveTo(pt.x, pt.y);
			else ctx.lineTo(pt.x, pt.y);
		}
		ctx.stroke();
	}
	ctx.restore();

	// ---- 5. 等离子情绪发光双眸 ----
	drawPlasmaEyes(ctx, R, hue, p, shape);

	ctx.restore();

	// ---- 6. 正面半圈吸积盘星环与前景粒子 ----
	drawAccretionHalf(true);

	// ---- 7. 超新星迸发火花（前景最亮层） ----
	if (world.sparks.length > 0) {
		ctx.save();
		ctx.globalCompositeOperation = "lighter";
		for (const s of world.sparks) {
			const t = Math.max(0, s.life / s.maxLife);
			const sxPos = cx + s.x * R;
			const syPos = cy + s.y * R;
			const txPos = sxPos - s.vx * R * 0.085;
			const tyPos = syPos - s.vy * R * 0.085;
			const sHue = (hue + s.hueShift + 360) % 360;
			const sr = Math.max(0.9, R * s.size * (0.5 + t * 0.7));

			ctx.strokeStyle = `hsla(${sHue}, 100%, 80%, ${(t * 0.85).toFixed(3)})`;
			ctx.lineWidth = sr * 1.2;
			ctx.lineCap = "round";
			ctx.beginPath();
			ctx.moveTo(txPos, tyPos);
			ctx.lineTo(sxPos, syPos);
			ctx.stroke();

			ctx.fillStyle = `hsla(${sHue}, 100%, 96%, ${t.toFixed(3)})`;
			ctx.beginPath();
			ctx.arc(sxPos, syPos, sr * 0.85, 0, Math.PI * 2);
			ctx.fill();
		}
		ctx.restore();
	}
}

/**
 * 在核心内层（眼睛下方）绘制对称符文（Sigil）：
 *   - `shape === "sigil"`：醒目的赫尔墨斯发光符文纹章 + 可选内星盘框 + 脊柱光点；
 *   - 其余非 `circle` 轮廓且传入 `sigilSeed`：在下半/背景叠加极细腻低透明度符文水纹（alpha ~ 0.16）。
 */
function drawCoreSigil(
	ctx: CanvasRenderingContext2D,
	R: number,
	hue: number,
	accentHue: number,
	breath: number,
	shape: BotShapeId,
	p: RenderParams,
	clipPts: readonly { x: number; y: number }[],
): void {
	const sigil = buildSymmetricSigil(p.sigilSeed || "hermes-sigil");
	const isHeroSigil = shape === "sigil";

	ctx.save();
	// 严格裁剪在核心轮廓内部，避免任何符文笔画溢出边缘
	ctx.beginPath();
	for (let i = 0; i < clipPts.length; i++) {
		const pt = clipPts[i];
		if (i === 0) ctx.moveTo(pt.x * 0.92, pt.y * 0.92);
		else ctx.lineTo(pt.x * 0.92, pt.y * 0.92);
	}
	ctx.closePath();
	ctx.clip();

	// 轻微视差（约眼部行程 1/3），赋予符文深嵌在球核内部的纵深感
	const ox = p.gazeX * R * 0.07;
	const oy = p.gazeY * R * 0.07 + (isHeroSigil ? 0 : R * 0.08);
	const scale = R * (isHeroSigil ? 0.56 : 0.48);

	ctx.translate(ox, oy);
	ctx.lineCap = "round";
	ctx.lineJoin = "round";

	if (isHeroSigil) {
		ctx.globalCompositeOperation = "lighter";

		// 可选星盘几何内框（外环 + 旋转菱框）
		if (sigil.hasFrame) {
			const frameR = R * (0.72 + breath * 0.02);
			const frameAlpha = Math.min(0.32, 0.14 + p.glow * 0.12);
			ctx.strokeStyle = `hsla(${hue}, 100%, 76%, ${frameAlpha.toFixed(3)})`;
			ctx.lineWidth = Math.max(0.8, R * 0.026);
			ctx.beginPath();
			ctx.arc(0, 0, frameR, 0, Math.PI * 2);
			ctx.stroke();

			ctx.strokeStyle = `hsla(${accentHue}, 100%, 82%, ${(frameAlpha * 0.65).toFixed(3)})`;
			ctx.beginPath();
			ctx.moveTo(0, -frameR * 0.94);
			ctx.lineTo(frameR * 0.94, 0);
			ctx.lineTo(0, frameR * 0.94);
			ctx.lineTo(-frameR * 0.94, 0);
			ctx.closePath();
			ctx.stroke();
		}

		// 构建符文路径
		const traceSigilSegments = () => {
			ctx.beginPath();
			for (const [x1, y1, x2, y2] of sigil.segments) {
				ctx.moveTo(x1 * scale, y1 * scale);
				ctx.lineTo(x2 * scale, y2 * scale);
			}
		};

		// 外层柔和辉光
		const haloAlpha = Math.min(0.42, 0.16 + p.glow * 0.18 + breath * 0.04);
		ctx.strokeStyle = `hsla(${hue}, 100%, 70%, ${haloAlpha.toFixed(3)})`;
		ctx.lineWidth = Math.max(1.8, R * 0.082);
		traceSigilSegments();
		ctx.stroke();

		// 内层锐利发光符文
		const coreAlpha = Math.min(0.62, 0.3 + p.glow * 0.24);
		ctx.strokeStyle = `hsla(${accentHue}, 100%, 88%, ${coreAlpha.toFixed(3)})`;
		ctx.lineWidth = Math.max(0.95, R * 0.036);
		traceSigilSegments();
		ctx.stroke();

		// 中轴星点（上下端与核心节点）
		const dotR = Math.max(0.9, R * 0.038);
		ctx.fillStyle = `hsla(${accentHue}, 100%, 92%, ${Math.min(0.7, coreAlpha + 0.08).toFixed(3)})`;
		for (const ny of [-1, 0, 1]) {
			ctx.beginPath();
			ctx.arc(0, ny * scale, ny === 0 ? dotR * 1.15 : dotR, 0, Math.PI * 2);
			ctx.fill();
		}
	} else {
		// 其余非 circle 轮廓：极细腻低透明度对称符文水纹（alpha ~ 0.16）
		const watermarkAlpha = Math.min(0.18, 0.12 + p.glow * 0.045);
		ctx.strokeStyle = `hsla(${accentHue}, 95%, 84%, ${watermarkAlpha.toFixed(3)})`;
		ctx.lineWidth = Math.max(0.75, R * 0.03);
		ctx.beginPath();
		for (const [x1, y1, x2, y2] of sigil.segments) {
			ctx.moveTo(x1 * scale, y1 * scale);
			ctx.lineTo(x2 * scale, y2 * scale);
		}
		ctx.stroke();
	}

	ctx.restore();
}

function drawPlasmaEyes(
	ctx: CanvasRenderingContext2D,
	R: number,
	hue: number,
	p: RenderParams,
	shape: BotShapeId,
): void {
	const travel = R * 0.26;
	const gx = p.gazeX * travel;
	const shapeEyeYOffset = shape === "triangle" ? R * 0.07 : shape === "shield" ? -R * 0.04 : 0;
	const gy = p.gazeY * travel + p.sleepy * R * 0.08 + shapeEyeYOffset;
	const jitterX = p.mood === "glitch" ? (Math.sin(p.timeSec * 43) > 0.65 ? R * 0.04 : 0) : 0;

	const eyeSpacing = R * 0.34;
	const eyeW = R * 0.19;
	const eyeH = R * 0.41 * Math.max(0.06, p.eyeOpen * (1 - p.sleepy * 0.35));

	const drawSingleEye = (side: -1 | 1) => {
		ctx.save();
		ctx.translate(side * eyeSpacing + gx + jitterX, -R * 0.03 + gy);

		if (p.mood === "happy") {
			// 弯月笑眼 ^ ^
			ctx.strokeStyle = `hsla(${hue}, 100%, 76%, 0.55)`;
			ctx.lineWidth = Math.max(2, R * 0.17);
			ctx.lineCap = "round";
			ctx.beginPath();
			ctx.arc(0, R * 0.08, R * 0.16, Math.PI * 1.15, Math.PI * 1.85);
			ctx.stroke();

			ctx.strokeStyle = "#ffffff";
			ctx.lineWidth = Math.max(1.3, R * 0.095);
			ctx.beginPath();
			ctx.arc(0, R * 0.08, R * 0.16, Math.PI * 1.15, Math.PI * 1.85);
			ctx.stroke();
			ctx.restore();
			return;
		}

		// 眼神倾斜表现情绪：focused 向内压眉有干劲；glitch 外斜疲惫
		const tilt =
			p.mood === "focused"
				? side * -0.18
				: p.mood === "glitch"
					? side * 0.22
					: -0.08;
		ctx.rotate(tilt);

		// 外层等离子眼晕
		ctx.save();
		ctx.globalCompositeOperation = "lighter";
		ctx.fillStyle = `hsla(${hue}, 100%, 72%, ${(0.32 + p.glow * 0.25).toFixed(3)})`;
		roundCapsule(ctx, eyeW * 1.55, eyeH + eyeW * 0.45);
		ctx.fill();
		ctx.restore();

		// 炽白发光眼核
		ctx.fillStyle = p.mood === "sleep" ? `hsla(${hue}, 60%, 75%, 0.55)` : "#ffffff";
		roundCapsule(ctx, eyeW, eyeH);
		ctx.fill();

		ctx.restore();
	};

	drawSingleEye(-1);
	drawSingleEye(1);
}

function roundCapsule(ctx: CanvasRenderingContext2D, w: number, h: number): void {
	const r = Math.min(w, h) * 0.5;
	const x = -w * 0.5;
	const y = -h * 0.5;
	ctx.beginPath();
	ctx.roundRect(x, y, w, h, r);
}
