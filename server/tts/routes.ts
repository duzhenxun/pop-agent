import express, { type ErrorRequestHandler, type Response } from "express";
import { createTtsService, MAX_TEXT_CHARACTERS, type TtsService } from "./service.js";
import { extractKeyPointsForSpeech, stripMarkdownForDisplay, stripMarkdownForSpeech } from "./speech-text.js";
import { TtsError } from "./types.js";

const DEFAULT_STREAM_CHUNK_CHARS = 140;
const MIN_STREAM_CHUNK_CHARS = 40;
const MAX_STREAM_CHUNK_CHARS = 400;
const MIN_MERGE_CHARS = 16;

/**
 * 把长回复切成自然停顿的朗读分句，让原生手机播放器能在首句合成完就立刻出声（<500ms），
 * 同时保留足够语义长度避免逐词卡顿。
 */
export function splitTtsSegments(text: string, maxChars: number = DEFAULT_STREAM_CHUNK_CHARS): string[] {
	const limit = Math.max(MIN_STREAM_CHUNK_CHARS, Math.min(MAX_STREAM_CHUNK_CHARS, Math.round(maxChars)));
	const normalized = text.replace(/\r\n/g, "\n").trim();
	if (normalized === "") return [];

	// 先按句末标点与换行拆成原子句
	const rawUnits: string[] = [];
	const sentencePattern = /[^。！？!?\n；;]+(?:[。！？!?\n；;]+|$)/g;
	for (const match of normalized.match(sentencePattern) ?? [normalized]) {
		const part = match.trim();
		if (part !== "") rawUnits.push(part);
	}

	const splitLongUnit = (unit: string): string[] => {
		const chars = [...unit];
		if (chars.length <= limit) return [unit];
		const out: string[] = [];
		let rest = unit;
		while ([...rest].length > limit) {
			const sliceChars = [...rest].slice(0, limit);
			const sliceStr = sliceChars.join("");
			// 尽量在逗号、顿号或空格处断开
			let cut = -1;
			for (let i = sliceChars.length - 1; i >= Math.floor(limit * 0.5); i -= 1) {
				if (/[，,、:：\s]/.test(sliceChars[i])) {
					cut = i + 1;
					break;
				}
			}
			const piece = (cut > 0 ? sliceChars.slice(0, cut).join("") : sliceStr).trim();
			if (piece !== "") out.push(piece);
			rest = (cut > 0 ? [...rest].slice(cut).join("") : [...rest].slice(limit).join("")).trim();
		}
		if (rest !== "") out.push(rest);
		return out;
	};

	const pieces = rawUnits.flatMap(splitLongUnit);
	const merged: string[] = [];
	for (const piece of pieces) {
		const prev = merged[merged.length - 1];
		if (prev && [...prev].length < MIN_MERGE_CHARS && [...prev].length + [...piece].length + 1 <= limit) {
			merged[merged.length - 1] = `${prev} ${piece}`.trim();
		} else if (prev && [...piece].length < MIN_MERGE_CHARS && [...prev].length + [...piece].length + 1 <= limit) {
			merged[merged.length - 1] = `${prev} ${piece}`.trim();
		} else {
			merged.push(piece);
		}
	}
	return merged;
}

function failure(res: Response, error: unknown): void {
	if (res.destroyed || res.writableEnded) return;
	const status = error instanceof TtsError ? error.status : 502;
	if (status === 429) res.setHeader("Retry-After", "1");
	res.status(status).json({ error: error instanceof TtsError ? error.message : "TTS 服务暂时不可用" });
}

/** Registered after the shared express.json() as route-scoped error middleware. */
export const ttsJsonErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
	const status = error?.type === "entity.too.large" ? 413 : 400;
	res.status(status).json({ error: status === 413 ? "TTS 请求体过大" : "TTS 请求体必须是有效 JSON" });
};

