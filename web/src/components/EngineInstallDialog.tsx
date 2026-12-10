import { useCallback, useEffect, useRef, useState } from "react";
import { requestAgentInstall } from "../agent-install.ts";
import { copyText } from "../clipboard.ts";
import { useT } from "../use-language.ts";

/**
 * 「这个引擎还没装」的引导弹窗。
 *
 * 所有可命令行安装的引擎统一走全局安装（如 `npm install -g ...`）：
 *   - 点「一键安装」或任意命令旁的「终端运行」：直接拉起底部终端，自动填入命令并回车执行；
 *   - 无法走命令安装的引擎（如 Antigravity 桌面端）：展示官方安装步骤与文档链接；
 *   - 装完后支持「重新检测」与「立即切换」。
 */
export type EngineInstallCommand = {
	label: string;
	labelEn?: string;
	command: string;
};

export type EngineInstallStatus = {
	name: string;
	label: string;
	installed: boolean;
	installable: boolean;
	bins?: string[];
	binEnv?: string;
	commands?: EngineInstallCommand[];
	uninstallCommand?: string;
	guide: string[];
	docsUrl?: string;
	afterInstall?: string;
	afterInstallEn?: string;
};

export function EngineInstallDialog({
	engine,
	onClose,
	onInstalled,
	onSwitch,
}: {
	engine: { name: string; label: string };
	onClose: () => void;
	onInstalled: () => void;
	/** 装好（或重新检测通过）后直接切换到该引擎 */
	onSwitch?: () => void;
}) {
	const t = useT();
	const [checking, setChecking] = useState(false);
	const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
	const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** 服务端给的「怎么装」：单源来自 server/engine/engine-specs.ts */
	const [status, setStatus] = useState<EngineInstallStatus | null>(null);

	const fetchStatus = useCallback(async (): Promise<EngineInstallStatus | null> => {
		try {
			const response = await fetch("/api/engines");
			if (!response.ok) return null;
			const body = (await response.json()) as { engines: EngineInstallStatus[] };
			const found = body.engines.find((item) => item.name === engine.name) ?? null;
			setStatus(found);
			return found;
		} catch {
			return null;
		}
	}, [engine.name]);

	useEffect(() => {
		void fetchStatus();
	}, [fetchStatus]);

	useEffect(() => {
		closeRef.current?.focus();
	}, []);

	useEffect(() => {
		return () => {
			if (copyTimer.current) clearTimeout(copyTimer.current);
		};
	}, []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose]);

	const copyCommand = async (command: string, index: number) => {
		const ok = await copyText(command);
		if (!ok) return;
		setCopiedIndex(index);
		if (copyTimer.current) clearTimeout(copyTimer.current);
		copyTimer.current = setTimeout(() => setCopiedIndex(null), 1600);
	};

	const runInTerminal = (command: string) => {
		requestAgentInstall({
			engine,
			mode: "install",
			command,
			autoStart: true,
			afterInstall: status?.afterInstall ? t(status.afterInstall, status.afterInstallEn ?? status.afterInstall) : undefined,
		});
		onClose();
	};

	const recheck = async () => {
		if (checking) return;
		setChecking(true);
		try {
			const found = await fetchStatus();
			if (found?.installed) {
				onInstalled();
				setResult({
					ok: true,
					message: t(
						`已检测到 ${engine.label}，现在可以直接切换使用。`,
						`${engine.label} is detected and ready to use.`,
					),
				});
			} else {
				const binHint = found?.bins?.length ? found.bins.join(" / ") : engine.name;
				setResult({
					ok: false,
					message: t(
						`仍未检测到 ${binHint}：请确认命令已安装完成且在 PATH 中（若刚修改 shell PATH，请重启工作台后再试）。`,
						`${binHint} is still not found: verify the install finished and is on PATH (restart the app if you just updated your shell PATH).`,
					),
				});
			}
		} finally {
			setChecking(false);
		}
	};

	const readyToSwitch = status?.installed === true || result?.ok === true;
	const commands = status?.commands ?? [];
	const primaryCommand = commands[0]?.command ?? null;
	const binsText = status?.bins?.length ? status.bins.join(" / ") : null;

	return (
		<div
			className="modal-backdrop"
			role="alertdialog"
			aria-modal="true"
			aria-labelledby="engine-install-title"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="modal engine-install-modal">
				<h2 className="modal-title" id="engine-install-title">
					{readyToSwitch
						? t(`${engine.label} 已就绪`, `${engine.label} is ready`)
						: t(`还没装 ${engine.label}`, `${engine.label} is not installed`)}
				</h2>

				{!readyToSwitch ? (
					<p className="modal-risk">
						{binsText
							? t(
									`切到 ${engine.label} 需要它自己的命令行程序（${binsText}），这台机器上没找到。`,
									`Switching to ${engine.label} requires its CLI (${binsText}), which was not found on this machine.`,
								)
							: t(
									`切到 ${engine.label} 需要它自己的命令行程序，这台机器上没找到。`,
									`Switching to ${engine.label} needs its own CLI, and it is not on this machine.`,
								)}
					</p>
				) : null}

				{result ? <p className={result.ok ? "modal-ok" : "modal-risk"}>{result.message}</p> : null}

				{!readyToSwitch && commands.length > 0 ? (
					<div className="engine-install-section">
						<div className="engine-install-section-head">
							<span className="engine-install-section-title">
								{t("在终端中运行以下命令安装", "Run in your terminal to install")}
							</span>
							{status?.docsUrl ? (
								<a
									className="engine-install-doc-link"
									href={status.docsUrl}
									target="_blank"
									rel="noreferrer"
								>
									{t("官方文档 ↗", "Docs ↗")}
								</a>
							) : null}
						</div>
						<div className="engine-install-cmd-list">
							{commands.map((item, index) => (
								<div className="engine-install-cmd-card" key={`${item.command}-${index}`}>
									<div className="engine-install-cmd-label">
										{t(item.label, item.labelEn ?? item.label)}
									</div>
									<div className="engine-install-cmd-row">
										<code className="engine-install-cmd-code">{item.command}</code>
										<button
											type="button"
											className="btn btn-tiny"
											onClick={() => runInTerminal(item.command)}
										>
											{t("终端运行", "Run")}
										</button>
										<button
											type="button"
											className="btn btn-tiny"
											onClick={() => void copyCommand(item.command, index)}
										>
											{copiedIndex === index ? t("已复制", "Copied") : t("复制", "Copy")}
										</button>
									</div>
								</div>
							))}
						</div>
					</div>
				) : !readyToSwitch && status && status.guide.length > 0 ? (
					<div className="engine-install-section">
						<div className="engine-install-section-head">
							<span className="engine-install-section-title">
								{t("安装方式", "How to install")}
							</span>
							{status.docsUrl ? (
								<a
									className="engine-install-doc-link"
									href={status.docsUrl}
									target="_blank"
									rel="noreferrer"
								>
									{t("打开安装文档 ↗", "Open docs ↗")}
								</a>
							) : null}
						</div>
						<ul className="engine-install-guide-list">
							{status.guide.map((line, index) => (
								<li key={index}>{line}</li>
							))}
						</ul>
					</div>
				) : null}

				{status?.afterInstall ? (
					<p className="modal-hint engine-install-note">
						<strong>{t("安装后提示：", "After install: ")}</strong>
						{t(status.afterInstall, status.afterInstallEn ?? status.afterInstall)}
					</p>
				) : null}

				{!readyToSwitch && status?.binEnv ? (
					<p className="modal-hint">
						{t(
							`若已装在自定义路径，可在启动前设置环境变量 ${status.binEnv} 指向可执行文件。`,
							`If installed in a custom path, set ${status.binEnv} to the executable before starting.`,
						)}
					</p>
				) : null}

				<div className="modal-actions engine-install-actions">
					<button ref={closeRef} type="button" className="btn" onClick={onClose}>
						{readyToSwitch ? t("关闭", "Close") : t("以后再装", "Not now")}
					</button>
					{!readyToSwitch ? (
						<button type="button" className="btn" onClick={() => void recheck()} disabled={checking}>
							{checking ? t("检测中…", "Checking…") : t("我已安装，重新检测", "I installed it, re-check")}
						</button>
					) : null}
					{readyToSwitch && onSwitch ? (
						<button type="button" className="btn btn-primary" onClick={onSwitch}>
							{t(`切换到 ${engine.label}`, `Switch to ${engine.label}`)}
						</button>
					) : primaryCommand ? (
						<button type="button" className="btn btn-primary" onClick={() => runInTerminal(primaryCommand)}>
							{t(`安装 ${engine.label}`, `Install ${engine.label}`)}
						</button>
					) : null}
				</div>
			</div>
		</div>
	);
}
