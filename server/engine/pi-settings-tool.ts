/**
 * 会话里的 `app_settings` 工具（Pi 内置扩展壳）：把参数转交给 `session/settings-tool.ts`。
 */
import type { InlineExtension } from "./pi-sdk-types.js";
import { requireLoadedPiBundle } from "./pi-loader.js";
import {
	executeSettingsAction,
	SETTINGS_TOOL_DESCRIPTION,
	SETTINGS_TOOL_NAME,
	type SettingsToolPort,
} from "../session/settings-tool.js";

type SettingsToolExtensionOptions = {
	port: () => SettingsToolPort | null;
};

type SettingsToolParams = {
	action: "read" | "set" | "reset";
	section?: string;
	patch?: Record<string, unknown>;
};

export function makeSettingsToolExtension(options: SettingsToolExtensionOptions): InlineExtension {
	return {
		name: "pop-agent-settings",
		hidden: true,
		factory: (pi) => {
			pi.registerTool(
				requireLoadedPiBundle().codingAgent.defineTool<SettingsToolParams>({
					name: SETTINGS_TOOL_NAME,
					label: SETTINGS_TOOL_NAME,
					description: SETTINGS_TOOL_DESCRIPTION,
					promptSnippet: "读取、修改或恢复默认 PopAgent 工作台全部设置（Agent / 界面 / 对话 / 外观 / 主题 / 语言 / 快捷键）",
					promptGuidelines: [
						"用户要求查看或修改任何工作台设置（可用 Agent 勾选、浅/深色主题、中英文语言、聊天/终端/侧栏字号、聊天宽度、图片最大宽度、回车发送、过程折叠、思考/工具卡展开、顶栏/状态栏显隐、顶栏名称、快捷键、想想条数等）时，直接调用 `app_settings` 工具完成。",
						"修改或相对调整前先调用 `app_settings(action=\"read\")` 查看当前值与可选项，再调用 `app_settings(action=\"set\", patch={...})` 修改。",
						"改完后把工具返回的精确「改前 → 改后」结果如实报给用户（浏览器 1 秒内实时生效）。",
					],
					executionMode: "parallel",
					parameters: {
						type: "object",
						required: ["action"],
						properties: {
							action: {
								anyOf: [
									{ type: "string", const: "read" },
									{ type: "string", const: "set" },
									{ type: "string", const: "reset" },
								],
								description: "操作类型：read（读取）/ set（部分修改）/ reset（恢复默认）",
							},
							section: {
								type: "string",
								description:
									"read 时的过滤分组，或 reset 时的恢复分组：all / agents / ui / chat / appearance / theme / language / shortcuts",
							},
							patch: {
								type: "object",
								patternProperties: { "^.*$": {} },
								description:
									"action=set 时要修改的设置字段集合（如 theme / language / chatPx / enabledEngines / composerEnterSend / shortcuts 等）",
							},
						},
					},
					async execute(_id, params) {
						const result = await executeSettingsAction(options.port(), params);
						return result.ok
							? { content: [{ type: "text", text: result.text }], details: undefined }
							: { content: [{ type: "text", text: result.text }], details: undefined, isError: true };
					},
				}),
			);
		},
	};
}
