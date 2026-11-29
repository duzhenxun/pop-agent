/**
 * 身份验证器（TOTP）的落盘：`<dataDir>/totp.json`。
 *
 * 为什么单独一个文件、而且权限 0600（不是密码那种 0644）：这不是"配置"，是**第二把钥匙**——
 * 同机任何账户读到它就等于拿到了验证码生成器，密码那道锁就白设了。
 *
 * 两个字段有意义：
 *   - `secret`  + `enabled: true`  → 登录要带验证码
 *   - `pending`                   → 正在绑定（还没验证成功），设置页拿它显示二维码；
 *                                   验证成功后提升成 `secret`，取消绑定就丢掉
 *
 * `lastStep` 是防重放：同一个 30 秒窗口里的同一个码，成功过一次之后不再接受
 * （否则旁边的人瞄到一眼，30 秒内还能再用一次）。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateSecret, otpauthUrl, stepAt, verifyTotp } from "./totp.js";

/** 密钥是第二把钥匙：只给属主读写 */
const SECRET_FILE_MODE = 0o600;

type FileShape = {
	/** 已经启用时的那把密钥（base32） */
	secret?: string;
	/** 正在绑定、等着用户输一次验证码的那把 */
	pending?: string;
	/** 上次成功用掉的时间步（防重放） */
	lastStep?: number;
	enabledAt?: number;
};

export type TotpStatus = { enabled: boolean; pending: boolean; enabledAt?: number };

export type TotpStore = {
	status(): TotpStatus;
	/** 生成一把待验证的密钥（已有待验证的就复用，避免刷新页面密钥乱变） */
	beginSetup(options: { issuer: string; account: string }): { secret: string; otpauthUrl: string };
	/** 丢掉待验证的那把（取消绑定） */
	cancelSetup(): void;
	/** 用一次验证码把待验证的密钥提升为正式密钥；成功返回 true */
	enable(code: string): boolean;
	/** 关掉二次验证（本机才能调用，见 auth-routes） */
	disable(): void;
	/**
	 * 登录时校验验证码。
	 * 没启用 → 直接 true（调用方不用先问状态）；启用 → 必须命中且不是重放。
	 */
	verify(code: string): boolean;
};

export function createTotpStore(file: string): TotpStore {
	let state: FileShape = readFile(file);

	function persist(next: FileShape): void {
		state = next;
		try {
			mkdirSync(dirname(file), { recursive: true });
			const tmp = `${file}.tmp`;
			writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: SECRET_FILE_MODE });
			if (process.platform !== "win32") chmodSync(tmp, SECRET_FILE_MODE);
			renameSync(tmp, file);
		} catch {
			// 存不下也别把内存态改回去：这一轮能用，下次启动重新绑定总比"当前不可用"好
		}
	}

	return {
		status: () => ({
			enabled: state.enabledAt !== undefined && typeof state.secret === "string",
			pending: typeof state.pending === "string",
			...(state.enabledAt === undefined ? {} : { enabledAt: state.enabledAt }),
		}),

		beginSetup: ({ issuer, account }) => {
			// 复用待验证的那把：用户来回切面板时二维码不该每次都换（换了上一张就扫废了）
			const secret = state.pending ?? generateSecret();
			if (state.pending === undefined) persist({ ...state, pending: secret });
			return { secret, otpauthUrl: otpauthUrl({ issuer, account, secret }) };
		},

		cancelSetup: () => {
			const { pending: _drop, ...rest } = state;
			persist(rest);
		},

		enable: (code) => {
			const pending = state.pending;
			if (pending === undefined) return false;
			const step = verifyTotp(pending, code);
			if (step === null) return false;
			persist({ secret: pending, enabledAt: Date.now(), lastStep: step });
			return true;
		},

		disable: () => {
			persist({});
		},

		verify: (code) => {
			if (state.enabledAt === undefined || state.secret === undefined) return true;
			const lastStep = state.lastStep;
			const step = verifyTotp(state.secret, code, lastStep === undefined ? {} : { minStep: lastStep });
			if (step === null) return false;
			// 已启用：待绑定的那把不再需要，顺手丢掉
			const next: FileShape = { lastStep: step };
			next.secret = state.secret;
			if (state.enabledAt !== undefined) next.enabledAt = state.enabledAt;
			persist(next);
			return true;
		},
	};
}

/** 读文件：坏文件就当没配过（总比服务起不来强），但别把它删掉——用户还能自己去看一眼 */
function readFile(file: string): FileShape {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (raw === null || typeof raw !== "object") return {};
		const value = raw as Partial<FileShape>;
		const shape: FileShape = {};
		if (typeof value.secret === "string" && value.secret !== "") shape.secret = value.secret;
		if (typeof value.pending === "string" && value.pending !== "") shape.pending = value.pending;
		if (typeof value.lastStep === "number" && Number.isFinite(value.lastStep)) shape.lastStep = value.lastStep;
		if (typeof value.enabledAt === "number" && Number.isFinite(value.enabledAt)) shape.enabledAt = value.enabledAt;
		// secret 在、enabledAt 不在 = 半截文件：当成没启用（宁可多验一次也不要把人锁在外面）
		if (shape.secret !== undefined && shape.enabledAt === undefined) delete shape.secret;
		return shape;
	} catch {
		return {};
	}
}

/** 删掉整份（「重置二次验证」用；本机操作，文件随时能重建） */
export function forgetTotpFile(file: string): void {
	rmSync(file, { force: true });
}

/** 目前走到了哪一步（给调用方做日志用） */
export function currentStep(): number {
	return stepAt();
}
