/**
 * 前端调用 `POST /api/bots/generate-profile`：
 * 填一个 Bot 名称或一句话描述，自动补全简介、SOUL.md、系统指令与快捷开场白。
 */

export type GeneratedBotProfileView = {
	label: string;
	id?: string;
	description: string;
	soul: string;
	systemPrompt: string;
	starterPrompts: string[];
};

export async function generateBotProfile(input: {
	idea?: string;
	label?: string;
	description?: string;
	soul?: string;
	systemPrompt?: string;
	lang?: "zh" | "en";
	conversationId?: string | null;
}): Promise<{ ok: true; profile: GeneratedBotProfileView } | { ok: false; message: string }> {
	try {
		const response = await fetch("/api/bots/generate-profile", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		const body = (await response.json().catch(() => null)) as {
			ok?: boolean;
			profile?: GeneratedBotProfileView;
			message?: string;
		} | null;
		if (!response.ok || !body) {
			return { ok: false, message: `请求失败（HTTP ${response.status}）` };
		}
		if (body.ok && body.profile) {
			return { ok: true, profile: body.profile };
		}
		return { ok: false, message: body.message || "AI 生成失败，请稍后重试" };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
