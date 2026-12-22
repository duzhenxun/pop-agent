/**
 * HTTP 请求的客户端标识上下文（基于 Node 内置 `AsyncLocalStorage`）。
 *
 * 多标签页同时看不同引擎时，许多辅助 HTTP 路由（`/api/mcp`、`/api/plugins`、
 * `/api/sessions/*`、`/api/engine/quota`、`/api/models/probe`、`/api/cron/*` 等）
 * 都是通过闭包 getter 读取「当前引擎的 Runtime」。
 *
 * 把当前请求的 `clientId` 放进 `AsyncLocalStorage` 后，所有辅助路由无需逐个改签名，
 * 就能自动路由到发起请求那个标签页自己选中的引擎。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler } from "express";

export const CLIENT_COOKIE = "pop-agent-client";
export const CLIENT_HEADER = "x-agent-client";

const storage = new AsyncLocalStorage<string>();

/** 从 Cookie 头里提取客户端标识 */
export function clientIdFromCookie(header: string | undefined): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const [name, ...rest] = part.trim().split("=");
		if (name === CLIENT_COOKIE) {
			const value = rest.join("=").trim();
			return value === "" ? null : value;
		}
	}
	return null;
}

/** 统一解析客户端标识：优先请求头（每标签页独立），其次查询参数，最后回落 cookie */
export function extractClientId(input: {
	header?: string | string[] | undefined;
	query?: unknown;
	cookie?: string | undefined;
}): string | null {
	const fromHeader = Array.isArray(input.header) ? input.header[0] : input.header;
	if (typeof fromHeader === "string" && fromHeader.trim() !== "") return fromHeader.trim();
	if (typeof input.query === "string" && input.query.trim() !== "") return input.query.trim();
	return clientIdFromCookie(input.cookie);
}

/** Express 中间件：把当前请求的 `clientId` 绑定到异步调用链 */
export function clientContextMiddleware(): RequestHandler {
	return (request, _response, next) => {
		const clientId = extractClientId({
			header: request.headers[CLIENT_HEADER],
			query: request.query?.client,
			cookie: request.headers.cookie,
		});
		if (!clientId) {
			next();
			return;
		}
		storage.run(clientId, () => next());
	};
}

/** 当前 HTTP 请求所属的 `clientId`（非 HTTP 上下文或未携带时返回 `undefined`） */
export function currentClientId(): string | undefined {
	return storage.getStore();
}

/** 在指定 `clientId` 上下文内执行回调（用于 WS 请求等非 HTTP 路径复用按标签页路由） */
export function runWithClientId<T>(clientId: string | undefined, fn: () => T): T {
	if (!clientId) return fn();
	return storage.run(clientId, fn);
}
