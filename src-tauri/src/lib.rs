mod updater;

use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::tray::TrayIconBuilder;
use tauri::window::Color;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const BRAND_NAME: &str = "PopAgent";
const DEFAULT_DATA_DIR_NAME: &str = ".pop-agent";
const READY_MARKER: &str = "__POP_AGENT_READY__";
const READY_TIMEOUT_SECS: u64 = 60;
const REPO_URL: &str = "https://github.com/duzhenxun/pop-agent";
const RELEASES_URL: &str = "https://github.com/duzhenxun/pop-agent/releases";
const ZOOM_LEVELS: &[f64] = &[0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.33, 1.5, 1.75, 2.0];
const ZOOM_MIN: f64 = 0.5;
const ZOOM_MAX: f64 = 2.0;

/// Probe script matching electron/main.ts: verify Node >= 22.19, zstd support, and node-pty.
const PROBE_SCRIPT: &str = r#"
const out = { node: process.versions.node, zstd: false, pty: false, ptyError: null };
try { out.zstd = typeof require("node:zlib").zstdDecompressSync === "function"; } catch {}
try { require("node-pty"); out.pty = true; } catch (error) { out.ptyError = String(error && error.message); }
process.stdout.write(JSON.stringify(out));
"#;

/// Disable native WebView context menu (Back / Reload / Inspect) inside the desktop app.
/// Bubble-phase listener lets app-owned custom context menus (sidebar, canvas, file tree, etc.)
/// handle the event first and only suppresses the OS/WebView fallback menu.
const NO_NATIVE_CONTEXT_MENU_SCRIPT: &str = r#"
(() => {
  if (window.__popAgentNoNativeContextMenu) return;
  window.__popAgentNoNativeContextMenu = true;
  window.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
  });
})();
"#;

/// macOS overlay titlebar drag helper (WKWebView does not support `-webkit-app-region: drag`).
#[cfg(target_os = "macos")]
const DRAG_INIT_SCRIPT: &str = r#"
(() => {
  if (window.__popAgentTauriDragInit) return;
  window.__popAgentTauriDragInit = true;
  const DRAG_SELECTOR = ".appbar, .appbar-main, .appbar-side, .appbar-drag, .sidebar-drag, .sidebar-brand, .big-modal-topbar";
  const NO_DRAG_SELECTOR = [
    "button", "a", "input", "textarea", "select", "option", "label",
    "[role='button']", "[contenteditable]", ".no-drag",
    ".newchat-pill-icon", ".newchat-pill-label",
    ".big-page-aside-back", ".big-modal-head", ".big-modal-topbar-close",
    ".modal", ".modal-backdrop", ".proj-menu", ".pi-menu",
    ".toast", ".image-viewer-backdrop", ".preview-panel", ".preview-rail"
  ].join(",");

  const isDragTarget = (target) => {
    if (!(target instanceof Element)) return false;
    if (target.closest(NO_DRAG_SELECTOR)) return false;
    const region = target.closest(DRAG_SELECTOR);
    if (!region) return false;
    // Match app-bar.css rule: flipped split main bar is non-draggable
    if (region.classList.contains("appbar-main") && target.closest(".app-split.app-flip")) return false;
    return true;
  };

  window.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (!isDragTarget(e.target)) return;
    const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    if (typeof invoke !== "function") return;
    if (e.detail === 2) {
      invoke("plugin:window|toggle_maximize").catch(() => {});
    } else {
      invoke("plugin:window|start_dragging").catch(() => {});
    }
  });
})();
"#;

#[derive(Debug, Clone, Deserialize)]
struct ReadyInfo {
    #[allow(dead_code)]
    port: u16,
    #[allow(dead_code)]
    pid: u32,
    url: String,
    reused: bool,
}

#[derive(Debug, Deserialize)]
struct LockFileInfo {
    pid: u32,
    port: u16,
}

#[derive(Debug, Deserialize)]
struct ProbeInfo {
    node: String,
    zstd: bool,
    pty: bool,
    #[serde(rename = "ptyError")]
    pty_error: Option<String>,
}

struct NodeCandidate {
    label: String,
    file: PathBuf,
}

struct MenuShortcutEntry {
    base_label: String,
    item: MenuItem<tauri::Wry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MenuShortcutBinding {
    accelerator: Option<String>,
    label_suffix: Option<String>,
}

struct DesktopState {
    server_child: Mutex<Option<Child>>,
    server_url: Mutex<Option<String>>,
    last_window: Mutex<Option<String>>,
    zoom_level: Mutex<f64>,
    menu_shortcut_items: Mutex<HashMap<String, MenuShortcutEntry>>,
    quitting: AtomicBool,
    next_win_id: AtomicU64,
}

impl DesktopState {
    fn new() -> Self {
        Self {
            server_child: Mutex::new(None),
            server_url: Mutex::new(None),
            last_window: Mutex::new(None),
            zoom_level: Mutex::new(load_saved_zoom()),
            menu_shortcut_items: Mutex::new(HashMap::new()),
            quitting: AtomicBool::new(false),
            next_win_id: AtomicU64::new(1),
        }
    }
}

fn zoom_file_path() -> PathBuf {
    data_dir().join("desktop-zoom.txt")
}

fn load_saved_zoom() -> f64 {
    fs::read_to_string(zoom_file_path())
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= ZOOM_MIN && *v <= ZOOM_MAX)
        .unwrap_or(1.0)
}

fn save_zoom(level: f64) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(zoom_file_path(), format!("{level:.2}"));
}

fn next_zoom_level(current: f64, action: &str) -> Result<f64, String> {
    match action {
        "in" => Ok(ZOOM_LEVELS
            .iter()
            .copied()
            .find(|&lvl| lvl > current + 0.005)
            .unwrap_or(ZOOM_MAX)),
        "out" => Ok(ZOOM_LEVELS
            .iter()
            .rev()
            .copied()
            .find(|&lvl| lvl < current - 0.005)
            .unwrap_or(ZOOM_MIN)),
        "reset" => Ok(1.0),
        "get" => Ok(current),
        other => Err(format!("unknown zoom action: {other}")),
    }
}

fn apply_zoom(app: &AppHandle, action: &str, notify_frontend: bool) -> Result<f64, String> {
    let state = app.state::<DesktopState>();
    let next = {
        let mut guard = state.zoom_level.lock().unwrap();
        let updated = next_zoom_level(*guard, action)?;
        *guard = updated;
        updated
    };
    if action != "get" {
        save_zoom(next);
        for win in app.webview_windows().values() {
            let _ = win.set_zoom(next);
        }
        if notify_frontend {
            let label = state
                .last_window
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| "main".to_string());
            if let Some(win) = app.get_webview_window(&label) {
                let js = format!(
                    "window.dispatchEvent(new CustomEvent('popagent:desktop-zoom', {{ detail: {{ scale: {next:.4} }} }}));"
                );
                let _ = win.eval(&js);
            }
        }
    }
    Ok(next)
}

#[tauri::command]
fn desktop_zoom(app: AppHandle, action: String) -> Result<f64, String> {
    apply_zoom(&app, &action, false)
}

#[tauri::command]
fn desktop_open_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|e| format!("invalid url: {e}"))?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => app
            .opener()
            .open_url(parsed.as_str(), None::<&str>)
            .map_err(|e| e.to_string()),
        scheme => Err(format!("unsupported url scheme: {scheme}")),
    }
}

#[tauri::command]
fn desktop_show_upgrade_dialog(app: AppHandle) {
    show_upgrade_dialog(&app);
}

