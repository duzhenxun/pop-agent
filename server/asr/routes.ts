/**
 * 本地语音识别的 HTTP 路由（配合 `bridge.ts`）。
 *
 * 为什么不是 WebSocket：浏览器每 ~300ms POST 一块 PCM，响应里顺带带回「当前 partial」，
 * 就够了 —— 不用新开一条通道、不用动鉴权/反代，出错也好查。
 *
 *   GET  /api/asr/status   状态（idle / starting / authorizing / ready / missing / error）
 *   POST /api/asr/install  已废弃：本地识别并进 Agent Computer，不再单独装 ASRBridge
 *   POST /api/asr/start    开一句新的（清掉上一句残留）
 *   POST /api/asr/chunk    送 16k 单声道 int16 PCM，返回 { text }（最新 partial）
 *   POST /api/asr/end      说完：等 final，返回 { text }
 */
import express, { type ErrorRequestHandler, type Express, type Request, type Response } from "express";
import { findHelperApp, helperDownloadUrl } from "../computer/paths.js";
import type { AsrEngine, AsrService } from "./service.js";

type Logger = { warn: (message: string, ctx?: Record<string, unknown>) => void };

/** 一块最多 512KB（320ms 的 16k 单声道 int16 才 10KB，给足余量） */
const MAX_CHUNK_BYTES = 512 * 1024;
/** 整段上传转写上限：4MB（约 2 分钟 16kHz 16-bit 单声道 PCM） */
const MAX_TRANSCRIBE_BYTES = 4 * 1024 * 1024;
/** 整段转写拆分给底层 ASR 的单片大小 */
const TRANSCRIBE_SLICE_BYTES = 64 * 1024;

/**
 * 从客户端上传的音频缓冲中提取裸 PCM 字节：
 *   - 若为标准 RIFF/WAVE 文件，按 chunk 定位 `data` 段返回其负载（兼容 iOS/Android 录音带 JUNK/LIST 头）；
 *   - 否则原样按 16kHz 单声道 int16 PCM 处理。
 */
export function extractPcm16(buffer: Buffer): Buffer {
	if (
		buffer.length >= 12 &&
		buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
		buffer.subarray(8, 12).toString("ascii") === "WAVE"
	) {
		let offset = 12;
		while (offset + 8 <= buffer.length) {
			const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
			const chunkSize = buffer.readUInt32LE(offset + 4);
			const dataStart = offset + 8;
			const dataEnd = Math.min(buffer.length, dataStart + chunkSize);
			if (chunkId === "data") return buffer.subarray(dataStart, dataEnd);
			// RIFF chunk 按偶数字节对齐
			offset = dataStart + chunkSize + (chunkSize % 2);
		}
	}
	return buffer;
}

export const asrRawErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
	const tooLarge = (error as { type?: string })?.type === "entity.too.large";
	res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "语音块太大" : "语音块无效" });
};

/**
 * 面板上「还没装」时给前端的提示。
 *
 * 合并后它指向 **Agent Computer**（语音识别和电脑控制现在是同一个 helper），
 * 不再是已经删掉的 ASRBridge.app。`canAutoInstall` 保留原来的含义 ——
 * **这台机器支不支持本地识别**（只有 macOS 有 SFSpeechRecognizer）——
 * 不等于「服务端能代装」：服务端已经不再代装了，前端拿去当平台开关用。
 */
type AsrInstallHint = { downloadUrl: string; appPath: string; canAutoInstall: boolean };

function asrInstallHint(): AsrInstallHint {
	return {
		downloadUrl: helperDownloadUrl(),
		appPath: findHelperApp() ?? "（未安装）Agent Computer.app",
		canAutoInstall: process.platform === "darwin",
	};
}

function notReady(res: Response, bridge: AsrService): void {
	res.status(503).json(bridge.current());
}

/**
 * 前端这次要哪条链路：`?engine=local|auto|cloud`（面板上「识别引擎」那一栏）。
 *
 * 为什么要这个参数（用户 2026-11-27「走本地了就不要显示千问…云端 这些文案」）：
 * 没有它时服务端只能看 `stt.json` 里有没有云端配置，配过就一律走云端，
 * 面板选「本地（macOS 离线）」完全不起作用，状态行也一直写¥（千问 Omni 实时，云端）¥。
 * 带了参数就按用户的选择走：只有 `cloud` 才发厂商 API。缺省 / 写错当「没说过」，
 * 用上一次的意图（浏览器会连续发很多块 chunk，不是每块都需要重复表达意图）。
 */
