/**
 * 新建 / 编辑 / 「存为 Bot」的统一弹窗容器：
 *   - 复用升级后的 `AgentsProfileForm`，保证与设置面板中的「Bots 与子代理」100% 同一套字段与保存链路；
 *   - 按 Esc 或点遮罩关闭。
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { SubagentProfileView } from "../types.ts";
import { useT } from "../use-language.ts";
import { AgentsProfileForm } from "../components/AgentsProfileForm.tsx";

export function BotEditorModal({
	profile,
	isNew = false,
	onClose,
}: {
	profile: SubagentProfileView;
	isNew?: boolean;
	onClose: () => void;
}) {
	const t = useT();

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				onClose();
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [onClose]);

	return createPortal(
		<div
			className="modal-backdrop bot-editor-backdrop"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="modal bot-editor-modal" role="dialog" aria-modal="true">
				<header className="bot-editor-head">
					<h3 className="bot-editor-title">
						{isNew ? t("新建角色", "New Role") : t(`编辑角色 · ${profile.label}`, `Edit Role · ${profile.label}`)}
					</h3>
					<button
						type="button"
						className="modal-close"
						aria-label={t("关闭", "Close")}
						onClick={onClose}
					>
						×
					</button>
				</header>
				<div className="bot-editor-body">
					<AgentsProfileForm profile={profile} onClose={onClose} />
				</div>
			</div>
		</div>,
		document.body,
	);
}