#[tauri::command]
fn desktop_sync_menu_shortcuts(
    app: AppHandle,
    bindings: HashMap<String, MenuShortcutBinding>,
) {
    let state = app.state::<DesktopState>();
    let items = state.menu_shortcut_items.lock().unwrap();
    for (shortcut_id, entry) in items.iter() {
        let Some(binding) = bindings.get(shortcut_id) else {
            continue;
        };
        let next_text = match binding.label_suffix.as_deref() {
            Some(suffix) if !suffix.trim().is_empty() => {
                format!("{}（{}）", entry.base_label, suffix.trim())
            }
            _ => entry.base_label.clone(),
        };
        let _ = entry.item.set_text(next_text);
        let accel = binding
            .accelerator
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Err(err) = entry.item.set_accelerator(accel) {
            eprintln!(
                "[desktop-menu] 忽略无效快捷键 {shortcut_id}={accel:?}: {err}"
            );
            let _ = entry.item.set_accelerator(None::<&str>);
        }
    }
}

#[tauri::command]
fn desktop_set_window_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    let trimmed = title.trim();
    let next = if trimmed.is_empty() {
        BRAND_NAME
    } else {
        trimmed
    };
    window.set_title(next).map_err(|e| e.to_string())
}

/// Strip Windows UNC prefix `\\?\` so Node.js & child tools never choke on it.
fn clean_path(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

fn home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile);
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    PathBuf::from(".")
}

fn data_dir() -> PathBuf {
    if let Ok(from_env) = std::env::var("POP_AGENT_DATA_DIR") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir().join(DEFAULT_DATA_DIR_NAME)
}

fn desktop_log_path() -> PathBuf {
    data_dir().join("logs").join("desktop.log")
}

fn server_log_path() -> PathBuf {
    data_dir().join("logs").join("pop-agent.log")
}

/// 桌面壳启动/运行期持久化日志（`~/.pop-agent/logs/desktop.log`，单文件超过 2MB 自动轮转一次）。
/// 任何错误静默忽略，绝不阻塞主流程。
fn boot_log(level: &str, message: &str) {
    let path = desktop_log_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > 2 * 1024 * 1024 {
            let backup = path.with_file_name("desktop.log.1");
            let _ = fs::rename(&path, &backup);
        }
    }
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    let sanitized = message.replace('\r', "\\r").replace('\n', "\\n");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{ts_ms} pid={pid}] [{level}] {sanitized}");
    }
}

fn current_password() -> Option<String> {
    let text = fs::read_to_string(data_dir().join("password")).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Resolve resources root:
/// - Dev mode: check `POP_AGENT_DEV_ROOT`, cwd, or parents of cwd/exe for `dist/server/cli.js`
/// - Bundled mode: `app.path().resource_dir()`
fn resolve_resources_root(app: &AppHandle) -> PathBuf {
    if let Ok(explicit) = std::env::var("POP_AGENT_DEV_ROOT") {
        let p = PathBuf::from(explicit);
        if p.join("dist").join("server").join("cli.js").exists() {
            return clean_path(&p);
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        let cleaned = clean_path(&res_dir);
        if cleaned.join("dist").join("server").join("cli.js").exists() {
            return cleaned;
        }
    }

    // Fallback for `tauri dev` / `cargo run`: search upward from cwd and executable dir.
    let mut seeds = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        seeds.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            seeds.push(parent.to_path_buf());
        }
    }
    for seed in seeds {
        let mut cur: Option<&Path> = Some(seed.as_path());
        for _ in 0..6 {
            if let Some(dir) = cur {
                if dir.join("dist").join("server").join("cli.js").exists() {
                    return clean_path(dir);
                }
                cur = dir.parent();
            }
        }
    }

    app.path()
        .resource_dir()
        .map(|p| clean_path(&p))
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn runtime_dir_node(dir: &Path) -> Option<NodeCandidate> {
    let candidates = [
        dir.join("bin").join("node"),
        dir.join("node"),
        dir.join("node.exe"),
        dir.join("bin").join("node.exe"),
    ];
    for file in candidates {
        if file.exists() {
            return Some(NodeCandidate {
                label: format!("内置运行时（{}）", dir.display()),
                file,
            });
        }
    }
    None
}

fn node_candidates(resources_root: &Path) -> Vec<NodeCandidate> {
    let mut list = Vec::new();

    if let Ok(explicit) = std::env::var("POP_AGENT_NODE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            list.push(NodeCandidate {
                label: "POP_AGENT_NODE_BIN".to_string(),
                file: PathBuf::from(trimmed),
            });
        }
    }

    if let Some(bundled) = runtime_dir_node(&resources_root.join("node-runtime")) {
        list.push(bundled);
    }

    if let Some(installed) = runtime_dir_node(&data_dir().join("node")) {
        list.push(installed);
    }

    let path_bin = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };
    list.push(NodeCandidate {
        label: "PATH 里的 node".to_string(),
        file: PathBuf::from(path_bin),
    });

    // macOS GUI apps launched from Finder have a minimal PATH; probe common install paths as fallback.
    #[cfg(target_os = "macos")]
    {
        for extra in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
            let p = PathBuf::from(extra);
            if p.exists() {
                list.push(NodeCandidate {
                    label: format!("系统路径（{}）", extra),
                    file: p,
                });
            }
        }
    }

    list
}

