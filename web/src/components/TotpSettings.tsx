/**
 * 「设置 → 远程」里密码下面那一块：身份验证器（TOTP / 两步验证）。
 *
 * 为什么放这儿而不是另开一页：它是**密码的加强版**，用户想到「远程怎么才能更安全」时
 * 眼睛就在这一页上；单独一页只会让人找不到。
 *
 * 三条设计取舍：
 *   1. **只在本机能绑定 / 关闭**（服务端也是这么判的）：验证器就是用来防"密码被别人知道了"的，
 *      能远程关掉等于白设。远程打开这一页时只看到「已开启 / 未开启」和一句说明。
 *   2. **二维码 + 密钥都给**：手机扫二维码最快；密钥（4 位一组）留给"扫码不行"的情况
 *      （相机坏了、在另一台设备上装、测试环境之类）。
 *   3. 绑定要**用一次验证码确认**才算数 —— 只扫码不确认的话，用户可能把密钥存进了一个
 *      根本不工作的 App，下次登录就把自己锁在外面。
 */
import qrcode from "qrcode-generator";
import { useState } from "react";
import { disableTotp, enableTotp, startTotpSetup, type TotpSetup } from "../access-password.ts";
import { useT } from "../use-language.ts";

/**
 * otpauth:// 地址 → 一张 SVG 二维码。
 *
 * 用 `qrcode-generator`（单文件、零依赖、MIT）：这里只需要"把一串字符画成方块"，
 * 引一个带一堆传递依赖的库不划算。纠错等级 M（15% 容错）够用，
 * `cellSize: 4` 让 300px 见方的框里每个模块都点得动。
 */
function qrSvg(text: string): string {
	const qr = qrcode(0, "M");
	qr.addData(text);
	qr.make();
	return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

/** 复制到剪贴板：老浏览器 / 非安全上下文（http + 局域网 IP）下 `navigator.clipboard` 不可用 */
async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

export function TotpSettings({
	enabled,
	canManage,
	onChange,
	onToast,
}: {
	/** 服务端说现在开着没有 */
	enabled: boolean;
	/** 非中继访问（本机或直连域名 / 局域网）均可绑定 / 关闭；经由公网中继访问时禁用 */
	canManage: boolean;
	/** 绑定 / 关闭成功之后通知父组件刷新状态 */
	onChange: (enabled: boolean) => void;
	onToast: (text: string) => void;
}) {
	const t = useT();
	/** 正在绑定的那把密钥（null = 还没点「绑定」） */
	const [setup, setSetup] = useState<TotpSetup | null>(null);
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);

	const start = () => {
		setBusy(true);
		void startTotpSetup().then((result) => {
			setBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			setSetup(result.setup);
			setCode("");
		});
	};

	const confirm = () => {
		const digits = code.replace(/\s/g, "");
		if (!/^\d{6}$/.test(digits)) {
			onToast(t("请输入验证器上的 6 位数字", "Enter the 6-digit code from your authenticator"));
			return;
		}
		setBusy(true);
		void enableTotp(digits).then((result) => {
			setBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			setSetup(null);
			setCode("");
			onChange(true);
			onToast(t("身份验证器已开启：下次登录要输验证码", "Authenticator enabled — next sign-in asks for a code"));
		});
	};

	const turnOff = () => {
		setBusy(true);
		void disableTotp().then((result) => {
			setBusy(false);
			if (!result.ok) {
				onToast(result.error);
				return;
			}
			onChange(false);
			onToast(t("身份验证器已关闭", "Authenticator turned off"));
		});
	};

	return (
		<div className="settings-panel">
			<div className="settings-head">
				<span>{t("身份验证器", "Authenticator")}</span>
				<span className="settings-sub">
					{enabled
						? t("已开启（登录时要输 6 位验证码）", "On — sign-in also asks for a 6-digit code")
						: t("未开启（只有密码）", "Off — password only")}
				</span>
				<span className="topbar-spacer" />
				{enabled ? (
					<button type="button" className="btn btn-tiny" onClick={turnOff} disabled={busy || !canManage}>
						{busy ? t("处理中…", "Working…") : t("关闭", "Turn off")}
					</button>
				) : (
					<button type="button" className="btn btn-tiny" onClick={start} disabled={busy || !canManage}>
						{busy ? t("正在生成…", "Generating…") : t("绑定验证器", "Add authenticator")}
					</button>
				)}
			</div>
			<div className="settings-hint">
				{canManage
					? t(
							"开启后，除了密码还要输验证器里的 6 位码（30 秒一换）。验证器丢了可以在这里关掉它，再重新绑定。",
							"Once on, signing in needs the password plus the 6-digit code from your authenticator app (changes every 30s). Lost the app? Turn it off here and pair again.",
						)
					: t(
							"通过公网中继访问时不可绑定或关闭，请在本机或直连地址操作。",
							"Pairing and turning off are unavailable over the public relay; use a local or direct address.",
						)}
			</div>
			{setup !== null ? (
				<div className="totp-setup">
					<div className="totp-qr" dangerouslySetInnerHTML={{ __html: qrSvg(setup.otpauthUrl) }} />
					<div className="totp-steps">
						<div className="totp-step">
							<span className="totp-step-index">1</span>
							<span>
								{t(
									"用手机上的验证器 App（Google Authenticator / 1Password / 微软验证器…）扫左边的二维码",
									"Scan the QR code with your authenticator app (Google Authenticator, 1Password, Microsoft…)",
								)}
							</span>
						</div>
						<div className="totp-step">
							<span className="totp-step-index">2</span>
							<span>{t("扫不了码？手动输入这串密钥：", "Can't scan? Type this secret instead:")}</span>
						</div>
						<div className="totp-secret">
							<code>{setup.secretFormatted}</code>
							<button
								type="button"
								className="btn btn-tiny"
								onClick={() => {
									void copyText(setup.secret).then((ok) => {
										onToast(
											ok
												? t("密钥已复制", "Secret copied")
												: t("复制失败，请手动选中", "Copy failed — select it manually"),
										);
									});
								}}
							>
								{t("复制", "Copy")}
							</button>
						</div>
						<div className="totp-step">
							<span className="totp-step-index">3</span>
							<span>
								{t("把 App 里显示的 6 位数字填进来，确认绑定：", "Enter the 6-digit code it shows to finish:")}
							</span>
						</div>
						<div className="totp-confirm">
							<input
								className="settings-input totp-code-input"
								value={code}
								inputMode="numeric"
								maxLength={7}
								placeholder="123456"
								aria-label={t("验证器里的 6 位码", "6-digit code from the authenticator")}
								onChange={(event) => setCode(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !busy) confirm();
									if (event.key === "Escape") setSetup(null);
								}}
							/>
							<button type="button" className="btn btn-tiny" onClick={confirm} disabled={busy}>
								{t("确认绑定", "Confirm")}
							</button>
							<button type="button" className="btn btn-tiny" onClick={() => setSetup(null)} disabled={busy}>
								{t("取消", "Cancel")}
							</button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}
