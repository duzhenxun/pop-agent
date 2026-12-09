import { createRelayServer } from "./server.js";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "0.0.0.0";
const publicBaseUrl = process.env.RELAY_PUBLIC_URL?.trim() || undefined;
const country = process.env.RELAY_COUNTRY?.trim() || undefined;
const colo = process.env.RELAY_COLO?.trim() || undefined;

const relay = createRelayServer({
	...(publicBaseUrl ? { publicBaseUrl } : {}),
	...(country ? { country } : {}),
	...(colo ? { colo } : {}),
	log: (message, meta) => {
		console.log(JSON.stringify({ ts: new Date().toISOString(), message, ...(meta ?? {}) }));
	},
});

const address = await relay.listen(port, host);
console.log(
	JSON.stringify({
		ts: new Date().toISOString(),
		message: "PopAgent Relay 已启动",
		host: address.address,
		port: address.port,
		...(publicBaseUrl ? { publicBaseUrl } : {}),
	}),
);

const shutdown = async () => {
	await relay.close();
	process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