fn new_hidden_command(program: &Path) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn probe_node(candidate: &NodeCandidate, resources_root: &Path) -> Result<String, String> {
    let mut cmd = new_hidden_command(&candidate.file);
    cmd.args(["-e", PROBE_SCRIPT])
        .current_dir(resources_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = cmd.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .trim()
            .to_string();
        return Err(if last.is_empty() {
            format!("退出码 {:?}", output.status.code())
        } else {
            last
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let info: ProbeInfo = serde_json::from_str(&stdout)
        .map_err(|_| format!("自检输出看不懂：{}", &stdout.chars().take(120).collect::<String>()))?;

    let mut parts = info.node.split('.');
    let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    if major < 22 || (major == 22 && minor < 19) {
        return Err(format!("node {} 太旧（要 ≥ 22.19）", info.node));
    }
    if !info.zstd {
        return Err(format!("node {} 没有 zlib.zstdDecompressSync", info.node));
    }
    if !info.pty {
        // Only require node-pty if it is installed in resources_root/node_modules
        let pty_dir = resources_root.join("node_modules").join("node-pty");
        if pty_dir.exists() {
            return Err(format!(
                "node {} 加载不了 node-pty：{}",
                info.node,
                info.pty_error.unwrap_or_default()
            ));
        }
    }

    Ok(format!("node {}", info.node))
}

fn select_node(resources_root: &Path) -> Result<PathBuf, String> {
    let started = Instant::now();
    let mut rejected = Vec::new();
    for candidate in node_candidates(resources_root) {
        match probe_node(&candidate, resources_root) {
            Ok(version) => {
                boot_log(
                    "INFO",
                    &format!(
                        "select_node ok: {} ({}, {}) in {}ms",
                        candidate.label,
                        candidate.file.display(),
                        version,
                        started.elapsed().as_millis()
                    ),
                );
                return Ok(candidate.file);
            }
            Err(reason) => {
                boot_log(
                    "WARN",
                    &format!("select_node rejected {}: {}", candidate.label, reason),
                );
                rejected.push(format!("{} → {}", candidate.label, reason));
            }
        }
    }
    Err(format!(
        "找不到能用的 Node（工作台要 ≥ 22.19，且要能加载 node-pty）。试过：\n  {}\n\n请安装 Node 22+ 或使用内置运行时的完整安装包。",
        rejected.join("\n  ")
    ))
}

fn parse_ready_line(line: &str) -> Option<ReadyInfo> {
    let text = line.trim();
    let rest = text.strip_prefix(READY_MARKER)?.trim();
    serde_json::from_str::<ReadyInfo>(rest).ok()
}

/// Fast-path before spawning any Node process:
/// Read `~/.pop-agent/server.lock` and probe `127.0.0.1:<port>/api/health` over a short-timeout local TCP socket.
/// When an existing PopAgent server is already healthy, we can open the workbench directly in < 5ms.
fn try_reuse_running_server() -> Option<ReadyInfo> {
    let started = Instant::now();
    let lock_path = data_dir().join("server.lock");
    let raw = match fs::read_to_string(&lock_path) {
        Ok(text) => text,
        Err(_) => {
            boot_log("INFO", "try_reuse_running_server: no server.lock, cold start");
            return None;
        }
    };
    let lock: LockFileInfo = match serde_json::from_str(&raw) {
        Ok(info) => info,
        Err(e) => {
            boot_log(
                "WARN",
                &format!("try_reuse_running_server: invalid server.lock ({e})"),
            );
            return None;
        }
    };
    if lock.port == 0 {
        return None;
    }
    let addr = SocketAddr::from(([127, 0, 0, 1], lock.port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(180)) {
        Ok(s) => s,
        Err(e) => {
            boot_log(
                "INFO",
                &format!(
                    "try_reuse_running_server: lock pid={} port={} connect failed ({}) in {}ms",
                    lock.pid,
                    lock.port,
                    e,
                    started.elapsed().as_millis()
                ),
            );
            return None;
        }
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(180)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        lock.port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return None;
    }
    let mut resp = String::new();
    if stream.take(4096).read_to_string(&mut resp).is_err() {
        return None;
    }
    let status_ok = resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200");
    let body_ok = resp.contains("\"ok\":true") || resp.contains("\"ok\": true");
    if status_ok && body_ok {
        boot_log(
            "INFO",
            &format!(
                "try_reuse_running_server: reused pid={} port={} in {}ms",
                lock.pid,
                lock.port,
                started.elapsed().as_millis()
            ),
        );
        Some(ReadyInfo {
            port: lock.port,
            pid: lock.pid,
            url: format!("http://127.0.0.1:{}", lock.port),
            reused: true,
        })
    } else {
        boot_log(
            "WARN",
            &format!(
                "try_reuse_running_server: lock pid={} port={} unhealthy response in {}ms",
                lock.pid,
                lock.port,
                started.elapsed().as_millis()
            ),
        );
        None
    }
}

fn offline_page_data_url(reason: &str, target_url: &str) -> String {
    let version = env!("CARGO_PKG_VERSION");
    let safe_reason = reason
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let target_json = serde_json::to_string(target_url).unwrap_or_else(|_| "\"\"".to_string());
    let html = format!(
        r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{BRAND_NAME} v{version}</title>
<style>
  :root {{ color-scheme: light }}
  body {{ margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #ffffff; color: #1f2328; font: 14px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif }}
  .box {{ max-width: 560px; padding: 0 28px }}
  h1 {{ font-size: 17px; margin: 0 0 10px; font-weight: 600; color: #111827 }}
  .ver {{ display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 999px; background: #f3f4f6; color: #4b5563; font-size: 12px; font-weight: 500; vertical-align: 1px }}
  p {{ margin: 0 0 8px; color: #4b5563 }}
  code {{ background: #f3f4f6; padding: 1px 6px; border-radius: 5px; font-size: 12.5px; color: #111827 }}
  .reason {{ color: #dc2626; word-break: break-all }}
  .tip {{ margin-top: 14px; font-size: 13px; color: #6b7280 }}
  .dot {{ display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #2563eb;
         margin-right: 6px; animation: blink 1.2s ease-in-out infinite }}
  @keyframes blink {{ 50% {{ opacity: .2 }} }}
</style>
<div class="box">
  <h1>工作台没连上后端服务<span class="ver">v{version}</span></h1>
  <p class="reason">{safe_reason}</p>
  <p class="tip"><span class="dot"></span>正在自动重试，服务回来后会自动打开…</p>
  <p class="tip">常见原因：终端里跑着的 <code>pop</code> 被关掉了；或者服务启动失败（查看 <code>~/.pop-agent/logs/pop-agent.log</code>）。</p>
</div>
<script>
  const target = {target_json};
  if (target) {{
    setInterval(() => {{
      fetch(target, {{ method: "GET", mode: "no-cors" }})
        .then(() => {{ location.replace(target); }})
        .catch(() => {{}});
    }}, 1500);
  }}
</script></html>"#
    );
    // Minimal percent-encoding for data URL
    let mut encoded = String::with_capacity(html.len() * 2);
    for b in html.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(*b as char);
            }
            _ => encoded.push_str(&format!("%{:02X}", b)),
        }
    }
    format!("data:text/html;charset=utf-8,{encoded}")
}

fn start_server(app: &AppHandle) -> Result<ReadyInfo, String> {
    let boot_started = Instant::now();
    let resources_root = resolve_resources_root(app);
    let entry = resources_root.join("dist").join("server").join("cli.js");
    boot_log(
        "INFO",
        &format!(
            "start_server begin: resources_root={} entry={}",
            resources_root.display(),
            entry.display()
        ),
    );
    if !entry.exists() {
        return Err(format!(
            "没找到服务入口：{}\n请先运行 `npm run build`。",
            entry.display()
        ));
    }
    let web_dist = resources_root.join("web").join("dist");
    let runtime_dir = resources_root.join("node-runtime");
    let node_bin = select_node(&resources_root)?;

    let mut cmd = new_hidden_command(&node_bin);
    cmd.arg(&entry)
        .current_dir(&resources_root)
        .env("POP_AGENT_APP", "1")
        .env("POP_AGENT_VERSION", app.package_info().version.to_string())
        .env("POP_AGENT_WEB_DIST", &web_dist)
        .env("FORCE_COLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if runtime_dir.exists() {
        cmd.env("POP_AGENT_RUNTIME_DIR", &runtime_dir);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Node 服务失败（{}）：{}", node_bin.display(), e))?;
    boot_log(
        "INFO",
        &format!(
            "spawned node server pid={} in {}ms",
            child.id(),
            boot_started.elapsed().as_millis()
        ),
    );

    let stdout = child.stdout.take().ok_or("无法接管服务端 stdout")?;
    let stderr = child.stderr.take().ok_or("无法接管服务端 stderr")?;

    let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::with_capacity(48)));
    let (tx, rx) = mpsc::channel::<ReadyInfo>();

    {
        let tail = Arc::clone(&tail);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(ready) = parse_ready_line(&line) {
                    boot_log(
                        "INFO",
                        &format!(
                            "received READY_MARKER: url={} pid={} reused={}",
                            ready.url, ready.pid, ready.reused
                        ),
                    );
                    let _ = tx.send(ready);
                }
                let trimmed = line.trim_end();
                if !trimmed.is_empty() {
                    if let Ok(mut buf) = tail.lock() {
                        buf.push_back(trimmed.to_string());
                        while buf.len() > 40 {
                            buf.pop_front();
                        }
                    }
                }
            }
        });
    }

    {
        let tail = Arc::clone(&tail);
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            let mut logged_stderr = 0usize;
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim_end();
                if !trimmed.is_empty() {
                    if logged_stderr < 30 {
                        boot_log("WARN", &format!("server stderr: {trimmed}"));
                        logged_stderr += 1;
                    }
                    if let Ok(mut buf) = tail.lock() {
                        buf.push_back(trimmed.to_string());
                        while buf.len() > 40 {
                            buf.pop_front();
                        }
                    }
                }
            }
        });
    }

    let deadline = Instant::now() + Duration::from_secs(READY_TIMEOUT_SECS);
    loop {
        if let Ok(ready) = rx.recv_timeout(Duration::from_millis(120)) {
            boot_log(
                "INFO",
                &format!(
                    "start_server ready in {}ms (url={} pid={} reused={})",
                    boot_started.elapsed().as_millis(),
                    ready.url,
                    ready.pid,
                    ready.reused
                ),
            );
            let state = app.state::<DesktopState>();
            if ready.reused {
                // Reused an existing instance; the spawned launcher exits on its own.
                let _ = child.wait();
            } else {
                *state.server_child.lock().unwrap() = Some(child);
                spawn_exit_watcher(app.clone());
            }
            return Ok(ready);
        }

        if let Ok(Some(status)) = child.try_wait() {
            // Drain channel once more in case ready line arrived right before exit (reused case).
            if let Ok(ready) = rx.try_recv() {
                boot_log(
                    "INFO",
                    &format!(
                        "start_server ready (drained on exit) in {}ms (url={} pid={} reused={})",
                        boot_started.elapsed().as_millis(),
                        ready.url,
                        ready.pid,
                        ready.reused
                    ),
                );
                return Ok(ready);
            }
            let recent = tail
                .lock()
                .map(|b| b.iter().cloned().collect::<Vec<_>>().join("\n"))
                .unwrap_or_default();
            boot_log(
                "ERROR",
                &format!(
                    "server exited prematurely (code={:?}) after {}ms; tail={}",
                    status.code(),
                    boot_started.elapsed().as_millis(),
                    recent
                ),
            );
            return Err(format!(
                "服务进程退出了（code={:?}），没给出可用地址。最后的输出：\n{}",
                status.code(),
                recent
            ));
        }

        if Instant::now() >= deadline {
            kill_child(&mut child);
            let recent = tail
                .lock()
                .map(|b| b.iter().cloned().collect::<Vec<_>>().join("\n"))
                .unwrap_or_default();
            boot_log(
                "ERROR",
                &format!(
                    "start_server timed out after {}s; tail={}",
                    READY_TIMEOUT_SECS, recent
                ),
            );
            return Err(format!(
                "{READY_TIMEOUT_SECS} 秒内服务没起来。最后的输出：\n{recent}"
            ));
        }
    }
}

fn spawn_exit_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(800));
        let state = app.state::<DesktopState>();
        if state.quitting.load(Ordering::SeqCst) {
            return;
        }
        let exited_code = {
            let mut guard = state.server_child.lock().unwrap();
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        *guard = None;
                        Some(status.code())
                    }
                    _ => None,
                }
            } else {
                return;
            }
        };
        if let Some(code) = exited_code {
            boot_log(
                "WARN",
                &format!("server child exited unexpectedly (code={code:?})"),
            );
            let target = state.server_url.lock().unwrap().clone().unwrap_or_default();
            let reason = format!(
                "后端服务已退出（退出码 {}）",
                code.map(|c| c.to_string()).unwrap_or_else(|| "未知".to_string())
            );
            let data_url = offline_page_data_url(&reason, &target);
            if let Ok(url) = Url::parse(&data_url) {
                let nav_app = app.clone();
                let _ = app.run_on_main_thread(move || {
                    for (_, win) in nav_app.webview_windows() {
                        let _ = win.navigate(url.clone());
                    }
                });
            }
            return;
        }
    });
}

fn kill_child(child: &mut Child) {
    let pid = child.id();
    let started = Instant::now();
    #[cfg(target_os = "windows")]
    {
        let mut tk = Command::new("taskkill");
        tk.args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tk.status();
        let _ = child.kill();
        let _ = child.wait();
        boot_log(
            "INFO",
            &format!(
                "kill_child pid={} finished in {}ms",
                pid,
                started.elapsed().as_millis()
            ),
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Graceful SIGTERM first so server releases lock & child pty processes cleanly.
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                boot_log(
                    "INFO",
                    &format!(
                        "kill_child pid={} exited cleanly on SIGTERM in {}ms",
                        pid,
                        started.elapsed().as_millis()
                    ),
                );
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
        boot_log(
            "WARN",
            &format!(
                "kill_child pid={} force-killed with SIGKILL after {}ms",
                pid,
                started.elapsed().as_millis()
            ),
        );
    }
}

pub(crate) fn stop_server(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    state.quitting.store(true, Ordering::SeqCst);
    let child_opt = state.server_child.lock().unwrap().take();
    if let Some(mut child) = child_opt {
        kill_child(&mut child);
    }
}

fn is_local_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("tauri.localhost")
        ),
        _ => false,
    }
}

