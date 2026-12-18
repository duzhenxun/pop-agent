/**
 * 新建 / 编辑 / 「存为 Bot」的统一弹窗容器：
 *   - 复用升级后的 `AgentsProfileForm`，保证与设置面板中的「Bots 与子代理」100% 同一套字段与保存链路；
 *   - 使用 `BotFloatingModal` 支持电脑与手机端拖动位置、拖边/拖角放大缩小与一键全屏切换。
 */
import type { SubagentProfileView } from "../types.ts";
import { useT } from "../use-language.ts";
import { AgentsProfileForm } from "../components/AgentsProfileForm.tsx";
import { BotFloatingModal } from "./BotFloatingModal.tsx";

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
	const title = isNew
		? t("新建角色", "New Role")
		: t(`编辑角色 · ${profile.label}`, `Edit Role · ${profile.label}`);

	return (
		<BotFloatingModal storageKey="role" title={title} onClose={onClose}>
			<AgentsProfileForm profile={profile} onClose={onClose} />
		</BotFloatingModal>
	);
}
