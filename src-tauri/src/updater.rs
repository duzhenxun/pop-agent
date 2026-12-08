use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const INITIAL_CHECK_DELAY_SECS: u64 = 15;
const PERIODIC_CHECK_INTERVAL_SECS: u64 = 4 * 60 * 60;
const RELEASES_TAG_BASE: &str = "https://github.com/duzhenxun/pop-agent/releases/tag";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInfo {
    /// "idle" | "checking" | "downloading" | "ready" | "installing" | "up_to_date" | "error"
    pub state: String,
    pub current_version: String,
    pub version: Option<String>,
    pub pub_date: Option<String>,
    pub notes: Option<String>,
    pub release_url: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub error: Option<String>,
}

impl DesktopUpdateInfo {
    fn idle(current_version: String) -> Self {
        Self {
            state: "idle".to_string(),
            current_version,
            version: None,
            pub_date: None,
            notes: None,
            release_url: None,
            downloaded_bytes: 0,
            total_bytes: None,
            error: None,
        }
    }
}

struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
}

pub struct UpdaterState {
    info: Mutex<DesktopUpdateInfo>,
    pending: Mutex<Option<PendingUpdate>>,
    busy: AtomicBool,
}

impl UpdaterState {
    pub fn new(current_version: String) -> Self {
        Self {
            info: Mutex::new(DesktopUpdateInfo::idle(current_version)),
            pending: Mutex::new(None),
            busy: AtomicBool::new(false),
        }
    }

    pub fn snapshot(&self) -> DesktopUpdateInfo {
        self.info.lock().unwrap().clone()
    }
}

fn broadcast_status(app: &AppHandle, info: &DesktopUpdateInfo) {
    let Ok(json) = serde_json::to_string(info) else {
        return;
    };
    let script = format!(
        "window.dispatchEvent(new CustomEvent('popagent:desktop-update', {{ detail: {json} }}));"
    );
    for win in app.webview_windows().values() {
        let _ = win.eval(&script);
    }
}

fn set_status(app: &AppHandle, mutate: impl FnOnce(&mut DesktopUpdateInfo)) -> DesktopUpdateInfo {
    let state = app.state::<UpdaterState>();
    let next = {
        let mut guard = state.info.lock().unwrap();
        mutate(&mut guard);
        guard.clone()
    };
    broadcast_status(app, &next);
    next
}

fn release_url_for(version: &str) -> String {
    let clean = version.trim().trim_start_matches('v');
    format!("{RELEASES_TAG_BASE}/v{clean}")
}

fn format_pub_date(update: &Update) -> Option<String> {
    update.date.map(|dt| {
        let d = dt.date();
        let month: u8 = d.month().into();
        format!("{:04}-{:02}-{:02}", d.year(), month, d.day())
    })
}

/// 后台静默检查并下载安装包（Ed25519 签名由 tauri-plugin-updater 自动校验）。
/// 下载完成后把状态切为 `ready`，由前端顶栏展示「点击重启以更新」。
pub async fn check_and_download(app: AppHandle, manual: bool) -> DesktopUpdateInfo {
    let state = app.state::<UpdaterState>();

    // 已下载就绪则直接返回，不重复下载
    {
        let current = state.snapshot();
        if current.state == "ready" || current.state == "installing" {
            return current;
        }
    }

    if state
        .busy
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return state.snapshot();
    }

    let result = run_check_and_download(&app, manual).await;
    state.busy.store(false, Ordering::SeqCst);
    result
}

