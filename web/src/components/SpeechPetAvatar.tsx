/**
 * 朗读小宠物的手绘感矢量形象（统一圆润团子风，64×64 viewBox）。
 *
 * 为什么从系统 emoji 换成自绘 SVG：
 *   - 各系统 emoji 风格不统一（苹果的猫/狐狸/兔子只有方头，企鹅却是全身），且表情偏僵硬；
 *   - 自绘矢量图采用统一的软萌圆润比例、柔和渐变与暖深色描边，在浅色 / 深色主题及
 *     选择器小图（26px）和桌面悬浮（52px）两种尺寸下都清晰耐看；
 *   - 内部梯度 ID 用 `useId()` 隔离，避免设置面板和右下角悬浮宠物同时渲染时发生 `<defs>` 冲突。
 */
import { useId } from "react";
import type { PetAnimalId } from "../speech-pet-prefs.ts";

export interface SpeechPetAvatarProps {
	animal: PetAnimalId;
	/** 正在朗读时显示轻微张嘴说话动画（仍保持同一只动物、不换表情） */
	speaking?: boolean;
	/** 开启偶发眨眼（仅用于悬浮宠物，选择器里保持静态） */
	animated?: boolean;
	className?: string;
}

export function SpeechPetAvatar({
	animal,
	speaking = false,
	animated = false,
	className,
}: SpeechPetAvatarProps) {
	const rawId = useId();
	// useId 在 React 19 中包含冒号（如 :r1:），去掉冒号避免在 url(#...) 里出现转义问题
	const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, "");
	const cls = [
		"speech-pet-svg",
		animated ? "is-animated" : "",
		speaking ? "is-speaking" : "",
		className ?? "",
	]
		.filter(Boolean)
		.join(" ");

	return (
		<svg
			viewBox="0 0 64 64"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={cls}
			aria-hidden="true"
		>
			{animal === "cat" && <CatArt uid={uid} speaking={speaking} />}
			{animal === "fox" && <FoxArt uid={uid} speaking={speaking} />}
			{animal === "rabbit" && <RabbitArt uid={uid} speaking={speaking} />}
			{animal === "penguin" && <PenguinArt uid={uid} speaking={speaking} />}
			{animal === "shiba" && <ShibaArt uid={uid} speaking={speaking} />}
			{animal === "panda" && <PandaArt uid={uid} speaking={speaking} />}
		</svg>
	);
}

interface ArtProps {
	uid: string;
	speaking: boolean;
}