function engineOf(request: Request, bridge: AsrService): AsrEngine | undefined {
	const raw = request.query.engine;
	const value = typeof raw === "string" ? raw : "";
	const engine = value === "local" || value === "auto" || value === "cloud" ? (value as AsrEngine) : undefined;
	bridge.setEngine(engine);
	return engine;
}

export function registerAsrRoutes(app: Express, bridge: AsrService, _log?: Logger): void {
	app.get("/api/asr/status", (request, response) => {
		// 默认**只读状态**（打开设置面板不该顺带拉起一个会弹系统授权的进程）；
		// `?start=1` 才真的启动。开始听写时 `/api/asr/start` 本来就会拉起。
		const engine = engineOf(request, bridge);
		const status = request.query.start === "1" ? bridge.ensureStarted(engine) : bridge.current(engine);
		// 没装时顺带把「去哪儿下、装到哪儿」告诉前端：面板直接给按钮，用户不用去翻 README
		response.json({ ...status, install: status.state === "missing" ? asrInstallHint() : null });
	});

	// 云端识别：能选哪些引擎、现在是谁、哪家配好了密钥。
	// 为什么不直接把选项写死在前端：引擎是服务端 stt.json 决定的，而且「千问整段」和
	// 「千问实时（边说边出字）」是两个 provider、两个模型、两种价格 —— 选错了体验完全不一样。
	app.get("/api/asr/engines", (_request, response) => {
		response.json(bridge.cloudEngines());
	});

	// 切引擎：写回 stt.json（保留别家的密钥），下一句生效
	app.post("/api/asr/engine", (request, response) => {
		const body = (request.body ?? {}) as { provider?: unknown; model?: unknown };
		const provider = typeof body.provider === "string" ? body.provider.trim() : "";
		if (!provider) {
			response.status(400).json({ error: "缺 provider" });
			return;
		}
		const model = typeof body.model === "string" ? body.model : undefined;
		try {
			response.json(bridge.selectCloud({ provider, model }));
		} catch (error) {
			response.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/asr/install", (_request, response) => {
		// 保留这个路由只是为了老前端不撞 404：本地识别已经没有独立安装包了
		response.status(410).json({
			ok: false,
			message: "本地识别已经并进 Agent Computer：装好并打开它即可，不再需要单独安装 ASRBridge",
			...asrInstallHint(),
		});
	});

	app.post("/api/asr/start", (request, response) => {
		const engine = engineOf(request, bridge);
		const status = bridge.ensureStarted(engine);
		if (status.state !== "ready") {
			response.status(503).json(status);
			return;
		}
		bridge.startUtterance(engine);
		response.json({ ok: true });
	});

	app.post(
		"/api/asr/chunk",
		express.raw({ type: () => true, limit: MAX_CHUNK_BYTES }),
		async (request, response) => {
			const engine = engineOf(request, bridge);
			if (bridge.current(engine).state !== "ready") {
				notReady(response, bridge);
				return;
			}
			const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
			response.json({ text: await bridge.pushAudio(bytes, engine) });
		},
	);

	app.post("/api/asr/end", async (request, response) => {
		const engine = engineOf(request, bridge);
		if (bridge.current(engine).state !== "ready") {
			notReady(response, bridge);
			return;
		}
		response.json({ text: await bridge.endUtterance(undefined, engine) });
	});

	/**
	 * 移动端整段语音转写入口：一次 POST 提交 16kHz 单声道 PCM 或 WAV 文件，直接拿到最终文字。
	 * 省去 start/chunk/end 多次往返，适合手机端本地 VAD 切句后直接提交。
	 */
	app.post(
		"/api/asr/transcribe",
		express.raw({ type: () => true, limit: MAX_TRANSCRIBE_BYTES }),
		async (request, response) => {
			const engine = engineOf(request, bridge);
			const status = bridge.ensureStarted(engine);
			if (status.state !== "ready") {
				response.status(503).json(status);
				return;
			}
			const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
			const pcm = extractPcm16(raw);
			if (pcm.length === 0) {
				response.status(400).json({ ok: false, error: "音频内容为空" });
				return;
			}
			bridge.startUtterance(engine);
			for (let offset = 0; offset < pcm.length; offset += TRANSCRIBE_SLICE_BYTES) {
				const slice = pcm.subarray(offset, Math.min(pcm.length, offset + TRANSCRIBE_SLICE_BYTES));
				await bridge.pushAudio(slice, engine);
			}
			const text = await bridge.endUtterance(undefined, engine);
			response.json({
				ok: true,
				text,
				bytes: pcm.length,
				...(status.provider ? { provider: status.provider } : {}),
			});
		},
	);
}
