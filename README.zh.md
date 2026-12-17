# PopAgent

[![version](https://img.shields.io/github/v/release/duzhenxun/pop-agent?style=flat-square&color=4f7cff&label=version)](https://github.com/duzhenxun/pop-agent/releases)
[![npm downloads](https://img.shields.io/npm/dm/pop-agent?style=flat-square&label=downloads%2Fmonth&color=2f5fe0)](https://www.npmjs.com/package/pop-agent)
[![GitHub stars](https://img.shields.io/github/stars/duzhenxun/pop-agent?style=flat-square&color=f5c542&label=stars)](https://github.com/duzhenxun/pop-agent/stargazers)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-3c873a?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-2f5fe0?style=flat-square)](LICENSE)

**中文** · [English](README.md) · [官网](https://pop.xs25.cn/zh) · [Gitee 镜像](https://gitee.com/duzhenxun/pop-agent)

---

![PopAgent 的界面截屏，地址栏是 127.0.0.1:9090：左栏会话列表，中间一次真实对话——思考块、已跑完的命令、读了哪些文件；右边把同一件事摊成任务画布，跑完的步骤当场标成「已完成」。agent 还是你原本那个，只是过程被搬到了网页里。](docs/brand/hero-zh.png)

**下载**：[macOS App（.dmg）](https://github.com/duzhenxun/pop-agent/releases/latest) · **看看界面**：[官网](https://pop.xs25.cn/zh) · **命令行**：

```
npm -g install pop-agent
```

**它是什么**：一个把 agent 的「过程」摊开给你看的前端 —— 思考块、工具调用、改动文件、token 与花费都在对话流里，回合中途能插话。原生接入 **13 个主流引擎**，内置**常驻角色（Bots）与多 Bot 协作群聊**、**总指挥模式与全息指挥室**；输入框上方还有模板、快捷指令和「想想」，把「怎么开口」也做成能点的东西。

**不是什么**：不是新的 agent 引擎，也不把会话搬到云上的 SaaS。它不重写 prompt、不接管工具实现，只是给你装的引擎配了一套能看的界面、能点的按钮和能落盘的会话列表。三条硬纪律：

| | 纪律 | 含义 |
|---|---|---|
| 01 | **不引数据库** | 会话就是引擎自己写的 JSONL / thread，网页只读它、改名字、必要时删它 |
| 02 | **不假装** | 引擎没有的能力在界面上藏起来（能力矩阵）；面板拿不到数据就直说，不拿别的引擎的配置冒充 |
| 03 | **不越界** | 监听 `0.0.0.0`，同一个局域网连得到；但**没设密码时远程只会看到「请先在本机设置」**，而且远程设不了密码 |

---

## 输入那半屏：模板、快捷指令、想想

输入框上方那一排，把「怎么开口」做成能点的东西（都存在服务端，手机电脑同一份）。

- **模板**：12 张内置，点一张落进输入框（不发送）；写不利索让「AI 帮写」补完。
- **快捷指令**：点一下就发，Shift + 点只填不发。
- **想想**：跑个隐藏回合给 1–5 条「下一句这么说」，点一条就发，不进历史。

---

## 十一件大多数 agent 前端根本不做的事

常驻角色与群聊、总指挥模式与指挥室、多引擎交叉验证与委派、挑轮次分叉、无限画布、免费公网中继远程、分享会话、语音、定时、电脑控制、推送 —— 都在同一个进程里，不是拼起来的几个工具：它们共享同一套会话、同一个工作区、同一套审批。

### ① 常驻角色（Bots）与多 Bot 协作群聊：一支不串项目的常驻班底

- **独立左侧 `Bots` 区**：与普通项目会话隔离 —— 切换主引擎不会中断正在运行的 Bot，每个 Bot 拥有独立会话，上下文绝不串项目。
- **跨引擎逐 Bot 定制**：每个角色可独立指定引擎、模型、思考档、默认工作目录与 `SOUL.md` 人设；不想手写时点 **✨ AI 一键生成**，一句描述即可生成完整角色设定。
- **多 Bot 协作群聊（4 种调度模式 + 5 道防互怼护栏）**：同一群聊支持混编不同引擎的 Bot，独立头像气泡发言；内置 **`@点名 / @all`、智能路由、全员依次、流水线接力** 四种调度模式与 **5 道防互怼护栏**（跳数硬上限、反自叫、Ping-Pong 互怼熔断、一键停止、用户插话接管）。
- **主对话 / 子话题与居中迎宾页**：支持主对话加多条子话题并行推进，新开 Bot 视图自带清爽的居中迎宾页。

### ② 总指挥模式（Commander Mode）与全息指挥室（Command Room）：按需动态组队

- **一键切换「指挥 / 单兵」**：切入**总指挥模式**后，默认按当前需求**纯按需动态组队**（不绑死固定职业，也可选开「允许复用已存角色」）；在 **Pi** 引擎下物理剥离直接读写与命令工具，让总指挥专职拆解、派发与验收。
- **3D BotFace 全息指挥室**：右侧指挥室以发光星环拓扑呈现团队状态，内置 **7 种几何轮廓**与实时能量流，谁在执行、谁在回传一目了然。
- **中途纠偏、一键沉淀与按项目启停**：支持对运行中的单个队员发起**中途纠偏（Steer）**而不打断全队；好用的临时专家可一键**「存为角色」**收入常驻班底，并支持按项目独立启停总指挥模式。

### ③ 多引擎交叉验证、通用 `@引擎` 委派与 PK：让 Codex 和 Claude Code 分工协作或互相挑刺

![多引擎交叉验证界面：在对话中 @codex @claude 并行发起只读复核，下方并排展示各引擎独立评审卡片（含模型、工具次数、token 与花费）与汇总对比表格。](docs/screenshots/25-cross-verify.png)

- **通用 `@引擎` 并行委派与只读复核**：输入框里敲 `@codex`、`@claude`、`@opencode`、`@dsh`、`@pi`（或任意已启用引擎），既可**一句话给不同引擎分派独立任务并行执行（空会话亦可直接委派）**，也可对上一轮结论做**硬只读、不落盘**交叉验证 —— 不污染对方的会话列表，也不允许改动工作区文件。
- **独立卡片 + 汇总对比表**：每个引擎在各自卡片里实时展示进度、模型、工具次数、token 与花费，点开即看独立结论；全部落定后自动汇总共识、分歧与边界风险成一张对照表。
- **新会话支持多引擎 PK**：开新会话时点亮「多引擎 PK」，任选 2 个以上引擎同题并行作答，一屏横向比对思路。

### ④ 灵活分叉：随意从中间分叉、自由挑选轮次、跨引擎交接

![挑选轮次分叉弹窗：顶部可切换目标引擎（Pi、Codex、DeepSeek、Opencode、Claude Code），中间逐轮勾选保留或剔除跑偏对话，内置「第 N 轮 → 往后 / 往前 / 剔除 / 仅选」快捷工具条并实时预估字数。](docs/screenshots/26-selective-fork.png)

- **从对话任意中间节点分叉**：每条历史回复底部都有「分叉」按钮，点一下就能从那一轮另开新分支探索替代方案，原会话丝毫不动。
- **自由挑选轮次分叉**：打开「挑选轮次分叉」，按「一问一答」逐轮勾选要保留的上下文，一键剔除跑偏或试错轮次（支持 `第 N 轮 → 往后 / 往前 / 剔除 / 仅选` 快捷批量操作），带着干净上下文继续聊。
- **跨引擎无缝交接**：不仅能在同引擎内原生分叉，还能直接把选定轮次或整段记录分叉到 **Pi / Codex / DeepSeek / Opencode / Claude Code** —— 跨引擎时自动拼接一次性交接上下文，换脑子不用重头复述。

### ⑤ 无限画布：12 种视图，把复杂方案画成可交互的图

![右侧无限画布：将订单导出与财务对账链路拆成 8 个带类型节点（资料、决策、任务、风险、里程碑）与依赖连线，支持已完成 / 正在做 / 待办实时状态、12 种视图切换与缩放平移。](docs/screenshots/18-canvas.png)

- **12 种视图自由切换**：你说一件要多步完成的事（或开「先画方案」模式），agent 直接在右侧无限画布画出**节点 + 依赖边**；工具栏一键切换 **流程图 / 卡片 / 架构图 / 放射图 / 思维导图 / 泳道 / 甘特图 / 时间轴 / 看板 / 矩阵 / 分组 / 清单**。
- **节点分类型、进度直接画在图上**：区分任务 / 里程碑 / 风险 / 决策 / 资料，并实时标注「待办 / 正在做 / 已完成」，哪一步容易翻车、哪一步要拍板一眼看穿。
- **支持子计划钻取与交互编辑**：一步里还有细节就下钻到子计划；支持平移缩放、框选拖拽、一键整理排版和 50 步 `⌘Z` 撤回，整张画布按会话落盘保存。

### ⑥ 远程访问：内置免费公网中继，出门用手机直接连

![远程面板：公网中继（网页访问）已在线连接免费官方中继 relay.xs25.cn，展示自动选路地区 / 机房 / 延迟胶囊、可直接打开的公网 HTTPS 网址、已登录远程浏览器单端踢下线、手机 App 扫码配对与登录保护。](docs/screenshots/21-remote.png)

- **免费公网中继开箱即用**：在「远程」面板一键开启**公网中继**，立刻拿到专属 HTTPS 公网访问网址（`https://agent.xs25.cn/h/<hostId>/`）—— **无需公网 IP、不用配路由器端口映射、不用折腾内网穿透和域名**；自动就近接入边缘机房并实时显示延迟，也支持随时切到自建中继地址。
- **本地设密 + 多重防护**：访问密码**必须在本机设置**（远程不许设），可选绑定 **6 位动态验证码（TOTP 身份验证器）**；所有已登录浏览器和配对的手机 App 均支持随时单端「踢下线」，叠加落盘式防爆破锁定（默认连错 3 次暂停 30 分钟，重启不解锁）。
- **手机上是真手机布局**：侧栏变抽屉、顶栏只留图标、输入框 18px 防 iOS 自动放大、右栏变整屏第二页。

![手机上的同一套界面：单栏、顶栏只留图标、输入框 18px 所以 iOS 不会自动放大，项目侧栏收成抽屉。说明的是「出门在外也能接着看同一场会话」。](docs/screenshots/16-mobile.png)

### ⑦ 分享会话：公网短链、内网只读链接、离线单文件 HTML

![分享会话弹窗：支持发布公网短链、生成同 Wi-Fi 内网只读链接或下载离线单文件 HTML，可勾选是否包含右侧画布 / 思考过程 / 工具调用详情、设置 1/3/7 天有效期并随时复制或撤销。](docs/screenshots/27-share-session.png)

- **三种方式一键分享（全引擎通用）**：可发布**公网短链**、零配置生成**同 Wi-Fi 内网只读链接**，或直接**下载自包含单文件 HTML**（发给同事离线打开，手机电脑都适配）。
- **画布也能一起分享，隐私按需开关**：每次分享可独立勾选是否包含**右侧无限画布**、**思考过程**和**工具调用详情**，支持覆盖更新旧短链，并可选 1 天 / 3 天 / 7 天自动过期。
- **只读隔离、随时撤销**：分享页是严格 CSP 隔离的静态快照，完全不触碰本机工作台接口；在弹窗或「分享」面板里可实时查看访问次数并一键撤销失效。

### ⑧ 实时语音：说一句，它边听边写；答完自己念出来

![语音面板：四类事件提示音与本地 TTS 设置](docs/screenshots/10-voice.png)

- **说话代替打字**：输入框那颗话筒，点一下开始听，**文字边说边进输入框**，不是说完才一次性出现。轻按 = 一直听着（再按停），长按 = 按住说话、松手就发。
- **它答完会念出来**：TTS 播报最终回复，语速音色可调，能暂停 / 继续 / 停止；开始 / 结束 / 出错 / 等审批四类事件各有提示音，可试听、可调音量。
- **默认离线**：识别优先走 macOS 本地（`SFSpeechRecognizer`），朗读用系统语音 —— 不出机器、不联网、不花钱。想统一音色再切 `edge`（微软）或自建 `kokoro` / `qwen3`。

### ⑨ 定时任务：说一句，它每天早上自己跑

![定时任务面板：任务列表、cron 表达式与下一次触发](docs/screenshots/19-cron.png)

- **一个任务 = 提示词 + 五字段 cron + 时区**。`文本任务` 直连模型、不碰仓库；`Agent 任务` 在工作区真跑一个回合（能读文件、跑命令、改代码）。
- **对话里也能建**：你说「每天早上 9 点看一下这个仓库的改动」，agent 自己把名字、工作区、时区补齐并建好。
- **无人值守就按无人值守算**：凌晨三点的审批框没人点，所以默认**拒绝写操作**，除非在任务上显式勾「允许改动文件」；超过看门狗上限会 `interrupt` 并记成失败，绝不把半截输出当成功。

### ⑩ 电脑控制：让 agent 真的替你操作桌面

![电脑控制面板：helper 状态与系统权限](docs/screenshots/20-computer.png)

- 不是截图猜坐标那套：读系统**辅助功能（AX / UIA）元素树**，按编号点击，所以点得准、看得懂。
- 能点击、输入 / 填值 / 粘贴（长文本走剪贴板，用完恢复原剪贴板）、发快捷键、滚动、分步拖拽、按菜单路径执行命令，每步之间等界面稳定。
- 密码框一律不替你填；系统认证与「系统设置」保护的 App 默认不许动。总开关就是那个技能，所以**任何有 bash 的引擎**都能用，不只 pi。

### ⑪ 手机推送：跑完了手机自己响

![推送面板：订阅状态与多设备管理](docs/screenshots/11-push.png)

- 回合结束推一条：标题是项目名、正文是会话名，失败加 ❌、中断加 ⏹。
- **Web Push（VAPID）**：不依赖任何第三方服务，密钥首次启动自己生成。多设备列表、测试推送、一键清空。
- **注册了不等于要被打扰**：设备清单里每台一个「默认推送」勾，只有勾选的才收回合结束这类自动通知；没勾的留在清单里，仍可「仅推它」。
- 在手机上加到主屏就是一个 App（PWA），点推送直接进这条会话。

---

## 多引擎：13 个原生 loop，一套工作台

引擎不是「同一个 prompt 换个皮」：PopAgent 原生接入 **13 个主流引擎**各自的官方循环，能力差异在界面上按矩阵隐藏按钮。

| 引擎 | 接入方式 | 说明 |
|---|---|---|
| **Pi**（默认） | 原生 SDK | 完整插件 / 技能生态、工具延迟加载、精细审批门禁、原生子代理、**原生插队**，总指挥模式下物理剥离直接读写/命令工具；工作台直管服务商与订阅 |
| **Codex** | app-server（JSON-RPC） | 独立 loop 与沙箱、原生多代理协作，会话与 Codex Desktop / CLI 共用；审批为命令 / 文件级 |
| **Claude Code** | ACP（`claude-code-acp`） | 模型可切、工具逐次确认，会话与 `claude` CLI 共用；该 ACP 面不暴露思考档 |
| **DeepSeek** | ACP（`dsh`） | DeepSeek Harness，模型与思考档可切，权限逐次确认 |
| **OpenCode** | ACP | 自带工具 / MCP / 插件生态，会话与 OpenCode CLI / TUI 共用；审批遵循 OpenCode 自己的 `permission` 配置 |
| **Antigravity** | ACP（`agy`） | Google 官方代理，长上下文、多模型思考档、桌面端会话互通，支持**原生子代理实时追踪与历史还原** |
| **FreeHand** *(v0.5.0 新增)* | ACP | 微软研究院极简框架（约 200 词说明 + 单 bash 工具）；支持原生读写配置与 ChatGPT 订阅登录、**6 档 `reasoning_effort`** 与历史会话扫描 |
| **Qwen Code** | 通用 ACP | 阿里通义代码代理（`qwen --acp`），支持通义账号登录与 OpenAI 兼容模型 |
| **Kimi CLI** | 通用 ACP | 月之暗面长文本 CLI（`kimi-code` / `kimi acp`） |
| **GitHub Copilot CLI** | 通用 ACP | 直接复用 GitHub Copilot 订阅额度（`copilot --acp`） |
| **Grok Build** | 通用 ACP | xAI 代码代理（`grok agent stdio`，原 Cursor CLI） |
| **Goose** | 通用 ACP | Block 开源可扩展 MCP 代理（`goose acp`） |
| **Cline** | 通用 ACP | 开源 Plan/Act 自主规划代理（`cline --acp`） |

能力差异（`server/engine/registry.ts` 与 `server/providers/engine-providers/registry.ts`，界面据此隐藏按钮）：

| 能力 | Pi | Codex | Claude Code | DeepSeek | OpenCode | Antigravity | FreeHand | 其余 6 个 ACP |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| 审批 | ✅ | ✅ | ✅ | ✅ | 看配置 | ✅ | ✅ | ✅ |
| 模型 / 思考档 | ✅ | ✅ | 仅切模型 | ✅ | ✅ | ✅ | ✅（6 档） | ✅ |
| 恢复历史会话 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 插队 | ✅ 原生 | ✅ 打断续发 | ✅ 打断续发 | ✅ 打断续发 | ✅ 打断续发 | ✅ 打断续发 | ✅ 打断续发 | ✅ 打断续发 |
| 跨引擎小队与指挥室 | ✅ 原生 | ✅ 原生 | ✅ | ✅ | ✅ | ✅ 实时追踪与还原 | ✅ | ✅ |
| 纯原生模型 / 服务商配置 | ✅ 工作台直管 | ✅ 原生读写 | ✅ 原生读写 | ✅ 原生读写 | ✅ 原生读写 | 账号托管 | ✅ 原生读写 + 登录 | 4 原生 / 2 账号* |
| 临时会话（内存） | ✅ | — | — | — | — | — | — | — |

<sub>* 其余 6 个通用 ACP 引擎中，**Qwen Code / Kimi CLI / Goose / Cline** 支持直接读写各自原生配置文件；**GitHub Copilot CLI / Grok Build** 由各自官方账号 / 订阅托管。</sub>

- **纯原生多引擎模型与服务商配置**：模型 / 插件 / MCP 跟着当前引擎走 —— 直接读写各引擎自己的原生配置文件（不在 `~/.pop-agent` 留影子文件），支持**从 Pi 一键智能导入适配**，并原生支持 **`google-generative-ai` / `google-vertex`**。没接的面板会直说，不拿 Pi 的配置冒充。
- **可用引擎自由拖拽排序**：在 **「设置 → 引擎 → 可用引擎」** 可自由拖拽调整引擎顺序，顺序持久化并同步生效于 **Web 顶栏切换器、多引擎 PK、`@` 委派、角色表单与手机端**。每个会话各自记住自己的引擎、模型与思考档。

---

## 装起来

**macOS（Apple Silicon）** → [下载 `.dmg`](https://github.com/duzhenxun/pop-agent/releases/latest) 拖进「应用程序」。**不用装 Node、不用碰终端**，运行时已经打进 App 里。

**其它平台 / 想要命令行** → `npm -g install pop-agent`（要求 Node ≥ 22.19）。装出来的两个命令完全等价：**`pop-agent`**、`pop`（短别名）。Linux 上内嵌终端要就地编译 `node-pty`，需要 `make` / `g++` / `python3`。

**不想碰系统全局 npm**（装到 `~/.pop-agent`，不要 sudo）：

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.sh | sh

# Windows（PowerShell）
powershell -c "irm https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.ps1 | iex"
```

<details>
<summary>首次打开被 macOS 拦下怎么办</summary>

这套包只有打包时补的 ad-hoc 签名，没有 Apple 开发者签名，所以两种提示对应两种处理：

- **「无法验证开发者」** → `右键 → 打开` 一次即可；macOS 15 及以上也可以去「系统设置 → 隐私与安全性」点「仍要打开」。
- **「已损坏，无法打开。你应该将它移到废纸篓」** → **别扔**，这不是包坏了，是签名和资源对不上。跑这两条：

  ```bash
  codesign --force --deep --sign - /Applications/PopAgent.app
  xattr -dr com.apple.quarantine /Applications/PopAgent.app
  ```

</details>

### 命令

| 命令 | 作用 |
|---|---|
| `pop-agent` | **启动（默认）**：前台跑起来 + 打开浏览器，`Ctrl-C` 退出；默认工作区 = 当前目录 |
| `pop-agent start -d` | 后台运行（脱离终端，日志进 `daemon.log`） |
| `pop-agent status` | 看状态：pid / 端口 / 已运行多久 / 引擎 / 会话数 / 工作区 |
| `pop-agent restart` / `stop` | 先停再起（带 `-d` 则后台）/ 停掉正在跑的实例 |
| `pop-agent upgrade` | 升级到最新发行版 |

```bash
pop-agent                              # 前台起 + 打开页面（最常用）
pop-agent -d                           # 后台起，终端立刻还给你
pop-agent -p 9191                      # 换端口
pop-agent -H 127.0.0.1                   # 只给本机用（不开局域网）
pop-agent -H 0.0.0.0 -P 'my-pass'      # 局域网可连，直接带密码起
POP_AGENT_CWD=~/code/my-proj pop-agent # 指定默认工作区
```

> **想从手机 / 别的电脑访问**：密码**先在本机设好**（`设置 → 远程`，或打开 `/setup`，或启动时 `-P`）。之后不管用局域网 IP、外网 IP 还是域名访问，输密码就能进，不需要再配白名单。远程访问时若还没设密码，只会看到「请先在本机设置」—— 否则谁先扫到端口谁就接管了。

全部参数与环境变量、各引擎的逃生阀：见 [参考手册 · 参数](docs/reference.zh.md#参数)。

---

## 更多

README 到这里就够了，剩下的都在文档里：

| 想知道 | 去哪 |
|---|---|
| 安装细节、全部参数、面板说明、快捷键、架构、数据落盘、安全模型、开发与排错 | [参考手册](docs/reference.zh.md) |
| 官网（含界面巡览、每个能力的截图） | <https://pop.xs25.cn/zh> · [English](https://pop.xs25.cn/) |
| 界面截图（未压缩原图） | [`docs/screenshots/`](docs/screenshots) |
| 架构决定记录 | [`docs/adr/`](docs/adr) |
| 手机访问与安全模型 | [参考手册 · 安全模型](docs/reference.zh.md#安全模型) |

---

## 感谢

**相关项目** —— 这个工作台是站在这些 node 包上的：

- 引擎与协议：`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-mcp`
- 服务端：`express`、`ws`、`web-push`、`node-edge-tts`、`node-pty`（可选，内嵌终端用）
- 界面：`react` / `react-dom`、`react-markdown` / `remark-gfm` / `rehype-highlight`、`highlight.js`、`mermaid`、`@xterm/xterm` / `@xterm/addon-fit`
- 工具链：`vite`、`typescript`、`Tauri v2`、`playwright-core`、`oxlint`、`prettier`、`tsx`

**感谢我的同事们**：窦欣、李卉萌、宋鹤鹏、陈朝阳、吕琴艳、师超、张冰、覃兆银、王继超

MIT License