fn desktop_user_agent() -> String {
    #[cfg(target_os = "macos")]
    {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) PopAgentDesktop/tauri".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) PopAgentDesktop/tauri".to_string()
    }
}

fn create_window(app: &AppHandle, label: &str, url_str: Option<&str>) {
    let target = match url_str.and_then(|u| Url::parse(u).ok()) {
        Some(url) => WebviewUrl::External(url),
        None => WebviewUrl::App(PathBuf::from("index.html")),
    };

    let mut width = 1320.0_f64;
    let mut height = 880.0_f64;
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let work = monitor.work_area();
        let logical_w = (work.size.width as f64) / scale;
        let logical_h = (work.size.height as f64) / scale;
        width = width.min((logical_w * 0.9).round()).max(900.0);
        height = height.min((logical_h * 0.9).round()).max(600.0);
    }

    let app_for_nav = app.clone();
    let app_for_new = app.clone();
    let app_for_load = app.clone();

    let version_init_script = format!(
        "window.__POP_AGENT_VERSION__ = {};",
        serde_json::to_string(&app.package_info().version.to_string())
            .unwrap_or_else(|_| "\"\"".to_string())
    );

    let mut builder = WebviewWindowBuilder::new(app, label, target)
        .title(BRAND_NAME)
        .inner_size(width, height)
        .min_inner_size(900.0, 600.0)
        .center()
        .resizable(true)
        .maximizable(true)
        .disable_drag_drop_handler()
        .background_color(Color(248, 250, 252, 255))
        .user_agent(&desktop_user_agent())
        .initialization_script(&version_init_script)
        .initialization_script(NO_NATIVE_CONTEXT_MENU_SCRIPT)
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                boot_log(
                    "INFO",
                    &format!(
                        "window {} page load finished: {}",
                        window.label(),
                        payload.url()
                    ),
                );
                if matches!(payload.url().scheme(), "http" | "https") {
                    let saved = *app_for_load.state::<DesktopState>().zoom_level.lock().unwrap();
                    if (saved - 1.0).abs() > 0.005 {
                        let _ = window.set_zoom(saved);
                    }
                }
            }
        })
        .on_navigation(move |url| {
            if is_local_url(url) {
                true
            } else {
                let _ = app_for_nav.opener().open_url(url.as_str(), None::<&str>);
                false
            }
        })
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                let _ = app_for_new.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .initialization_script(DRAG_INIT_SCRIPT);
    }

    if let Ok(win) = builder.build() {
        let state = app.state::<DesktopState>();
        *state.last_window.lock().unwrap() = Some(label.to_string());
        if url_str.is_some() {
            let saved = *state.zoom_level.lock().unwrap();
            if (saved - 1.0).abs() > 0.005 {
                let _ = win.set_zoom(saved);
            }
        }

        let app_clone = app.clone();
        let label_owned = label.to_string();
        win.on_window_event(move |event| match event {
            tauri::WindowEvent::Focused(true) => {
                let state = app_clone.state::<DesktopState>();
                *state.last_window.lock().unwrap() = Some(label_owned.clone());
            }
            tauri::WindowEvent::Destroyed => {
                let state = app_clone.state::<DesktopState>();
                let mut last = state.last_window.lock().unwrap();
                if last.as_deref() == Some(label_owned.as_str()) {
                    *last = app_clone
                        .webview_windows()
                        .keys()
                        .find(|k| k.as_str() != label_owned.as_str())
                        .cloned();
                }
            }
            _ => {}
        });
    }
}

fn new_window(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    let url = state.server_url.lock().unwrap().clone();
    let id = state.next_win_id.fetch_add(1, Ordering::SeqCst);
    let label = format!("win-{id}");
    create_window(app, &label, url.as_deref());
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_focus();
    }
}

