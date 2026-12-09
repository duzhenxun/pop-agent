/**
 * License Key 与分享内容命令行管理工具（零后台开箱即用）：
 *   node dist/cli.js create --label "张三" --plan yearly [--days 365] [--max-shares 500]
 *   node dist/cli.js list
 *   node dist/cli.js extend <licenseId> <days>
 *   node dist/cli.js revoke <licenseId>
 *   node dist/cli.js ban <slug>
 *   node dist/cli.js cleanup
 */
import { resolve } from "node:path";
import { createShareServiceDb, type LicensePlan } from "./db.js";

const dataDir = resolve(process.env.SHARE_DATA_DIR?.trim() || "./data");
const args = process.argv.slice(2);
const cmd = args[0];

function readFlag(name: string): string | undefined {
	const idx = args.indexOf(`--${name}`);
	if (idx < 0) return undefined;
	return args[idx + 1];
}

function formatDate(ts: number | null): string {
	if (ts === null) return "永久有效";
	return new Date(ts).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function usage(): void {
	console.log(`PopAgent Share License CLI (DATA_DIR=${dataDir})

用法:
  create  --label <备注> [--plan monthly|yearly|lifetime|custom] [--days <天数|never>] [--max-shares <数>]
  list                                 列出全部 License
  extend  <licenseId> <days>           续期（并解除吊销）
  revoke  <licenseId>                  吊销 License
  ban     <slug>                       下架/封禁某个分享页
  cleanup                              立即清理已过期的分享快照
`);
}

if (!cmd || cmd === "-h" || cmd === "--help") {
	usage();
	process.exit(0);
}

const db = createShareServiceDb(dataDir);
try {
	if (cmd === "create") {
		const label = readFlag("label") ?? "PopAgent 用户";
		const rawPlan = readFlag("plan") ?? "monthly";
		const plan = (["monthly", "yearly", "lifetime", "custom"].includes(rawPlan) ? rawPlan : "monthly") as LicensePlan;
		const rawDays = readFlag("days");
		const days = rawDays === undefined ? undefined : rawDays === "never" ? null : Number(rawDays);
		const rawMax = readFlag("max-shares");
		const maxShares = rawMax !== undefined ? Number(rawMax) : undefined;

		const { apiKey, license } = db.createLicense({
			label,
			plan,
			...(days !== undefined ? { days } : {}),
			...(maxShares !== undefined && Number.isFinite(maxShares) ? { maxShares } : {}),
		});
		console.log("✅ License 已签发（以下明文 Key 仅显示一次，请妥善发给用户）：\n");
		console.log(`  API Key   : ${apiKey}`);
		console.log(`  LicenseID : ${license.id}`);
		console.log(`  备注      : ${license.label}`);
		console.log(`  套餐      : ${license.plan}`);
		console.log(`  最大条数  : ${license.maxShares}`);
		console.log(`  有效期    : ${formatDate(license.expiresAt)}\n`);
	} else if (cmd === "list") {
		const list = db.listLicenses();
		if (list.length === 0) {
			console.log("暂无 License 记录。");
		} else {
			for (const lic of list) {
				const st = db.accountStatus(lic);
				const status = lic.revoked ? "已吊销" : lic.expiresAt !== null && Date.now() >= lic.expiresAt ? "已过期" : "有效";
				console.log(
					`${lic.id}  ${lic.keyPrefix}...  [${status}]  ${lic.plan}  ${st.activeShares}/${lic.maxShares}  到期:${formatDate(lic.expiresAt)}  ${lic.label}`,
				);
			}
		}
	} else if (cmd === "extend") {
		const id = args[1];
		const days = Number(args[2]);
		if (!id || !Number.isFinite(days) || days <= 0) {
			console.error("用法: extend <licenseId> <days>");
			process.exit(1);
		}
		const updated = db.extendLicense(id, days);
		if (!updated) {
			console.error(`找不到 License: ${id}`);
			process.exit(1);
		}
		console.log(`✅ 已续期 ${days} 天，新到期时间：${formatDate(updated.expiresAt)}`);
	} else if (cmd === "revoke") {
		const id = args[1];
		if (!id) {
			console.error("用法: revoke <licenseId>");
			process.exit(1);
		}
		console.log(db.revokeLicense(id) ? `✅ 已吊销 ${id}` : `未找到或已吊销：${id}`);
	} else if (cmd === "ban") {
		const slug = args[1];
		if (!slug) {
			console.error("用法: ban <slug>");
			process.exit(1);
		}
		console.log(db.banShare(slug, true) ? `✅ 已封禁分享页 ${slug}` : `未找到分享页：${slug}`);
	} else if (cmd === "cleanup") {
		const removed = db.cleanupExpired();
		console.log(`✅ 已清理 ${removed} 条过期分享快照`);
	} else {
		usage();
		process.exit(1);
	}
} finally {
	db.close();
}
