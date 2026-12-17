/**
 * `POST /api/bots/generate-profile`：新建 / 编辑 Bot 表单的「✨ AI 生成」按钮。
 *
 * 与 `/api/templates/generate-prompt` 同构：失败一律回 200 + `{ ok: false, code, message }`，
 * 界面原地展示错误，不丢用户已填草稿。
 */
import type { Express } from "express";
import type { BotProfileGenInput, GenerateBotProfileResult } from "./profile-generator.js";

export function registerBotProfileGenRoutes(
	app: Express,
	options: {
		generate: (
			input: Partial<Record<keyof BotProfileGenInput, unknown>>,
			conversationId: string | null,
		) => Promise<GenerateBotProfileResult>;
		log: (message: string, meta?: Record<string, unknown>) => void;
	},
): void {
	app.post("/api/bots/generate-profile", async (request, response) => {
		response.setHeader("cache-control", "no-store");
		const body = (request.body ?? {}) as Record<string, unknown>;
		const conversationId =
			typeof body.conversationId === "string" && body.conversationId !== "" ? body.conversationId : null;
		try {
			const result = await options.generate(body, conversationId);
			options.log("Bot 人设 AI 生成", {
				ok: result.ok,
				...(result.ok ? { label: result.profile.label } : { code: result.error.code }),
			});
			if (result.ok) {
				response.json({ ok: true, profile: result.profile });
			} else {
				response.json({ ok: false, code: result.error.code, message: result.error.message });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.log("Bot 人设 AI 生成异常", { message });
			response.json({ ok: false, code: "bot.gen_failed", message: `AI 生成失败：${message}` });
		}
	});
}
