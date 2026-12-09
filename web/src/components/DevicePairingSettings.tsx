/**
 * 「设置 → 远程」里的两张独立卡片：
 *   1. 「公网中继（网页访问）」：连接官方/自建公网中继后直接展示可点击打开、一键复制的公网访问网址
 *      （供未安装手机 App 的人通过浏览器 + 访问密码使用），并在同卡片展示已登录的远程浏览器设备，支持随时单端踢下线；
 *   2. 「手机 App 配对与设备（独立扫码）」：专供手机 App 扫码配对签发独立设备令牌（与浏览器网址分离），同样支持单端踢下线。
 */
import qrcode from "qrcode-generator";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	createPairingTicket,
	fetchPairedDevices,
	fetchRelayStatus,
	fetchWebSessions,
	revokeAllPairedDevices,
	revokeAllWebSessions,
	revokePairedDevice,
	revokeWebSession,
	saveRelayConfig,
	testRelayLatency,
	type PairedDevice,
	type PairingTicket,
	type RelayLatencyResult,
	type RelayStatus,
	type WebSession,
} from "../access-password.ts";
import { formatDeviceCountry, latencyTone, resolveRelayColo } from "../relay-geo.ts";
import { useLanguage, useT } from "../use-language.ts";

function qrSvg(text: string): string {
	const qr = qrcode(0, "M");
	qr.addData(text);
	qr.make();
	return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

function isPrivateLanIp(address: string): boolean {
	const ip = address.trim().toLowerCase();
	if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("127.") || ip === "::1") return true;
	if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
	const match = /^172\.(\d+)\./.exec(ip);
	if (match) {
		const second = Number(match[1]);
		return second >= 16 && second <= 31;
	}
	return false;
}

