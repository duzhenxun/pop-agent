/**
 * 引擎账户剩余额度卡片（Antigravity `agy usage --json` / Codex 订阅 `account/rateLimits/read`）。
 *
 * 展示分组限额（如 Gemini / Claude 与 GPT / Codex）的每周与 5 小时剩余百分比、
 * 环形进度与完全刷新倒计时，支持手动点击刷新。
 */
import { useCallback, useEffect, useState } from "react";
import {
	fetchEngineQuota,
	getCachedEngineQuota,
	type EngineQuotaBucket,
	type EngineQuotaGroup,
	type EngineQuotaView,
} from "../ws.ts";
import { useLanguage, useT } from "../use-language.ts";

/** 圆环 r=9，周长约 56.55 */
const RING_RADIUS = 9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function localizeGroupName(name: string, language: string): string {
	if (language === "en") return name;
	const lower = name.trim().toLowerCase();
	if (lower === "gemini models") return "Gemini 模型";
	if (lower === "claude and gpt models") return "Claude 与 GPT 模型";
	if (lower === "codex") return "Codex 订阅额度";
	return name;
}

function localizeBucketTitle(bucket: EngineQuotaBucket, language: string): string {
	const win = bucket.window?.toLowerCase();
	if (language === "en") {
		if (win === "weekly") return "Weekly Limit Remaining";
		if (win === "5h") return "Five Hour Limit Remaining";
		return bucket.name;
	}
	if (win === "weekly") return "每周限额剩余";
	if (win === "5h") return "5 小时限额剩余";
	return bucket.name;
}

function formatCountdown(ms: number, language: string): string {
	const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
	const days = Math.floor(totalMinutes / (24 * 60));
	const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
	const minutes = totalMinutes % 60;
	if (language === "en") {
		if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
		if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
		return minutes > 0 ? `${minutes}m` : "<1m";
	}
	if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
	if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
	return minutes > 0 ? `${minutes} 分钟` : "不到 1 分钟";
}

function localizeBucketSubtitle(bucket: EngineQuotaBucket, nowMs: number, language: string): string | null {
	if (!bucket.resetAt) return null;
	const resetMs = Date.parse(bucket.resetAt);
	if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
	const countdown = formatCountdown(resetMs - nowMs, language);
	const win = bucket.window?.toLowerCase();
	if (language === "en") {
		const scope = win === "weekly" ? "weekly limit" : win === "5h" ? "5-hour limit" : "limit";
		return `You have used some of your ${scope}. It will fully refresh in ${countdown}.`;
	}
	const scope = win === "weekly" ? "每周限额" : win === "5h" ? "5 小时限额" : "限额";
	return `您已使用了部分${scope}。它将在以下时间后完全刷新：${countdown}`;
}

