# PopAgent Official Relay (Cloudflare Workers + Durable Objects)

基于 Cloudflare Workers + Durable Objects（WebSocket Hibernation）的零运维公网中继，默认绑定 `https://relay.xs25.cn`，与本机 `server/relay/tunnel-client.ts` 100% 字节级兼容。

## 首次部署（一键上线到 `relay.xs25.cn`）

```bash
cd relay-cf
npm install
npx wrangler login        # 如本机尚未登录 Cloudflare
npx wrangler deploy       # 自动创建 DO 迁移并绑定自定义域名 relay.xs25.cn + HTTPS 证书
```

> 前提：你的 Cloudflare 账号已开启 Workers Paid 套餐（$5/月，含 Durable Objects 与充足免费额度），且 `xs25.cn` 托管在当前账号的 DNS 下。

## 验证上线

```bash
curl https://relay.xs25.cn/health
# 返回：{"ok":true,"runtime":"cloudflare-workers","publicBaseUrl":"https://relay.xs25.cn"}
```