#[cfg(target_os = "macos")]
mod macos_dock {
    use super::new_window;
    use objc2::ffi::{class_addMethod, object_getClass};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{sel, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
    use objc2_foundation::NSString;
    use std::ffi::c_char;
    use std::sync::OnceLock;
    use tauri::AppHandle;

    static DOCK_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

    unsafe extern "C-unwind" fn application_dock_menu(
        this: *mut AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) -> *mut NSMenu {
        let Some(mtm) = MainThreadMarker::new() else {
            return std::ptr::null_mut();
        };
        let menu = NSMenu::new(mtm);
        let title = NSString::from_str("新建窗口");
        let empty = NSString::from_str("");
        let item = NSMenuItem::initWithTitle_action_keyEquivalent(
            NSMenuItem::alloc(mtm),
            &title,
            Some(sel!(popAgentDockNewWindow:)),
            &empty,
        );
        if let Some(target) = this.as_ref() {
            item.setTarget(Some(target));
        }
        menu.addItem(&item);
        Retained::autorelease_return(menu)
    }

    unsafe extern "C-unwind" fn dock_new_window(
        _this: *mut AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) {
        if let Some(app) = DOCK_APP_HANDLE.get() {
            new_window(app);
            if let Some(mtm) = MainThreadMarker::new() {
                let ns_app = NSApplication::sharedApplication(mtm);
                #[allow(deprecated)]
                ns_app.activateIgnoringOtherApps(true);
            }
        }
    }

    /// 在 macOS Dock 图标右键菜单中追加「新建窗口」，同时保持 tao 的 AppDelegate 实例不变。
    pub fn setup_dock_menu(app: &AppHandle) {
        let _ = DOCK_APP_HANDLE.set(app.clone());
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let ns_app = NSApplication::sharedApplication(mtm);
        let Some(delegate) = ns_app.delegate() else {
            return;
        };
        unsafe {
            let cls = object_getClass(Retained::as_ptr(&delegate).cast()) as *mut AnyClass;
            if cls.is_null() {
                return;
            }
            let dock_imp: Imp = std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut NSMenu,
                Imp,
            >(application_dock_menu);
            let action_imp: Imp = std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject),
                Imp,
            >(dock_new_window);

            let _ = class_addMethod(
                cls,
                sel!(applicationDockMenu:),
                dock_imp,
                c"@@:@".as_ptr() as *const c_char,
            );
            let _ = class_addMethod(
                cls,
                sel!(popAgentDockNewWindow:),
                action_imp,
                c"v@:@".as_ptr() as *const c_char,
            );

            // 刷新 AppKit 缓存的 delegate 方法位图，确保右键 Dock 时会回调 applicationDockMenu:
            ns_app.setDelegate(None);
            ns_app.setDelegate(Some(&*delegate));
        }
    }
}

fn show_main_window(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    let preferred = state.last_window.lock().unwrap().clone();
    if let Some(label) = preferred {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            return;
        }
    }
    if let Some((_, win)) = app.webview_windows().into_iter().next() {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let url = state.server_url.lock().unwrap().clone();
    create_window(app, "main", url.as_deref());
}

fn show_upgrade_dialog(app: &AppHandle) {
    let info = app.state::<updater::UpdaterState>().snapshot();
    if info.state == "ready" {
        let target = info.version.unwrap_or_default();
        let current = info.current_version;
        let app_clone = app.clone();
        app.dialog()
            .message(format!(
                "新版本 v{target} 已在后台下载并校验完成（当前 v{current}）。\n点击「立即重启并更新」即可完成升级。"
            ))
            .title("新版本已就绪")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "立即重启并更新".to_string(),
                "稍后".to_string(),
            ))
            .show(move |confirmed| {
                if confirmed {
                    let h = app_clone.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = updater::desktop_install_and_restart(h).await;
                    });
                }
            });
        return;
    }

    if info.state == "checking" {
        app.dialog()
            .message("正在后台检查最新版本，请稍候…")
            .title("检查更新")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
        return;
    }

    if info.state == "downloading" {
        let target = info.version.unwrap_or_default();
        let dl_mb = (info.downloaded_bytes as f64) / 1_048_576.0;
        let progress = match info.total_bytes {
            Some(total) if total > 0 => {
                let total_mb = (total as f64) / 1_048_576.0;
                let pct = ((info.downloaded_bytes as f64) / (total as f64) * 100.0).min(100.0);
                format!("{dl_mb:.1} MB / {total_mb:.1} MB（{pct:.0}%）")
            }
            _ => format!("已下载 {dl_mb:.1} MB"),
        };
        app.dialog()
            .message(format!(
                "正在后台下载新版本 v{target}：{progress}\n\n下载并校验完成后，顶栏会自动出现「点击重启以更新」。"
            ))
            .title("正在下载更新")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
        return;
    }

    if info.state == "installing" {
        app.dialog()
            .message("正在应用更新并准备重启，请稍候…")
            .title("正在更新")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
        return;
    }

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let checked = updater::check_and_download(app_clone.clone(), true).await;
        match checked.state.as_str() {
            "ready" => show_upgrade_dialog(&app_clone),
            "checking" | "downloading" | "installing" => show_upgrade_dialog(&app_clone),
            "up_to_date" => {
                app_clone
                    .dialog()
                    .message(format!(
                        "当前已是最新版本（PopAgent v{}）。",
                        checked.current_version
                    ))
                    .title("检查更新")
                    .kind(MessageDialogKind::Info)
                    .show(|_| {});
            }
            "error" => {
                let reason = checked.error.unwrap_or_else(|| "未知错误".to_string());
                let open_handle = app_clone.clone();
                app_clone
                    .dialog()
                    .message(format!(
                        "自动检查更新失败：{reason}\n\n也可以前往发布页手动下载最新安装包覆盖安装。"
                    ))
                    .title("检查更新")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "打开发布页".to_string(),
                        "关闭".to_string(),
                    ))
                    .show(move |confirmed| {
                        if confirmed {
                            let _ = open_handle.opener().open_url(RELEASES_URL, None::<&str>);
                        }
                    });
            }
            _ => {}
        }
    });
}

fn open_in_browser(app: &AppHandle) {
    let url = app
        .state::<DesktopState>()
        .server_url
        .lock()
        .unwrap()
        .clone();
    if let Some(url) = url {
        let _ = app.opener().open_url(&url, None::<&str>);
    }
}

fn copy_server_url(app: &AppHandle) {
    let url = app
        .state::<DesktopState>()
        .server_url
        .lock()
        .unwrap()
        .clone();
    if let Some(url) = url {
        let _ = app.clipboard().write_text(url);
    }
}

fn copy_access_password(app: &AppHandle) {
    let pwd = current_password().unwrap_or_default();
    let _ = app.clipboard().write_text(pwd);
}

fn open_data_dir(app: &AppHandle) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = app
        .opener()
        .open_path(dir.to_string_lossy().as_ref(), None::<&str>);
}

fn open_repo_url(app: &AppHandle) {
    let _ = app.opener().open_url(REPO_URL, None::<&str>);
}

fn show_about_dialog(app: &AppHandle) {
    if let Some(existing) = app.get_webview_window("about") {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return;
    }

    let version = app.package_info().version.to_string();
    let os_label = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    };
    let arch_label = match std::env::consts::ARCH {
        "aarch64" => "Apple Silicon",
        "x86_64" => "x64",
        other => other,
    };
    let meta = serde_json::json!({
        "name": BRAND_NAME,
        "version": version,
        "os": os_label,
        "arch": arch_label,
        "repoUrl": REPO_URL,
    });
    let init_script = format!("window.__POP_AGENT_ABOUT__ = {meta};");
    let app_for_nav = app.clone();
    let app_for_new = app.clone();

    let mut builder = WebviewWindowBuilder::new(
        app,
        "about",
        WebviewUrl::App(PathBuf::from("about.html")),
    )
    .title(format!("关于 {BRAND_NAME}"))
    .inner_size(392.0, 444.0)
    .center()
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .disable_drag_drop_handler()
    .background_color(Color(248, 250, 252, 255))
    .initialization_script(&init_script)
    .initialization_script(NO_NATIVE_CONTEXT_MENU_SCRIPT)
    .on_navigation(move |url| {
        if is_local_url(url) {
            true
        } else {
            let _ = app_for_nav.opener().open_url(url.as_str(), None::<&str>);
            false
        }
    })
    .on_new_window(move |url, _features| {
        if matches!(url.scheme(), "http" | "https" | "mailto") {
            let _ = app_for_new.opener().open_url(url.as_str(), None::<&str>);
        }
        tauri::webview::NewWindowResponse::Deny
    });

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .initialization_script(DRAG_INIT_SCRIPT);
    }

    if let Ok(win) = builder.build() {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn active_webview_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let state = app.state::<DesktopState>();
    let preferred = state.last_window.lock().unwrap().clone();
    if let Some(label) = preferred {
        if label != "about" {
            if let Some(win) = app.get_webview_window(&label) {
                return Some(win);
            }
        }
    }
    if let Some(win) = app.get_webview_window("main") {
        return Some(win);
    }
    app.webview_windows()
        .into_values()
        .find(|w| w.label() != "about")
}

