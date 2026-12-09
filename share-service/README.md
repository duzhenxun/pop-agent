# PopAgent Share Service（独立公网分享服务）

部署在独立短域名（如 `s.xs25.cn`）上的静态只读会话分享服务：
- 零第三方运行时依赖（Node `>= 22.19` + 内置 `node:sqlite`）
- 客户端仅上传结构化 JSON 快照，服务端使用统一模板渲染只读 HTML（防挂马 / 防钓鱼页面，升级样式全站生效）
- License Key 付费鉴权（数据库仅存 SHA-256 哈希）、套餐有效期与最大分享数配额控制、单条体积限制、定时过期清理与管理员封禁

## 快速启动

```bash
cd share-service
npm install
npm run build
SHARE_PUBLIC_URL=https://s.xs25.cn SHARE_DATA_DIR=./data PORT=8790 npm start
```

> 若主仓修改了 `server/share/share-html.ts` 或引擎 SVG 图标，执行 `npm run sync` 即可同步过来再 `npm run build`。

## Docker 部署

```bash
cd share-service
docker build -t pop-agent-share .
docker run -d --name pop-share \
  -p 127.0.0.1:8790:8790 \
  -v /var/lib/pop-share:/data \
  -e SHARE_PUBLIC_URL=https://s.xs25.cn \
  -e ADMIN_TOKEN=your-strong-admin-token \
  pop-agent-share
```

配合同目录 `Caddyfile` 即可自动签发 `https://s.xs25.cn` 证书。

## 签发与管理付费 License Key

```bash
# 签发年卡（默认 366 天，最多 500 条在线分享，单条上限 12 MB）
SHARE_DATA_DIR=/var/lib/pop-share node dist/cli.js create --label "张三" --plan yearly

# 签发月卡 / 永久 / 自定义
node dist/cli.js create --label "李四" --plan monthly
node dist/cli.js create --label "VIP" --plan lifetime
node dist/cli.js create --label "测试" --plan custom --days 7 --max-shares 10

# 查看 / 续期 / 吊销 / 封禁违规页 / 手动清理过期
node dist/cli.js list
node dist/cli.js extend lic_xxxx 365
node dist/cli.js revoke lic_xxxx
node dist/cli.js ban 7kP9mQx2Vr4nB1
node dist/cli.js cleanup
```

用户拿到 `pop_share_...` 开头的 License Key 后，在 PopAgent 的 **「分享会话」弹窗 → 配置云分享** 里填入服务地址（如 `https://s.xs25.cn`）和 License Key 即可一键发布 `https://s.xs25.cn/<slug>` 公网短链。