/** 1. 小橘猫：奶橘圆团子 + 虎斑额纹 + 粉耳 + 小肉垫 */
function CatArt({ uid, speaking }: ArtProps) {
	const bodyGrad = `${uid}-cat-body`;
	const bellyGrad = `${uid}-cat-belly`;
	const earGrad = `${uid}-cat-ear`;
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={bodyGrad} x1="20" y1="12" x2="46" y2="56" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFE4A3" />
					<stop offset="52%" stopColor="#FFB85C" />
					<stop offset="100%" stopColor="#F29441" />
				</linearGradient>
				<linearGradient id={bellyGrad} x1="32" y1="40" x2="32" y2="56" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFBF2" />
					<stop offset="100%" stopColor="#FCE9CD" />
				</linearGradient>
				<linearGradient id={earGrad} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="#FFB3C6" />
					<stop offset="100%" stopColor="#FF8CA8" />
				</linearGradient>
			</defs>

			{/* 左耳 + 右耳（软圆角三角，先画再被头盖住底边） */}
			<path
				d="M14 29 C11.5 19, 13 10.5, 16.5 10 C20 9.5, 25.5 14.5, 28 19.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#4A2E1E"
				strokeWidth="2"
			/>
			<path
				d="M50 29 C52.5 19, 51 10.5, 47.5 10 C44 9.5, 38.5 14.5, 36 19.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#4A2E1E"
				strokeWidth="2"
			/>
			{/* 粉色内耳 */}
			<path d="M16.2 24.5 C15 18.5, 15.8 14, 17.5 13.8 C19.4 13.6, 22.8 16.5, 24.2 19.8 Z" fill={`url(#${earGrad})`} />
			<path d="M47.8 24.5 C49 18.5, 48.2 14, 46.5 13.8 C44.6 13.6, 41.2 16.5, 39.8 19.8 Z" fill={`url(#${earGrad})`} />

			{/* 软萌团子头身 */}
			<path
				d="M32 16.5 C45.5 16.5, 54 25.5, 54 37.5 C54 48.8, 45.2 55.5, 32 55.5 C18.8 55.5, 10 48.8, 10 37.5 C10 25.5, 18.5 16.5, 32 16.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#4A2E1E"
				strokeWidth="2"
			/>
			{/* 奶油小胸毛 / 肚肚 */}
			<ellipse cx="32" cy="49.2" rx="11.5" ry="5.4" fill={`url(#${bellyGrad})`} />

			{/* 顶部柔和光泽 */}
			<ellipse cx="25" cy="22.5" rx="6.5" ry="2.6" fill="#FFFFFF" opacity="0.34" transform="rotate(-14 25 22.5)" />

			{/* 额头三道虎斑纹 */}
			<path d="M32 17.5 V23.2" stroke="#D97228" strokeWidth="2.5" />
			<path d="M27.3 18.3 Q28.2 21.2 28.8 22.8" stroke="#D97228" strokeWidth="2.1" />
			<path d="M36.7 18.3 Q35.8 21.2 35.2 22.8" stroke="#D97228" strokeWidth="2.1" />
			{/* 脸颊侧边橘猫小条纹 */}
			<path d="M11.6 34.5 L15.2 35.5 M11.4 39 L15 39.2" stroke="#D97228" strokeWidth="1.8" opacity="0.75" />
			<path d="M52.4 34.5 L48.8 35.5 M52.6 39 L49 39.2" stroke="#D97228" strokeWidth="1.8" opacity="0.75" />

			{/* 亮晶晶大眼睛（支持眨眼动画） */}
			<g className="pet-eyes">
				<ellipse cx="23.5" cy="34.5" rx="3.1" ry="3.6" fill="#321F16" />
				<circle cx="22.4" cy="33.1" r="1.25" fill="#FFFFFF" />
				<circle cx="24.6" cy="35.9" r="0.6" fill="#FFFFFF" opacity="0.85" />

				<ellipse cx="40.5" cy="34.5" rx="3.1" ry="3.6" fill="#321F16" />
				<circle cx="39.4" cy="33.1" r="1.25" fill="#FFFFFF" />
				<circle cx="41.6" cy="35.9" r="0.6" fill="#FFFFFF" opacity="0.85" />
			</g>

			{/* 腮红 */}
			<ellipse cx="17.8" cy="39.8" rx="3.6" ry="2.1" fill="#FF7C98" opacity="0.52" />
			<ellipse cx="46.2" cy="39.8" rx="3.6" ry="2.1" fill="#FF7C98" opacity="0.52" />

			{/* 粉色小鼻头 */}
			<path d="M30.2 37.6 Q32 36.8 33.8 37.6 Q32 39.8 30.2 37.6 Z" fill="#FF7E9B" />

			{/* 小胡须 */}
			<path d="M10.5 36.8 L6.2 35.6 M10.5 40.8 L6.4 41.6" stroke="#6E452C" strokeWidth="1.5" opacity="0.75" />
			<path d="M53.5 36.8 L57.8 35.6 M53.5 40.8 L57.6 41.6" stroke="#6E452C" strokeWidth="1.5" opacity="0.75" />

			{/* 嘴巴：说话时轻轻张开小粉嘴，平时是可爱的 :3 嘴 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path d="M28.5 40.8 Q32 41.5 35.5 40.8 Q34.8 46.2 32 46.2 Q29.2 46.2 28.5 40.8 Z" fill="#E96A7D" stroke="#4A2E1E" strokeWidth="1.5" />
					<ellipse cx="32" cy="44.2" rx="1.8" ry="1.1" fill="#FFA4B4" />
				</g>
			) : (
				<path
					d="M27.6 40.6 Q29.8 43.8 32 41 Q34.2 43.8 36.4 40.6"
					stroke="#4A2E1E"
					strokeWidth="1.75"
					fill="none"
				/>
			)}

			{/* 两只小肉爪 */}
			<ellipse cx="23" cy="53.6" rx="4.2" ry="2.7" fill="#FFF7EA" stroke="#4A2E1E" strokeWidth="1.7" />
			<ellipse cx="41" cy="53.6" rx="4.2" ry="2.7" fill="#FFF7EA" stroke="#4A2E1E" strokeWidth="1.7" />
		</g>
	);
}

