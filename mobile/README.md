# PopAgent Mobile（React Native 跨端伴侣 App）

面向 iOS & Android 的 PopAgent 远程伴侣客户端，核心聚焦：
- **零配置扫码连接**：扫描电脑「设置 → 远程」一次性二维码，经官方公网中继 `https://relay.xs25.cn` 直连本机；
- **安全凭证**：设备 256-bit Bearer Token 存进 iOS Keychain / Android Keystore（`expo-secure-store`），支持多电脑切换与单端踢下线感知（关闭码 `4001`）；
- **核心对话与一键审批**：流式回复、思考/工具调用折叠、全局审批强提醒卡片（允许本次 / 总是允许 / 拒绝）；
- **豆包式锁屏语音通话模式**：启用 iOS `UIBackgroundModes: ["audio"]` + Android 前台音频服务，支持锁屏对话、服务端转写、分句流式 TTS 播报与随时打断。

## 本地开发与真机调试

```bash
cd mobile

# 1. 启动开发服务（用手机 Expo Go 扫码预览基础对话与配对）
npm start

# 2. 生成原生 iOS / Android 工程并跑真机（测试完整锁屏后台音频必备）
npx expo prebuild
npx expo run:ios --device     # 需要 Xcode，连上自己的 iPhone 真机即可签装
npx expo run:android --device # 连上安卓真机
```
