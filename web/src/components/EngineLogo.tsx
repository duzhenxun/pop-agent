import { engineLogoSrc } from "../brand.ts";

/**
 * 各智能体引擎的统一品牌 Logo（复用在 `@` 提及面板、子代理交叉验证卡片、顶栏与底部状态栏引擎切换器）。
 *
 * 图标文件统一放在 `web/public/icons/engines/`，生产与开发都走 `/icons/engines/...`，
 * 避免外链在离线或内网环境下破图。
 */

/** 从交叉验证子代理的 `profile`（`cross-verify:<engine>`）中提取引擎名；普通子代理返回 null */
export function engineKeyFromSubagentProfile(profile: string | undefined | null): string | null {
	if (!profile || !profile.startsWith("cross-verify:")) return null;
	const key = profile.slice("cross-verify:".length).trim().toLowerCase();
	return key !== "" ? key : null;
}

export function EngineLogo({
	engine,
	size = 16,
	className,
}: {
	engine: string;
	size?: number;
	className?: string;
}) {
	const key = engine.trim().toLowerCase();
	const src = engineLogoSrc(key);
	if (!src) {
		const initial = (key[0] ?? "A").toUpperCase();
		return (
			<span
				className={`engine-logo engine-logo-fallback${className ? ` ${className}` : ""}`}
				style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.6)) }}
				aria-hidden="true"
			>
				{initial}
			</span>
		);
	}
	return (
		<img
			className={`engine-logo${className ? ` ${className}` : ""}`}
			src={src}
			width={size}
			height={size}
			alt=""
			aria-hidden="true"
			decoding="async"
		/>
	);
}