fn dispatch_menu_action(app: &AppHandle, action: &str) {
    if active_webview_window(app).is_none() {
        show_main_window(app);
    }
    let Some(win) = active_webview_window(app) else {
        return;
    };
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    if let Ok(encoded) = serde_json::to_string(action) {
        let js = format!(
            "window.dispatchEvent(new CustomEvent('popagent:desktop-menu', {{ detail: {{ action: {encoded} }} }}));"
        );
        let _ = win.eval(&js);
    }
}

fn build_preferences_submenu(
    app: &AppHandle,
    prefix: &str,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let item_agents =
        MenuItemBuilder::with_id(format!("{prefix}_setting_agents"), "Agent 引擎…").build(app)?;
    let item_ui =
        MenuItemBuilder::with_id(format!("{prefix}_setting_ui"), "界面布局…").build(app)?;
    let item_general =
        MenuItemBuilder::with_id(format!("{prefix}_setting_general"), "对话偏好…").build(app)?;
    let item_appearance =
        MenuItemBuilder::with_id(format!("{prefix}_setting_appearance"), "外观与字体…")
            .build(app)?;
    let item_theme =
        MenuItemBuilder::with_id(format!("{prefix}_setting_theme"), "主题配色…").build(app)?;

    SubmenuBuilder::new(app, "更多首选项")
        .item(&item_agents)
        .item(&item_ui)
        .item(&item_general)
        .separator()
        .item(&item_appearance)
        .item(&item_theme)
        .build()
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let item_new = MenuItemBuilder::with_id("tray_new", "新建窗口").build(app)?;
    let item_show = MenuItemBuilder::with_id("tray_show", "打开主窗口").build(app)?;
    let item_browser = MenuItemBuilder::with_id("tray_browser", "在浏览器里打开").build(app)?;
    let item_copy_url = MenuItemBuilder::with_id("tray_copy_url", "复制本机地址").build(app)?;
    let item_copy_pwd = MenuItemBuilder::with_id("tray_copy_pwd", "复制访问密码").build(app)?;
    let item_data_dir = MenuItemBuilder::with_id("tray_data_dir", "打开数据目录").build(app)?;
    let item_upgrade = MenuItemBuilder::with_id("tray_upgrade", "检查更新…").build(app)?;
    let item_quit = MenuItemBuilder::with_id("tray_quit", "退出").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &item_new,
            &item_show,
            &item_browser,
            &PredefinedMenuItem::separator(app)?,
            &item_copy_url,
            &item_copy_pwd,
            &item_data_dir,
            &item_upgrade,
            &PredefinedMenuItem::separator(app)?,
            &item_quit,
        ])
        .build()?;

    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    TrayIconBuilder::new()
        .icon(icon)
        .tooltip(BRAND_NAME)
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_new" => new_window(app),
            "tray_show" => show_main_window(app),
            "tray_browser" => open_in_browser(app),
            "tray_copy_url" => copy_server_url(app),
            "tray_copy_pwd" => copy_access_password(app),
            "tray_data_dir" => open_data_dir(app),
            "tray_upgrade" => show_upgrade_dialog(app),
            "tray_quit" => {
                stop_server(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            #[cfg(not(target_os = "macos"))]
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
            #[cfg(target_os = "macos")]
            let _ = (tray, event);
        })
        .build(app)?;

    Ok(())
}

