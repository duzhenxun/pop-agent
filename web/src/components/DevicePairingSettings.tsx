/**
 * 「设置 → 远程」里的官方公网中继、手机 App 扫码配对与已配对设备管理：
 *   1. 点击「生成配对二维码」时，若尚未开启公网中继，自动连接官方默认中继（`https://relay.xs25.cn`），
 *      把专属公网入口写入一次性二维码，手机扫码零配置直连；
 *   2. 折叠提供「自定义中继地址」给自建中继的高级用户；
 *   3. 已配对设备支持随时单端「踢下线」，立刻吊销 Token 并断开对应 WebSocket。
 */
import qrcode from "qrcode-generator";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	createPairingTicket,
	fetchPairedDevices,
	fetchRelayStatus,
	revokeAllPairedDevices,
	revokePairedDevice,
	saveRelayConfig,
	type PairedDevice,
	type PairingTicket,
	type RelayStatus,
} from "../access-password.ts";
import { useT } from "../use-language.ts";

function qrSvg(text: string): string {
	const qr = qrcode(0, "M");
	qr.addData(text);
	qr.make();
	return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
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
	local,
	onToast,
}: {
	local: boolean;
	onToast: (text: string) => void;
}) {
	const t = useT();
	const [devices, setDevices] = useState<PairedDevice[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [relay, setRelay] = useState<RelayStatus | null>(null);
	const [customRelayUrl, setCustomRelayUrl] = useState("");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [relayBusy, setRelayBusy] = useState(false);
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

	const loadRelay = useCallback(() => {
		void fetchRelayStatus().then((result) => {
			if (!result.ok) return;
			setRelay(result.status);
			setCustomRelayUrl((prev) => (prev === "" ? (result.status.relayUrl ?? result.status.defaultRelayUrl) : prev));
		});
	}, []);

	useEffect(() => {
		loadDevices();
		loadRelay();
	}, [loadDevices, loadRelay]);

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
					onToast(t(`设备「${added.name}」已配对成功`, `Device "${added.name}" paired`));
				}
			});
		}, 3000);
		return () => {
			clearInterval(timer);
			clearInterval(poll);
		};
	}, [ticket, onToast, t]);

	const toggleRelay = async (enable: boolean) => {
		setRelayBusy(true);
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
		onToast(
			result.connected
				? t("已连上公网中继，现在可扫码外网直连", "Connected to public relay — ready for remote QR pairing")
				: t("正在后台重连公网中继（请确认中继服务已上线）", "Connecting to public relay in background"),
		);
	};

	const generate = async () => {
		setBusy(true);
		let chosenServerUrl: string | undefined = relay?.publicUrl ?? undefined;
		// 本机一键扫码体验：未开启中继时自动连上官方默认中继，连不上再自动回退局域网地址
		if (local && (!relay || !relay.enabled || relay.state !== "connected")) {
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
			onToast(t(`已清空 ${result.revoked} 台已配对设备`, `Revoked all ${result.revoked} paired devices`));
		});
	};

	const relayStateText = (() => {
		if (!relay) return t("读取中…", "Loading…");
		if (!relay.enabled || relay.state === "disabled") {
			return t("未开启（点生成二维码会自动连官方中继）", "Off (auto-connects when generating QR)");
		}
		if (relay.state === "connected") {
			return t(`已在线 · ${relay.relayUrl ?? relay.defaultRelayUrl}`, `Online · ${relay.relayUrl ?? relay.defaultRelayUrl}`);
		}
		if (relay.state === "connecting" || relay.state === "reconnecting") {
			return t("正在连接公网中继…", "Connecting to public relay…");
		}
		return relay.lastError ? t(`连接异常：${relay.lastError}`, `Error: ${relay.lastError}`) : t("连接失败", "Error");
	})();

	return (
		<>
			<div className="settings-row">
				<span className="settings-field">{t("公网中继", "Public Relay")}</span>
				<span className="settings-hint">{relayStateText}</span>
				{local ? (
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
			{local && showAdvanced ? (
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
			<div className="settings-row">
				<span className="settings-field">{t("手机 App 配对", "Mobile App Pairing")}</span>
				{local ? (
					<button type="button" className="btn btn-tiny" onClick={() => void generate()} disabled={busy || relayBusy}>
						{busy
							? t("连接并生成中…", "Generating…")
							: ticket
								? t("刷新二维码", "Refresh QR")
								: t("生成手机配对二维码", "Show pairing QR")}
					</button>
				) : (
					<span className="settings-hint">
						{t("只能在运行服务的电脑本机生成配对二维码", "Pairing QR codes can only be generated on the host machine")}
					</span>
				)}
			</div>
			<div className="settings-hint">
				{local
					? t(
							"手机 App 扫码后自动通过官方中继加密转发回本机（中继不存会话与代码），每台手机获发独立令牌并可随时踢下线；二维码 2 分钟有效且用完即废。",
							"Scanning pairs your phone via the official relay (stateless passthrough, zero cloud storage). Each phone gets an independently revocable token; QR codes expire in 2 minutes and are single-use.",
						)
					: t(
							"下方可查看当前已配对设备，随时踢下线任意不再使用的手机。",
							"Review paired mobile devices below and revoke any device you no longer use.",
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
						{ticket.serverUrl ? (
							<div className="totp-step">
								<span className="totp-step-index">2</span>
								<span>
									{t("接入入口：", "Endpoint: ")}
									<code>{ticket.serverUrl}</code>
								</span>
							</div>
						) : null}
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
								{t("复制链接", "Copy link")}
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
					{t("已配对设备", "Paired devices")} ({devices.length})
				</span>
				<button type="button" className="btn btn-tiny" onClick={() => loadDevices()} disabled={loading}>
					{loading ? t("刷新中…", "Refreshing…") : t("刷新", "Refresh")}
				</button>
				{local && devices.length > 1 ? (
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
						<div className="settings-row" key={device.id}>
							<span className="settings-field">
								{device.name}
								{device.platform ? ` (${device.platform})` : ""}
							</span>
							<span className="settings-hint">
								{t("最近活跃：", "Last active: ")}
								{formatTime(device.lastUsedAt)}
								{device.lastAddress ? ` · ${device.lastAddress}` : ""}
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
		</>
	);
}
