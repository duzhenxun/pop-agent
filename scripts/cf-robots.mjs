#!/usr/bin/env node
/**
 * 关掉 Cloudflare 对 robots.txt 的托管注入（它会连带挡掉 Baiduspider）。
 *
 * 背景：xs25.cn 这个 zone 打开了 Bot Management 的「Managed robots.txt」，
 * 于是 https://pop.xs25.cn/robots.txt 变成「Cloudflare 注入的一段 + 我们自己的文件」。
 * 注入段里 `ai_training: disallow` 会把一大批「训练类爬虫」整段 Disallow，
 * 而 Cloudflare 把 **Baiduspider** 也归在这一类里 —— 结果是百度一条都抓不到。
 * Cloudflare 不提供「只放行 Baiduspider」的开关，只有两个选择：
 *
 *   A. ai_training = allow           → 放行全部训练类爬虫（GPTBot / ClaudeBot / Bytespider …）
 *   B. is_robots_txt_managed = false → 它不再接管 robots.txt，完全以 docs/site/robots.txt 为准
 *
 * 这里用 B：机器人的规则应该只有一份、并且能在 git 里 review。
 * 以后想挡训练爬虫，就在 docs/site/robots.txt 里显式写 User-agent 段，看得见、可回滚。
 *
 * 用法：
 *   node scripts/cf-robots.mjs                    # 只体检（读权限就够）
 *   node scripts/cf-robots.mjs --fix              # 关掉托管注入（推荐）
 *   node scripts/cf-robots.mjs --allow-training   # 保留托管文件，仅放开「训练类爬虫」
 *   CLOUDFLARE_API_TOKEN=xxx node scripts/cf-robots.mjs --fix
 *
 * 两种改法的区别：
 *   --fix              → is_robots_txt_managed = false，robots.txt 完全以 docs/site/robots.txt 为准，
 *                        连 Content-Signal 头也不再加。规则只有一份，能在 git 里 review。
 *   --allow-training   → 只把 ai_training 改成 allow。托管文件还在（Content-Signal 头保留），
 *                        但那批指名 Disallow 的训练爬虫全松开（包括 Baiduspider）。
 *                        如果只想放行百度、还想留一点 AI 训练的立场，先试这个。
 *
 * token 需要 zone 级权限：**Zone → Bot Management → Edit**（只读用 Read 即可）。
 * 用 wrangler 的 OAuth 登录态不行：实测 PUT 会返回 Authentication error。
 *
 * 不想开 token 的话，网页上也能改：Dashboard → 选域名 → Security → Settings
 * → 筛「Bot traffic」→ 找到「Set your preference to block training in robots.txt」关掉。
 */
const ZONE_NAME = process.env.CF_ZONE_NAME || "xs25.cn";
const SITE = process.env.CF_SITE || "https://pop.xs25.cn";
const API = "https://api.cloudflare.com/client/v4";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;

const fix = process.argv.includes("--fix");
const allowTraining = process.argv.includes("--allow-training");

if (!TOKEN) {
  console.error("缺 CLOUDFLARE_API_TOKEN。建一个带 Zone → Bot Management → Edit 的 token，再跑。");
  process.exit(1);
}

async function call(path, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!body.success) {
    const message = (body.errors || []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`).join("; ");
    throw new Error(`${init.method || "GET"} ${path} 失败：HTTP ${response.status} ${message}`);
  }
  return body.result;
}

const zones = await call(`/zones?name=${encodeURIComponent(ZONE_NAME)}`);
if (!zones.length) {
  console.error(`找不到 zone ${ZONE_NAME}（token 没权限或名字不对）`);
  process.exit(1);
}
const zone = zones[0];
console.log(`zone: ${zone.name} (${zone.id})`);

const before = await call(`/zones/${zone.id}/bot_management`);
console.log("当前 bot_management:");
for (const key of ["is_robots_txt_managed", "ai_training", "ai_bots_protection", "crawler_protection", "cf_robots_variant"]) {
  console.log(`  ${key} = ${JSON.stringify(before[key])}`);
}

if (!fix && !allowTraining) {
  if (before.is_robots_txt_managed) {
    console.log("\n托管注入开着 → /robots.txt 前面会多一段 Cloudflare 内容（含 Baiduspider Disallow）。");
    console.log("确认线上表现：", `${SITE}/robots.txt`);
    console.log("要改就加 --allow-training（只放开训练类爬虫）或 --fix（整个不托管），需要 Edit 权限的 token。");
  } else {
    console.log("\n托管注入已关闭，/robots.txt 就是 docs/site/robots.txt。");
  }
} else {
  // 一次只改一个开关，避免「我想只放开百度，结果连 Content-Signal 也没了」
  const patch = allowTraining && !fix ? { ai_training: "allow" } : { is_robots_txt_managed: false };
  const after = await call(`/zones/${zone.id}/bot_management`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  for (const key of Object.keys(patch)) {
    console.log(`${key}: ${JSON.stringify(before[key])} → ${JSON.stringify(after[key])}`);
  }
}

// 不管改没改，都去看一眼线上真实返回 —— 这才是用户/爬虫看到的东西
const robots = await fetch(`${SITE}/robots.txt`, { headers: { "cache-control": "no-cache" } }).then((r) => r.text());
const managed = /BEGIN Cloudflare Managed content/i.test(robots);
const baiduBlocked = /User-agent:\s*Baiduspider\s*\n\s*Disallow:\s*\/\s*$/im.test(robots);
console.log("\n线上 /robots.txt：");
console.log(`  Cloudflare 注入段：${managed ? "有（缓存可能还没刷，等 1–2 分钟再跑）" : "无"}`);
console.log(`  Baiduspider 被挡：${baiduBlocked ? "是" : "否"}`);
console.log(`  Sitemap 行：${/^\s*Sitemap:/im.test(robots) ? "有" : "没有"}`);

if (managed || baiduBlocked) process.exitCode = 2;
