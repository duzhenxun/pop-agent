# Agent Computer (Windows Native Helper)

PopAgent 的 Windows 原生电脑控制单文件驱动（`agent-computer.exe`），使用 Rust + Win32 / COM UI Automation (`IUIAutomation`) 实现，零运行时依赖。

## 协议与能力

- **通信协议**：与 macOS Swift helper 100% 对齐的 `turbo-1` 帧协议（`uint32` 小端长度前缀 + UTF-8 JSON-RPC 2.0），通过 `--stdio` 运行。
- **三层执行策略**：
  1. **UIA 语义元素树优先**：`IUIAutomation` + `CacheRequest` 批量预取编号元素，优先调用 `InvokePattern` / `TogglePattern` / `SelectionItemPattern` / `ValuePattern`，遇密码框（`IsPassword`）自动拒绝写入。
  2. **截图视觉兜底**：`PrintWindow(PW_RENDERFULLCONTENT)` 捕获窗口（支持硬件加速的 Chrome / Electron / 微信），当 UIA 节点过少（`<5`）时自动标出 `visionFallbackRecommended: true`。
  3. **PerMonitorAwareV2 无损坐标换算**：启动即开启每显示器 DPI 感知，严格换算截图像素 → 屏幕物理像素 → 多屏虚拟桌面 `SendInput` 归一化坐标（`0..65535`）。

## 构建

在 Windows 上编译发布版单文件：

```powershell
cd helper/agent-computer-win
cargo build --release
copy target\release\agent-computer.exe ..\agent-computer\release-win\agent-computer.exe
```

在 macOS 上交叉静态检查 Windows 代码：

```bash
cd helper/agent-computer-win
cargo test
cargo check --target x86_64-pc-windows-gnu
```
