/**
 * PopAgent 云分享服务启动入口。
 */
import { resolve } from "node:path";
import { createShareServer } from "./server.js";

const port = Number(process.env.PORT ?? 8790);
const host = process.env.HOST ?? "0.0.0.0";
const dataDir = resolve(process.env.SHARE_DATA_DIR?.trim() || "./data");
const publicBaseUrl = process.env.SHARE_PUBLIC_URL?.trim() || undefined;
const adminToken = process.env.ADMIN_TOKEN?.trim() || undefined;

const srv = createShareServer({
	dataDir,
	...(publicBaseUrl ? { publicBaseUrl } : {}),
	...(adminToken ? { adminToken } : {}),
	log: (message, meta) => {
		console.log(JSON.stringify({ ts: new Date().toISOString(), message, ...meta }));
	},
});

const addr = await srv.listen(port, host);
console.log(
	JSON.stringify({
		ts: new Date().toISOString(),
		message: "PopAgent Share Service 已启动",
		host: addr.address,
		port: addr.port,
		dataDir,
		...(publicBaseUrl ? { publicBaseUrl } : {}),
		adminApiEnabled: Boolean(adminToken),
	}),
);

const shutdown = async () => {
	await srv.close();
	process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
