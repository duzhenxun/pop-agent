import { useCallback, useEffect, useState } from "react";
import {
	DEFAULT_LOGIN_GUARD_SETTINGS,
	fetchAccessPasswordStatus,
	fetchLoginActivity,
	saveAccessPassword,
	saveLoginGuard,
	type LoginActivityEntry,
} from "../access-password.ts";
import { isRemoteAccess, logoutRemote } from "../auth-expiry.ts";
import { showToast } from "../toast.ts";
import { useT } from "../use-language.ts";
import { DevicePairingSettings } from "./DevicePairingSettings.tsx";
import { TotpSettings } from "./TotpSettings.tsx";

/** 「登录活动」那一列的时间：`11-02 19:42:10`（纯数字等宽，方便一眼扫完）。 */
function timeOf(at: number): string {
	const date = new Date(at);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 远程整页视图：与「设置 / 模型 / 技能 / 提示词」同级。
 * 按功能分为 6 张独立卡片：访问方式与密码、身份验证器、公网中继、手机 App 配对与设备、登录保护、登录活动。
 */
export function RemotePanel() {
	const t = useT();
	const remote = isRemoteAccess();
	const host = typeof location === "undefined" ? "" : location.host;
	const [passwordSet, setPasswordSet] = useState<boolean | null>(null);
	const [totpOn, setTotpOn] = useState(false);
	/** 是否经由公网中继访问（首帧按路径 `/h/<hostId>` 先猜一次，接口回包后以服务端为准） */
	const [viaRelay, setViaRelay] = useState(() =>
		typeof location !== "undefined" ? /^\/h\/[^/]+(?:\/|$)/.test(location.pathname) : false,
	);
	const [statusError, setStatusError] = useState("");
	const [draft, setDraft] = useState("");
	const [currentDraft, setCurrentDraft] = useState("");
	const [totpCodeDraft, setTotpCodeDraft] = useState("");
	const [saving, setSaving] = useState(false);
	const [guard, setGuard] = useState(DEFAULT_LOGIN_GUARD_SETTINGS);
	const [guardSaving, setGuardSaving] = useState(false);
	const [activity, setActivity] = useState<LoginActivityEntry[]>([]);
	const [activityError, setActivityError] = useState("");
	const [activityLoading, setActivityLoading] = useState(false);

	const loadActivity = useCallback(() => {
		setActivityLoading(true);
		void fetchLoginActivity().then((result) => {
			setActivityLoading(false);
			if (!result.ok) {
				setActivityError(result.error);
				return;
			}
			setActivityError("");
			setActivity(result.entries);
		});
	}, []);

	useEffect(() => {
		loadActivity();
	}, [loadActivity]);

	useEffect(() => {
		void fetchAccessPasswordStatus().then((result) => {
			if (result.ok) {
				setPasswordSet(result.set);
				setGuard(result.guard);
				setTotpOn(result.totp);
				setViaRelay(result.viaRelay);
				setStatusError("");
				return;
			}
			setStatusError(result.error);
		});
	}, [remote]);

	const saveGuard = () => {
		setGuardSaving(true);
		void saveLoginGuard(guard).then((result) => {
			setGuardSaving(false);
			if (!result.ok) {
				showToast({ text: result.error });
				return;
			}
			setGuard(result.guard);
			showToast({
				text: t(
					`已保存：连续错 ${result.guard.maxFailures} 次，暂停 ${result.guard.lockMinutes} 分钟`,
					`Saved: pause ${result.guard.lockMinutes} min after ${result.guard.maxFailures} wrong tries`,
				),
			});
		});
	};

	const save = () => {
		const password = draft.trim();
		if (password.length < 4) {
			showToast({ text: t("密码至少 4 位", "Use at least 4 characters") });
			return;
		}
		if (remote && passwordSet && currentDraft === "") {
			showToast({ text: t("先输入当前密码", "Enter the current password first") });
			return;
		}
		if (remote && passwordSet && totpOn && totpCodeDraft.trim() === "") {
			showToast({ text: t("先输入 6 位验证码", "Enter the 6-digit authenticator code first") });
			return;
		}
		setSaving(true);
		void saveAccessPassword(
			password,
			remote ? currentDraft : undefined,
			remote && totpOn ? totpCodeDraft : undefined,
		).then((result) => {
			setSaving(false);
			if (!result.ok) {
				showToast({ text: result.error });
				return;
			}
			setPasswordSet(true);
			setStatusError("");
			setDraft("");
			setCurrentDraft("");
			setTotpCodeDraft("");
			showToast({ text: t("访问密码已保存，立即生效", "Password saved — active now") });
		});
	};

	const stateText =
		passwordSet === null
			? statusError !== ""
				? statusError
				: t("读取中…", "Loading…")
			: passwordSet
				? t("已设置", "Set")
				: t("未设置", "Not set");

	return (
		<div className="settings-stack">
			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("访问方式与密码", "Access & password")}</span>
					<span className="settings-sub">
						{remote
							? t(`通过 ${host} 远程访问`, `Remote — ${host}`)
							: t("本机访问（免密）", "This machine (no password)")}
					</span>
				</div>
				<div className="settings-hint">
					{remote
						? t(
								"远程访问必须输密码；域名 / 外网 IP / 局域网 IP / 公网中继都能访问。这里改密码要先输入当前密码，登录保护与登录活动（含完整 IP）也在这里查看。",
								"Remote access always needs the password. Changing it here needs the current password. Login protection and login activity (with full IPs) are here too.",
							)
						: t(
								"本机直连（127.0.0.1）不需要密码。设一个之后，远程用任意域名 / 局域网 IP / 公网中继打开都要先输它。",
								"The local address (127.0.0.1) needs no password. Once set, any remote address — domain, LAN IP or public relay — will ask for it.",
							)}
				</div>
				{remote ? (
					<div className="settings-row">
						<button type="button" className="btn btn-tiny" onClick={() => logoutRemote()}>
							{t("退出登录", "Sign out")}
						</button>
						<span className="settings-hint">
							{t(
								"清掉这台浏览器上的登录 cookie（有效期 7 天，每次访问顺延）。",
								"Clears the login cookie in this browser (valid 7 days, renewed on every visit).",
							)}
						</span>
					</div>
				) : null}
				<div className="settings-row">
					<span className="settings-field">{t("访问密码", "Password")}</span>
					{remote && passwordSet ? (
						<input
							className="settings-input settings-password-input"
							type="password"
							value={currentDraft}
							autoComplete="current-password"
							placeholder={t("当前密码", "Current password")}
							aria-label={t("当前密码", "Current password")}
							onChange={(event) => setCurrentDraft(event.target.value)}
						/>
					) : null}
					{remote && passwordSet && totpOn ? (
						<input
							className="settings-input settings-password-input"
							type="text"
							inputMode="numeric"
							autoComplete="one-time-code"
							value={totpCodeDraft}
							placeholder={t("6 位验证码", "6-digit code")}
							aria-label={t("6 位验证码", "6-digit code")}
							onChange={(event) => setTotpCodeDraft(event.target.value)}
						/>
					) : null}
					<input
						className="settings-input settings-password-input"
						type="password"
						value={draft}
						autoComplete="new-password"
						placeholder={
							passwordSet
								? t("输入新密码以修改（至少 4 位）", "New password to change it (min 4)")
								: t("设置访问密码（至少 4 位）", "Set a password (min 4)")
						}
						onChange={(event) => setDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !saving) save();
						}}
					/>
					<button type="button" className="btn btn-tiny" onClick={save} disabled={saving || draft.trim() === ""}>
						{saving ? t("保存中…", "Saving…") : t("保存", "Save")}
					</button>
					<span className="settings-hint">
						{t("当前：", "Now: ")}
						{stateText}
					</span>
				</div>
				<div className="settings-hint">
					{t(
						"密码存在数据目录的 password 文件里（默认 ~/.pop-agent/password），保存后立即生效，不用重启。忘了就删掉这个文件再重启，或者启动时带 pop -P <新密码>（也会写进去）。",
						"Stored in the data directory's password file (default ~/.pop-agent/password). It applies immediately — no restart. Forgot it? Delete that file and restart, or start with pop -P <new password> (that is saved too).",
					)}
				</div>
			</div>

			<TotpSettings enabled={totpOn} canManage={!viaRelay} onChange={setTotpOn} onToast={(text) => showToast({ text })} />

			<DevicePairingSettings
				canManage={!viaRelay}
				onToast={(text) => showToast({ text })}
				onActivityChanged={loadActivity}
			/>

			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("登录保护", "Login protection")}</span>
					<span className="settings-sub">{t("防密码爆破锁定策略", "Brute-force lockout policy")}</span>
				</div>
				<div className="settings-row">
					<label className="settings-field">
						<span>{t("连续错", "After")}</span>
						<input
							className="settings-number"
							type="number"
							inputMode="numeric"
							min={1}
							max={20}
							value={guard.maxFailures}
							onChange={(event) => {
								const value = Number(event.target.value);
								if (!Number.isFinite(value)) return;
								setGuard((current) => ({
									...current,
									maxFailures: Math.min(20, Math.max(1, Math.round(value))),
								}));
							}}
						/>
						<span>{t("次后，暂停", "wrong tries, pause for")}</span>
					</label>
					<label className="settings-field">
						<input
							className="settings-number"
							type="number"
							inputMode="numeric"
							min={1}
							max={1440}
							value={guard.lockMinutes}
							onChange={(event) => {
								const value = Number(event.target.value);
								if (!Number.isFinite(value)) return;
								setGuard((current) => ({
									...current,
									lockMinutes: Math.min(1440, Math.max(1, Math.round(value))),
								}));
							}}
						/>
						<span>{t("分钟", "minutes")}</span>
					</label>
					<button type="button" className="btn btn-tiny" onClick={saveGuard} disabled={guardSaving}>
						{guardSaving ? t("保存中…", "Saving…") : t("保存", "Save")}
					</button>
				</div>
				<div className="settings-hint">
					{t(
						"同一个来源连续输错密码到达这个次数，就暂停一段时间，不再比对密码（挡在线爆破）。默认 3 次 / 30 分钟；锁会落盘，重启服务也不会放行。填 1–20 次、1–1440 分钟。",
						"After this many wrong passwords from the same source, sign-in is paused for a while (anti-brute-force). Default: 3 tries / 30 minutes. Locks are persisted across restarts. Range: 1–20 tries, 1–1440 minutes.",
					)}
				</div>
			</div>

			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("登录活动", "Login activity")}</span>
					<span className="settings-sub">
						{t("最近 200 条登录记录（显示完整 IP，不含普通访问日志）", "Latest 200 sign-in events (full IPs)")}
					</span>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={loadActivity} disabled={activityLoading}>
						{activityLoading ? t("刷新中…", "Refreshing…") : t("刷新", "Refresh")}
					</button>
				</div>
				{activityError !== "" ? <div className="settings-hint">{activityError}</div> : null}
				<div className="settings-activity">
					{activity.length === 0 ? (
						<div className="settings-hint">
							{activityLoading ? t("读取中…", "Loading…") : t("还没有登录记录。", "No sign-in activity yet.")}
						</div>
					) : (
						activity.map((entry, idx) => {
							const channelLabel =
								entry.channel === "relay_web" || entry.viaRelay
									? t("公网中继", "Relay")
									: entry.channel === "mobile_app"
										? t("手机 App", "App")
										: entry.channel === "direct_web"
											? t("网页直连", "Direct")
											: entry.channel === "basic"
												? "Basic"
												: null;
							const channelClass =
								entry.channel === "relay_web" || entry.viaRelay
									? "remote-channel-relay"
									: entry.channel === "mobile_app"
										? "remote-channel-app"
										: "remote-channel-direct";
							return (
								<div
									className={`settings-activity-row settings-activity-${entry.kind}`}
									key={`${entry.at}-${entry.address}-${entry.kind}-${idx}`}
								>
									<span className="settings-activity-time">{timeOf(entry.at)}</span>
									<span className="settings-activity-ip">{entry.address}</span>
									{channelLabel ? (
										<span className={`remote-channel-tag ${channelClass}`}>{channelLabel}</span>
									) : null}
									{entry.device ? <span className="settings-activity-device">{entry.device}</span> : null}
									<span className="settings-activity-kind">
										{entry.kind === "success"
											? entry.detail || t("登录成功", "Signed in")
											: entry.kind === "revoked"
												? entry.detail || t("已踢下线", "Revoked")
												: entry.kind === "locked"
													? t(
															`连续错 ${entry.attempts ?? 0} 次，已暂停 ${entry.lockMinutes ?? 0} 分钟`,
															`${entry.attempts ?? 0} wrong tries — paused ${entry.lockMinutes ?? 0} min`,
														)
													: t(
															`密码错误（连续第 ${entry.attempts ?? 1} 次）`,
															`Wrong password (try ${entry.attempts ?? 1})`,
														)}
									</span>
								</div>
							);
						})
					)}
				</div>
			</div>
		</div>
	);
}
