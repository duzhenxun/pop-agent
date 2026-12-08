/**
 * 桌面 App 顶栏「点击重启以更新」胶囊与更新说明浮层。
 *
 * 行为约定：
 *  - 后台检查、静默下载期间完全不出现，不打断当前对话；
 *  - 仅当 Rust 校验完 Ed25519 签名并进入 `ready`（或正在 `installing`）时才渲染；
 *  - 悬停展示版本对比（当前 → 最新）、发布日期、更新要点及「查看完整更新说明」链接；
 *  - 若当前有任务正在运行，点击先在浮层内给一次轻确认，避免意外中断运行中的 Agent。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	extractUpdateHighlights,
	installDesktopUpdateAndRestart,
	useDesktopUpdate,
} from "../desktop-updater.ts";
import { showToast } from "../toast.ts";
import { useLanguage, useT } from "../use-language.ts";

const RELEASES_FALLBACK_URL = "https://github.com/duzhenxun/pop-agent/releases";

export function DesktopUpdatePill({ hasRunningTask }: { hasRunningTask: boolean }) {
	const info = useDesktopUpdate();
	const t = useT();
	const { language } = useLanguage();
	const btnRef = useRef<HTMLButtonElement | null>(null);
	const closeTimerRef = useRef<number | null>(null);

	const [open, setOpen] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

	const visible = info !== null && (info.state === "ready" || info.state === "installing");
	const busy = installing || info?.state === "installing";

	const highlights = useMemo(
		() => extractUpdateHighlights(info?.notes, language, 4),
		[info?.notes, language],
	);

	const cancelClose = useCallback(() => {
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	}, []);

	const scheduleClose = useCallback(() => {
		if (confirming) return;
		cancelClose();
		closeTimerRef.current = window.setTimeout(() => {
			setOpen(false);
			closeTimerRef.current = null;
		}, 180);
	}, [cancelClose, confirming]);

	useEffect(() => () => cancelClose(), [cancelClose]);

	useLayoutEffect(() => {
		if (!open || !btnRef.current) return;
		const updatePos = () => {
			const rect = btnRef.current?.getBoundingClientRect();
			if (!rect) return;
			const cardWidth = 360;
			const margin = 12;
			const idealLeft = rect.left + rect.width / 2 - cardWidth / 2;
			const clampedLeft = Math.max(margin, Math.min(window.innerWidth - cardWidth - margin, idealLeft));
			setPos({ top: rect.bottom + 8, left: clampedLeft });
		};
		updatePos();
		window.addEventListener("resize", updatePos);
		return () => window.removeEventListener("resize", updatePos);
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setConfirming(false);
				setOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);

	const runInstall = useCallback(async () => {
		if (busy) return;
		setInstalling(true);
		setConfirming(false);
		try {
			await installDesktopUpdateAndRestart();
		} catch (error) {
			setInstalling(false);
			const message = error instanceof Error ? error.message : String(error);
			showToast({
				text: t(`重启更新失败：${message}`, `Failed to restart and update: ${message}`),
			});
		}
	}, [busy, t]);

	const handlePillClick = useCallback(() => {
		if (busy) return;
		if (hasRunningTask) {
			cancelClose();
			setConfirming(true);
			setOpen(true);
			return;
		}
		void runInstall();
	}, [busy, cancelClose, hasRunningTask, runInstall]);

	if (!visible || !info) return null;

	const currentLabel = `v${info.currentVersion.replace(/^v/i, "")}`;
	const targetLabel = info.version ? `v${info.version.replace(/^v/i, "")}` : "";
	const releaseUrl = info.releaseUrl || RELEASES_FALLBACK_URL;

	return (
		<>
			<button
				ref={btnRef}
				type="button"
				className={`desktop-update-pill no-drag${busy ? " is-installing" : ""}`}
				disabled={busy}
				onClick={handlePillClick}
				onMouseEnter={() => {
					cancelClose();
					setOpen(true);
				}}
				onMouseLeave={scheduleClose}
				onFocus={() => {
					cancelClose();
					setOpen(true);
				}}
				aria-expanded={open}
				aria-label={t("点击重启以更新", "Restart to update")}
			>
				<span className="desktop-update-pill-icon" aria-hidden="true">
					<svg viewBox="0 0 16 16" fill="none">
						<circle cx="8" cy="8" r="6.6" stroke="currentColor" strokeWidth="1.4" />
						<path
							d="M8 4.8v5.8m0 0-2.3-2.3M8 10.6l2.3-2.3"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</span>
				<span className="desktop-update-pill-label">
					{busy ? t("正在重启更新…", "Updating…") : t("点击重启以更新", "Restart to update")}
				</span>
				<span className="desktop-update-pill-chevron" aria-hidden="true">
					›
				</span>
			</button>

			{open && pos
				? createPortal(
						<div
							className="desktop-update-popover no-drag"
							style={{ top: pos.top, left: pos.left }}
							role="dialog"
							aria-label={t("新版本更新说明", "Release notes")}
							onMouseEnter={cancelClose}
							onMouseLeave={scheduleClose}
						>
							<div className="desktop-update-versions">
								<span className="desktop-update-ver">{currentLabel}</span>
								<span className="desktop-update-ver-tag">{t("（当前）", "(current)")}</span>
								<span className="desktop-update-arrow" aria-hidden="true">
									→
								</span>
								<span className="desktop-update-ver desktop-update-ver-new">{targetLabel}</span>
								<span className="desktop-update-ver-tag">{t("（最新）", "(latest)")}</span>
							</div>

							{info.pubDate ? (
								<div className="desktop-update-date">
									{t(`发布于 ${info.pubDate}`, `Released on ${info.pubDate}`)}
								</div>
							) : null}

							{highlights.length > 0 ? (
								<ul className="desktop-update-notes">
									{highlights.map((item, idx) => (
										<li key={idx}>{item}</li>
									))}
								</ul>
							) : (
								<p className="desktop-update-empty">
									{t(
										"新版本安装包已在后台下载并完成签名校验，重启即可生效。",
										"The signed update package has been downloaded in the background. Restart to apply.",
									)}
								</p>
							)}

							{confirming ? (
								<div className="desktop-update-confirm">
									<span>
										{t(
											"当前有任务正在运行，立即重启会中断本次回复，确认更新？",
											"A task is currently running. Restarting now will interrupt it. Continue?",
										)}
									</span>
									<div className="desktop-update-confirm-actions">
										<button
											type="button"
											className="desktop-update-btn-cancel"
											onClick={() => {
												setConfirming(false);
												setOpen(false);
											}}
										>
											{t("稍后", "Later")}
										</button>
										<button
											type="button"
											className="desktop-update-btn-go"
											onClick={() => void runInstall()}
										>
											{t("立即重启更新", "Restart now")}
										</button>
									</div>
								</div>
							) : null}

							<div className="desktop-update-foot">
								<a
									className="desktop-update-link"
									href={releaseUrl}
									target="_blank"
									rel="noreferrer"
								>
									{t("查看完整更新说明", "View full release notes")}
								</a>
								{!confirming ? (
									<button
										type="button"
										className="desktop-update-foot-restart"
										disabled={busy}
										onClick={handlePillClick}
									>
										{busy ? t("更新中…", "Updating…") : t("立即重启", "Restart")}
									</button>
								) : null}
							</div>
						</div>,
						document.body,
					)
				: null}
		</>
	);
}
