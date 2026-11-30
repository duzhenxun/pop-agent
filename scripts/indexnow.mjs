#!/usr/bin/env node
/**
 * 把官网两页推给 IndexNow（Bing / Yandex / Naver / Seznam 共用的一套接口）。
 *
 * 为什么需要：新域名上线后，Bing 靠自己的爬取节奏可能要等几周才收录；
 * IndexNow 是「我现在改了，你来抓」——一次 POST 就够，不用注册账号、不用 API key 以外的凭证。
 * Google 不参与 IndexNow（它要 Search Console 里提交 sitemap，见 docs/seo.md）。
 *
 * 用法：
 *   node scripts/indexnow.mjs            # 提交 index.html + zh.html
 *   node scripts/indexnow.mjs --dry-run  # 只打印不发送
 *
 * key 文件在 docs/site/<key>.txt，必须能被公开访问到（https://pop.xs25.cn/<key>.txt），
 * 否则 IndexNow 会以 403 拒绝——所以**先部署站点，再跑这个脚本**。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SITE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "site");
const HOST = "pop.xs25.cn";
const ORIGIN = `https://${HOST}`;
const URLS = [`${ORIGIN}/`, `${ORIGIN}/zh`];

function findKey() {
  // key 文件是 docs/site 根下唯一一个「32 个十六进制字符」的 .txt
  const match = readdirSync(SITE_DIR).find((name) => /^[0-9a-f]{32}\.txt$/.test(name));
  if (!match) {
    console.error("找不到 IndexNow key 文件（docs/site/<32 位十六进制>.txt）。");
    console.error("生成方式：openssl rand -hex 16 > docs/site/$(openssl rand -hex 16).txt（内容与文件名必须一致）");
    process.exit(1);
  }
  const key = match.replace(/\.txt$/, "");
  const body = readFileSync(join(SITE_DIR, match), "utf8").trim();
  if (body !== key) {
    console.error(`key 文件内容与文件名不一致：文件 ${match}，内容是 "${body}"`);
    process.exit(1);
  }
  return { key, file: match };
}

const { key, file } = findKey();
const payload = {
  host: HOST,
  key,
  keyLocation: `${ORIGIN}/${file}`,
  urlList: URLS,
};

if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

// 先确认 key 文件真的在线上——不在的话这次提交必然被拒，早点失败好过以为成功了
const keyResponse = await fetch(payload.keyLocation, { method: "HEAD" });
if (!keyResponse.ok) {
  console.error(`key 文件线上取不到（${keyResponse.status}）：${payload.keyLocation}`);
  console.error("先部署站点，再跑这个脚本。");
  process.exit(1);
}

const response = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(payload),
});

// 200 = 收到并接受；202 = 收到但 key 还在校验中。两者都算成功。
if (response.status === 200 || response.status === 202) {
  console.log(`IndexNow 已提交 ${URLS.length} 个 URL（HTTP ${response.status}）`);
} else {
  const text = await response.text().catch(() => "");
  console.error(`IndexNow 提交失败：HTTP ${response.status} ${text.slice(0, 300)}`);
  process.exit(1);
}