function formatTime(at: number): string {
	const date = new Date(at);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

export function DevicePairingSettings({
	canManage,
	onToast,
	onActivityChanged,
}: {
	/** 非中继访问（本机或直连域名 / 局域网）均可操作中继开关、生成配对码与全部踢下线 */
	canManage: boolean;
	onToast: (text: string) => void;
	/** 踢下线设备/会话后刷新下方登录活动 */
	onActivityChanged?: () => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	const [devices, setDevices] = useState<PairedDevice[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [webSessions, setWebSessions] = useState<WebSession[]>([]);
	const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
	const [webLoading, setWebLoading] = useState(false);
	const [webError, setWebError] = useState("");
	const [webBusy, setWebBusy] = useState(false);
	const [relay, setRelay] = useState<RelayStatus | null>(null);
	const [customRelayUrl, setCustomRelayUrl] = useState("");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [relayBusy, setRelayBusy] = useState(false);
	const [pingBusy, setPingBusy] = useState(false);
	const [lastLatencyDetail, setLastLatencyDetail] = useState<RelayLatencyResult | null>(null);
	const [ticket, setTicket] = useState<PairingTicket | null>(null);
	const [remainingSec, setRemainingSec] = useState(0);
	const [busy, setBusy] = useState(false);
	const knownIdsRef = useRef<Set<string>>(new Set());

	const loadDevices = useCallback((silent = false) => {
		if (!silent) setLoading(true);
		void fetchPairedDevices().then((result) => {
			if (!silent) setLoading(false);
			if (!result.ok) {
				setError(result.error);
				return;
			}
			setError("");
			setDevices(result.devices);
			knownIdsRef.current = new Set(result.devices.map((item) => item.id));
		});
	}, []);

	const loadWebSessions = useCallback((silent = false) => {
		if (!silent) setWebLoading(true);
		void fetchWebSessions().then((result) => {
			if (!silent) setWebLoading(false);
			if (!result.ok) {
				setWebError(result.error);
				return;
			}
			setWebError("");
			setWebSessions(result.sessions);
			setCurrentSessionId(result.currentSessionId ?? null);
		});
	}, []);

	const loadRelay = useCallback(() => {
		void fetchRelayStatus().then((result) => {
			if (!result.ok) return;
			setRelay(result.status);
			setCustomRelayUrl((prev) => (prev === "" ? (result.status.relayUrl ?? result.status.defaultRelayUrl) : prev));
		});
	}, []);

	useEffect(() => {
		loadDevices();
		loadWebSessions();
		loadRelay();
	}, [loadDevices, loadWebSessions, loadRelay]);

	// 面板开启且公网中继启用期间：定时静默刷新中继地区、机房与实时延迟，并监听网络恢复/切回前台
	useEffect(() => {
		if (!relay?.enabled) return;
		const timer = setInterval(() => {
			loadRelay();
		}, 5000);
		const onOnline = () => loadRelay();
		const onVisible = () => {
			if (document.visibilityState === "visible") loadRelay();
		};
		window.addEventListener("online", onOnline);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			window.removeEventListener("online", onOnline);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [relay?.enabled, loadRelay]);

	// 二维码展示期间：1 秒更新倒计时，每 3 秒静默轮询一次设备列表以感知扫码成功
	useEffect(() => {
		if (!ticket) return;
		const tick = () => {
			const left = Math.max(0, Math.ceil((ticket.expiresAt - Date.now()) / 1000));
			setRemainingSec(left);
			if (left === 0) setTicket(null);
		};
		tick();
		const timer = setInterval(tick, 1000);
		const poll = setInterval(() => {
			void fetchPairedDevices().then((result) => {
				if (!result.ok) return;
				const added = result.devices.find((item) => !knownIdsRef.current.has(item.id));
				setDevices(result.devices);
				knownIdsRef.current = new Set(result.devices.map((item) => item.id));
				if (added) {
					setTicket(null);
					onActivityChanged?.();
					onToast(t(`设备「${added.name}」已配对成功`, `Device "${added.name}" paired`));
				}
			});
		}, 3000);
		return () => {
			clearInterval(timer);
			clearInterval(poll);
		};
	}, [ticket, onToast, onActivityChanged, t]);

	const toggleRelay = async (enable: boolean) => {
		setRelayBusy(true);
		setLastLatencyDetail(null);
		const targetUrl = customRelayUrl.trim() || relay?.defaultRelayUrl || undefined;
		const result = await saveRelayConfig({
			enabled: enable,
			...(enable && targetUrl ? { relayUrl: targetUrl } : {}),
			wait: enable,
		});
		setRelayBusy(false);
		if (!result.ok) {
			onToast(result.error);
			return;
		}
		setRelay(result.status);
		if (!enable) {
			onToast(t("已断开公网中继连接", "Disconnected from public relay"));
			return;
		}
		// 建连后 registered 帧与首包心跳 RTT 会在几十毫秒内回包，稍后补刷一次确保地区/机房/延迟立即可见
		setTimeout(() => loadRelay(), 350);
		onToast(
			result.connected
				? t("已连上公网中继，公网访问网址已生成", "Connected to public relay — web URL ready")
				: t("正在后台重连公网中继（请确认中继服务已上线）", "Connecting to public relay in background"),
		);
	};

	const runLatencyTest = async () => {
		if (pingBusy) return;
		setPingBusy(true);
		const result = await testRelayLatency();
		setPingBusy(false);
		if (!result.ok) {
			if (result.status) setRelay(result.status);
			onToast(result.error);
			return;
		}
		setRelay(result.status);
		setLastLatencyDetail(result);
		const deviceText = result.status.country ? formatDeviceCountry(result.status.country, language) : null;
		const coloInfo = result.status.colo ? resolveRelayColo(result.status.colo, language) : null;
		const routeSummary =
			deviceText && coloInfo
				? `${deviceText} → ${coloInfo.shortLabel}`
				: coloInfo
					? coloInfo.shortLabel
					: deviceText;
		const jitterPart =
			result.jitterMs !== null && result.minRttMs !== null && result.maxRttMs !== null
				? t(
						`（${result.minRttMs}-${result.maxRttMs}ms，抖动 ${result.jitterMs}ms）`,
						` (${result.minRttMs}-${result.maxRttMs}ms, jitter ${result.jitterMs}ms)`,
					)
				: "";
		if (result.reconnected && routeSummary) {
			onToast(
				t(
					`网络已同步：${routeSummary} · ${result.rttMs}ms${jitterPart}`,
					`Route updated: ${routeSummary} · ${result.rttMs}ms${jitterPart}`,
				),
			);
		} else if (result.rttMs !== null) {
			onToast(t(`延迟 ${result.rttMs}ms${jitterPart}`, `Latency ${result.rttMs}ms${jitterPart}`));
		}
	};

	const generate = async () => {
		setBusy(true);
		let chosenServerUrl: string | undefined = relay?.publicUrl ?? undefined;
		// 本机一键扫码体验：未开启中继时自动连上官方默认中继，连不上再自动回退局域网地址
		if (canManage && (!relay || !relay.enabled || relay.state !== "connected")) {
			const targetUrl = customRelayUrl.trim() || relay?.defaultRelayUrl || undefined;
			const connectedRes = await saveRelayConfig({
				enabled: true,
				...(targetUrl ? { relayUrl: targetUrl } : {}),
				wait: true,
			});
			if (connectedRes.ok) {
				setRelay(connectedRes.status);
				if (connectedRes.connected && connectedRes.status.publicUrl) {
					chosenServerUrl = connectedRes.status.publicUrl;
				} else {
					onToast(
						t(
							"公网中继暂未连通，已先用本机地址生成二维码（后台仍在重连中继）",
							"Public relay unreachable — generated QR with local URL while retrying",
						),
					);
				}
			}
		}
		const result = await createPairingTicket(chosenServerUrl);
		setBusy(false);
		if (!result.ok) {
			onToast(result.error);
			return;
		}
		setTicket(result.ticket);
		setRemainingSec(result.ticket.expiresInSeconds);
	};

	const kickOne = (device: PairedDevice) => {
		setBusy(true);
		void revokePairedDevice(device.id).then((result) => {
			setBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			setDevices((prev) => {
				const next = prev.filter((item) => item.id !== device.id);
				knownIdsRef.current = new Set(next.map((item) => item.id));
				return next;
			});
			onActivityChanged?.();
			onToast(t(`已踢下线：${device.name}`, `Revoked: ${device.name}`));
		});
	};

	const kickAll = () => {
		setBusy(true);
		void revokeAllPairedDevices().then((result) => {
			setBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			setDevices([]);
			knownIdsRef.current = new Set();
			onActivityChanged?.();
			onToast(t(`已清空 ${result.revoked} 台已配对设备`, `Revoked all ${result.revoked} paired devices`));
		});
	};

	const kickWebSession = (session: WebSession) => {
		setWebBusy(true);
		void revokeWebSession(session.id).then((result) => {
			setWebBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			setWebSessions((prev) => prev.filter((item) => item.id !== session.id));
			onActivityChanged?.();
			onToast(t(`已踢下线：${session.device} (${session.address})`, `Revoked: ${session.device} (${session.address})`));
		});
	};

	const kickAllWebSessions = () => {
		setWebBusy(true);
		void revokeAllWebSessions().then((result) => {
			setWebBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			loadWebSessions(true);
			onActivityChanged?.();
			onToast(t(`已踢下线 ${result.revoked} 个远程网页设备`, `Revoked ${result.revoked} web sessions`));
		});
	};

	const relayStateText = (() => {
		if (!relay) return t("读取中…", "Loading…");
		if (!relay.enabled || relay.state === "disabled") {
			return t("未开启", "Off");
		}
		if (relay.state === "connected") {
			return t(`已在线 · ${relay.relayUrl ?? relay.defaultRelayUrl}`, `Online · ${relay.relayUrl ?? relay.defaultRelayUrl}`);
		}
		if (relay.state === "connecting" || relay.state === "reconnecting") {
			return t("正在连接公网中继…", "Connecting to public relay…");
		}
		return relay.lastError ? t(`连接异常：${relay.lastError}`, `Error: ${relay.lastError}`) : t("连接失败", "Error");
	})();

	const showPublicUrl = Boolean(relay?.enabled && relay.publicUrl);
	const isRelayConnected = Boolean(relay?.enabled && relay.state === "connected");
	const deviceCountryText = relay?.country ? formatDeviceCountry(relay.country, language) : null;
	const relayColoInfo = relay?.colo ? resolveRelayColo(relay.colo, language) : null;
	const rttMs = relay?.rttMs ?? null;
	const latencyTitle = (() => {
		const base = t("点击重测延迟并同步当前网络与机房（仅发心跳，不走下载流量）", "Click to re-test latency & sync route (ping only, no download)");
		if (
			lastLatencyDetail &&
			lastLatencyDetail.minRttMs !== null &&
			lastLatencyDetail.maxRttMs !== null &&
			lastLatencyDetail.jitterMs !== null
		) {
			return `${base}\n${t(
				`最近测速：最小 ${lastLatencyDetail.minRttMs}ms / 最大 ${lastLatencyDetail.maxRttMs}ms / 抖动 ${lastLatencyDetail.jitterMs}ms`,
				`Last test: min ${lastLatencyDetail.minRttMs}ms / max ${lastLatencyDetail.maxRttMs}ms / jitter ${lastLatencyDetail.jitterMs}ms`,
			)}`;
		}
		return base;
	})();

	return (
		<>
			<div className="settings-panel">
				<div className="settings-head relay-card-head">
					<span>{t("公网中继（网页访问）", "Public Relay (Web Access)")}</span>
					<span className="settings-sub">{relayStateText}</span>
					{isRelayConnected ? (
						<span className="relay-net-badges">
							{deviceCountryText ? (
								<span
									className="relay-net-badge"
									title={t(`当前设备出口国家/地区：${deviceCountryText}`, `Current device egress country: ${deviceCountryText}`)}
								>
									<span className="relay-net-badge-key">{t("设备", "Device")}</span>
									<span className="relay-net-badge-val">{deviceCountryText}</span>
								</span>
							) : null}
							{relayColoInfo ? (
								<span
									className="relay-net-badge"
									title={t(`当前中继机房：${relayColoInfo.fullLabel}`, `Active relay PoP: ${relayColoInfo.fullLabel}`)}
								>
									<span className="relay-net-badge-key">{t("机房", "Relay")}</span>
									<span className="relay-net-badge-val">{relayColoInfo.shortLabel}</span>
								</span>
							) : null}
							<button
								type="button"
								className={`relay-net-badge relay-latency-btn${rttMs !== null ? ` relay-latency-${latencyTone(rttMs)}` : ""}`}
								onClick={() => void runLatencyTest()}
								disabled={pingBusy}
								title={latencyTitle}
							>
								<span className="relay-latency-dot" aria-hidden="true" />
								<span className="mono">
									{pingBusy ? t("测速中…", "Pinging…") : rttMs !== null ? `${rttMs} ms` : t("测延迟", "Ping")}
								</span>
							</button>
						</span>
					) : null}
					<span className="topbar-spacer" />
					{canManage ? (
						<>
							{relay?.enabled ? (
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() => void toggleRelay(false)}
									disabled={relayBusy}
								>
									{relayBusy ? t("处理中…", "Working…") : t("断开中继", "Disconnect")}
								</button>
							) : (
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() => void toggleRelay(true)}
									disabled={relayBusy}
								>
									{relayBusy ? t("连接中…", "Connecting…") : t("连接官方中继", "Connect relay")}
								</button>
							)}
							<button
								type="button"
								className="btn btn-tiny"
								onClick={() => setShowAdvanced((v) => !v)}
							>
								{showAdvanced ? t("收起高级", "Hide") : t("自建地址", "Custom URL")}
							</button>
						</>
					) : null}
				</div>

				{showPublicUrl && relay?.publicUrl ? (
					<div className="relay-entry-box">
						<div className="relay-entry-main">
							<span className="relay-entry-label">
								{t("公网访问网址（没装手机 App 时直接浏览器打开）", "Public web URL (open in any browser without the app)")}
							</span>
							<a
								className="relay-entry-link mono"
								href={relay.publicUrl}
								target="_blank"
								rel="noreferrer"
								title={t("在新标签页打开公网访问入口", "Open public web URL in a new tab")}
							>
								{relay.publicUrl}
							</a>
						</div>
						<div className="relay-entry-actions">
							<a className="btn btn-tiny relay-open-btn" href={relay.publicUrl} target="_blank" rel="noreferrer">
								{t("打开网页", "Open")}
							</a>
							<button
								type="button"
								className="btn btn-tiny"
								onClick={() => {
									if (!relay.publicUrl) return;
									void copyText(relay.publicUrl).then((ok) => {
										onToast(
											ok
												? t("公网访问网址已复制", "Public web URL copied")
												: t("复制失败，请手动选中", "Copy failed — select it manually"),
										);
									});
								}}
							>
								{t("复制网址", "Copy URL")}
							</button>
						</div>
					</div>
				) : (
					<div className="settings-hint">
						{t(
							"连上公网中继后会分配专属公网网址，没有安装手机 App 时可直接用浏览器打开并输入访问密码使用；与下方「手机 App 扫码配对」相互独立。",
							"Connecting assigns a dedicated public URL for browsers without the mobile app (protected by your access password), separate from Mobile App QR pairing below.",
						)}
					</div>
				)}

				{canManage && showAdvanced ? (
					<div className="settings-row">
						<span className="settings-field">{t("中继地址", "Relay URL")}</span>
						<input
							className="settings-input settings-password-input"
							type="text"
							value={customRelayUrl}
							placeholder={relay?.defaultRelayUrl ?? "https://relay.xs25.cn"}
							aria-label={t("公网中继服务地址", "Public relay server URL")}
							onChange={(event) => setCustomRelayUrl(event.target.value)}
						/>
						<button
							type="button"
							className="btn btn-tiny"
							onClick={() => void toggleRelay(true)}
							disabled={relayBusy}
						>
							{t("保存并重连", "Save & connect")}
						</button>
					</div>
				) : null}
			</div>

			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("已登录的网页设备", "Signed-in Web Browsers")}</span>
					<span className="settings-sub">
						{t(
							`当前 ${webSessions.length} 台（含公网中继 / 内网 IP / 远程 IP 直连）`,
							`${webSessions.length} active (relay, LAN & direct remote)`,
						)}
					</span>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={() => loadWebSessions()} disabled={webLoading}>
						{webLoading ? t("刷新中…", "Refreshing…") : t("刷新", "Refresh")}
					</button>
					{canManage && webSessions.length > 0 ? (
						<button type="button" className="btn btn-tiny" onClick={kickAllWebSessions} disabled={webBusy}>
							{t("全部踢下线", "Revoke all")}
						</button>
					) : null}
				</div>
				<div className="settings-hint">
					{t(
						"通过公网中继网址、内网 IP 或远程 IP/域名登录的浏览器都会登记在这里：绑定登录时的 IP 与浏览器特征防 Cookie 盗用，踢下线后立刻作废 Cookie 并断开连接。",
						"All remote browsers (public relay, LAN IP, or direct remote IP/domain) are listed here. Each session is bound to its device traits to block cookie replay and can be revoked immediately.",
					)}
				</div>
				{webError !== "" ? (
					<div className="settings-hint">{webError}</div>
				) : webSessions.length === 0 ? (
					<div className="settings-hint">
						{t("暂无已登录的远程网页设备。", "No signed-in remote browsers yet.")}
					</div>
				) : (
					<div className="settings-activity">
						{webSessions.map((session) => {
							const isCurrent = currentSessionId === session.id;
							const ipMoved = session.loginAddress !== session.address;
							const isLan = !session.viaRelay && isPrivateLanIp(session.address);
							const channelText = session.viaRelay
								? t("公网中继", "Relay")
								: isLan
									? t("内网直连", "LAN")
									: t("远程直连", "Direct");
							const channelClass = session.viaRelay
								? "remote-channel-relay"
								: isLan
									? "remote-channel-lan"
									: "remote-channel-direct";
							return (
								<div className="remote-device-row" key={session.id}>
									<span className={`remote-channel-tag ${channelClass}`}>{channelText}</span>
									<span className="remote-device-name">
										{session.device}
										{isCurrent ? ` (${t("当前", "Current")})` : ""}
									</span>
									<span className="remote-device-ip mono">
										{ipMoved ? `${session.loginAddress} → ${session.address}` : session.address}
									</span>
									<span className="remote-device-meta">
										{!session.viaRelay && session.host ? `${session.host} · ` : ""}
										{t("活跃：", "Active: ")}
										{formatTime(session.lastUsedAt)}
									</span>
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => kickWebSession(session)}
										disabled={webBusy}
									>
										{t("踢下线", "Revoke")}
									</button>
								</div>
							);
						})}
					</div>
				)}
			</div>

			<div className="settings-panel">
				<div className="settings-head">
					<span>{t("手机 App 配对与设备", "Mobile App Pairing & Devices")}</span>
					<span className="settings-sub">
						{t(`已配对 ${devices.length} 台`, `${devices.length} paired`)}
					</span>
					<span className="topbar-spacer" />
					{canManage ? (
						<button type="button" className="btn btn-tiny" onClick={() => void generate()} disabled={busy || relayBusy}>
							{busy
								? t("连接并生成中…", "Generating…")
								: ticket
									? t("刷新二维码", "Refresh QR")
									: t("生成手机配对二维码", "Show pairing QR")}
						</button>
					) : null}
				</div>
				<div className="settings-hint">
					{canManage
						? t(
								"专供手机 App 使用（与上方浏览器公网网址相互独立）：App 扫码后签发独立设备令牌免密直连，每台手机可随时单端踢下线；二维码 2 分钟有效且用完即废。",
								"Dedicated to the Mobile App (separate from the browser web URL above). Each paired phone gets an independently revocable token; QR codes expire in 2 minutes and are single-use.",
							)
						: t(
								"通过公网中继访问时不能生成配对二维码；请在本机或直连地址操作。下方仍可查看并移除已配对设备。",
								"Pairing QR codes cannot be generated over the public relay; use a local or direct address. You can still review and revoke paired devices below.",
							)}
				</div>
				{ticket !== null ? (
					<div className="totp-setup">
						<div className="totp-qr" dangerouslySetInnerHTML={{ __html: qrSvg(ticket.payload) }} />
						<div className="totp-steps">
							<div className="totp-step">
								<span className="totp-step-index">1</span>
								<span>
									{t(
										`打开手机 App 扫描左侧二维码（剩余 ${remainingSec} 秒，一次性有效）`,
										`Scan with the mobile app (${remainingSec}s left, single-use)`,
									)}
								</span>
							</div>
							<div className="totp-secret">
								<code>{ticket.code}</code>
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() => {
										void copyText(ticket.payload).then((ok) => {
											onToast(
												ok
													? t("配对链接已复制", "Pairing link copied")
													: t("复制失败，请手动选中", "Copy failed — select it manually"),
											);
										});
									}}
								>
									{t("复制配对链接", "Copy pairing link")}
								</button>
								<button type="button" className="btn btn-tiny" onClick={() => setTicket(null)}>
									{t("关闭", "Close")}
								</button>
							</div>
						</div>
					</div>
				) : null}
				<div className="settings-row">
					<span className="settings-field">
						{t("已配对手机设备", "Paired mobile devices")} ({devices.length})
					</span>
					<button type="button" className="btn btn-tiny" onClick={() => loadDevices()} disabled={loading}>
						{loading ? t("刷新中…", "Refreshing…") : t("刷新", "Refresh")}
					</button>
					{canManage && devices.length > 1 ? (
						<button type="button" className="btn btn-tiny" onClick={kickAll} disabled={busy}>
							{t("全部踢下线", "Revoke all")}
						</button>
					) : null}
				</div>
				{error !== "" ? (
					<div className="settings-hint">{error}</div>
				) : devices.length === 0 ? (
					<div className="settings-hint">
						{t("暂无已配对的手机设备。", "No paired mobile devices yet.")}
					</div>
				) : (
					<div className="settings-activity">
						{devices.map((device) => (
							<div className="remote-device-row" key={device.id}>
								<span className="remote-channel-tag remote-channel-app">{t("手机 App", "App")}</span>
								<span className="remote-device-name">
									{device.name}
									{device.platform ? ` (${device.platform})` : ""}
								</span>
								{device.lastAddress ? <span className="remote-device-ip mono">{device.lastAddress}</span> : null}
								<span className="remote-device-meta">
									{t("最近活跃：", "Active: ")}
									{formatTime(device.lastUsedAt)}
								</span>
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() => kickOne(device)}
									disabled={busy}
								>
									{t("踢下线", "Revoke")}
								</button>
							</div>
						))}
					</div>
				)}
			</div>
		</>
	);
}