fn setup_menu(app: &AppHandle) -> tauri::Result<()> {
    let mut tracked_shortcuts: HashMap<String, MenuShortcutEntry> = HashMap::new();
    let mut track_shortcut = |shortcut_id: &str, label: &str, item: &MenuItem<tauri::Wry>| {
        tracked_shortcuts.insert(
            shortcut_id.to_string(),
            MenuShortcutEntry {
                base_label: label.to_string(),
                item: item.clone(),
            },
        );
    };

    // 1. 文件（会话、项目与窗口；Windows 底部额外挂「设置 / 语言 / 快捷键 / 更多首选项」与「退出」）
    let file_new_chat = MenuItemBuilder::with_id("file_action_newChat", "新会话").build(app)?;
    track_shortcut("newChat", "新会话", &file_new_chat);
    let file_new_project =
        MenuItemBuilder::with_id("file_action_newProject", "新建项目…").build(app)?;
    track_shortcut("newProject", "新建项目…", &file_new_project);
    let file_temp_chat =
        MenuItemBuilder::with_id("file_action_tempChat", "临时会话").build(app)?;
    track_shortcut("tempChat", "临时会话", &file_temp_chat);
    let file_new_window = MenuItemBuilder::with_id("menu_new_window", "新建窗口")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let file_open_browser =
        MenuItemBuilder::with_id("menu_open_browser", "在浏览器中打开").build(app)?;
    let file_copy_url = MenuItemBuilder::with_id("menu_copy_url", "复制本机地址").build(app)?;
    let file_copy_pwd = MenuItemBuilder::with_id("menu_copy_pwd", "复制访问密码").build(app)?;
    let file_close_window = PredefinedMenuItem::close_window(app, Some("关闭窗口"))?;

    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let mut file_builder = SubmenuBuilder::new(app, "文件")
        .item(&file_new_chat)
        .item(&file_new_project)
        .item(&file_temp_chat)
        .separator()
        .item(&file_new_window)
        .item(&file_open_browser)
        .item(&file_copy_url)
        .item(&file_copy_pwd)
        .separator()
        .item(&file_close_window);

    #[cfg(not(target_os = "macos"))]
    {
        let file_settings = MenuItemBuilder::with_id("win_panel_settings", "设置…").build(app)?;
        track_shortcut("settings", "设置…", &file_settings);
        let file_language =
            MenuItemBuilder::with_id("win_setting_language", "语言设置…").build(app)?;
        let file_shortcuts =
            MenuItemBuilder::with_id("win_setting_shortcuts", "快捷键设置…").build(app)?;
        let file_prefs = build_preferences_submenu(app, "winpref")?;
        let file_quit = MenuItemBuilder::with_id("menu_quit", format!("退出 {BRAND_NAME}"))
            .accelerator("CmdOrCtrl+Q")
            .build(app)?;
        file_builder = file_builder
            .separator()
            .item(&file_settings)
            .item(&file_language)
            .item(&file_shortcuts)
            .item(&file_prefs)
            .separator()
            .item(&file_quit);
    }
    let file_menu = file_builder.build()?;

    // 2. 编辑（保留系统原生文本编辑以确保输入框 Cmd/Ctrl+C/V/X/A/Z 正常，追加命令面板与搜索）
    let edit_undo = PredefinedMenuItem::undo(app, Some("撤销"))?;
    let edit_redo = PredefinedMenuItem::redo(app, Some("重做"))?;
    let edit_cut = PredefinedMenuItem::cut(app, Some("剪切"))?;
    let edit_copy = PredefinedMenuItem::copy(app, Some("复制"))?;
    let edit_paste = PredefinedMenuItem::paste(app, Some("粘贴"))?;
    let edit_select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit_cmd_palette =
        MenuItemBuilder::with_id("edit_action_commandPalette", "命令面板…").build(app)?;
    track_shortcut("commandPalette", "命令面板…", &edit_cmd_palette);
    let edit_content_search =
        MenuItemBuilder::with_id("edit_action_contentSearch", "全局内容搜索…").build(app)?;
    track_shortcut("contentSearch", "全局内容搜索…", &edit_content_search);

    #[cfg(target_os = "macos")]
    let edit_title = "编辑\u{200B}";
    #[cfg(not(target_os = "macos"))]
    let edit_title = "编辑";

    let edit_menu = SubmenuBuilder::new(app, edit_title)
        .item(&edit_undo)
        .item(&edit_redo)
        .separator()
        .item(&edit_cut)
        .item(&edit_copy)
        .item(&edit_paste)
        .separator()
        .item(&edit_select_all)
        .separator()
        .item(&edit_cmd_palette)
        .item(&edit_content_search)
        .build()?;

    // 3. 视图（工作区面板切换、页面缩放与重载）
    let view_toggle_left =
        MenuItemBuilder::with_id("view_action_toggleLeft", "切换左侧栏").build(app)?;
    track_shortcut("toggleLeft", "切换左侧栏", &view_toggle_left);
    let view_toggle_right =
        MenuItemBuilder::with_id("view_action_toggleRight", "切换右侧工作区").build(app)?;
    track_shortcut("toggleRight", "切换右侧工作区", &view_toggle_right);
    let view_projects = MenuItemBuilder::with_id("view_action_projects", "项目管理").build(app)?;
    track_shortcut("projects", "项目管理", &view_projects);
    let view_files = MenuItemBuilder::with_id("view_action_files", "文件管理").build(app)?;
    track_shortcut("files", "文件管理", &view_files);
    let view_canvas = MenuItemBuilder::with_id("view_action_canvas", "无限画布").build(app)?;
    track_shortcut("canvas", "无限画布", &view_canvas);
    let view_terminal = MenuItemBuilder::with_id("view_action_terminal", "底部终端").build(app)?;
    track_shortcut("terminal", "底部终端", &view_terminal);
    let view_zoom_in = MenuItemBuilder::with_id("menu_zoom_in", "放大")
        .accelerator("CmdOrCtrl+Equal")
        .build(app)?;
    let view_zoom_out = MenuItemBuilder::with_id("menu_zoom_out", "缩小")
        .accelerator("CmdOrCtrl+Minus")
        .build(app)?;
    let view_zoom_reset = MenuItemBuilder::with_id("menu_zoom_reset", "实际大小")
        .accelerator("CmdOrCtrl+0")
        .build(app)?;
    let view_reload = MenuItemBuilder::with_id("menu_reload", "重新加载")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let view_fullscreen = PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?;

    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&view_toggle_left)
        .item(&view_toggle_right)
        .separator()
        .item(&view_projects)
        .item(&view_files)
        .item(&view_canvas)
        .item(&view_terminal)
        .separator()
        .item(&view_zoom_in)
        .item(&view_zoom_out)
        .item(&view_zoom_reset)
        .separator()
        .item(&view_reload)
        .item(&view_fullscreen)
        .build()?;

    // 4. 对话（对话操控、语音交互与提示词/附件/分享）
    let chat_stop_turn =
        MenuItemBuilder::with_id("chat_action_stopTurn", "停止当前回复").build(app)?;
    track_shortcut("stopTurn", "停止当前回复", &chat_stop_turn);
    let chat_toggle_mic =
        MenuItemBuilder::with_id("chat_action_toggleMic", "开始 / 停止语音输入").build(app)?;
    track_shortcut("toggleMic", "开始 / 停止语音输入", &chat_toggle_mic);
    let chat_pause_speech =
        MenuItemBuilder::with_id("chat_action_pauseSpeech", "暂停 / 继续朗读").build(app)?;
    track_shortcut("pauseSpeech", "暂停 / 继续朗读", &chat_pause_speech);
    let chat_stop_speech =
        MenuItemBuilder::with_id("chat_action_stopSpeech", "停止朗读").build(app)?;
    track_shortcut("stopSpeech", "停止朗读", &chat_stop_speech);
    let chat_voice = MenuItemBuilder::with_id("chat_panel_voice", "语音设置…").build(app)?;
    let chat_prompts = MenuItemBuilder::with_id("chat_panel_prompts", "提示词").build(app)?;
    let chat_uploads = MenuItemBuilder::with_id("chat_panel_uploads", "附件管理").build(app)?;
    let chat_shares = MenuItemBuilder::with_id("chat_panel_shares", "分享管理").build(app)?;

    let chat_menu = SubmenuBuilder::new(app, "对话")
        .item(&chat_stop_turn)
        .separator()
        .item(&chat_toggle_mic)
        .item(&chat_pause_speech)
        .item(&chat_stop_speech)
        .item(&chat_voice)
        .separator()
        .item(&chat_prompts)
        .item(&chat_uploads)
        .item(&chat_shares)
        .build()?;

    // 5. 智能体（AI 核心能力：模型、技能、插件、MCP、子代理）
    let agent_models = MenuItemBuilder::with_id("agent_panel_models", "模型").build(app)?;
    let agent_skills = MenuItemBuilder::with_id("agent_panel_skills", "技能").build(app)?;
    let agent_plugins = MenuItemBuilder::with_id("agent_panel_plugins", "插件").build(app)?;
    let agent_mcp = MenuItemBuilder::with_id("agent_panel_mcp", "MCP").build(app)?;
    let agent_subagents = MenuItemBuilder::with_id("agent_panel_agents", "子代理").build(app)?;

    let agent_menu = SubmenuBuilder::new(app, "智能体")
        .item(&agent_models)
        .item(&agent_skills)
        .item(&agent_plugins)
        .item(&agent_mcp)
        .separator()
        .item(&agent_subagents)
        .build()?;

    // 6. 工具（自动化、电脑控制、推送、远程与数据目录 —— 全部唯一入口）
    let tool_cron = MenuItemBuilder::with_id("tool_panel_cron", "定时任务").build(app)?;
    let tool_computer = MenuItemBuilder::with_id("tool_panel_computer", "电脑控制").build(app)?;
    let tool_push = MenuItemBuilder::with_id("tool_panel_push", "推送通知").build(app)?;
    let tool_remote = MenuItemBuilder::with_id("tool_panel_remote", "远程访问").build(app)?;
    let tool_data_dir = MenuItemBuilder::with_id("tool_data_dir", "打开数据目录").build(app)?;

    let tools_menu = SubmenuBuilder::new(app, "工具")
        .item(&tool_cron)
        .item(&tool_computer)
        .separator()
        .item(&tool_push)
        .item(&tool_remote)
        .separator()
        .item(&tool_data_dir)
        .build()?;

    // 7. 帮助（macOS 仅放速查/反馈/主页，避免与 PopAgent 菜单重复；Windows 底部补检查更新与关于）
    let help_shortcuts_sheet =
        MenuItemBuilder::with_id("help_action_cheatSheet", "快捷键速查表").build(app)?;
    track_shortcut("cheatSheet", "快捷键速查表", &help_shortcuts_sheet);
    let help_bug = MenuItemBuilder::with_id("help_panel_bug", "提 Bug / 反馈…").build(app)?;
    let help_repo = MenuItemBuilder::with_id("help_open_repo", "打开项目主页").build(app)?;

    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let mut help_builder = SubmenuBuilder::new(app, "帮助")
        .item(&help_shortcuts_sheet)
        .separator()
        .item(&help_bug)
        .item(&help_repo);

    #[cfg(not(target_os = "macos"))]
    {
        let help_upgrade = MenuItemBuilder::with_id("help_upgrade", "检查更新…").build(app)?;
        let help_about =
            MenuItemBuilder::with_id("help_about", format!("关于 {BRAND_NAME}")).build(app)?;
        help_builder = help_builder
            .separator()
            .item(&help_upgrade)
            .item(&help_about);
    }
    let help_menu = help_builder.build()?;

    let mut menu_builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_about =
            MenuItemBuilder::with_id("menu_about", format!("关于 {BRAND_NAME}")).build(app)?;
        let app_upgrade = MenuItemBuilder::with_id("menu_upgrade", "检查更新…").build(app)?;
        let app_settings = MenuItemBuilder::with_id("app_panel_settings", "设置…").build(app)?;
        track_shortcut("settings", "设置…", &app_settings);
        let app_language =
            MenuItemBuilder::with_id("app_setting_language", "语言设置…").build(app)?;
        let app_shortcuts =
            MenuItemBuilder::with_id("app_setting_shortcuts", "快捷键设置…").build(app)?;
        let app_prefs = build_preferences_submenu(app, "pref")?;
        let app_hide = PredefinedMenuItem::hide(app, Some(&format!("隐藏 {BRAND_NAME}")))?;
        let app_hide_others = PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?;
        let app_show_all = PredefinedMenuItem::show_all(app, Some("全部显示"))?;
        let app_quit = MenuItemBuilder::with_id("menu_quit", format!("退出 {BRAND_NAME}"))
            .accelerator("CmdOrCtrl+Q")
            .build(app)?;
        let app_menu = SubmenuBuilder::new(app, BRAND_NAME)
            .item(&app_about)
            .item(&app_upgrade)
            .separator()
            .item(&app_settings)
            .item(&app_language)
            .item(&app_shortcuts)
            .item(&app_prefs)
            .separator()
            .item(&app_hide)
            .item(&app_hide_others)
            .item(&app_show_all)
            .separator()
            .item(&app_quit)
            .build()?;
        menu_builder = menu_builder.item(&app_menu);
    }

    *app.state::<DesktopState>().menu_shortcut_items.lock().unwrap() = tracked_shortcuts;

    let menu = menu_builder
        .items(&[
            &file_menu,
            &edit_menu,
            &view_menu,
            &chat_menu,
            &agent_menu,
            &tools_menu,
            &help_menu,
        ])
        .build()?;

    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if let Some((_, tab)) = id.split_once("_setting_") {
            dispatch_menu_action(app, &format!("settings:{tab}"));
            return;
        }
        if let Some((_, panel)) = id.split_once("_panel_") {
            dispatch_menu_action(app, &format!("panel:{panel}"));
            return;
        }
        if let Some((_, action)) = id.split_once("_action_") {
            dispatch_menu_action(app, &format!("shortcut:{action}"));
            return;
        }
        if id.ends_with("_data_dir") {
            open_data_dir(app);
            return;
        }
        match id {
            "menu_about" | "help_about" => show_about_dialog(app),
            "menu_upgrade" | "help_upgrade" => show_upgrade_dialog(app),
            "help_open_repo" => open_repo_url(app),
            "menu_new_window" => new_window(app),
            "menu_open_browser" => open_in_browser(app),
            "menu_copy_url" => copy_server_url(app),
            "menu_copy_pwd" => copy_access_password(app),
            "menu_quit" => {
                stop_server(app);
                app.exit(0);
            }
            "menu_reload" => {
                if let Some(win) = active_webview_window(app) {
                    let _ = win.eval("location.reload()");
                }
            }
            "menu_zoom_in" => {
                let _ = apply_zoom(app, "in", true);
            }
            "menu_zoom_out" => {
                let _ = apply_zoom(app, "out", true);
            }
            "menu_zoom_reset" => {
                let _ = apply_zoom(app, "reset", true);
            }
            _ => {}
        }
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DesktopState::new())
        .invoke_handler(tauri::generate_handler![
            desktop_zoom,
            desktop_open_url,
            desktop_show_upgrade_dialog,
            desktop_sync_menu_shortcuts,
            desktop_set_window_title,
            updater::desktop_update_status,
            updater::desktop_check_update,
            updater::desktop_install_and_restart,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            handle.manage(updater::UpdaterState::new(
                handle.package_info().version.to_string(),
            ));
            setup_menu(&handle)?;
            setup_tray(&handle)?;
            #[cfg(target_os = "macos")]
            macos_dock::setup_dock_menu(&handle);
            updater::spawn_background_loop(handle.clone());

            boot_log(
                "INFO",
                &format!(
                    "desktop startup v{} data_dir={}",
                    handle.package_info().version,
                    data_dir().display()
                ),
            );

            // Fast-path: if a local PopAgent server is already healthy (e.g. `pop -d` or existing daemon),
            // open the workbench directly with zero boot screen wait (< 5ms).
            if let Some(ready) = try_reuse_running_server() {
                let state = handle.state::<DesktopState>();
                *state.server_url.lock().unwrap() = Some(ready.url.clone());
                create_window(&handle, "main", Some(&ready.url));
            } else {
                // True cold start: show skeleton loading window immediately, then boot Node server in background.
                create_window(&handle, "main", None);

                let boot_handle = handle.clone();
                std::thread::spawn(move || match start_server(&boot_handle) {
                    Ok(ready) => {
                        let state = boot_handle.state::<DesktopState>();
                        *state.server_url.lock().unwrap() = Some(ready.url.clone());
                        let url_str = ready.url.clone();
                        match Url::parse(&url_str) {
                            Ok(url) => {
                                let nav_handle = boot_handle.clone();
                                if let Err(err) = boot_handle.run_on_main_thread(move || {
                                    let windows: Vec<_> = nav_handle
                                        .webview_windows()
                                        .into_iter()
                                        .filter(|(label, _)| label != "about")
                                        .collect();
                                    if windows.is_empty() {
                                        boot_log(
                                            "INFO",
                                            &format!(
                                                "no open window on ready; creating main window at {url_str}"
                                            ),
                                        );
                                        create_window(&nav_handle, "main", Some(&url_str));
                                        return;
                                    }
                                    let url_json = serde_json::to_string(&url_str)
                                        .unwrap_or_else(|_| "\"\"".to_string());
                                    for (label, win) in windows {
                                        match win.navigate(url.clone()) {
                                            Ok(()) => {
                                                boot_log(
                                                    "INFO",
                                                    &format!(
                                                        "navigated window {label} to {url_str}"
                                                    ),
                                                );
                                            }
                                            Err(nav_err) => {
                                                boot_log(
                                                    "WARN",
                                                    &format!(
                                                        "win.navigate failed for {label}: {nav_err}; falling back to location.replace"
                                                    ),
                                                );
                                                let fallback_js =
                                                    format!("location.replace({url_json});");
                                                if let Err(eval_err) = win.eval(&fallback_js) {
                                                    boot_log(
                                                        "ERROR",
                                                        &format!(
                                                            "location.replace fallback also failed for {label}: {eval_err}"
                                                        ),
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }) {
                                    boot_log(
                                        "ERROR",
                                        &format!("run_on_main_thread dispatch failed: {err}"),
                                    );
                                }
                            }
                            Err(parse_err) => {
                                boot_log(
                                    "ERROR",
                                    &format!("invalid ready url {url_str}: {parse_err}"),
                                );
                            }
                        }
                    }
                    Err(message) => {
                        boot_log("ERROR", &format!("startup failed dialog: {message}"));
                        let desktop_log = desktop_log_path();
                        let server_log = server_log_path();
                        let err_handle = boot_handle.clone();
                        boot_handle
                            .dialog()
                            .message(format!(
                                "{message}\n\n桌面日志：{}\n服务日志：{}\n如果已经有一个窗口在跑，关掉它再试一次。",
                                desktop_log.display(),
                                server_log.display()
                            ))
                            .title(format!("{BRAND_NAME} 启动失败"))
                            .kind(MessageDialogKind::Error)
                            .show(move |_| {
                                err_handle.exit(1);
                            });
                    }
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building PopAgent desktop app");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                show_main_window(app_handle);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::ExitRequested { code, api, .. } => {
            let state = app_handle.state::<DesktopState>();
            if code.is_none() && !state.quitting.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            stop_server(app_handle);
        }
        _ => {}
    });
}
