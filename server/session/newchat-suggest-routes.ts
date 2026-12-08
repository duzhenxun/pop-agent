/**
 * `POST /api/newchat/suggestions`：新会话页那排「AI 推荐开场」胶囊。
 *
 * 语义同 `/api/templates/generate-prompt`：一次真实的模型调用，只在**新会话页打开时**
 * 发一次（客户端自己防抖 / 去重）。失败一律 200 + `ok:false` + 可读原因，
 * 界面收到就退回那排写死的胶囊，不弹红条、不卡页面。
 */
import type { Express } from "express";
import type { NewChatSuggestInput, NewChatSuggestResult } from "./newchat-suggestions.js";

export function registerNewChatSuggestRoutes(
	app: Express,
	options: {
		suggest: (input: Partial<Record<keyof NewChatSuggestInput, unknown>>) => Promise<NewChatSuggestResult>;
		log: (message: string, meta?: Record<string, unknown>) => void;
	},
): void {
	app.post("/api/newchat/suggestions", async (request, response) => {
		response.setHeader("cache-control", "no-store");
		const body = (request.body ?? {}) as Record<string, unknown>;
		try {
			const result = await options.suggest(body);
			options.log("新会话 AI 推荐", {
				ok: result.ok,
				...(result.ok ? { count: result.items.length } : { code: result.error.code }),
			});
			if (result.ok) response.json({ ok: true, items: result.items });
			else response.json({ ok: false, code: result.error.code, message: result.error.message });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log("新会话 AI 推荐异常", { message });
			response.json({ ok: false, code: "newchat.failed", message: `生成失败：${message}` });
		}
	});
}
