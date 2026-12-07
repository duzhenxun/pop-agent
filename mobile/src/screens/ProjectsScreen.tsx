import { StyleSheet, View } from "react-native";
import type { PopAgentClient } from "../api/client";
import { LIGHT_THEME, type AppTheme } from "../theme";
import type { Snapshot } from "../types";
import { SessionsPanel } from "./SessionsModal";

/**
 * 「项目」tab（2026-12-05）。
 *
 * 以前项目只能这么看到：对话页左上角那颗按钮 → 弹出一层 `SessionsModal`。
 * 手机上要「项目」时还得先回对话页，跟 web 版的抽屉不是一回事。
 * 现在它是一等公民：底部 tab 直接进来就是整屏的项目 / 会话列表。
 *
 * 内容**不重写**：直接用 `SessionsPanel`（弹窗里同一份实现）——
 * 两边视觉天然一致，不会出现「弹窗里改了、tab 里忘了改」。
 *
 * 选会话 / 新建会话之后自动切回「对话」tab：在项目页点开一个会话，
 * 人想看的一定是那个会话本身，而不是停在列表上。
 */
export function ProjectsScreen({
	client,
	snapshot,
	theme = LIGHT_THEME,
	onOpenChat,
}: {
	client: PopAgentClient;
	snapshot: Snapshot | null;
	theme?: AppTheme;
	/** 切回「对话」tab（选完会话 / 新建完会话后调用） */
	onOpenChat: () => void;
}) {
	return (
		<View style={[styles.root, { backgroundColor: theme.bg }]}>
			<SessionsPanel
				title="项目"
				snapshot={snapshot}
				theme={theme}
				onNewChat={(workspace) => {
					void client.newConversation(workspace);
					onOpenChat();
				}}
				onSelectConversation={(conversationId) => {
					void client.switchConversation(conversationId);
					onOpenChat();
				}}
				onSelectEngine={(engine) => void client.setEngine(engine)}
			/>
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1 },
});