function formatResetTooltip(resetAt: string | null, language: string): string | undefined {
	if (!resetAt) return undefined;
	const date = new Date(resetAt);
	if (!Number.isFinite(date.getTime())) return undefined;
	const formatted = date.toLocaleString(language === "en" ? "en-US" : "zh-CN", {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
	return language === "en" ? `Resets at ${formatted}` : `刷新时间：${formatted}`;
}

function formatFetchedTime(fetchedAt: number, language: string): string {
	const date = new Date(fetchedAt);
	return date.toLocaleTimeString(language === "en" ? "en-US" : "zh-CN", {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function ringTone(percent: number): "good" | "warn" | "low" {
	if (percent >= 40) return "good";
	if (percent >= 15) return "warn";
	return "low";
}

function QuotaGroupCard({
	group,
	nowMs,
	language,
}: {
	group: EngineQuotaGroup;
	nowMs: number;
	language: string;
}) {
	return (
		<div className="engine-quota-group">
			<div className="engine-quota-group-head">
				<strong className="engine-quota-group-title">{localizeGroupName(group.name, language)}</strong>
				{group.description ? (
					<span className="engine-quota-info" title={group.description} aria-label={group.description}>
						ⓘ
					</span>
				) : null}
			</div>
			<div className="engine-quota-card">
				{group.buckets.map((bucket) => {
					const subtitle = localizeBucketSubtitle(bucket, nowMs, language);
					const resetTip = formatResetTooltip(bucket.resetAt, language);
					const dash = Math.max(0, Math.min(RING_CIRCUMFERENCE, bucket.remainingFraction * RING_CIRCUMFERENCE));
					const tone = ringTone(bucket.remainingPercent);
					return (
						<div className="engine-quota-row" key={bucket.id} title={resetTip}>
							<div className="engine-quota-copy">
								<div className="engine-quota-label">{localizeBucketTitle(bucket, language)}</div>
								{subtitle ? <div className="engine-quota-desc">{subtitle}</div> : null}
							</div>
							<div className="engine-quota-meter">
								<span className="engine-quota-pct mono">{bucket.remainingPercent}%</span>
								<svg
									className={`engine-quota-ring engine-quota-ring-${tone}`}
									viewBox="0 0 24 24"
									aria-hidden="true"
								>
									<circle className="engine-quota-ring-bg" cx="12" cy="12" r={RING_RADIUS} />
									<circle
										className="engine-quota-ring-fg"
										cx="12"
										cy="12"
										r={RING_RADIUS}
										style={{ strokeDasharray: `${dash.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}` }}
									/>
								</svg>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function EngineQuotaSection(props: {
	engine: string;
	hideTitle?: boolean;
	quota?: EngineQuotaView | null;
	loading?: boolean;
	error?: string | null;
	onRefresh?: () => void;
}) {
	const { engine, hideTitle = false } = props;
	const controlled = props.onRefresh !== undefined;
	const t = useT();
	const { language } = useLanguage();
	const [localQuota, setLocalQuota] = useState<EngineQuotaView | null>(() =>
		controlled ? null : getCachedEngineQuota(engine),
	);
	const [localLoading, setLocalLoading] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);
	const [nowMs, setNowMs] = useState(() => Date.now());

	const load = useCallback(
		async (force: boolean) => {
			setLocalLoading(true);
			setLocalError(null);
			const result = await fetchEngineQuota(force);
			setNowMs(Date.now());
			if (!result.ok) {
				setLocalLoading(false);
				setLocalError(result.message ?? t("获取额度失败", "Failed to load quota"));
				return;
			}
			const needsFollowUp = !force && result.supported === true && result.quota?.refreshing === true;
			if (result.supported && result.quota) {
				setLocalQuota(result.quota);
			}
			if (!needsFollowUp) {
				setLocalLoading(false);
				return;
			}
			const fresh = await fetchEngineQuota(true);
			setLocalLoading(false);
			setNowMs(Date.now());
			if (fresh.ok && fresh.supported && fresh.quota) {
				setLocalQuota(fresh.quota);
			}
		},
		[t],
	);

	useEffect(() => {
		if (controlled) {
			setNowMs(Date.now());
			return;
		}
		if (engine !== "agy" && engine !== "codex") {
			setLocalQuota(null);
			setLocalError(null);
			return;
		}
		let active = true;
		const cached = getCachedEngineQuota(engine);
		if (cached) setLocalQuota(cached);
		setLocalLoading(true);
		setLocalError(null);
		void fetchEngineQuota(false).then(async (result) => {
			if (!active) return;
			setNowMs(Date.now());
			if (!result.ok) {
				setLocalLoading(false);
				setLocalError(result.message ?? t("获取额度失败", "Failed to load quota"));
				return;
			}
			const needsFollowUp = result.supported === true && result.quota?.refreshing === true;
			if (result.supported && result.quota) setLocalQuota(result.quota);
			if (!needsFollowUp) {
				setLocalLoading(false);
				return;
			}
			const fresh = await fetchEngineQuota(true);
			if (!active) return;
			setLocalLoading(false);
			setNowMs(Date.now());
			if (fresh.ok && fresh.supported && fresh.quota) setLocalQuota(fresh.quota);
		});
		return () => {
			active = false;
		};
	}, [controlled, engine, t]);

	const quota = controlled ? (props.quota ?? null) : localQuota;
	const loading = controlled ? props.loading === true : localLoading;
	const error = controlled ? (props.error ?? null) : localError;
	const refresh = controlled ? props.onRefresh! : () => void load(true);

	useEffect(() => {
		if (quota) setNowMs(Date.now());
	}, [quota]);

	if (engine !== "agy" && engine !== "codex") return null;

	const showDescription = engine !== "agy" && Boolean(quota?.description);

	return (
		<section className="engine-quota-section" aria-label={t("账户剩余额度", "Account quota")}>
			<div className="engine-quota-bar">
				{hideTitle ? (
					showDescription ? (
						<div className="engine-quota-bar-desc">{quota?.description}</div>
					) : null
				) : (
					<div className="engine-quota-bar-title">
						{t("账户剩余额度", "Account quota")}
						{showDescription && quota?.description ? (
							<span className="engine-quota-info" title={quota.description} aria-label={quota.description}>
								ⓘ
							</span>
						) : null}
					</div>
				)}
				<span className="topbar-spacer" />
				<div className="engine-quota-bar-actions">
					{quota ? (
						<span className="side-panel-count engine-quota-updated">
							{t(`更新于 ${formatFetchedTime(quota.fetchedAt, language)}`, `Updated ${formatFetchedTime(quota.fetchedAt, language)}`)}
						</span>
					) : null}
					<button type="button" className="btn btn-tiny" disabled={loading} onClick={refresh}>
						{loading ? t("刷新中…", "Refreshing…") : t("刷新额度", "Refresh quota")}
					</button>
				</div>
			</div>

			{error && !quota ? (
				<div className="engine-quota-state side-error">{error}</div>
			) : !quota && loading ? (
				<div className="engine-quota-state">{t("正在读取账户剩余额度…", "Loading account quota…")}</div>
			) : quota ? (
				<>
					{error ? <div className="side-panel-hint side-error">{error}</div> : null}
					<div className="engine-quota-groups">
						{quota.groups.map((group) => (
							<QuotaGroupCard key={group.name} group={group} nowMs={nowMs} language={language} />
						))}
					</div>
				</>
			) : null}
		</section>
	);
}