export function createTtsRouter(service: TtsService = createTtsService()): express.Router {
	const router = express.Router();
	router.use((_req, res, next) => {
		res.setHeader("Cache-Control", "no-store");
		next();
	});
	router.get("/voices", (req, res) => {
		try {
			res.json(service.voices(req.query.provider));
		} catch (error) {
			failure(res, error);
		}
	});
	/**
	 * 面板渲染用：引擎清单 + 哪家还没配密钥。
	 * 只报「配没配」和文件路径，不回传任何 key —— 这个接口不需要鉴权也能开。
	 */
	router.get("/providers", (_req, res) => {
		res.json({ providers: service.providers(), configPath: service.configPath() });
	});
	router.post("/speak", async (req, res) => {
		const controller = new AbortController();
		const abort = () => controller.abort(new TtsError(499, "TTS 请求已取消"));
		const close = () => {
			if (!res.writableEnded) abort();
		};
		req.once("aborted", abort);
		res.once("close", close);
		try {
			if (req.aborted || res.destroyed) abort();
			const { audio, contentType } = await service.speak(req.body, controller.signal);
			if (!controller.signal.aborted) {
				res.setHeader("Content-Length", String(audio.length));
				res.type(contentType).send(audio);
			}
		} catch (error) {
			failure(res, error);
		} finally {
			req.off("aborted", abort);
			res.off("close", close);
		}
	});

	/**
	 * 原生手机端流式分句 TTS（NDJSON）：
	 *   - 首帧输出 `{"type":"meta","totalSegments":N}`；
	 *   - 逐句输出 `{"type":"audio","index":i,"text":"...","contentType":"audio/mpeg","audioBase64":"..."}`；
	 *   - 客户端随时断开（例如用户锁屏插话打断）即刻中止后续分句合成。
	 */
	router.post("/stream", async (req, res) => {
		const body = req.body;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			failure(res, new TtsError(400, "请求体必须是 JSON 对象"));
			return;
		}
		const data = body as Record<string, unknown>;
		const rawText = typeof data.text === "string" ? data.text.trim() : "";
		if (rawText === "") {
			failure(res, new TtsError(400, "text 必须是非空字符串"));
			return;
		}
		if (rawText.length > MAX_TEXT_CHARACTERS * 2 || [...rawText].length > MAX_TEXT_CHARACTERS) {
			failure(res, new TtsError(400, `text 最多 ${MAX_TEXT_CHARACTERS} 字`));
			return;
		}
		const maxChunkChars =
			typeof data.maxChunkChars === "number" && Number.isFinite(data.maxChunkChars)
				? data.maxChunkChars
				: DEFAULT_STREAM_CHUNK_CHARS;
		const concise = data.concise !== false;
		const maxSummaryChars =
			typeof data.maxSummaryChars === "number" && Number.isFinite(data.maxSummaryChars)
				? Math.max(80, Math.min(800, Math.round(data.maxSummaryChars)))
				: 160;
		const fullText = stripMarkdownForDisplay(rawText);
		const spokenText = concise
			? extractKeyPointsForSpeech(rawText, maxSummaryChars)
			: stripMarkdownForSpeech(rawText);
		const textToSpeak = spokenText || fullText || rawText;
		const segments = splitTtsSegments(textToSpeak, maxChunkChars);
		if (segments.length === 0) {
			failure(res, new TtsError(400, "text 必须是非空字符串"));
			return;
		}

		const controller = new AbortController();
		const abort = () => controller.abort(new TtsError(499, "TTS 流已取消"));
		const close = () => {
			if (!res.writableEnded) abort();
		};
		req.once("aborted", abort);
		res.once("close", close);

		let headersFlushed = false;
		const writeFrame = (frame: Record<string, unknown>) => {
			if (!res.destroyed && !res.writableEnded) {
				res.write(`${JSON.stringify(frame)}\n`);
			}
		};

		try {
			for (let i = 0; i < segments.length; i += 1) {
				if (req.aborted || res.destroyed || controller.signal.aborted) break;
				const segment = segments[i];
				const { audio, contentType } = await service.speak(
					{
						...(data.provider !== undefined ? { provider: data.provider } : {}),
						...(data.voice !== undefined ? { voice: data.voice } : {}),
						...(data.rate !== undefined ? { rate: data.rate } : {}),
						text: segment,
					},
					controller.signal,
				);
				if (controller.signal.aborted || res.destroyed) break;
				if (!headersFlushed) {
					headersFlushed = true;
					res.writeHead(200, {
						"Content-Type": "application/x-ndjson; charset=utf-8",
						"Cache-Control": "no-store, no-transform",
						"X-Accel-Buffering": "no",
					});
					res.flushHeaders?.();
					writeFrame({
						type: "meta",
						totalSegments: segments.length,
						contentType,
						spokenText: textToSpeak,
						fullText: fullText || textToSpeak,
						...(typeof data.provider === "string" ? { provider: data.provider } : {}),
					});
				}
				writeFrame({
					type: "audio",
					index: i,
					text: segment,
					contentType,
					audioBase64: audio.toString("base64"),
				});
			}
			if (headersFlushed && !controller.signal.aborted && !res.destroyed && !res.writableEnded) {
				writeFrame({ type: "done", segments: segments.length });
				res.end();
			}
		} catch (error) {
			if (!headersFlushed) {
				failure(res, error);
			} else if (!res.destroyed && !res.writableEnded) {
				const message = error instanceof TtsError ? error.message : "TTS 流合成失败";
				writeFrame({ type: "error", error: message });
				res.end();
			}
		} finally {
			req.off("aborted", abort);
			res.off("close", close);
		}
	});
	return router;
}
