import { useEffect, useState } from "react";
import { useArmed } from "../use-armed.ts";
import { useT } from "../use-language.ts";
import {
	KEY_DELAY_RANGE,
	POINTER_SPEED_RANGE,
	fetchComputerApps,
	fetchComputerSettings,
	openComputerPrivacyPane,
	requestComputerAccess,
	fetchComputerStatus,
	regenerateComputerSkill,
	saveComputerSettings,
	setComputerSkill,
	type ComputerSettings,
	type ComputerStatus,
	type InstalledAppOption,
} from "../computer.ts";

/**
 * 电脑控制面板：总开关（启用 Skill）、helper 状态与权限、以及 helper 的几项设置。
 *
 * 设置直接写入 helper 自己的配置文件（见 server/computer/settings.ts），这里不另存副本。
 */
export function ComputerPanel() {
	const t = useT();
	const [status, setStatus] = useState<ComputerStatus | null>(null);
	const [settings, setSettings] = useState<ComputerSettings | null>(null);
	const [appsDraft, setAppsDraft] = useState("");
	/** 「解除保护」输入框的应用联想 */
	const [appQuery, setAppQuery] = useState("");
	const [appOptions, setAppOptions] = useState<InstalledAppOption[]>([]);
	const [appMenuOpen, setAppMenuOpen] = useState(false);
	const [appActive, setAppActive] = useState(0);
	const [speedDraft, setSpeedDraft] = useState("");
	const [delayDraft, setDelayDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const load = async () => {
		setError(null);
		try {
			const [nextStatus, nextSettings] = await Promise.all([fetchComputerStatus(), fetchComputerSettings()]);
			setStatus(nextStatus);
			setSettings(nextSettings);
			setAppsDraft(nextSettings.unprotectedApps.join("\n"));
			setSpeedDraft(String(nextSettings.pointerSpeed));
			setDelayDraft(String(nextSettings.typingKeyDelayMs));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	};

	useEffect(() => {
		void load();
	}, []);

	/** 执行一次写操作：忙的时候禁用按钮，失败就把错误显示出来 */
	/**
	 * 一键安装：服务端下载 → 解压 → 装进「应用程序」→ 打开。
	 * 比让用户从浏览器下好得多：浏览器下载的 zip 带 quarantine，解压出的 app 会被
	 * Gatekeeper 拦，而新版 macOS 不允许右键绕过，得去系统设置点「仍要打开」。
	 */
	const installHelper = async () => {
		const response = await fetch("/api/computer/helper/install", {
			method: "POST",
			credentials: "same-origin",
		});
		const body = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string };
		if (!response.ok || body.ok !== true) throw new Error(body.message ?? t("安装失败", "Install failed"));
		await load();
	};

	/**
	 * 启动已装好但没在跑的 helper。
	 *
	 * 用户场景：面板上只剩一行 connect ENOENT 报错（helper 被关掉 / 崩了 / 没设登录项），
	 * 让他自己去 Finder 翻 app 太蠢 —— 这里一颗按钮直接 open 它，并等 socket 出来。
	 */
	const startHelper = async () => {
		const response = await fetch("/api/computer/helper/start", { method: "POST", credentials: "same-origin" });
		const body = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string };
		if (!response.ok || body.ok !== true) throw new Error(body.message ?? t("启动失败", "Failed to start"));
		await load();
	};

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await action();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	/**
	 * 应用联想：输入「微信」也能找到 com.tencent.xinWeChat。
	 * 防抖 + AbortController：快速输入时只认最后一次请求的结果。
	 */
	useEffect(() => {
		if (!appMenuOpen) return;
		const controller = new AbortController();
		const timer = setTimeout(() => {
			fetchComputerApps(appQuery, controller.signal)
				.then((result) => {
					if (controller.signal.aborted) return;
					setAppOptions(result.apps);
					setAppActive(0);
				})
				.catch(() => {
					if (!controller.signal.aborted) setAppOptions([]);
				});
		}, 180);
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [appQuery, appMenuOpen]);

	/** 把选中的 bundle id 加进名单（去重，保留用户已有的顺序） */
	const addApp = (bundleId: string) => {
		const lines = appsDraft
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		if (!lines.includes(bundleId)) setAppsDraft([...lines, bundleId].join("\n"));
		setAppQuery("");
		setAppMenuOpen(false);
	};

	const patch = (change: Partial<ComputerSettings>) =>
		run(async () => {
			setSettings(await saveComputerSettings(change));
		});

	const toggleSkill = () =>
		run(async () => {
			setStatus(await setComputerSkill(!(status?.skill.enabled ?? false)));
		});

	/**
	 * 重新生成 Skill：把里面的命令重写成**当前这份 CLI**（node 绝对路径 + cli.js 绝对路径）。
	 *
	 * 换过 node（nvm 切版本）、挪过 pop-agent 的安装位置、或这文件是别的版本写进去的，
	 * 旧路径就会失效 —— Agent 一跑 `command not found`，但它不会告诉你「路径过期了」。
	 *
	 * 会**覆盖**用户目录里的 `~/.agents/skills/agent-computer/SKILL.md`，所以走两下确认
	 * （`useArmed`：第一下上膛、第二下才真写，和删除会话那几处一个规矩，不用 window.confirm）。
	 */
	const regen = useArmed();
	const [regenDoneAt, setRegenDoneAt] = useState<number | null>(null);
	const regenerateSkill = () =>
		run(async () => {
			setStatus(await regenerateComputerSkill());
			setRegenDoneAt(Date.now());
			// 提示自己退场：留在那儿会让人以为「还在写」
			window.setTimeout(() => setRegenDoneAt(null), 6000);
		});

	const commitSpeed = () => {
		const value = Number(speedDraft);
		if (!Number.isFinite(value) || value < POINTER_SPEED_RANGE.min || value > POINTER_SPEED_RANGE.max) {
			setError(
				t(
					`指针速度必须在 ${POINTER_SPEED_RANGE.min}–${POINTER_SPEED_RANGE.max} 之间`,
					`Pointer speed must be between ${POINTER_SPEED_RANGE.min} and ${POINTER_SPEED_RANGE.max}`,
				),
			);
			return;
		}
		void patch({ pointerSpeed: value });
	};

	const commitDelay = () => {
		const value = Number(delayDraft);
		if (!Number.isInteger(value) || value < KEY_DELAY_RANGE.min || value > KEY_DELAY_RANGE.max) {
			setError(
				t(
					`逐键间隔必须是 ${KEY_DELAY_RANGE.min}–${KEY_DELAY_RANGE.max} 之间的整数`,
					`Key delay must be a whole number between ${KEY_DELAY_RANGE.min} and ${KEY_DELAY_RANGE.max}`,
				),
			);
			return;
		}
		void patch({ typingKeyDelayMs: value });
	};

	const commitApps = () => {
		const ids = appsDraft
			.split(/[\n,]/)
			.map((s) => s.trim())
			.filter(Boolean);
		void patch({ unprotectedApps: ids });
	};

	const enabled = status?.skill.enabled ?? false;
	const isWin = status?.platform === "win32";
	const isMac = status?.platform === "darwin";
	const requiresPrivacyGrants = status?.requiresPrivacyGrants ?? isMac;
	const permissionsOk =
		!requiresPrivacyGrants ||
		(status?.permissions?.accessibility === true && status?.permissions?.screenRecording === true);
	const capabilityLabels: string[] = [];
	if (status?.capabilities) {
		if (status.capabilities.uia) capabilityLabels.push(t("UIA 元素树", "UIA tree"));
		if (status.capabilities.accessibility) capabilityLabels.push(t("Accessibility 元素树", "Accessibility tree"));
		if (status.capabilities.ocr) capabilityLabels.push(t("离线 OCR", "Offline OCR"));
		if (status.capabilities.visionFallback) capabilityLabels.push(t("截图视觉兜底", "Vision fallback"));
		if (status.capabilities.overlay) capabilityLabels.push(t("屏幕指示器", "On-screen cues"));
	}

	return (
		<div className="settings-stack computer-panel">
			{error ? (
				<div className="computer-error" role="alert">
					{error}
				</div>
			) : null}

			{status && status.comingSoon ? (
				<div className="computer-notice" role="status">
					{t(
						"当前平台的电脑控制即将上线。",
						"Computer control for this platform is coming soon.",
					)}
				</div>
			) : status && !status.supported && status.platform !== "darwin" && status.platform !== "win32" ? (
				<div className="computer-error" role="alert">
					{t(
						"这台机器上电脑控制不可用：目前支持 macOS 与 Windows。",
						"Computer control is unavailable on this machine: macOS and Windows only for now.",
					)}
				</div>
			) : null}

			<section className="settings-panel" aria-label={t("总开关", "Master switch")}>
				<div className="settings-head">
					<span>{t("启用与技能", "Enable & skill")}</span>
					<span className="settings-sub">
						{isWin
							? t("Windows 桌面自动化总开关", "Windows desktop automation switch")
							: isMac
								? t("macOS 桌面自动化总开关", "macOS desktop automation switch")
								: t("桌面自动化总开关", "Desktop automation switch")}
					</span>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={() => void run(load)} disabled={busy}>
						{t("刷新", "Refresh")}
					</button>
				</div>
				<div className="settings-hint">
					{isWin
						? t(
								"让 agent 在你的电脑上操作真实应用：优先通过 UIA 读取编号元素树，自绘界面自动用截图视觉兜底。Windows 使用单文件驱动 agent-computer.exe，无需 macOS 那样的隐私权限勾选。",
								"Lets the agent operate real Windows apps: UIA element tree first, with screenshot vision fallback for custom-drawn UIs. Uses single-file agent-computer.exe with no macOS-style privacy grants.",
							)
						: t(
								"让 agent 在你的电脑上操作真实应用：读取界面、点击、输入、按快捷键。需要单独安装的 macOS 小工具 Agent Computer.app 在跑（还要授权辅助功能与屏幕录制）。",
								"Lets the agent operate real apps on your computer: read the UI, click, type, press keys. Needs the separately installed macOS helper Agent Computer.app (plus Accessibility and Screen Recording grants).",
							)}
				</div>
				<label className="computer-row">
					<span className="computer-row-label">
						<strong>{t("启用电脑控制", "Enable computer control")}</strong>
						<span className="computer-hint">
							{t(
								"开启后会在 ~/.agents/skills/agent-computer 写入技能，所有能用 bash 的引擎都可以调用。关闭则把它改名为禁用。",
								"Writes the agent-computer skill to ~/.agents/skills. Any engine with bash can use it. Turning it off renames the skill to disabled.",
							)}
						</span>
					</span>
					<input
						type="checkbox"
						checked={enabled}
						disabled={busy || !status || !status.supported}
						onChange={() => void toggleSkill()}
					/>
				</label>
				<div className="computer-skill-regen">
					<span className="computer-hint">
						{t(
							"技能里的命令是绝对路径（node + cli.js）。换过 node 版本或挪过安装目录后，点右边重新生成一次。",
							"The skill embeds an absolute path (node + cli.js). Regenerate it after switching Node versions or moving the install.",
						)}
					</span>
					{regenDoneAt ? (
						<span className="computer-regen-done" role="status">
							{t("已重新生成", "Regenerated")} ·{" "}
							{new Date(regenDoneAt).toLocaleTimeString(undefined, {
								hour: "2-digit",
								minute: "2-digit",
								second: "2-digit",
							})}
						</span>
					) : null}
					<button
						type="button"
						className={`btn btn-tiny${regen.armed ? " btn-danger" : ""}`}
						onClick={() => regen.run(() => void regenerateSkill())}
						disabled={busy || !status?.supported}
						title={t(
							`会覆盖 ~/.agents/skills/agent-computer/SKILL.md 里的命令（当前这份 CLI 的 node + cli.js 绝对路径）`,
							"Overwrites the command in ~/.agents/skills/agent-computer/SKILL.md with this CLI's absolute node + cli.js path",
						)}
					>
						{regen.armed ? t("再点一次确认", "Click again to confirm") : t("重新生成 Skill", "Regenerate skill")}
					</button>
				</div>
			</section>

			{status?.install ? (
				<section className="settings-panel" aria-label={t("安装 Agent Computer", "Install Agent Computer")}>
					<div className="settings-head">
						<span>{isWin ? t("安装 Windows 驱动", "Install Windows driver") : t("安装本机小工具", "Install local helper")}</span>
						<span className="settings-sub">
							{status.install.artifactName ?? (isWin ? "agent-computer.exe" : "Agent Computer.app")}
						</span>
					</div>
					<div className="settings-hint">
						{isWin
							? t(
									"Windows 电脑控制通过轻量单文件驱动 agent-computer.exe 工作（桌面安装包内置后可开箱即用）；当前本机未找到该文件，可先一键安装或指定本地路径。",
									"Windows computer control runs via the single-file agent-computer.exe driver (bundled in desktop builds). It was not found on this machine yet — install it below or point to a local binary.",
								)
							: t(
									"操作桌面应用需要一个独立的 macOS 小工具。它不在 npm 包里（要单独分发），装好之后回到这一页就能看到「已连接」。",
									"This needs a small macOS helper. It ships separately from the npm package; once installed, come back and this page shows Connected.",
								)}
					</div>
					<ol className="computer-install-steps">
						{status.install.steps.map((step) => (
							<li key={step}>{step}</li>
						))}
					</ol>
					<div className="computer-install-actions">
						<button type="button" className="btn btn-tiny btn-primary" disabled={busy} onClick={() => void run(installHelper)}>
							{busy ? t("正在安装…", "Installing…") : t("一键安装", "Install for me")}
						</button>
						<a className="btn btn-tiny" href={status.install.downloadUrl} target="_blank" rel="noreferrer">
							{t("手动下载", "Download manually")}
						</a>
						<button type="button" className="btn btn-tiny" onClick={() => void run(load)}>
							{t("装好了，重新检测", "Installed — check again")}
						</button>
					</div>
					<div className="settings-hint">
						{isWin
							? t(
									"已经放在别的位置？启动工作台时设置 AGENT_COMPUTER_BINARY=C:\\路径\\agent-computer.exe 即可。",
									"Placed somewhere else? Set AGENT_COMPUTER_BINARY=C:\\path\\to\\agent-computer.exe before starting.",
								)
							: t(
									"已经装到别的位置？启动工作台时设置 AGENT_COMPUTER_APP=/路径/Agent Computer.app 即可。",
									"Installed somewhere else? Start the workbench with AGENT_COMPUTER_APP=/path/to/Agent Computer.app",
								)}
					</div>
				</section>
			) : null}

			<section className="settings-panel" aria-label={t("Agent Computer 状态", "Agent Computer status")}>
				<div className="settings-head">
					<span>{t("Agent Computer 状态", "Agent Computer status")}</span>
					<span className="settings-sub">
						{isWin ? t("驱动状态与系统边界", "Driver status & Windows capabilities") : t("运行状态与系统权限", "Runtime & macOS permissions")}
					</span>
				</div>
				<ul className="computer-status">
					<li>
						<span>{isWin ? t("驱动", "Driver") : t("安装", "Installed")}</span>
						<span className={status?.helper.installed ? "computer-ok" : "computer-bad"}>
							{status?.helper.installed
								? status.helper.path
								: isWin
									? t("未找到 agent-computer.exe（等待内置或一键安装）", "agent-computer.exe not found (bundle or install above)")
									: t("未安装（先下载 Agent Computer.app）", "Not installed (download Agent Computer.app first)")}
						</span>
					</li>
					<li>
						<span>{t("运行", "Running")}</span>
						<span className={status?.running ? "computer-ok" : "computer-bad"}>
							<span>
								{status?.running
									? `${t("已连接", "Connected")}${status.helperVersion ? ` · ${status.helperVersion}` : ""}${status.transport ? ` (${status.transport})` : ""}`
									: (status?.error ?? t("未连接", "Not connected"))}
							</span>
							{!status?.running && status?.helper.installed ? (
								<button
									type="button"
									className="btn btn-tiny"
									disabled={busy}
									title={
										isWin
											? t("探测 agent-computer.exe 握手状态", "Probe agent-computer.exe handshake")
											: t("打开 Agent Computer 并等它连上来", "Open Agent Computer and wait for it to connect")
									}
									onClick={() => void run(startHelper)}
								>
									{busy
										? t("正在处理…", "Working…")
										: isWin
											? t("检测驱动", "Test driver")
											: t("启动 Agent Computer", "Start Agent Computer")}
								</button>
							) : null}
						</span>
					</li>
					{requiresPrivacyGrants ? (
						<>
							<li>
								<span>{t("辅助功能权限", "Accessibility")}</span>
								<span className={status?.permissions?.accessibility ? "computer-ok" : "computer-bad"}>
									{status?.permissions?.accessibility ? t("已授予", "Granted") : t("未授予", "Not granted")}
								</span>
							</li>
							<li>
								<span>{t("屏幕录制权限", "Screen recording")}</span>
								<span className={status?.permissions?.screenRecording ? "computer-ok" : "computer-bad"}>
									{status?.permissions?.screenRecording ? t("已授予", "Granted") : t("未授予", "Not granted")}
								</span>
							</li>
						</>
					) : isWin ? (
						<>
							<li>
								<span>{t("系统权限", "System access")}</span>
								<span className={status?.running ? "computer-ok" : ""}>
									{t("免手动隐私授权（管理员窗口受 UIPI 保护）", "No privacy grant needed (admin windows protected by UIPI)")}
								</span>
							</li>
							{capabilityLabels.length > 0 ? (
								<li>
									<span>{t("支持能力", "Capabilities")}</span>
									<span className="computer-ok">{capabilityLabels.join(" · ")}</span>
								</li>
							) : null}
						</>
					) : null}
				</ul>
				{requiresPrivacyGrants && status && status.running && !permissionsOk ? (
					<>
						<div className="settings-hint">
							{t(
								"还缺权限。点下面的按钮会直接跳到系统设置里对应的那一页；勾上之后回到这里点「刷新」。",
								"Some permissions are missing. The buttons below open the right pane in System Settings; tick the app, then hit Refresh here.",
							)}
						</div>
						<div className="computer-install-actions">
							{!status.permissions?.accessibility ? (
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() =>
										void run(async () => {
											await requestComputerAccess();
											await openComputerPrivacyPane("accessibility");
											await load();
										})
									}
								>
									{t("打开辅助功能设置", "Open Accessibility settings")}
								</button>
							) : null}
							{!status.permissions?.screenRecording ? (
								<button
									type="button"
									className="btn btn-tiny"
									onClick={() =>
										void run(async () => {
											await requestComputerAccess();
											await openComputerPrivacyPane("screen");
											await load();
										})
									}
								>
									{t("打开屏幕录制设置", "Open Screen Recording settings")}
								</button>
							) : null}
							<button type="button" className="btn btn-tiny" onClick={() => void run(load)}>
								{t("刷新", "Refresh")}
							</button>
						</div>
						<div className="settings-hint">
							{t(
								"屏幕录制勾上后如果仍显示未授予，把 PopAgent 完全退出再打开（macOS 要重启负责录屏的那个进程才认）。",
								"If Screen Recording still shows as not granted, quit PopAgent completely and reopen it (macOS re-reads that grant on process start).",
							)}
						</div>
					</>
				) : null}
			</section>

			{settings ? (
				<>
					<section className="settings-panel" aria-label={t("屏幕上显示什么", "What shows on screen")}>
						<div className="settings-head">
							<span>{t("屏幕上显示什么", "On-screen indicators")}</span>
							<span className="settings-sub">{t("AI 操作时的视觉反馈", "Visual cues while AI operates")}</span>
						</div>
						<div className="settings-hint">
							{t(
								"AI 操作时可以显示三种提示，都可以单独关掉：右下角的小浮窗、屏幕边缘的水印、跟随光标的蓝色指针。",
								"Three optional indicators while the AI works: the preview window, an edge watermark, and a pointer ring following the cursor.",
							)}
						</div>

						<label className="computer-row">
							<span className="computer-row-label">{t("实时预览浮窗（能看到它在操作什么）", "Live preview window")}</span>
							<input
								type="checkbox"
								checked={settings.previewEnabled}
								disabled={busy}
								onChange={() => void patch({ previewEnabled: !settings.previewEnabled })}
							/>
						</label>

						<label className="computer-row">
							<span className="computer-row-label">
								{t("AI 操作水印（屏幕边缘 + 顶部提示）", "AI activity watermark")}
							</span>
							<input
								type="checkbox"
								checked={settings.watermarkEnabled}
								disabled={busy}
								onChange={() => void patch({ watermarkEnabled: !settings.watermarkEnabled })}
							/>
						</label>

						<label className="computer-row">
							<span className="computer-row-label">{t("agent 的指针动画（跟随光标的蓝圈）", "Agent pointer ring")}</span>
							<input
								type="checkbox"
								checked={settings.pointerEnabled}
								disabled={busy}
								onChange={() => void patch({ pointerEnabled: !settings.pointerEnabled })}
							/>
						</label>
					</section>

					<section className="settings-panel" aria-label={t("交互与速度", "Behavior & speed")}>
						<div className="settings-head">
							<span>{t("交互与速度", "Behavior & speed")}</span>
							<span className="settings-sub">{t("前台借用、窗口激活与操作节奏", "Foreground focus & pacing")}</span>
						</div>

						<label className="computer-row">
							<span className="computer-row-label">
								{t("需要前台的步骤可以短暂借用前台", "Briefly borrow the foreground when needed")}
							</span>
							<input
								type="checkbox"
								checked={settings.borrowFront}
								disabled={busy}
								onChange={() => void patch({ borrowFront: !settings.borrowFront })}
							/>
						</label>

						<label className="computer-row">
							<span className="computer-row-label">
								<strong>{t("允许在你空闲时激活目标应用", "Allow activating the target app while you are idle")}</strong>
								<span className="computer-hint">
									{t(
										"默认关。开启后 agent 可能把窗口切到最前面。",
										"Off by default. When on, the agent may bring the window to the front.",
									)}
								</span>
							</span>
							<input
								type="checkbox"
								checked={settings.activateTarget}
								disabled={busy}
								onChange={() => void patch({ activateTarget: !settings.activateTarget })}
							/>
						</label>

						<label className="computer-row">
							<span className="computer-row-label">{t("指针速度", "Pointer speed")}</span>
							<input
								type="number"
								className="settings-input computer-num"
								min={POINTER_SPEED_RANGE.min}
								max={POINTER_SPEED_RANGE.max}
								step={0.25}
								value={speedDraft}
								disabled={busy}
								onChange={(e) => setSpeedDraft(e.target.value)}
								onBlur={commitSpeed}
								onKeyDown={(e) => e.key === "Enter" && commitSpeed()}
							/>
						</label>

						<label className="computer-row">
							<span className="computer-row-label">{t("逐键输入间隔（毫秒）", "Delay between typed keys (ms)")}</span>
							<input
								type="number"
								className="settings-input computer-num"
								min={KEY_DELAY_RANGE.min}
								max={KEY_DELAY_RANGE.max}
								step={1}
								value={delayDraft}
								disabled={busy}
								onChange={(e) => setDelayDraft(e.target.value)}
								onBlur={commitDelay}
								onKeyDown={(e) => e.key === "Enter" && commitDelay()}
							/>
						</label>
					</section>

					<section className="settings-panel" aria-label={t("解除保护的应用", "Unprotected apps")}>
						<div className="settings-head">
							<span>{t("解除保护的应用", "Unprotected apps")}</span>
							<span className="settings-sub">
								{isWin
									? t("进程名或应用标识，一行一个", "Process names or app IDs, one per line")
									: t("bundle id，一行一个", "Bundle IDs, one per line")}
							</span>
							<span className="topbar-spacer" />
							<button type="button" className="btn btn-tiny btn-primary" disabled={busy} onClick={commitApps}>
								{t("保存名单", "Save list")}
							</button>
						</div>
						<div className="settings-hint">
							{t(
								"默认保护系统认证、系统设置等。这里加入的应用会被允许操作。密码管理器始终需要你在 helper 里确认，不受此处影响。",
								"System authentication and System Settings stay protected by default. Apps listed here become allowed. Password managers still need your confirmation in the helper.",
							)}
						</div>
						{!isWin ? (
							<div className="computer-app-search">
								<input
									type="text"
									className="computer-app-input"
									value={appQuery}
									disabled={busy}
									placeholder={t("搜索应用名，比如「微信」，点候选直接加进去", 'Search an app, e.g. "WeChat"')}
									onChange={(e) => {
										setAppQuery(e.target.value);
										setAppMenuOpen(true);
									}}
									onFocus={() => setAppMenuOpen(true)}
									onBlur={() => setTimeout(() => setAppMenuOpen(false), 150)}
									onKeyDown={(e) => {
										if (e.key === "ArrowDown") {
											e.preventDefault();
											setAppMenuOpen(true);
											setAppActive((index) => Math.min(index + 1, appOptions.length - 1));
										} else if (e.key === "ArrowUp") {
											e.preventDefault();
											setAppActive((index) => Math.max(index - 1, 0));
										} else if (e.key === "Enter") {
											const option = appOptions[appActive];
											if (option) {
												e.preventDefault();
												addApp(option.bundleId);
											}
										} else if (e.key === "Escape") {
											setAppMenuOpen(false);
										}
									}}
								/>
								{appMenuOpen && appOptions.length > 0 ? (
									<ul className="computer-app-options" role="listbox">
										{appOptions.map((option, index) => (
											<li key={option.bundleId}>
												<button
													type="button"
													className={`computer-app-option${index === appActive ? " is-active" : ""}`}
													role="option"
													aria-selected={index === appActive}
													onMouseDown={(e) => {
														e.preventDefault();
														addApp(option.bundleId);
													}}
												>
													<span className="computer-app-name">{option.name}</span>
													<small>{option.bundleId}</small>
												</button>
											</li>
										))}
									</ul>
								) : null}
							</div>
						) : null}
						<textarea
							className="settings-input computer-apps"
							rows={4}
							value={appsDraft}
							disabled={busy}
							placeholder={isWin ? "notepad.exe" : "com.apple.Notes"}
							onChange={(e) => setAppsDraft(e.target.value)}
						/>
					</section>
				</>
			) : null}
		</div>
	);
}
