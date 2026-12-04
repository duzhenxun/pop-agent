# PopAgent Relay

面向手机 App 远程访问的轻量公网中继服务（无数据库、纯内存路由表）。

## 启动方式

```bash
cd relay
npm install
npm run build
RELAY_PUBLIC_URL=https://relay.example.com PORT=8787 npm start
```

## 电脑本机连接中继

```bash
POP_AGENT_RELAY_URL=https://relay.example.com pop-agent
```

桌面端连接成功后，「设置 → 远程 → 生成配对二维码」会自动填入 `https://relay.example.com/h/<hostId>`，手机 App 扫码即可直连。
