/**
 * TOTP（RFC 6238）—— 身份验证器（Google Authenticator / 1Password / 微软验证器…）那套六位码。
 *
 * 为什么自己写而不再加一个依赖：这段算法就三条公式（HMAC-SHA1 → 动态截断 → 取 6 位），
 * 用 `node:crypto` 二十行就到底了；引一个「otplib + 一堆传递依赖」进来，
 * 换来的只是同样的三个函数（依赖预算见 ADR-0008）。
 *
 * 三件事必须做对，否则就是"看着能用、其实能绕过"：
 *   1. **密钥是 base32**（验证器 App 只认这个），不能直接塞原始字节；
 *   2. 比对要留 **±1 个时间步**的漂移（手机时钟差几十秒是常态），但同一步的码**只能成功一次**（防重放）；
 *   3. 比对用**常量时间**，别让响应时间泄露出「前几位对了」。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 时间步长：30 秒（所有验证器 App 的默认值） */
export const TOTP_STEP_SECONDS = 30;
/** 一个码多少位 */
export const TOTP_DIGITS = 6;
/** 密钥 20 字节 = 160 bit，与 RFC 4226 的建议一致（base32 后 32 个字符） */
const SECRET_BYTES = 20;
/** 允许的时间漂移：前后各一个步长（共 ±30 秒） */
export const TOTP_WINDOW = 1;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 随机密钥 → base32（不带 `=` 补位：验证器 App 与 otpauth:// 都接受这种写法） */
export function generateSecret(): string {
	return base32Encode(randomBytes(SECRET_BYTES));
}

export function base32Encode(bytes: Buffer): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	return out;
}

/** base32 → 原始字节。用户手抄错一个字符就返回 null（不要静默截断成另一个密钥） */
export function base32Decode(secret: string): Buffer | null {
	const clean = secret.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
	if (clean === "" || /[^A-Z2-7]/.test(clean)) return null;
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const char of clean) {
		const index = BASE32_ALPHABET.indexOf(char);
		if (index < 0) return null;
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return out.length === 0 ? null : Buffer.from(out);
}

/** 第 step 个时间步的六位码（HOTP：RFC 4226） */
export function hotp(key: Buffer, step: number): string {
	const counter = Buffer.alloc(8);
	// 时间步远小于 2^53，按大端写进去就够（JS 位运算按 32 位截断，所以用 writeBigUInt64BE）
	counter.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(step))));
	const digest = createHmac("sha1", key).update(counter).digest();
	// 动态截断：用最后一字节的低 4 位当偏移
	const offset = digest[digest.length - 1] & 0x0f;
	const binary =
		((digest[offset] & 0x7f) << 24) |
		((digest[offset + 1] & 0xff) << 16) |
		((digest[offset + 2] & 0xff) << 8) |
		(digest[offset + 3] & 0xff);
	return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** 当前时间属于第几个时间步 */
export function stepAt(nowMs: number = Date.now()): number {
	return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/**
 * 校验一个六位码。
 *
 * 返回命中的 `step`（调用方拿它做防重放：`step` 必须比上次用过的更大），不通过返回 null。
 * `minStep` 传上一次成功用掉的那一步，就顺带把重放挡住了。
 */
export function verifyTotp(
	secret: string,
	code: string,
	options: { now?: number; minStep?: number; window?: number } = {},
): number | null {
	const key = base32Decode(secret);
	// 只认 6 位数字：允许用户输入里带空格（"123 456" 是验证器常见的展示方式）
	const submitted = code.replace(/\s/g, "");
	if (key === null || !new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(submitted)) return null;
	const step = stepAt(options.now);
	const window = options.window ?? TOTP_WINDOW;
	let matched: number | null = null;
	for (let drift = -window; drift <= window; drift += 1) {
		const candidate = step + drift;
		if (options.minStep !== undefined && candidate <= options.minStep) continue;
		// 不 break：整段时间窗都走一遍，避免用返回时间区分"第几个偏移命中"
		if (constantTimeEquals(hotp(key, candidate), submitted) && matched === null) matched = candidate;
	}
	return matched;
}

function constantTimeEquals(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

/**
 * 验证器 App 扫的那串 `otpauth://totp/...`。
 *
 * `digits` / `period` / `algorithm` 都显式写上：不写时各家 App 的默认值不一致，
 * 而我们的实现固定是 SHA1 / 6 位 / 30 秒。
 */
export function otpauthUrl(options: { issuer: string; account: string; secret: string }): string {
	const issuer = options.issuer.trim() || "PopAgent";
	const account = options.account.trim() || "user";
	const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
	const query = [
		`secret=${options.secret}`,
		`issuer=${encodeURIComponent(issuer)}`,
		"algorithm=SHA1",
		`digits=${TOTP_DIGITS}`,
		`period=${TOTP_STEP_SECONDS}`,
	].join("&");
	return `otpauth://totp/${label}?${query}`;
}

/** 把 32 个字符的密钥按 4 位分组，方便用户手抄（`ABCD EFGH …`） */
export function formatSecret(secret: string): string {
	return (secret.match(/.{1,4}/g) ?? [secret]).join(" ");
}

/** 当前这一步还剩几秒（设置页上给个"还剩 N 秒"的提示用） */
export function secondsLeft(nowMs: number = Date.now()): number {
	return TOTP_STEP_SECONDS - Math.floor((nowMs / 1000) % TOTP_STEP_SECONDS);
}