/** 2. 小狐狸：暖橘蓬松脸 + 深咖耳尖 + 奶油双颊 + 侧面露出的大尾巴 */
function FoxArt({ uid, speaking }: ArtProps) {
	const furGrad = `${uid}-fox-fur`;
	const cheekGrad = `${uid}-fox-cheek`;
	const earLeftClip = `${uid}-fox-ear-l`;
	const earRightClip = `${uid}-fox-ear-r`;
	const tailClip = `${uid}-fox-tail`;
	const tailPath =
		"M46 49 C54 49, 60.5 43.5, 59.5 36.5 C59 33, 55.2 31.8, 52.5 35.5 C50 38.8, 47.5 42, 44.5 44 Z";
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={furGrad} x1="18" y1="10" x2="48" y2="54" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFB86C" />
					<stop offset="50%" stopColor="#F47D3B" />
					<stop offset="100%" stopColor="#DF5E28" />
				</linearGradient>
				<linearGradient id={cheekGrad} x1="32" y1="34" x2="32" y2="55" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFBF4" />
					<stop offset="100%" stopColor="#F9E8D2" />
				</linearGradient>
				<clipPath id={earLeftClip}>
					<path d="M13 29 C9.5 18.5, 11 9.5, 15.2 9 C19.5 8.5, 26 14.5, 29 20.5 Z" />
				</clipPath>
				<clipPath id={earRightClip}>
					<path d="M51 29 C54.5 18.5, 53 9.5, 48.8 9 C44.5 8.5, 38 14.5, 35 20.5 Z" />
				</clipPath>
				<clipPath id={tailClip}>
					<path d={tailPath} />
				</clipPath>
			</defs>

			{/* 探出右边的小毛尾巴（白尖裁进轮廓里，外描边盖在最上层） */}
			<g>
				<path d={tailPath} fill={`url(#${furGrad})`} />
				<path
					d="M52.2 34.2 C55 31.5, 60.2 32.5, 60.8 36.6 C61.2 39.2, 58.6 41.2, 55.8 41.4 C54 39.2, 52.6 36.8, 52.2 34.2 Z"
					fill="#FFF8EE"
					clipPath={`url(#${tailClip})`}
				/>
				<path d={tailPath} fill="none" stroke="#4A2A1D" strokeWidth="1.9" />
			</g>

			{/* 大耳朵 + 深咖耳尖 + 蓬松奶油内耳 */}
			<g>
				<path d="M13 29 C9.5 18.5, 11 9.5, 15.2 9 C19.5 8.5, 26 14.5, 29 20.5 Z" fill={`url(#${furGrad})`} />
				<path d="M9 8 H22 V16.5 Q15.5 18 9 15.5 Z" fill="#4A2B20" clipPath={`url(#${earLeftClip})`} />
				<path d="M15.2 25 C14.2 19.8, 15.2 15.6, 17 15.4 C19.2 15.2, 22.8 18, 24.4 21.2 Z" fill="#FFF3E2" />
				<path
					d="M13 29 C9.5 18.5, 11 9.5, 15.2 9 C19.5 8.5, 26 14.5, 29 20.5 Z"
					fill="none"
					stroke="#4A2A1D"
					strokeWidth="2"
				/>
			</g>
			<g>
				<path d="M51 29 C54.5 18.5, 53 9.5, 48.8 9 C44.5 8.5, 38 14.5, 35 20.5 Z" fill={`url(#${furGrad})`} />
				<path d="M42 8 H55 V15.5 Q48.5 18 42 16.5 Z" fill="#4A2B20" clipPath={`url(#${earRightClip})`} />
				<path d="M48.8 25 C49.8 19.8, 48.8 15.6, 47 15.4 C44.8 15.2, 41.2 18, 39.6 21.2 Z" fill="#FFF3E2" />
				<path
					d="M51 29 C54.5 18.5, 53 9.5, 48.8 9 C44.5 8.5, 38 14.5, 35 20.5 Z"
					fill="none"
					stroke="#4A2A1D"
					strokeWidth="2"
				/>
			</g>

			{/* 狐狸头轮廓（双颊蓬松圆润、下巴小巧可爱） */}
			<path
				d="M32 17.5 C44.5 17.5, 52.5 25, 53.5 35.5 C54.2 43, 47.5 49.5, 39.2 52.8 C35.5 54.3, 33.8 55, 32 55 C30.2 55, 28.5 54.3, 24.8 52.8 C16.5 49.5, 9.8 43, 10.5 35.5 C11.5 25, 19.5 17.5, 32 17.5 Z"
				fill={`url(#${furGrad})`}
			/>

			{/* 经典奶油白双颊毛（左右柔美弧线在鼻梁下汇合） */}
			<path
				d="M10.7 36.2 C16.2 35.5, 22.8 38.8, 28.5 43.2 C30.2 44.5, 31.2 44.8, 32 44.8 C32.8 44.8, 33.8 44.5, 35.5 43.2 C41.2 38.8, 47.8 35.5, 53.3 36.2 C53.4 43.2, 47 49.6, 39.2 52.8 C35.5 54.3, 33.8 55, 32 55 C30.2 55, 28.5 54.3, 24.8 52.8 C17 49.6, 10.6 43.2, 10.7 36.2 Z"
				fill={`url(#${cheekGrad})`}
			/>
			{/* 头部外描边盖在最上层保持干净 */}
			<path
				d="M32 17.5 C44.5 17.5, 52.5 25, 53.5 35.5 C54.2 43, 47.5 49.5, 39.2 52.8 C35.5 54.3, 33.8 55, 32 55 C30.2 55, 28.5 54.3, 24.8 52.8 C16.5 49.5, 9.8 43, 10.5 35.5 C11.5 25, 19.5 17.5, 32 17.5 Z"
				fill="none"
				stroke="#4A2A1D"
				strokeWidth="2"
			/>

			{/* 额头高光与小毛簇 */}
			<ellipse cx="26" cy="23.5" rx="6" ry="2.4" fill="#FFFFFF" opacity="0.3" transform="rotate(-12 26 23.5)" />

			{/* 灵动大眼睛 */}
			<g className="pet-eyes">
				<ellipse cx="23.2" cy="34.2" rx="3" ry="3.5" fill="#321D15" />
				<circle cx="22.1" cy="32.8" r="1.2" fill="#FFFFFF" />
				<circle cx="24.2" cy="35.6" r="0.58" fill="#FFFFFF" opacity="0.85" />

				<ellipse cx="40.8" cy="34.2" rx="3" ry="3.5" fill="#321D15" />
				<circle cx="39.7" cy="32.8" r="1.2" fill="#FFFFFF" />
				<circle cx="41.8" cy="35.6" r="0.58" fill="#FFFFFF" opacity="0.85" />
			</g>

			{/* 腮红 */}
			<ellipse cx="17.8" cy="41.2" rx="3.5" ry="2" fill="#FF7F9A" opacity="0.5" />
			<ellipse cx="46.2" cy="41.2" rx="3.5" ry="2" fill="#FF7F9A" opacity="0.5" />

			{/* 乌黑圆鼻头 + 高光 */}
			<ellipse cx="32" cy="41.2" rx="3.1" ry="2.2" fill="#3B231A" />
			<ellipse cx="31.1" cy="40.5" rx="0.9" ry="0.55" fill="#FFFFFF" opacity="0.7" />

			{/* 嘴巴 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path d="M28.8 45.2 Q32 45.8 35.2 45.2 Q34.5 50 32 50 Q29.5 50 28.8 45.2 Z" fill="#E8687B" stroke="#4A2A1D" strokeWidth="1.5" />
					<ellipse cx="32" cy="48.2" rx="1.6" ry="0.95" fill="#FFA4B4" />
				</g>
			) : (
				<path d="M28.2 45.2 Q30.2 48 32 45.6 Q33.8 48 35.8 45.2" stroke="#4A2A1D" strokeWidth="1.7" fill="none" />
			)}
		</g>
	);
}

/** 3. 小白兔：棉花糖团子 + 一竖一微弯的长耳朵 + 樱花粉内耳 */
function RabbitArt({ uid, speaking }: ArtProps) {
	const bodyGrad = `${uid}-rab-body`;
	const earGrad = `${uid}-rab-ear`;
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={bodyGrad} x1="22" y1="16" x2="44" y2="57" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFFFF" />
					<stop offset="68%" stopColor="#FFF7FA" />
					<stop offset="100%" stopColor="#EFE4EC" />
				</linearGradient>
				<linearGradient id={earGrad} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="#FFC0D2" />
					<stop offset="100%" stopColor="#FF97B5" />
				</linearGradient>
			</defs>

			{/* 左长耳（微微向左扬起） */}
			<path
				d="M20.5 28 C16.2 19.5, 16 9.5, 20.5 7.5 C24.8 5.6, 28.5 13.5, 28.5 25 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#5A4552"
				strokeWidth="1.95"
			/>
			<path
				d="M21.8 24.5 C19.4 18.8, 19.5 12, 21.4 11 C23.3 10.1, 25.5 15.2, 25.7 22.8 Z"
				fill={`url(#${earGrad})`}
			/>

			{/* 右长耳（俏皮微弯，增加灵动感） */}
			<path
				d="M36 25 C36.5 14.5, 40.5 7.5, 45.2 9.2 C49.5 10.8, 48.2 20, 43.2 28.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#5A4552"
				strokeWidth="1.95"
			/>
			<path
				d="M38.6 22.8 C39.3 15.8, 41.8 12, 43.8 12.8 C45.6 13.5, 44.8 19, 42 24.8 Z"
				fill={`url(#${earGrad})`}
			/>

			{/* 棉花糖圆滚滚身体/脸 */}
			<path
				d="M32 21.5 C44.8 21.5, 53 29.2, 53 40 C53 49.8, 44.8 55.8, 32 55.8 C19.2 55.8, 11 49.8, 11 40 C11 29.2, 19.2 21.5, 32 21.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#5A4552"
				strokeWidth="1.95"
			/>

			{/* 头部柔光 */}
			<ellipse cx="25.5" cy="27.2" rx="6.2" ry="2.5" fill="#FFFFFF" opacity="0.7" transform="rotate(-12 25.5 27.2)" />

			{/* 水汪汪大眼 */}
			<g className="pet-eyes">
				<ellipse cx="23.5" cy="38.2" rx="3.1" ry="3.6" fill="#3A2632" />
				<circle cx="22.4" cy="36.8" r="1.25" fill="#FFFFFF" />
				<circle cx="24.6" cy="39.5" r="0.6" fill="#FFFFFF" opacity="0.88" />

				<ellipse cx="40.5" cy="38.2" rx="3.1" ry="3.6" fill="#3A2632" />
				<circle cx="39.4" cy="36.8" r="1.25" fill="#FFFFFF" />
				<circle cx="41.6" cy="39.5" r="0.6" fill="#FFFFFF" opacity="0.88" />
			</g>

			{/* 樱花粉腮红 */}
			<ellipse cx="17.6" cy="43" rx="3.9" ry="2.2" fill="#FF94B2" opacity="0.55" />
			<ellipse cx="46.4" cy="43" rx="3.9" ry="2.2" fill="#FF94B2" opacity="0.55" />

			{/* 粉粉小鼻头 */}
			<ellipse cx="32" cy="41.2" rx="2.1" ry="1.45" fill="#FF84A6" />

			{/* 小兔嘴 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path d="M29 44.2 Q32 44.8 35 44.2 Q34.4 49 32 49 Q29.6 49 29 44.2 Z" fill="#F27292" stroke="#5A4552" strokeWidth="1.45" />
					<ellipse cx="32" cy="47.2" rx="1.5" ry="0.9" fill="#FFB0C5" />
				</g>
			) : (
				<path d="M28.2 44.2 Q30.1 46.8 32 44.4 Q33.9 46.8 35.8 44.2" stroke="#5A4552" strokeWidth="1.65" fill="none" />
			)}

			{/* 胸前两只小粉爪 */}
			<ellipse cx="24.5" cy="54" rx="4" ry="2.5" fill="#FFFFFF" stroke="#5A4552" strokeWidth="1.65" />
			<ellipse cx="39.5" cy="54" rx="4" ry="2.5" fill="#FFFFFF" stroke="#5A4552" strokeWidth="1.65" />
		</g>
	);
}

/** 4. 小企鹅：雾蓝圆滚滚企鹅仔 + 心形白脸肚 + 呆毛 + 橘色小嘴小脚 */
function PenguinArt({ uid, speaking }: ArtProps) {
	const bodyGrad = `${uid}-pen-body`;
	const bellyGrad = `${uid}-pen-belly`;
	const beakGrad = `${uid}-pen-beak`;
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={bodyGrad} x1="18" y1="10" x2="46" y2="56" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#7B96C7" />
					<stop offset="55%" stopColor="#556FA1" />
					<stop offset="100%" stopColor="#3D5380" />
				</linearGradient>
				<linearGradient id={bellyGrad} x1="32" y1="20" x2="32" y2="55" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFFFF" />
					<stop offset="100%" stopColor="#EDF3FB" />
				</linearGradient>
				<linearGradient id={beakGrad} x1="32" y1="31" x2="32" y2="40" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFC154" />
					<stop offset="100%" stopColor="#F48A2A" />
				</linearGradient>
			</defs>

			{/* 橘色小脚丫 */}
			<ellipse cx="23.5" cy="54.5" rx="5.5" ry="2.8" fill={`url(#${beakGrad})`} stroke="#2B3654" strokeWidth="1.8" />
			<ellipse cx="40.5" cy="54.5" rx="5.5" ry="2.8" fill={`url(#${beakGrad})`} stroke="#2B3654" strokeWidth="1.8" />

			{/* 两只俏皮小翅膀 */}
			<path
				d="M15 31 C8.5 34.5, 7.5 42.5, 11.2 44.5 C13.8 46, 17 42, 18.5 37 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#2B3654"
				strokeWidth="1.9"
			/>
			<path
				d="M49 31 C55.5 34.5, 56.5 42.5, 52.8 44.5 C50.2 46, 47 42, 45.5 37 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#2B3654"
				strokeWidth="1.9"
			/>

			{/* 头顶可爱小呆毛 */}
			<path d="M31.5 12.5 Q30 7.5 33.8 7.8 Q33.2 10.5 34.2 12.6" fill={`url(#${bodyGrad})`} stroke="#2B3654" strokeWidth="1.8" />

			{/* 圆鼓鼓企鹅身体 */}
			<path
				d="M32 12 C44 12, 51 22.5, 51 37 C51 48.8, 43.2 54.5, 32 54.5 C20.8 54.5, 13 48.8, 13 37 C13 22.5, 20 12, 32 12 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#2B3654"
				strokeWidth="2"
			/>

			{/* 头部光泽 */}
			<ellipse cx="25.5" cy="17.2" rx="5.5" ry="2.1" fill="#FFFFFF" opacity="0.25" transform="rotate(-16 25.5 17.2)" />

			{/* 经典心形白脸 + 圆润白肚皮 */}
			<path
				d="M32 24.5 C28.5 19.5, 18.5 20.5, 18.5 30.5 C18.5 34.2, 19.8 36.2, 18.4 39.8 C17 44.5, 21.8 52.5, 32 52.5 C42.2 52.5, 47 44.5, 45.6 39.8 C44.2 36.2, 45.5 34.2, 45.5 30.5 C45.5 20.5, 35.5 19.5, 32 24.5 Z"
				fill={`url(#${bellyGrad})`}
			/>

			{/* 亮晶晶眼睛 */}
			<g className="pet-eyes">
				<ellipse cx="24.2" cy="30.2" rx="2.9" ry="3.4" fill="#232B42" />
				<circle cx="23.2" cy="28.9" r="1.15" fill="#FFFFFF" />
				<circle cx="25.1" cy="31.5" r="0.55" fill="#FFFFFF" opacity="0.85" />

				<ellipse cx="39.8" cy="30.2" rx="2.9" ry="3.4" fill="#232B42" />
				<circle cx="38.8" cy="28.9" r="1.15" fill="#FFFFFF" />
				<circle cx="40.7" cy="31.5" r="0.55" fill="#FFFFFF" opacity="0.85" />
			</g>

			{/* 腮红 */}
			<ellipse cx="19.5" cy="35" rx="3.2" ry="1.9" fill="#FF8FA8" opacity="0.55" />
			<ellipse cx="44.5" cy="35" rx="3.2" ry="1.9" fill="#FF8FA8" opacity="0.55" />

			{/* 橘色小嘴：说话时微张露出小内嘴 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path
						d="M27.2 34.2 Q32 30.8 36.8 34.2 Q32 37.5 27.2 34.2 Z"
						fill={`url(#${beakGrad})`}
						stroke="#2B3654"
						strokeWidth="1.5"
					/>
					<path
						d="M28.5 35.5 Q32 41 35.5 35.5 Z"
						fill="#E8687B"
						stroke="#2B3654"
						strokeWidth="1.4"
					/>
				</g>
			) : (
				<g>
					<path
						d="M27 34.2 Q32 30.8 37 34.2 Q32 39.2 27 34.2 Z"
						fill={`url(#${beakGrad})`}
						stroke="#2B3654"
						strokeWidth="1.55"
					/>
					<ellipse cx="30.8" cy="33.4" rx="1.5" ry="0.65" fill="#FFFFFF" opacity="0.55" />
				</g>
			)}
		</g>
	);
}

/** 5. 小柴犬：焦糖圆脸 + 豆眉 + 奶油大脸颊 + 红色小方巾 */
function ShibaArt({ uid, speaking }: ArtProps) {
	const coatGrad = `${uid}-shiba-coat`;
	const creamGrad = `${uid}-shiba-cream`;
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={coatGrad} x1="18" y1="12" x2="46" y2="54" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FAD089" />
					<stop offset="55%" stopColor="#EC9C48" />
					<stop offset="100%" stopColor="#DA8030" />
				</linearGradient>
				<linearGradient id={creamGrad} x1="32" y1="32" x2="32" y2="54" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFBF4" />
					<stop offset="100%" stopColor="#F9EAD4" />
				</linearGradient>
			</defs>

			{/* 柴犬厚实立耳 */}
			<path
				d="M14.5 28 C12 19, 13.5 11, 17.5 11 C21.2 11, 25.5 15.5, 27.5 20 Z"
				fill={`url(#${coatGrad})`}
				stroke="#4A2E1B"
				strokeWidth="2"
			/>
			<path d="M16.8 24 C15.8 18.8, 16.5 14.8, 18.4 14.8 C20.2 14.8, 22.8 17.4, 24 20.2 Z" fill="#FDE4C8" />

			<path
				d="M49.5 28 C52 19, 50.5 11, 46.5 11 C42.8 11, 38.5 15.5, 36.5 20 Z"
				fill={`url(#${coatGrad})`}
				stroke="#4A2E1B"
				strokeWidth="2"
			/>
			<path d="M47.2 24 C48.2 18.8, 47.5 14.8, 45.6 14.8 C43.8 14.8, 41.2 17.4, 40 20.2 Z" fill="#FDE4C8" />

			{/* 肉乎乎大脸盘 */}
			<path
				d="M32 16.5 C45 16.5, 54 25, 54 37 C54 47.8, 45 53.8, 32 53.8 C19 53.8, 10 47.8, 10 37 C10 25, 19 16.5, 32 16.5 Z"
				fill={`url(#${coatGrad})`}
			/>

			{/* 经典柴犬奶油面罩（双颊圆润 + 鼻梁尖） */}
			<path
				d="M10.4 37.8 C15 35.2, 22.5 34.5, 28.2 37.5 C30 34.2, 34 34.2, 35.8 37.5 C41.5 34.5, 49 35.2, 53.6 37.8 C53.2 47.8, 44.5 53.8, 32 53.8 C19.5 53.8, 10.8 47.8, 10.4 37.8 Z"
				fill={`url(#${creamGrad})`}
			/>

			{/* 头部描边 */}
			<path
				d="M32 16.5 C45 16.5, 54 25, 54 37 C54 47.8, 45 53.8, 32 53.8 C19 53.8, 10 47.8, 10 37 C10 25, 19 16.5, 32 16.5 Z"
				fill="none"
				stroke="#4A2E1B"
				strokeWidth="2"
			/>

			{/* 标志性奶油豆眉 */}
			<ellipse cx="24.5" cy="27.2" rx="2.7" ry="1.8" fill="#FFF7EA" transform="rotate(-10 24.5 27.2)" />
			<ellipse cx="39.5" cy="27.2" rx="2.7" ry="1.8" fill="#FFF7EA" transform="rotate(10 39.5 27.2)" />

			{/* 亮晶晶眼睛 */}
			<g className="pet-eyes">
				<ellipse cx="23.2" cy="34.2" rx="3" ry="3.4" fill="#321F15" />
				<circle cx="22.1" cy="32.9" r="1.2" fill="#FFFFFF" />
				<circle cx="24.2" cy="35.5" r="0.58" fill="#FFFFFF" opacity="0.85" />

				<ellipse cx="40.8" cy="34.2" rx="3" ry="3.4" fill="#321F15" />
				<circle cx="39.7" cy="32.9" r="1.2" fill="#FFFFFF" />
				<circle cx="41.8" cy="35.5" r="0.58" fill="#FFFFFF" opacity="0.85" />
			</g>

			{/* 腮红 */}
			<ellipse cx="17.2" cy="40.2" rx="3.6" ry="2.1" fill="#FF869E" opacity="0.52" />
			<ellipse cx="46.8" cy="40.2" rx="3.6" ry="2.1" fill="#FF869E" opacity="0.52" />

			{/* 狗鼻头 */}
			<ellipse cx="32" cy="38.8" rx="3.2" ry="2.2" fill="#3A2318" />
			<ellipse cx="31.1" cy="38.1" rx="0.9" ry="0.55" fill="#FFFFFF" opacity="0.65" />

			{/* 开心笑容 + 小粉舌 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path d="M27.8 42.5 Q32 43.2 36.2 42.5 Q35.5 48.2 32 48.2 Q28.5 48.2 27.8 42.5 Z" fill="#EB6C7E" stroke="#4A2E1B" strokeWidth="1.5" />
					<ellipse cx="32" cy="46.2" rx="2" ry="1.2" fill="#FFA6B6" />
				</g>
			) : (
				<g>
					<path d="M29.8 43.5 Q32 48.2 34.2 43.5 Z" fill="#FF8EA4" stroke="#4A2E1B" strokeWidth="1.3" />
					<path d="M27.4 42.2 Q29.7 45.4 32 42.6 Q34.3 45.4 36.6 42.2" stroke="#4A2E1B" strokeWidth="1.75" fill="none" />
				</g>
			)}

			{/* 红色小方巾 + 小金铃 */}
			<path d="M22 52.2 Q32 56.8 42 52.2 L38 56.8 Q32 58.6 26 56.8 Z" fill="#EF6461" stroke="#4A2E1B" strokeWidth="1.65" />
			<circle cx="32" cy="55.2" r="2.2" fill="#FFD166" stroke="#4A2E1B" strokeWidth="1.3" />
		</g>
	);
}

/** 6. 小熊猫：糯米团子 + 软炭黑圆耳与八字眼圈 + 亮晶晶眼神 */
function PandaArt({ uid, speaking }: ArtProps) {
	const bodyGrad = `${uid}-pan-body`;
	const darkGrad = `${uid}-pan-dark`;
	return (
		<g strokeLinecap="round" strokeLinejoin="round">
			<defs>
				<linearGradient id={bodyGrad} x1="22" y1="14" x2="44" y2="56" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#FFFFFF" />
					<stop offset="70%" stopColor="#FAF8F6" />
					<stop offset="100%" stopColor="#EAE6E2" />
				</linearGradient>
				<linearGradient id={darkGrad} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="#58525E" />
					<stop offset="100%" stopColor="#36323C" />
				</linearGradient>
			</defs>

			{/* 两只圆圆黑耳朵 */}
			<circle cx="16.8" cy="18.5" r="7.4" fill={`url(#${darkGrad})`} stroke="#2B272E" strokeWidth="1.8" />
			<circle cx="15.2" cy="16.6" r="2.3" fill="#FFFFFF" opacity="0.22" />
			<circle cx="47.2" cy="18.5" r="7.4" fill={`url(#${darkGrad})`} stroke="#2B272E" strokeWidth="1.8" />
			<circle cx="45.6" cy="16.6" r="2.3" fill="#FFFFFF" opacity="0.22" />

			{/* 糯米圆脸团子 */}
			<path
				d="M32 16.5 C45.2 16.5, 53.5 25, 53.5 37 C53.5 48.2, 44.8 54.8, 32 54.8 C19.2 54.8, 10.5 48.2, 10.5 37 C10.5 25, 18.8 16.5, 32 16.5 Z"
				fill={`url(#${bodyGrad})`}
				stroke="#38323B"
				strokeWidth="2"
			/>

			{/* 顶部小高光 */}
			<ellipse cx="26" cy="22.5" rx="6" ry="2.4" fill="#FFFFFF" opacity="0.7" transform="rotate(-12 26 22.5)" />

			{/* 经典软萌微斜黑眼圈 */}
			<ellipse cx="22.4" cy="35.2" rx="6.2" ry="5.1" fill={`url(#${darkGrad})`} transform="rotate(-18 22.4 35.2)" />
			<ellipse cx="41.6" cy="35.2" rx="6.2" ry="5.1" fill={`url(#${darkGrad})`} transform="rotate(18 41.6 35.2)" />

			{/* 黑眼圈里的灵动高光眼 */}
			<g className="pet-eyes">
				<circle cx="23.4" cy="34.5" r="2.6" fill="#18151B" />
				<circle cx="22.4" cy="33.3" r="1.25" fill="#FFFFFF" />
				<circle cx="24.5" cy="35.7" r="0.6" fill="#FFFFFF" opacity="0.88" />

				<circle cx="40.6" cy="34.5" r="2.6" fill="#18151B" />
				<circle cx="39.6" cy="33.3" r="1.25" fill="#FFFFFF" />
				<circle cx="41.7" cy="35.7" r="0.6" fill="#FFFFFF" opacity="0.88" />
			</g>

			{/* 腮红 */}
			<ellipse cx="16.8" cy="42.2" rx="3.7" ry="2.1" fill="#FF8CA8" opacity="0.56" />
			<ellipse cx="47.2" cy="42.2" rx="3.7" ry="2.1" fill="#FF8CA8" opacity="0.56" />

			{/* 黑豆鼻头 */}
			<ellipse cx="32" cy="38.8" rx="2.9" ry="2" fill="#2E2932" />
			<ellipse cx="31.2" cy="38.1" rx="0.85" ry="0.5" fill="#FFFFFF" opacity="0.6" />

			{/* 嘴巴 */}
			{speaking ? (
				<g className="pet-mouth-talk">
					<path d="M28.6 42.2 Q32 42.8 35.4 42.2 Q34.7 47.4 32 47.4 Q29.3 47.4 28.6 42.2 Z" fill="#EC6D82" stroke="#38323B" strokeWidth="1.45" />
					<ellipse cx="32" cy="45.5" rx="1.7" ry="1" fill="#FFA6B8" />
				</g>
			) : (
				<path d="M27.8 42.2 Q29.9 45.2 32 42.5 Q34.1 45.2 36.2 42.2" stroke="#38323B" strokeWidth="1.75" fill="none" />
			)}

			{/* 两只小黑爪 */}
			<ellipse cx="22.8" cy="53.6" rx="4.4" ry="2.7" fill={`url(#${darkGrad})`} stroke="#2B272E" strokeWidth="1.5" />
			<ellipse cx="41.2" cy="53.6" rx="4.4" ry="2.7" fill={`url(#${darkGrad})`} stroke="#2B272E" strokeWidth="1.5" />
		</g>
	);
}
