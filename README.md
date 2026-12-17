# PopAgent

[![version](https://img.shields.io/github/v/release/duzhenxun/pop-agent?style=flat-square&color=4f7cff&label=version)](https://github.com/duzhenxun/pop-agent/releases)
[![npm downloads](https://img.shields.io/npm/dm/pop-agent?style=flat-square&label=downloads%2Fmonth&color=2f5fe0)](https://www.npmjs.com/package/pop-agent)
[![GitHub stars](https://img.shields.io/github/stars/duzhenxun/pop-agent?style=flat-square&color=f5c542&label=stars)](https://github.com/duzhenxun/pop-agent/stargazers)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-3c873a?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-2f5fe0?style=flat-square)](LICENSE)

**English** · [中文](README.zh.md) · [Website](https://pop.xs25.cn/) · [Gitee mirror](https://gitee.com/duzhenxun/pop-agent)

---

![PopAgent at 127.0.0.1:9090: the session list on the left, one real turn in the middle streaming its thinking blocks, finished commands and the files it read, and the same work laid out as a task canvas on the right where finished steps read "done". Same agent as before — the process just lives in a web page now.](docs/brand/hero-en.png)

**Download**: [the macOS app (.dmg)](https://github.com/duzhenxun/pop-agent/releases/latest) · **See the UI**: [the website](https://pop.xs25.cn/) · **Command line**:

```
npm -g install pop-agent
```

**What it is**: a front end that lays an agent's *process* open — thinking blocks, tool calls, changed files, tokens and cost all sit in the conversation, and you can cut in mid-turn. It natively wires **13 major engines**, adds **resident roles (Bots) with multi-bot group chat**, and introduces **Commander Mode with a holographic Command Room**. Above the composer sit templates, quick commands and Think, so *how you ask* is clickable too.

**What it isn't**: not another agent engine, and not a SaaS that moves your sessions to the cloud. It doesn't rewrite prompts or take over tool implementations — it gives the engines you already installed a readable UI, clickable buttons and a session list that stays on disk. Three hard rules:

| | Rule | Meaning |
|---|---|---|
| 01 | **No database** | Sessions are the engine's own JSONL / threads. The web UI reads them, renames them, deletes them when needed |
| 02 | **No faking** | Capabilities an engine lacks are hidden in the UI (capability matrix); a panel that can't get data says so instead of borrowing another engine's config |
| 03 | **No overreach** | Listens on `0.0.0.0` so your LAN can reach it, but **without a password remote clients only get "set it on the machine first"** — and remote clients cannot set one |

---

## The typing side: templates, quick commands, Think

The row above the composer makes “how do I even ask this” clickable (server-side, one copy for desktop and phone).

- **Templates**: 12 built-ins; click one into the composer (not sent). Not sure how to phrase it — “AI write it” finishes the prompt.
- **Quick commands**: click to send, Shift+click to only fill the box.
- **Think**: a hidden turn returns 1–5 “say this next” lines; click to send, never in history.

---

## Eleven things most agent front-ends never bother with

Resident Bots & group chat, Commander Mode & Command Room, cross-engine verification & delegation, selective forking, infinite canvas, free-relay remote access, session sharing, voice, scheduling, computer control and push all live in the same process — not bolted-on tools: they share the same sessions, the same workspace and the same approval rules.

### ① Resident roles (Bots) & multi-bot group chat: a persistent team that never gets mixed up

- **Dedicated left `Bots` zone**: lives independently from your project threads — switching the main engine never interrupts a running Bot, and every Bot keeps its own isolated sessions so contexts never bleed across projects.
- **Per-Bot cross-engine customization**: bind each Bot to its own engine, model, thinking level, default workspace and `SOUL.md` persona — or click **✨ AI Generate** to draft a complete role profile in one shot.
- **Multi-bot group chat with 4 dispatch modes & 5 guardrails**: mix Bots from different engines in one room with distinct avatar bubbles, choose between **`@mention / @all`, Smart Router, Sequential All, or Pipeline Relay**, and stay protected by **5 anti-loop guardrails** (hop cap, anti-self-mention, ping-pong circuit breaker, one-click stop-all, and instant user-interrupt takeover).
- **Main thread, sub-topics & centered welcome screen**: keep recurring chats tidy with a main conversation plus side sub-topics, backed by a clean centered welcome screen on fresh Bot views.

### ② Commander Mode & Holographic Command Room: dynamic squads on demand

- **One-click switch between Commander & Solo**: flip a session into **Commander Mode** to lead instead of grinding alone — by default it **assembles a squad purely on demand** for the current task (no hardcoded roles; optionally toggle **Allow reusing saved roles**). On the **Pi** engine, direct file/shell tools are physically stripped from the commander so it stays dedicated to planning, dispatch and review.
- **3D BotFace holographic Command Room**: the right pane renders a live star-ring topology with **7 geometric BotFace silhouettes** and real-time energy flows showing who is executing and reporting back.
- **Mid-flight steer, save as role & per-project toggle**: send a **Steer** correction to any running teammate mid-turn without halting the squad, click **Save as Role** to promote an ad-hoc specialist into a permanent Bot, and toggle Commander Mode on or off per project.

### ③ Multi-engine cross-verification, `@engine` delegation & PK: let Codex and Claude Code team up or audit each other

![Multi-engine cross-verification in chat: typing @codex @claude runs parallel read-only audits side by side, showing each engine's independent verdict card with model, tool count, tokens and cost, followed by a synthesized comparison table.](docs/screenshots/en/25-cross-verify.png)

- **General `@engine` parallel delegation & read-only audits**: type `@codex`, `@claude`, `@opencode`, `@dsh`, `@pi` (or any enabled engine) right in the composer — assign independent tasks to multiple engines in a single message (even in a brand-new empty session), or run parallel **read-only, ephemeral** audits against the previous answer without polluting their session lists or touching workspace files.
- **Side-by-side cards + synthesized verdict**: each engine reports live progress, model, tool calls, tokens and cost in its own expandable card, then the main session aggregates agreements, disagreements and edge cases into one comparison table.
- **Multi-engine PK on new chats**: flip on **Multi-engine PK** in the new-chat bar to pick two or more engines, ask one question once, and compare independent answers head-to-head.

### ④ Flexible forking: branch from any turn, cherry-pick turns, or switch engines

![Select turns to fork dialog: pick any target engine (Pi, Codex, DeepSeek, Opencode, Claude Code), check or uncheck individual turns to drop dead-ends, use one-click range helpers (From / Up to / Drop / Only), and preview native fork vs. clean handoff.](docs/screenshots/en/26-selective-fork.png)

- **Fork from the middle of any conversation**: click **Fork** on any historical reply to explore a different path from that exact turn — the original thread stays untouched.
- **Cherry-pick the turns you want**: open **Select turns to fork** to check or uncheck individual Q&A turns, drop dead-ends and noisy detours in one click (`#N → From / Up to / Drop / Only`), and spin up a clean branch with live character/turn counts.
- **Fork across engines**: hand off the selected turns (or the whole thread) directly to **Pi, Codex, DeepSeek, Opencode or Claude Code** — same-engine branches keep native session history, while cross-engine forks attach a clean one-time handoff summary automatically.

### ⑤ Infinite canvas: 12 layouts that turn complex plans into interactive graphs

![Infinite canvas on the right pane: 8 typed nodes (doc, decision, task, risk, milestone) and dependency edges in Flowchart view with live Done / Doing / To do status badges, auto-layout switcher across 12 views, zoom and pan controls.](docs/screenshots/en/18-canvas.png)

- **12 switchable views**: describe a multi-step job (or toggle **Plan first**) and the agent lays out **nodes plus dependency edges** on an infinite zoom-and-pan canvas — switch freely between **Flowchart, Card, Architecture, Radial, Mindmap, Swimlane, Gantt, Timeline, Kanban, Matrix, Grouped and Checklist**.
- **Typed nodes with live status**: nodes carry kinds (`task` / `milestone` / `risk` / `decision` / `doc`) and live states (`To do` / `Doing` / `Done`), so blockers and decisions stand out immediately as work progresses.
- **Sub-plans & undoable edits**: drill into sub-plans to keep the main graph clean, drag nodes or redraw edges, marquee-select, tidy layout in one click, and `⌘Z` undo up to 50 steps — all saved per session on disk.

### ⑥ Remote access with free built-in relay: reach your machine from anywhere

![Remote panel: Public Relay (Web Access) online via the free official relay.xs25.cn with automatic geo-routing, edge colo and latency pill, instant public HTTPS web URL, signed-in browser sessions with one-click revoke, mobile app QR pairing and brute-force login protection.](docs/screenshots/en/21-remote.png)

- **Free public relay built in**: turn on **Public Relay** in `Remote` to get an instant HTTPS web URL (`https://agent.xs25.cn/h/<hostId>/`) — **no public IP, no port forwarding, no FRP, no domain setup**. Automatically routes to the nearest edge POP with live latency readout, or point it at your own self-hosted relay URL anytime.
- **Zero-trust local-first security**: passwords must be **set on the machine itself** (never remotely), optionally paired with a **6-digit TOTP authenticator**. Every signed-in browser and paired mobile app device is listed with one-click **Revoke**, backed by persisted brute-force lockout (default: 3 wrong tries → 30 min pause).
- **True mobile layout**: on a phone the sidebar becomes a drawer, the top bar keeps icons only, the composer uses 18px text so iOS never zooms, and the right pane becomes a full-screen second page.

![The same workbench on a phone: single column, icon-only top bar, 18px composer so iOS doesn't zoom, project sidebar collapsed into a drawer. The point: the same session, away from the desk.](docs/screenshots/en/16-mobile.png)

### ⑦ Session sharing: cloud short links, LAN links, and offline HTML

![Share session dialog: publish a public short link or zero-config LAN read-only link, choose 1/3/7-day expiry, toggle canvas, thinking blocks and tool calls, download a self-contained offline HTML file, or copy and revoke active links.](docs/screenshots/en/27-share-session.png)

- **Three ways to share any engine's session**: publish a **public short link**, generate a zero-config **LAN read-only link** (open directly on the same Wi-Fi), or **download a self-contained single-file HTML** that works offline on desktop and mobile.
- **Share the canvas too — control what stays private**: choose per share whether to include the **infinite canvas**, **thinking blocks**, and **tool call details**, update an existing link in place, or set an automatic expiry (1 / 3 / 7 days).
- **Read-only, CSP-hardened, revocable**: shared pages are strictly static snapshots isolated from your workbench APIs; check view counts and **revoke** any link immediately from the share dialog or the **Shares** panel.

### ⑧ Live voice: speak and it types along; it reads its answer back

![Voice panel: four event cues and local TTS settings](docs/screenshots/en/10-voice.png)

- **Talk instead of typing**: the mic in the composer starts listening on the first tap and **text lands in the box word by word** — not one blob at the end. Tap = keep listening (tap again to stop); hold = push-to-talk, release to send.
- **It reads the answer back**: TTS plays the final reply with adjustable speed and voice, plus pause / resume / stop; start / end / error / waiting-for-approval each have their own cue, previewable, with their own volume.
- **Offline by default**: recognition prefers macOS local (`SFSpeechRecognizer`) and speech uses the system voice — nothing leaves the machine, no network, no cost. Want one consistent voice? Switch to `edge` (Microsoft) or your own `kokoro` / `qwen3`.

### ⑨ Scheduled tasks: say it once, it runs every morning

![Scheduled tasks panel: task list, cron expression and next run](docs/screenshots/en/19-cron.png)

- **A task = a prompt + a five-field cron expression + a timezone.** A `text task` goes straight to the model and never touches the repo; an `agent task` runs a real turn in the workspace (reads files, runs commands, edits code).
- **You can create one in chat**: say "check this repo every morning at 9" and the agent fills in the name, workspace and timezone itself.
- **Unattended means unattended**: nobody is there to click an approval box at 3am, so **writes are denied by default** unless you tick "allow file changes" on the task; past the watchdog limit the turn is interrupted and recorded as failed — a half answer is never reported as success.

### ⑩ Computer control: the agent actually drives your desktop

![Computer control panel: helper status and system permissions](docs/screenshots/en/20-computer.png)

- Not screenshot-and-guess: it reads the OS **accessibility element tree** and clicks by element id, so clicks land and the meaning is known.
- Click, type / set values / paste (long text goes through the clipboard and your previous clipboard is restored), send shortcuts, scroll, drag in steps, run menu paths — waiting for the UI to settle between steps.
- Password fields are never filled in for you; system authentication and apps protected by System Settings stay off-limits. The master switch is the skill itself, so **any engine with bash** can drive the desktop, not just pi.

### ⑪ Push to your phone: it buzzes when a turn ends

![Push panel: subscription state and multiple devices](docs/screenshots/en/11-push.png)

- One push per finished turn: the title is the project, the body is the session, failures get ❌ and interruptions ⏹.
- **Web Push (VAPID)** with no third-party service; keys are generated on first start. Multiple devices, test push, clear all.
- **Registered does not mean notified**: each device has a “Default push” checkbox — only checked devices receive automatic notifications such as finished turns; unchecked ones stay listed and still work with “Push to this one”.
- Add it to your phone's home screen and it behaves like an app (PWA); tapping the notification opens that session.

---

## Multiple engines: 13 native loops, one workbench

An engine is not "the same prompt in a different skin": PopAgent natively wires **13 major engines** to their own official loops, and capability differences hide unsupported buttons in the UI.

| Engine | How it's wired | Notes |
|---|---|---|
| **Pi** (default) | native SDK | full plugin / skill ecosystem, lazy tool loading, fine-grained approvals, native subagents, **native steering**, tool stripping in Commander Mode; workbench-managed providers & subscriptions |
| **Codex** | app-server (JSON-RPC) | OpenAI's loop and sandbox, native multi-agent support, sessions shared with Codex Desktop / CLI; command- and file-level approvals |
| **Claude Code** | ACP (`claude-code-acp`) | switchable models, per-call tool confirmation, sessions shared with the `claude` CLI; this ACP surface does not expose reasoning levels |
| **DeepSeek** | ACP (`dsh`) | DeepSeek Harness with switchable models and reasoning levels, per-call permission confirmation |
| **OpenCode** | ACP | brings its own tools / MCP / plugins, sessions shared with OpenCode CLI / TUI; approvals follow OpenCode's own `permission` config |
| **Antigravity** | ACP (`agy`) | Google's agent with long context, multi-model reasoning levels, desktop session sync, and **native subagent live tracking & history replay** |
| **FreeHand** *(v0.5.0)* | ACP | Microsoft Research's minimalist harness (~200-word prompt + single bash tool); native config read/write, ChatGPT subscription login, **6 `reasoning_effort` levels**, and session history scanning |
| **Qwen Code** | generic ACP | Alibaba Qwen Code (`qwen --acp`), Qwen OAuth or OpenAI-compatible APIs |
| **Kimi CLI** | generic ACP | Moonshot long-context CLI (`kimi-code` / `kimi acp`) |
| **GitHub Copilot CLI** | generic ACP | reuses your GitHub Copilot subscription (`copilot --acp`) |
| **Grok Build** | generic ACP | xAI's coding agent (`grok agent stdio`, formerly Cursor CLI) |
| **Goose** | generic ACP | Block's open-source MCP-first agent (`goose acp`) |
| **Cline** | generic ACP | open-source Plan/Act autonomous agent (`cline --acp`) |

Capability differences (`server/engine/registry.ts` & `server/providers/engine-providers/registry.ts`; the UI hides buttons accordingly):

| Capability | Pi | Codex | Claude Code | DeepSeek | OpenCode | Antigravity | FreeHand | Other ACP (6) |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Approvals | ✅ | ✅ | ✅ | ✅ | per config | ✅ | ✅ | ✅ |
| Model / reasoning level | ✅ | ✅ | model only | ✅ | ✅ | ✅ | ✅ (6 levels) | ✅ |
| Resume past sessions | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Steering | ✅ native | ✅ stop-and-resend | ✅ stop-and-resend | ✅ stop-and-resend | ✅ stop-and-resend | ✅ stop-and-resend | ✅ stop-and-resend | ✅ stop-and-resend |
| Cross-engine squads & Command Room | ✅ native | ✅ native | ✅ | ✅ | ✅ | ✅ live trace & replay | ✅ | ✅ |
| Native provider / model config | ✅ workbench | ✅ native | ✅ native | ✅ native | ✅ native | account | ✅ native + login | 4 native / 2 account* |
| Side chat (in memory) | ✅ | — | — | — | — | — | — | — |

<sub>* Among the 6 other generic ACP engines, **Qwen Code, Kimi CLI, Goose and Cline** support direct native config read/write; **GitHub Copilot CLI and Grok Build** are managed via their official account / subscription logins.</sub>

- **Pure-native multi-engine model & provider config**: models, plugins and MCP follow the current engine — providers are edited directly in each engine's own native config files (zero shadow files in `~/.pop-agent`), with **one-click smart import & adaptation from Pi** plus native **`google-generative-ai` / `google-vertex`** support. A panel that isn't wired says so instead of borrowing Pi's config.
- **Drag-and-drop engine ordering**: freely reorder engines under **`Settings → Engines → Available Engines`** — the order persists and syncs across the **Web top-bar switcher, Multi-engine PK, `@` delegation, Bot role forms, and mobile**. Each session remembers its own engine, model and thinking level.

---

## Install

**macOS (Apple Silicon)** → [download the `.dmg`](https://github.com/duzhenxun/pop-agent/releases/latest) and drag it into Applications. **No Node, no terminal**: the runtime ships inside the app.

**Other platforms / prefer a CLI** → `npm -g install pop-agent` (needs Node ≥ 22.19). It exposes two equivalent commands: **`pop-agent`** and **`pop`**. On Linux the embedded terminal compiles `node-pty` in place, which needs `make` / `g++` / `python3`.

**Rather not touch the global npm** (installs into `~/.pop-agent`, no sudo):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.sh | sh

# Windows (PowerShell)
powershell -c "irm https://raw.githubusercontent.com/duzhenxun/pop-agent/main/scripts/install.ps1 | iex"
```

<details>
<summary>First launch blocked by macOS?</summary>

The packages only carry an ad-hoc signature added at build time, not an Apple Developer signature, so the two prompts map to two fixes:

- **"Cannot be opened because the developer cannot be verified"** → `Right-click → Open` once; on macOS 15 and later you can also allow it under System Settings → Privacy & Security → "Open Anyway".
- **"is damaged and can't be opened. You should move it to the Trash"** → **don't trash it**, it isn't broken — the signature and the resources disagree. Run these two:

  ```bash
  codesign --force --deep --sign - /Applications/PopAgent.app
  xattr -dr com.apple.quarantine /Applications/PopAgent.app
  ```

</details>

### Commands

| Command | What it does |
|---|---|
| `pop-agent` | **Start (default)**: runs in the foreground, opens the browser, `Ctrl-C` to quit; the default workspace is the current directory |
| `pop-agent start -d` | Run detached (logs go to `daemon.log`) |
| `pop-agent status` | pid / port / uptime / engine / session count / workspace |
| `pop-agent restart` / `stop` | Stop then start (`-d` to detach) / stop the running instance |
| `pop-agent upgrade` | Upgrade to the latest release |

```bash
pop-agent                              # foreground + open the page (the usual case)
pop-agent -d                           # detached, terminal comes right back
pop-agent -p 9191                      # different port
pop-agent -H 127.0.0.1                   # loopback only (just this machine)
pop-agent -H 0.0.0.0 -P 'my-pass'      # LAN-reachable, with the password included
POP_AGENT_CWD=~/code/my-proj pop-agent # pick the default workspace
```

> **Reaching it from a phone or another computer**: set the password **on that machine first** (`Settings → Remote`, or open `/setup`, or `-P` at startup). After that, LAN IP, public IP and domain all work with the password — no allow-list needed. If no password is set, remote clients only see "set it on the machine first", because otherwise whoever scans the port first takes over.

Every flag and environment variable, plus each engine's escape hatches: see [the reference · Flags](docs/reference.md#flags).

---

## More

The README stops here on purpose; everything else lives in the docs:

| Want to know | Where |
|---|---|
| Install details, every flag, every panel, shortcuts, architecture, where data lives, the security model, development and troubleshooting | [Reference](docs/reference.md) |
| The website (UI tour, a screenshot per capability) | <https://pop.xs25.cn/> · [中文](https://pop.xs25.cn/zh) |
| Screenshots (uncompressed originals) | [`docs/screenshots/`](docs/screenshots) |
| Architecture decision records | [`docs/adr/`](docs/adr) |
| Remote access and the security model | [Reference · Security model](docs/reference.md#security-model) |

---

## Thanks

**Upstream projects** — this workbench stands on these node packages:

- engine & protocol: `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-mcp`
- server: `express`, `ws`, `web-push`, `node-edge-tts`, `node-pty` (optional, for the embedded terminal)
- UI: `react` / `react-dom`, `react-markdown` / `remark-gfm` / `rehype-highlight`, `highlight.js`, `mermaid`, `@xterm/xterm` / `@xterm/addon-fit`
- tooling: `vite`, `typescript`, `Tauri v2`, `playwright-core`, `oxlint`, `prettier`, `tsx`

**Thanks to my colleagues**: Dou Xin, Li Huimeng, Song Hepeng, Chen Zhaoyang, Lü Qinyan, Shi Chao, Zhang Bing, Qin Zhaoyin, Wang Jichao

MIT License