async fn run_check_and_download(app: &AppHandle, manual: bool) -> DesktopUpdateInfo {
    let current_version = app.package_info().version.to_string();
    set_status(app, |info| {
        info.state = "checking".to_string();
        info.current_version = current_version.clone();
        info.error = None;
    });

    let updater = match app.updater() {
        Ok(u) => u,
        Err(err) => {
            return set_status(app, |info| {
                info.state = if manual { "error" } else { "idle" }.to_string();
                info.error = if manual { Some(err.to_string()) } else { None };
            });
        }
    };

    let update = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => {
            return set_status(app, |info| {
                info.state = if manual { "up_to_date" } else { "idle" }.to_string();
                info.version = None;
                info.pub_date = None;
                info.notes = None;
                info.release_url = None;
                info.downloaded_bytes = 0;
                info.total_bytes = None;
                info.error = None;
            });
        }
        Err(err) => {
            return set_status(app, |info| {
                info.state = if manual { "error" } else { "idle" }.to_string();
                info.error = if manual { Some(err.to_string()) } else { None };
            });
        }
    };

    let target_version = update.version.clone();
    let pub_date = format_pub_date(&update);
    let notes = update
        .body
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let release_url = Some(release_url_for(&target_version));

    set_status(app, |info| {
        info.state = "downloading".to_string();
        info.version = Some(target_version.clone());
        info.pub_date = pub_date.clone();
        info.notes = notes.clone();
        info.release_url = release_url.clone();
        info.downloaded_bytes = 0;
        info.total_bytes = None;
        info.error = None;
    });

    let app_for_progress = app.clone();
    let mut accumulated: u64 = 0;
    let mut last_notified: u64 = 0;

    match update
        .download(
            move |chunk_len, content_len| {
                accumulated = accumulated.saturating_add(chunk_len as u64);
                // 节流广播进度（每 512 KB 或收尾），避免高频 eval 影响主界面流畅度
                let hit_end = content_len.map(|t| accumulated >= t).unwrap_or(false);
                if accumulated.saturating_sub(last_notified) >= 512 * 1024 || hit_end {
                    last_notified = accumulated;
                    let _ = set_status(&app_for_progress, |info| {
                        info.downloaded_bytes = accumulated;
                        if content_len.is_some() {
                            info.total_bytes = content_len;
                        }
                    });
                }
            },
            || {},
        )
        .await
    {
        Ok(bytes) => {
            let total = bytes.len() as u64;
            let state = app.state::<UpdaterState>();
            *state.pending.lock().unwrap() = Some(PendingUpdate { update, bytes });
            set_status(app, |info| {
                info.state = "ready".to_string();
                info.version = Some(target_version);
                info.pub_date = pub_date;
                info.notes = notes;
                info.release_url = release_url;
                info.downloaded_bytes = total;
                info.total_bytes = Some(total);
                info.error = None;
            })
        }
        Err(err) => set_status(app, |info| {
            info.state = if manual { "error" } else { "idle" }.to_string();
            info.error = if manual { Some(err.to_string()) } else { None };
        }),
    }
}

/// 启动后台自动更新巡检线程（Release 构建默认开启；Debug 开发态不自动跑，仍可手动触发）。
pub fn spawn_background_loop(app: AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(INITIAL_CHECK_DELAY_SECS));
        loop {
            let handle = app.clone();
            let _ = tauri::async_runtime::block_on(check_and_download(handle, false));
            std::thread::sleep(Duration::from_secs(PERIODIC_CHECK_INTERVAL_SECS));
        }
    });
}

#[tauri::command]
pub fn desktop_update_status(state: State<'_, UpdaterState>) -> DesktopUpdateInfo {
    state.snapshot()
}

#[tauri::command]
pub async fn desktop_check_update(app: AppHandle) -> DesktopUpdateInfo {
    check_and_download(app, true).await
}

#[tauri::command]
pub async fn desktop_install_and_restart(app: AppHandle) -> Result<(), String> {
    let pending = {
        let state = app.state::<UpdaterState>();
        let item = state.pending.lock().unwrap().take();
        item
    };
    let Some(pending) = pending else {
        return Err("没有已就绪的更新包，请先检查更新".to_string());
    };

    set_status(&app, |info| {
        info.state = "installing".to_string();
        info.error = None;
    });

    let app_for_install = app.clone();
    let install_result = tauri::async_runtime::spawn_blocking(move || {
        // 关键：安装前必须先停掉内置 Node 服务，释放 Windows 上 node.exe / node-pty 文件锁，
        // 也避免 macOS 重启后残留旧版本 Node 后台进程。
        crate::stop_server(&app_for_install);
        std::thread::sleep(Duration::from_millis(300));
        pending
            .update
            .install(&pending.bytes)
            .map_err(|err| (err.to_string(), pending))
    })
    .await
    .map_err(|err| format!("安装线程异常：{err}"))?;

    match install_result {
        Ok(()) => {
            app.restart();
        }
        Err((message, recovered)) => {
            let state = app.state::<UpdaterState>();
            *state.pending.lock().unwrap() = Some(recovered);
            set_status(&app, |info| {
                info.state = "error".to_string();
                info.error = Some(message.clone());
            });
            Err(message)
        }
    }
}
