//! Windows 原生桌面自动化后端：
//!   - 启动即开启 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`；
//!   - 窗口枚举 + 提权（UIPI）识别；
//!   - COM `IUIAutomation` + `CacheRequest` 批量预取构建编号元素树与密码框保护；
//!   - `PrintWindow(PW_RENDERFULLCONTENT)`（硬件加速窗口不黑屏）+ `BitBlt` 兜底截 PNG；
//!   - UIA Pattern 优先 + `SendInput` 多屏归一化坐标兜底 + 剪贴板备份/恢复粘贴 + `waitFor`。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::c_void;
use std::fs;
use std::mem::{size_of, zeroed};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    CloseHandle, BOOL, HANDLE, HGLOBAL, HWND, LPARAM, RECT,
};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject,
    GetDC, GetDIBits, ReleaseDC, SelectObject, BI_RGB, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_CustomControlTypeId, UIA_DataGridControlTypeId, UIA_DataItemControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_ExpandCollapsePatternId,
    UIA_GroupControlTypeId, UIA_HasKeyboardFocusPropertyId, UIA_HeaderControlTypeId,
    UIA_HeaderItemControlTypeId, UIA_HelpTextPropertyId, UIA_HyperlinkControlTypeId,
    UIA_ImageControlTypeId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_ListControlTypeId,
    UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId, UIA_MenuControlTypeId,
    UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_PaneControlTypeId,
    UIA_ProgressBarControlTypeId, UIA_RadioButtonControlTypeId, UIA_ScrollBarControlTypeId,
    UIA_SelectionItemPatternId, UIA_SliderControlTypeId, UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId, UIA_StatusBarControlTypeId, UIA_TabControlTypeId,
    UIA_TabItemControlTypeId, UIA_TableControlTypeId, UIA_TextControlTypeId,
    UIA_TitleBarControlTypeId, UIA_TogglePatternId, UIA_ToolBarControlTypeId,
    UIA_TreeControlTypeId, UIA_TreeItemControlTypeId, UIA_ValuePatternId,
    UIA_ValueValuePropertyId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_LBUTTON, VK_RBUTTON,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SetForegroundWindow, ShowWindow, GWL_EXSTYLE, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, WS_EX_TOOLWINDOW,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows_core::{BSTR, PWSTR};

use crate::coords::{
    screen_to_virtual_desktop_abs, screenshot_to_screen, RectPx, VirtualDesktop,
};
use crate::error::HelperError;
use crate::keys::{parse_chord, VK_CONTROL};
use crate::platform::{
    AppInfo, ClickTarget, MouseButton, ObserveOutput, PlatformBackend, ScreenshotOutput,
    ScrollDirection,
};
use crate::settings::{screenshots_dir, HelperSettings};
use crate::snapshot_fmt::{
    clean_text, format_element_line, looks_like_password_field, ElementSummary,
};

const MAX_ELEMENTS_DEFAULT: usize = 900;
const MAX_ELEMENTS_FULL: usize = 1800;
const MAX_DEPTH_DEFAULT: usize = 18;
const MAX_DEPTH_FULL: usize = 40;
const WHEEL_DELTA: i32 = 120;

#[derive(Clone)]
struct WindowCandidate {
    hwnd: HWND,
    pid: u32,
    title: String,
    exe_name: String,
    app_name: String,
    rect: RectPx,
    active: bool,
    elevated: bool,
}

struct CachedElement {
    element: IUIAutomationElement,
    rect: Option<RectPx>,
    name: String,
    value: String,
    enabled: bool,
    focused: bool,
    is_password: bool,
}

struct SnapshotState {
    generation: u64,
    hwnd: HWND,
    window_rect: RectPx,
    image_width: i32,
    image_height: i32,
    elements: HashMap<usize, CachedElement>,
    lines: Vec<String>,
}

#[derive(Default)]
pub struct WindowsBackend {
    uia: Option<IUIAutomation>,
    self_elevated: bool,
    generation: u64,
    last_snapshot: Option<SnapshotState>,
}

impl WindowsBackend {
    fn ensure_uia(&mut self) -> Result<IUIAutomation, HelperError> {
        if let Some(uia) = &self.uia {
            return Ok(uia.clone());
        }
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| HelperError::fault(format!("初始化 Windows UI Automation 失败：{e}")))?;
            self.uia = Some(uia.clone());
            Ok(uia)
        }
    }

    fn check_not_elevated(&self, target: &WindowCandidate) -> Result<(), HelperError> {
        if target.elevated && !self.self_elevated {
            return Err(HelperError::elevated_target(format!(
                "目标窗口「{}」以管理员权限运行，受 Windows UIPI 安全边界保护；如需操作请以管理员身份运行 PopAgent",
                target.app_name
            )));
        }
        Ok(())
    }

    fn check_user_not_dragging(&self) -> Result<(), HelperError> {
        unsafe {
            let left_down = (GetAsyncKeyState(i32::from(VK_LBUTTON.0)) as u16 & 0x8000) != 0;
            let right_down = (GetAsyncKeyState(i32::from(VK_RBUTTON.0)) as u16 & 0x8000) != 0;
            if left_down || right_down {
                return Err(HelperError::user_active(
                    "用户当前正在按住鼠标，暂停自动操作以免冲突",
                ));
            }
        }
        Ok(())
    }

    fn bring_to_front(&self, hwnd: HWND, settings: &HelperSettings) {
        if !settings.borrow_front && !settings.activate_target {
            return;
        }
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = SetForegroundWindow(hwnd);
        }
        thread::sleep(Duration::from_millis(60));
    }

    fn capture_snapshot(
        &mut self,
        target: &WindowCandidate,
        full_tree: bool,
        other_titles: &[String],
    ) -> Result<SnapshotState, HelperError> {
        let uia = self.ensure_uia()?;
        let root = unsafe {
            uia.ElementFromHandle(target.hwnd)
                .map_err(|e| HelperError::fault(format!("UIA 无法挂载目标窗口：{e}")))?
        };
        let cache_req = build_cache_request(&uia)?;
        let walker = unsafe {
            uia.ControlViewWalker()
                .map_err(|e| HelperError::fault(format!("无法获取 UIA ControlViewWalker：{e}")))?
        };

        self.generation += 1;
        let generation = self.generation;
        let limit = if full_tree {
            MAX_ELEMENTS_FULL
        } else {
            MAX_ELEMENTS_DEFAULT
        };
        let max_depth = if full_tree {
            MAX_DEPTH_FULL
        } else {
            MAX_DEPTH_DEFAULT
        };

        let mut elements = HashMap::new();
        let mut lines = Vec::new();
        let mut truncated = false;

        lines.push(format!(
            "#0 Window \"{}\" ({}×{} @ {},{})",
            clean_text(&target.title, 80),
            target.rect.width,
            target.rect.height,
            target.rect.left,
            target.rect.top
        ));

        // 深度优先展开 UIA ControlView 子树
        walk_uia(
            &walker,
            &cache_req,
            &root,
            0,
            max_depth,
            limit,
            0,
            &mut elements,
            &mut lines,
            &mut truncated,
        );

        if !other_titles.is_empty() {
            let preview: Vec<&str> = other_titles.iter().take(6).map(String::as_str).collect();
            lines.push(format!("其他窗口：{}", preview.join("、")));
        }
        if truncated {
            lines.push("……界面元素太多，已截断（可用 observe --full 取更多）".to_string());
        }

        Ok(SnapshotState {
            generation,
            hwnd: target.hwnd,
            window_rect: target.rect,
            image_width: target.rect.width,
            image_height: target.rect.height,
            elements,
            lines,
        })
    }

    fn resolve_target(
        &self,
        app_query: &str,
        preferred_window: Option<&str>,
    ) -> Result<(WindowCandidate, Vec<String>), HelperError> {
        let windows = enumerate_windows();
        let query = app_query.trim().to_ascii_lowercase();
        let mut matched: Vec<WindowCandidate> = windows
            .into_iter()
            .filter(|w| {
                let exe = w.exe_name.to_ascii_lowercase();
                let app = w.app_name.to_ascii_lowercase();
                let title = w.title.to_ascii_lowercase();
                exe == query
                    || app == query
                    || title == query
                    || exe.starts_with(&query)
                    || app.starts_with(&query)
                    || title.contains(&query)
                    || app.contains(&query)
                    || exe.contains(&query)
            })
            .collect();

        if matched.is_empty() {
            return Err(HelperError::app_missing(format!(
                "找不到正在运行的窗口或应用：{app_query}（可先运行 apps 查看列表）"
            )));
        }

        // 优先命中 preferred_window 标题，其次前台激活窗口，其次面积最大的主窗口
        matched.sort_by(|a, b| {
            let a_pref = preferred_window
                .map(|p| a.title.to_ascii_lowercase().contains(&p.to_ascii_lowercase()))
                .unwrap_or(false);
            let b_pref = preferred_window
                .map(|p| b.title.to_ascii_lowercase().contains(&p.to_ascii_lowercase()))
                .unwrap_or(false);
            b_pref
                .cmp(&a_pref)
                .then_with(|| b.active.cmp(&a.active))
                .then_with(|| {
                    let area_a = i64::from(a.rect.width) * i64::from(a.rect.height);
                    let area_b = i64::from(b.rect.width) * i64::from(b.rect.height);
                    area_b.cmp(&area_a)
                })
        });

        let chosen = matched.remove(0);
        let others = matched
            .into_iter()
            .filter(|w| w.pid == chosen.pid && !w.title.is_empty())
            .map(|w| clean_text(&w.title, 60))
            .collect();
        Ok((chosen, others))
    }

    fn require_element(&self, element_number: usize) -> Result<&CachedElement, HelperError> {
        let snap = self.last_snapshot.as_ref().ok_or_else(|| {
            HelperError::bad_args("还没有当前界面快照，请先执行 observe 获取元素编号")
        })?;
        snap.elements.get(&element_number).ok_or_else(|| {
            HelperError::bad_args(format!(
                "当前快照里没有编号 #{element_number}，请重新 observe 确认最新编号"
            ))
        })
    }

    fn point_to_screen(&self, target: &WindowCandidate, x: f64, y: f64) -> (i32, i32) {
        if let Some(snap) = &self.last_snapshot {
            if snap.hwnd == target.hwnd {
                return screenshot_to_screen(
                    snap.window_rect,
                    snap.image_width,
                    snap.image_height,
                    x,
                    y,
                );
            }
        }
        screenshot_to_screen(
            target.rect,
            target.rect.width,
            target.rect.height,
            x,
            y,
        )
    }
}

impl PlatformBackend for WindowsBackend {
    fn init_process(&mut self) {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        }
        self.self_elevated = is_current_process_elevated();
    }

    fn platform_name(&self) -> &'static str {
        "win32"
    }

    fn capabilities_json(&self) -> Value {
        json!({
            "uia": true,
            "visionFallback": true,
            "ocr": false,
            "overlay": false,
            "asr": false,
        })
    }

    fn permissions_json(&self) -> Value {
        json!({
            "accessibility": true,
            "screenRecording": true,
            "requiresPrivacyGrants": false,
            "uipiRestricted": !self.self_elevated,
        })
    }

    fn find_apps(&mut self) -> Result<Vec<AppInfo>, HelperError> {
        let windows = enumerate_windows();
        let mut by_pid: HashMap<u32, WindowCandidate> = HashMap::new();
        for w in windows {
            by_pid
                .entry(w.pid)
                .and_modify(|existing| {
                    if w.active && !existing.active {
                        *existing = w.clone();
                    }
                })
                .or_insert(w);
        }
        let mut list: Vec<AppInfo> = by_pid
            .into_values()
            .map(|w| AppInfo {
                name: w.app_name,
                bundle_id: w.exe_name,
                pid: w.pid,
                active: w.active,
                window_title: if w.title.is_empty() {
                    None
                } else {
                    Some(clean_text(&w.title, 80))
                },
                elevated: Some(w.elevated),
            })
            .collect();
        list.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.cmp(&b.name)));
        Ok(list)
    }

    fn observe_app(
        &mut self,
        app_query: &str,
        full_tree: bool,
        preferred_window: Option<&str>,
        include_screenshot: bool,
        _settings: &HelperSettings,
    ) -> Result<ObserveOutput, HelperError> {
        let (target, other_titles) = self.resolve_target(app_query, preferred_window)?;
        self.check_not_elevated(&target)?;

        let mut snapshot = self.capture_snapshot(&target, full_tree, &other_titles)?;
        let dpi_scale = window_dpi_scale(target.hwnd);

        let screenshot = if include_screenshot {
            match capture_window_png(target.hwnd, target.rect, snapshot.generation) {
                Ok(shot) => {
                    snapshot.image_width = shot.width;
                    snapshot.image_height = shot.height;
                    Some(Ok(shot))
                }
                Err(reason) => Some(Err(reason)),
            }
        } else {
            None
        };

        let element_count = snapshot.elements.len();
        let text = snapshot.lines.join("\n");
        let generation = snapshot.generation;
        let window_rect = Some(snapshot.window_rect);
        // UIA 节点过少（常见于微信/Canvas/游戏/自绘控件）时建议 Agent 结合截图视觉与像素坐标操作
        let vision_fallback_recommended = element_count < 5;

        self.last_snapshot = Some(snapshot);

        Ok(ObserveOutput {
            app: AppInfo {
                name: target.app_name,
                bundle_id: target.exe_name,
                pid: target.pid,
                active: target.active,
                window_title: Some(clean_text(&target.title, 80)),
                elevated: Some(target.elevated),
            },
            generation,
            element_count,
            text,
            window_rect,
            dpi_scale,
            vision_fallback_recommended,
            screenshot,
        })
    }

    fn click_at(
        &mut self,
        app_query: &str,
        target: ClickTarget,
        button: MouseButton,
        click_times: u32,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        match target {
            ClickTarget::Element(num) => {
                let el = self.require_element(num)?;
                let rect = el.rect;
                let uia_el = el.element.clone();

                // 左键单击优先走 UIA 原生 Pattern（Invoke / Toggle / SelectionItem），不依赖鼠标命中
                if button == MouseButton::Left && click_times == 1 && try_uia_default_click(&uia_el)
                {
                    return Ok(json!({ "ok": true, "method": "uia-pattern", "elementNumber": num }));
                }
                let r = rect.ok_or_else(|| {
                    HelperError::bad_args(format!("元素 #{num} 没有可用屏幕坐标，无法回落坐标点击"))
                })?;
                let (cx, cy) = r.center();
                send_mouse_click(cx, cy, button, click_times)?;
                Ok(json!({
                    "ok": true,
                    "method": "sendinput",
                    "elementNumber": num,
                    "x": cx,
                    "y": cy,
                }))
            }
            ClickTarget::Point { x, y } => {
                let (sx, sy) = self.point_to_screen(&win, x, y);
                send_mouse_click(sx, sy, button, click_times)?;
                Ok(json!({
                    "ok": true,
                    "method": "sendinput-point",
                    "x": sx,
                    "y": sy,
                }))
            }
        }
    }

    fn write_text(
        &mut self,
        app_query: &str,
        text: &str,
        element_number: Option<usize>,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        if let Some(num) = element_number {
            let el = self.require_element(num)?;
            if el.is_password {
                return Err(HelperError::password_protected(
                    "检测到密码输入框，为保护隐私已拒绝自动输入，请由用户亲自填写",
                ));
            }
            let uia_el = el.element.clone();
            let rect = el.rect;
            unsafe {
                let _ = uia_el.SetFocus();
            }
            if let Some(r) = rect {
                let (cx, cy) = r.center();
                let _ = send_mouse_click(cx, cy, MouseButton::Left, 1);
                thread::sleep(Duration::from_millis(40));
            }
        }

        // 中文/多行/长文本统一走剪贴板粘贴（备份并恢复原剪贴板），彻底规避输入法干扰
        let ascii_short = text.len() <= 64 && text.is_ascii() && !text.contains('\n');
        if ascii_short {
            send_unicode_text(text, settings.typing_key_delay_ms)?;
            Ok(json!({ "ok": true, "method": "unicode-keys", "chars": text.chars().count() }))
        } else {
            paste_via_clipboard(text)?;
            Ok(json!({ "ok": true, "method": "clipboard-paste", "chars": text.chars().count() }))
        }
    }

    fn fill_value(
        &mut self,
        app_query: &str,
        element_number: usize,
        value: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        let el = self.require_element(element_number)?;
        if el.is_password {
            return Err(HelperError::password_protected(
                "检测到密码输入框，已拒绝自动填充，请由用户亲自填写",
            ));
        }
        let uia_el = el.element.clone();
        let rect = el.rect;

        if try_uia_set_value(&uia_el, value) {
            return Ok(json!({ "ok": true, "method": "uia-value", "elementNumber": element_number }));
        }

        // UIA ValuePattern 不支持时：聚焦 → Ctrl+A → 剪贴板粘贴
        unsafe {
            let _ = uia_el.SetFocus();
        }
        if let Some(r) = rect {
            let (cx, cy) = r.center();
            send_mouse_click(cx, cy, MouseButton::Left, 1)?;
            thread::sleep(Duration::from_millis(40));
        }
        send_key_chord(&parse_chord("ctrl+a")?)?;
        thread::sleep(Duration::from_millis(30));
        paste_via_clipboard(value)?;
        Ok(json!({ "ok": true, "method": "select-all-paste", "elementNumber": element_number }))
    }

    fn send_keys(
        &mut self,
        app_query: &str,
        key: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        let chord = parse_chord(key)?;
        send_key_chord(&chord)?;
        Ok(json!({ "ok": true, "key": key }))
    }

    fn paste_text(
        &mut self,
        app_query: &str,
        text: &str,
        _format: Option<&str>,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        paste_via_clipboard(text)?;
        Ok(json!({ "ok": true, "chars": text.chars().count() }))
    }

    fn scroll_view(
        &mut self,
        app_query: &str,
        target: ClickTarget,
        direction: ScrollDirection,
        pages: u32,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        let (sx, sy) = match target {
            ClickTarget::Element(num) => {
                let r = self
                    .require_element(num)?
                    .rect
                    .ok_or_else(|| HelperError::bad_args(format!("元素 #{num} 没有可用坐标")))?;
                r.center()
            }
            ClickTarget::Point { x, y } => self.point_to_screen(&win, x, y),
        };
        send_mouse_scroll(sx, sy, direction, pages)?;
        Ok(json!({ "ok": true, "x": sx, "y": sy, "pages": pages }))
    }

    fn drag_item(
        &mut self,
        app_query: &str,
        start_x: f64,
        start_y: f64,
        end_x: f64,
        end_y: f64,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        let (sx, sy) = self.point_to_screen(&win, start_x, start_y);
        let (ex, ey) = self.point_to_screen(&win, end_x, end_y);
        send_mouse_drag(sx, sy, ex, ey)?;
        Ok(json!({ "ok": true, "from": [sx, sy], "to": [ex, ey] }))
    }

    fn invoke_action(
        &mut self,
        app_query: &str,
        element_number: usize,
        action_name: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        self.check_user_not_dragging()?;
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        self.bring_to_front(win.hwnd, settings);

        let el = self.require_element(element_number)?;
        let uia_el = el.element.clone();
        let lower = action_name.trim().to_ascii_lowercase();

        let invoked = match lower.as_str() {
            "invoke" | "press" | "axpress" | "click" | "按下" => try_uia_invoke(&uia_el),
            "toggle" => try_uia_toggle(&uia_el),
            "select" => try_uia_select(&uia_el),
            "expand" => try_uia_expand(&uia_el, true),
            "collapse" => try_uia_expand(&uia_el, false),
            "focus" | "setfocus" => unsafe { uia_el.SetFocus().is_ok() },
            _ => try_uia_default_click(&uia_el),
        };

        if !invoked {
            return Err(HelperError::not_supported(format!(
                "元素 #{element_number} 不支持动作「{action_name}」"
            )));
        }
        Ok(json!({ "ok": true, "elementNumber": element_number, "action": action_name }))
    }

    fn app_commands(&mut self, app_query: &str) -> Result<Value, HelperError> {
        let (win, _) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&win)?;
        // Windows 应用菜单栏分散在 Ribbon/UIA MenuBar，一期先返回空列表（可直接使用 UIA 编号或快捷键）
        Ok(json!({ "commands": [] }))
    }

    fn run_command(
        &mut self,
        _app_query: &str,
        path: &[String],
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported(format!(
            "Windows 暂不支持按 macOS 菜单路径执行「{}」，请改用 observe 编号点击或 keys 快捷键",
            path.join(" ▸ ")
        )))
    }

    fn wait_for(
        &mut self,
        app_query: &str,
        until: &str,
        text: Option<&str>,
        element_number: Option<usize>,
        timeout_ms: u64,
        client_deadline: Instant,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        let started = Instant::now();
        let own_deadline = started + Duration::from_millis(timeout_ms);
        let limit = own_deadline.min(client_deadline);

        let (target, other_titles) = self.resolve_target(app_query, None)?;
        self.check_not_elevated(&target)?;

        let mut previous = self.capture_snapshot(&target, false, &other_titles)?;
        let baseline_text = previous.lines.join("\n");
        let baseline_windows = count_pid_windows(target.pid);
        let baseline_sig = element_number
            .and_then(|n| previous.elements.get(&n))
            .map(element_signature);

        while Instant::now() < limit {
            thread::sleep(Duration::from_millis(200));
            let Ok((cur_win, cur_others)) = self.resolve_target(app_query, None) else {
                continue;
            };
            let Ok(current) = self.capture_snapshot(&cur_win, false, &cur_others) else {
                continue;
            };
            let current_text = current.lines.join("\n");

            match until {
                "text_appears" => {
                    let needle = text
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| HelperError::bad_args("text_appears 需要 text"))?;
                    if current_text
                        .to_ascii_lowercase()
                        .contains(&needle.to_ascii_lowercase())
                    {
                        self.last_snapshot = Some(current);
                        return Ok(json!({
                            "ok": true,
                            "until": until,
                            "matched": needle,
                            "waitedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                "text_gone" => {
                    let needle = text
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| HelperError::bad_args("text_gone 需要 text"))?;
                    if !current_text
                        .to_ascii_lowercase()
                        .contains(&needle.to_ascii_lowercase())
                    {
                        self.last_snapshot = Some(current);
                        return Ok(json!({
                            "ok": true,
                            "until": until,
                            "matched": needle,
                            "waitedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                "element_changes" => {
                    let num = element_number.ok_or_else(|| {
                        HelperError::bad_args("element_changes 需要 elementNumber")
                    })?;
                    let base = baseline_sig.as_deref().ok_or_else(|| {
                        HelperError::bad_args("element_changes 指定的编号不在当前快照中")
                    })?;
                    if let Some(el) = current.elements.get(&num) {
                        if element_signature(el) != base {
                            self.last_snapshot = Some(current);
                            return Ok(json!({
                                "ok": true,
                                "until": until,
                                "elementNumber": num,
                                "waitedMs": started.elapsed().as_millis() as u64,
                            }));
                        }
                    }
                }
                "new_window" => {
                    let count = count_pid_windows(target.pid);
                    if count > baseline_windows {
                        self.last_snapshot = Some(current);
                        return Ok(json!({
                            "ok": true,
                            "until": until,
                            "windows": count,
                            "before": baseline_windows,
                            "waitedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                "any_change" => {
                    if current_text != baseline_text {
                        self.last_snapshot = Some(current);
                        return Ok(json!({
                            "ok": true,
                            "until": until,
                            "waitedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                "settled" => {
                    if current_text == previous.lines.join("\n") {
                        self.last_snapshot = Some(current);
                        return Ok(json!({
                            "ok": true,
                            "until": until,
                            "waitedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                _ => {
                    return Err(HelperError::bad_args(format!(
                        "不认识的等待条件：{until}"
                    )));
                }
            }
            previous = current;
        }

        Err(HelperError::timed_out(format!(
            "等了 {} 秒，界面没有满足「{until}」，可先 observe 查看当前状态",
            timeout_ms / 1000
        )))
    }

    fn finish_turn(&mut self) {
        self.last_snapshot = None;
    }
}

// ---------------------------------------------------------------------------
// UIA 批量预取与树遍历
// ---------------------------------------------------------------------------

fn build_cache_request(uia: &IUIAutomation) -> Result<IUIAutomationCacheRequest, HelperError> {
    unsafe {
        let req = uia
            .CreateCacheRequest()
            .map_err(|e| HelperError::fault(format!("CreateCacheRequest 失败：{e}")))?;
        for prop in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_ValueValuePropertyId,
            UIA_HelpTextPropertyId,
            UIA_IsOffscreenPropertyId,
        ] {
            let _ = req.AddProperty(prop);
        }
        Ok(req)
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_uia(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    cache_req: &IUIAutomationCacheRequest,
    parent: &IUIAutomationElement,
    depth: usize,
    max_depth: usize,
    limit: usize,
    indent: usize,
    elements: &mut HashMap<usize, CachedElement>,
    lines: &mut Vec<String>,
    truncated: &mut bool,
) {
    if elements.len() >= limit || depth > max_depth {
        *truncated = true;
        return;
    }

    let first = unsafe { walker.GetFirstChildElementBuildCache(parent, cache_req) };
    let Ok(mut current) = first else {
        return;
    };

    loop {
        if elements.len() >= limit {
            *truncated = true;
            break;
        }

        let added = describe_cached_element(&current, elements.len() + 1, indent);
        let next_indent = if let Some((summary, cached)) = added {
            let num = summary.number;
            lines.push(format_element_line(&summary));
            elements.insert(num, cached);
            indent + 1
        } else {
            indent
        };

        walk_uia(
            walker,
            cache_req,
            &current,
            depth + 1,
            max_depth,
            limit,
            next_indent,
            elements,
            lines,
            truncated,
        );

        match unsafe { walker.GetNextSiblingElementBuildCache(&current, cache_req) } {
            Ok(next) => current = next,
            Err(_) => break,
        }
    }
}

fn describe_cached_element(
    el: &IUIAutomationElement,
    number: usize,
    indent: usize,
) -> Option<(ElementSummary, CachedElement)> {
    unsafe {
        let offscreen = el.CachedIsOffscreen().ok().map(|b| b.as_bool()).unwrap_or(false);
        let rect = el.CachedBoundingRectangle().ok().and_then(|r| {
            let w = r.right - r.left;
            let h = r.bottom - r.top;
            if w > 0 && h > 0 {
                Some(RectPx {
                    left: r.left,
                    top: r.top,
                    width: w,
                    height: h,
                })
            } else {
                None
            }
        });
        if offscreen && rect.is_none() {
            return None;
        }

        let control_type = el.CachedControlType().ok().map(|c| c.0).unwrap_or(0);
        let role = control_type_name(control_type).to_string();
        let name = el.CachedName().ok().map(|s| s.to_string()).unwrap_or_default();
        let automation_id = el
            .CachedAutomationId()
            .ok()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let description = el
            .CachedHelpText()
            .ok()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let enabled = el.CachedIsEnabled().ok().map(|b| b.as_bool()).unwrap_or(true);
        let focused = el
            .CachedHasKeyboardFocus()
            .ok()
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let uia_pwd = el
            .CachedIsPassword()
            .ok()
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let is_password = looks_like_password_field(uia_pwd, &name, &automation_id);
        let value = if is_password {
            String::new()
        } else {
            el.GetCachedPropertyValue(UIA_ValueValuePropertyId)
                .ok()
                .map(|v| v.to_string())
                .unwrap_or_default()
        };

        let meaningful = !name.trim().is_empty()
            || !automation_id.trim().is_empty()
            || !value.trim().is_empty()
            || !description.trim().is_empty()
            || is_interactive_control_type(control_type);
        if !meaningful {
            return None;
        }

        let summary = ElementSummary {
            number,
            role,
            name: name.clone(),
            automation_id: automation_id.clone(),
            value: value.clone(),
            description,
            enabled,
            focused,
            is_password,
            rect,
            indent,
        };
        let cached = CachedElement {
            element: el.clone(),
            rect,
            name,
            value,
            enabled,
            focused,
            is_password,
        };
        Some((summary, cached))
    }
}

fn control_type_name(id: i32) -> &'static str {
    match id {
        x if x == UIA_ButtonControlTypeId.0 => "Button",
        x if x == UIA_EditControlTypeId.0 => "Edit",
        x if x == UIA_TextControlTypeId.0 => "Text",
        x if x == UIA_CheckBoxControlTypeId.0 => "CheckBox",
        x if x == UIA_ComboBoxControlTypeId.0 => "ComboBox",
        x if x == UIA_HyperlinkControlTypeId.0 => "Link",
        x if x == UIA_ImageControlTypeId.0 => "Image",
        x if x == UIA_ListControlTypeId.0 => "List",
        x if x == UIA_ListItemControlTypeId.0 => "ListItem",
        x if x == UIA_MenuControlTypeId.0 => "Menu",
        x if x == UIA_MenuBarControlTypeId.0 => "MenuBar",
        x if x == UIA_MenuItemControlTypeId.0 => "MenuItem",
        x if x == UIA_RadioButtonControlTypeId.0 => "RadioButton",
        x if x == UIA_ScrollBarControlTypeId.0 => "ScrollBar",
        x if x == UIA_SliderControlTypeId.0 => "Slider",
        x if x == UIA_SpinnerControlTypeId.0 => "Spinner",
        x if x == UIA_StatusBarControlTypeId.0 => "StatusBar",
        x if x == UIA_TabControlTypeId.0 => "Tab",
        x if x == UIA_TabItemControlTypeId.0 => "TabItem",
        x if x == UIA_ToolBarControlTypeId.0 => "ToolBar",
        x if x == UIA_TreeControlTypeId.0 => "Tree",
        x if x == UIA_TreeItemControlTypeId.0 => "TreeItem",
        x if x == UIA_CustomControlTypeId.0 => "Custom",
        x if x == UIA_GroupControlTypeId.0 => "Group",
        x if x == UIA_DataGridControlTypeId.0 => "DataGrid",
        x if x == UIA_DataItemControlTypeId.0 => "DataItem",
        x if x == UIA_DocumentControlTypeId.0 => "Document",
        x if x == UIA_SplitButtonControlTypeId.0 => "SplitButton",
        x if x == UIA_WindowControlTypeId.0 => "Window",
        x if x == UIA_PaneControlTypeId.0 => "Pane",
        x if x == UIA_HeaderControlTypeId.0 => "Header",
        x if x == UIA_HeaderItemControlTypeId.0 => "HeaderItem",
        x if x == UIA_TableControlTypeId.0 => "Table",
        x if x == UIA_TitleBarControlTypeId.0 => "TitleBar",
        x if x == UIA_ProgressBarControlTypeId.0 => "ProgressBar",
        _ => "Element",
    }
}

fn is_interactive_control_type(id: i32) -> bool {
    matches!(
        id,
        x if x == UIA_ButtonControlTypeId.0
            || x == UIA_EditControlTypeId.0
            || x == UIA_CheckBoxControlTypeId.0
            || x == UIA_ComboBoxControlTypeId.0
            || x == UIA_HyperlinkControlTypeId.0
            || x == UIA_MenuItemControlTypeId.0
            || x == UIA_RadioButtonControlTypeId.0
            || x == UIA_TabItemControlTypeId.0
            || x == UIA_ListItemControlTypeId.0
            || x == UIA_SplitButtonControlTypeId.0
    )
}

fn element_signature(el: &CachedElement) -> String {
    format!("{}|{}|{}|{}", el.value, el.name, el.enabled, el.focused)
}

fn try_uia_invoke(el: &IUIAutomationElement) -> bool {
    unsafe {
        el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .ok()
            .and_then(|p| p.Invoke().ok())
            .is_some()
    }
}

fn try_uia_toggle(el: &IUIAutomationElement) -> bool {
    unsafe {
        el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .ok()
            .and_then(|p| p.Toggle().ok())
            .is_some()
    }
}

fn try_uia_select(el: &IUIAutomationElement) -> bool {
    unsafe {
        el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .ok()
            .and_then(|p| p.Select().ok())
            .is_some()
    }
}

fn try_uia_expand(el: &IUIAutomationElement, expand: bool) -> bool {
    unsafe {
        el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .ok()
            .and_then(|p| if expand { p.Expand().ok() } else { p.Collapse().ok() })
            .is_some()
    }
}

fn try_uia_default_click(el: &IUIAutomationElement) -> bool {
    try_uia_invoke(el) || try_uia_toggle(el) || try_uia_select(el)
}

fn try_uia_set_value(el: &IUIAutomationElement, value: &str) -> bool {
    unsafe {
        el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .ok()
            .and_then(|p| p.SetValue(&BSTR::from(value)).ok())
            .is_some()
    }
}

// ---------------------------------------------------------------------------
// 窗口枚举、进程名与 UIPI 提权检测
// ---------------------------------------------------------------------------

fn enumerate_windows() -> Vec<WindowCandidate> {
    struct State {
        foreground: HWND,
        items: Vec<WindowCandidate>,
    }
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut State);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let mut cloaked: u32 = 0;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return BOOL(1);
        }

        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1);
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 16 || height <= 16 {
            return BOOL(1);
        }

        let title = get_window_title(hwnd);
        if title.is_empty() {
            return BOOL(1);
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return BOOL(1);
        }

        let (exe_name, elevated) = query_process_meta(pid);
        let app_name = exe_name
            .strip_suffix(".exe")
            .or_else(|| exe_name.strip_suffix(".EXE"))
            .unwrap_or(&exe_name)
            .to_string();

        state.items.push(WindowCandidate {
            hwnd,
            pid,
            title,
            exe_name,
            app_name,
            rect: RectPx {
                left: rect.left,
                top: rect.top,
                width,
                height,
            },
            active: hwnd == state.foreground,
            elevated,
        });
        BOOL(1)
    }

    let mut state = State {
        foreground: unsafe { GetForegroundWindow() },
        items: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM((&mut state as *mut State) as isize));
    }
    state.items
}

fn count_pid_windows(pid: u32) -> usize {
    enumerate_windows().into_iter().filter(|w| w.pid == pid).count()
}

fn get_window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let written = GetWindowTextW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..written as usize]).trim().to_string()
    }
}

fn query_process_meta(pid: u32) -> (String, bool) {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return (format!("pid-{pid}"), true);
        };
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let exe = if QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok()
        {
            let full = String::from_utf16_lossy(&buf[..size as usize]);
            Path::new(&full)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or(full)
        } else {
            format!("pid-{pid}")
        };
        let elevated = is_process_handle_elevated(handle);
        let _ = CloseHandle(handle);
        (exe, elevated)
    }
}

fn is_current_process_elevated() -> bool {
    unsafe { is_process_handle_elevated(GetCurrentProcess()) }
}

unsafe fn is_process_handle_elevated(process: HANDLE) -> bool {
    let mut token = HANDLE::default();
    if OpenProcessToken(process, TOKEN_QUERY, &mut token).is_err() {
        return false;
    }
    let mut elevation = TOKEN_ELEVATION::default();
    let mut out_len = 0u32;
    let ok = GetTokenInformation(
        token,
        TokenElevation,
        Some((&mut elevation as *mut TOKEN_ELEVATION).cast::<c_void>()),
        size_of::<TOKEN_ELEVATION>() as u32,
        &mut out_len,
    )
    .is_ok();
    let _ = CloseHandle(token);
    ok && elevation.TokenIsElevated != 0
}

fn window_dpi_scale(hwnd: HWND) -> f64 {
    unsafe {
        let dpi = GetDpiForWindow(hwnd);
        if dpi == 0 {
            1.0
        } else {
            f64::from(dpi) / 96.0
        }
    }
}

// ---------------------------------------------------------------------------
// 窗口截图（PrintWindow PW_RENDERFULLCONTENT 优先，BitBlt 兜底 → PNG）
// ---------------------------------------------------------------------------

fn capture_window_png(
    hwnd: HWND,
    rect: RectPx,
    generation: u64,
) -> Result<ScreenshotOutput, String> {
    let w = rect.width;
    let h = rect.height;
    if w <= 0 || h <= 0 {
        return Err("窗口尺寸为 0，无法截图".to_string());
    }

    let bgra = capture_window_bgra(hwnd, rect)?;
    let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
    for (src, dst) in bgra.chunks_exact(4).zip(rgba.chunks_exact_mut(4)) {
        dst[0] = src[2];
        dst[1] = src[1];
        dst[2] = src[0];
        dst[3] = 255;
    }

    let dir = screenshots_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败：{e}"))?;
    prune_screenshots(&dir);
    let file_path = dir.join(format!("{generation}.png"));
    let file = fs::File::create(&file_path).map_err(|e| format!("写入截图文件失败：{e}"))?;

    let mut encoder = png::Encoder::new(file, w as u32, h as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|e| format!("PNG 编码头失败：{e}"))?;
    writer
        .write_image_data(&rgba)
        .map_err(|e| format!("PNG 写像素失败：{e}"))?;

    Ok(ScreenshotOutput {
        path: file_path.to_string_lossy().to_string(),
        width: w,
        height: h,
        scale: window_dpi_scale(hwnd),
    })
}

fn capture_window_bgra(hwnd: HWND, rect: RectPx) -> Result<Vec<u8>, String> {
    let w = rect.width;
    let h = rect.height;
    unsafe {
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return Err("无法获取屏幕 DC".to_string());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND::default(), screen_dc);
            return Err("无法创建内存 DC".to_string());
        }

        let mut bmi: BITMAPINFO = zeroed();
        bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h; // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let bitmap = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
            .or_else(|_| {
                let bmp = CreateCompatibleBitmap(screen_dc, w, h);
                if bmp.is_invalid() {
                    Err(windows_core::Error::from_win32())
                } else {
                    Ok(bmp)
                }
            })
            .map_err(|e| {
                let _ = DeleteDC(mem_dc);
                ReleaseDC(HWND::default(), screen_dc);
                format!("创建位图失败：{e}")
            })?;

        let old = SelectObject(mem_dc, bitmap);

        // PW_RENDERFULLCONTENT (2) 可正确捕获 DWM / Chrome / Electron / 微信等硬件加速窗口
        let printed = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(2)).as_bool();
        if !printed {
            let _ = BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY);
        }

        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = GetDIBits(
            mem_dc,
            bitmap,
            0,
            h as u32,
            Some(buf.as_mut_ptr().cast::<c_void>()),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        // 如果 PrintWindow 输出全黑（少数受保护或离屏渲染窗口），再用屏幕 BitBlt 兜底一次
        if printed && buf.iter().all(|&b| b == 0) {
            if BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY).is_ok() {
                let _ = GetDIBits(
                    mem_dc,
                    bitmap,
                    0,
                    h as u32,
                    Some(buf.as_mut_ptr().cast::<c_void>()),
                    &mut bmi,
                    DIB_RGB_COLORS,
                );
            }
        }

        SelectObject(mem_dc, old);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND::default(), screen_dc);

        if lines == 0 {
            return Err("GetDIBits 读取截图像素失败".to_string());
        }
        Ok(buf)
    }
}

fn prune_screenshots(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<_> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("png"))
        .filter_map(|e| {
            let mtime = e.metadata().ok()?.modified().ok()?;
            Some((e.path(), mtime))
        })
        .collect();
    files.sort_by(|a, b| b.1.cmp(&a.1));
    for (path, _) in files.into_iter().skip(12) {
        let _ = fs::remove_file(path);
    }
}

// ---------------------------------------------------------------------------
// SendInput 鼠标 / 键盘 / 滚轮 / 拖拽与剪贴板粘贴
// ---------------------------------------------------------------------------

fn virtual_desktop() -> VirtualDesktop {
    unsafe {
        VirtualDesktop {
            left: GetSystemMetrics(SM_XVIRTUALSCREEN),
            top: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        }
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), HelperError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(HelperError::fault(
            "SendInput 被系统拦截（目标窗口可能拥有更高权限或处于安全桌面）",
        ));
    }
    Ok(())
}

fn mouse_move_input(screen_x: i32, screen_y: i32) -> INPUT {
    let (nx, ny) = screen_to_virtual_desktop_abs(virtual_desktop(), screen_x, screen_y);
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: nx,
                dy: ny,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_mouse_click(
    screen_x: i32,
    screen_y: i32,
    button: MouseButton,
    times: u32,
) -> Result<(), HelperError> {
    let (down_flag, up_flag) = match button {
        MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    send_inputs(&[mouse_move_input(screen_x, screen_y)])?;
    thread::sleep(Duration::from_millis(15));
    for i in 0..times {
        let pair = [
            INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: down_flag,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
            INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: up_flag,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
        ];
        send_inputs(&pair)?;
        if i + 1 < times {
            thread::sleep(Duration::from_millis(45));
        }
    }
    Ok(())
}

fn send_mouse_scroll(
    screen_x: i32,
    screen_y: i32,
    direction: ScrollDirection,
    pages: u32,
) -> Result<(), HelperError> {
    send_inputs(&[mouse_move_input(screen_x, screen_y)])?;
    thread::sleep(Duration::from_millis(15));
    let (flag, delta) = match direction {
        ScrollDirection::Up => (MOUSEEVENTF_WHEEL, WHEEL_DELTA * 3 * pages as i32),
        ScrollDirection::Down => (MOUSEEVENTF_WHEEL, -WHEEL_DELTA * 3 * pages as i32),
        ScrollDirection::Right => (MOUSEEVENTF_HWHEEL, WHEEL_DELTA * 3 * pages as i32),
        ScrollDirection::Left => (MOUSEEVENTF_HWHEEL, -WHEEL_DELTA * 3 * pages as i32),
    };
    send_inputs(&[INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: delta as u32,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }])
}

fn send_mouse_drag(start_x: i32, start_y: i32, end_x: i32, end_y: i32) -> Result<(), HelperError> {
    send_inputs(&[mouse_move_input(start_x, start_y)])?;
    thread::sleep(Duration::from_millis(20));
    send_inputs(&[INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_LEFTDOWN,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }])?;

    let steps = 12;
    for step in 1..=steps {
        let t = f64::from(step) / f64::from(steps);
        let cx = (f64::from(start_x) + f64::from(end_x - start_x) * t).round() as i32;
        let cy = (f64::from(start_y) + f64::from(end_y - start_y) * t).round() as i32;
        send_inputs(&[mouse_move_input(cx, cy)])?;
        thread::sleep(Duration::from_millis(15));
    }

    send_inputs(&[INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_LEFTUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }])
}

fn vk_input(vk: u16, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    Default::default()
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_key_chord(chord: &crate::keys::KeyChord) -> Result<(), HelperError> {
    let mut seq = Vec::with_capacity(chord.modifiers.len() * 2 + 2);
    for &m in &chord.modifiers {
        seq.push(vk_input(m, false));
    }
    seq.push(vk_input(chord.key, false));
    seq.push(vk_input(chord.key, true));
    for &m in chord.modifiers.iter().rev() {
        seq.push(vk_input(m, true));
    }
    send_inputs(&seq)
}

fn send_unicode_text(text: &str, delay_ms: u64) -> Result<(), HelperError> {
    for unit in text.encode_utf16() {
        let pair = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
        ];
        send_inputs(&pair)?;
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
    }
    Ok(())
}

fn paste_via_clipboard(text: &str) -> Result<(), HelperError> {
    let previous = read_clipboard_text();
    write_clipboard_text(text)?;
    thread::sleep(Duration::from_millis(20));
    let chord = crate::keys::KeyChord {
        modifiers: vec![VK_CONTROL],
        key: u16::from(b'V'),
    };
    send_key_chord(&chord)?;
    thread::sleep(Duration::from_millis(90));
    if let Some(prev) = previous {
        let _ = write_clipboard_text(&prev);
    }
    Ok(())
}

fn read_clipboard_text() -> Option<String> {
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return None;
        }
        let result = GetClipboardData(u32::from(CF_UNICODETEXT.0)).ok().and_then(|handle| {
            let ptr = GlobalLock(HGLOBAL(handle.0)) as *const u16;
            if ptr.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
                if len > 1_000_000 {
                    break;
                }
            }
            let slice = std::slice::from_raw_parts(ptr, len);
            let text = String::from_utf16_lossy(slice);
            let _ = GlobalUnlock(HGLOBAL(handle.0));
            Some(text)
        });
        let _ = CloseClipboard();
        result
    }
}

fn write_clipboard_text(text: &str) -> Result<(), HelperError> {
    let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = utf16.len() * size_of::<u16>();
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return Err(HelperError::fault("无法打开 Windows 剪贴板"));
        }
        let _ = EmptyClipboard();
        let Ok(mem) = GlobalAlloc(GMEM_MOVEABLE, bytes) else {
            let _ = CloseClipboard();
            return Err(HelperError::fault("GlobalAlloc 分配剪贴板内存失败"));
        };
        let ptr = GlobalLock(mem) as *mut u16;
        if ptr.is_null() {
            let _ = CloseClipboard();
            return Err(HelperError::fault("GlobalLock 失败"));
        }
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        let _ = GlobalUnlock(mem);
        let set_res = SetClipboardData(u32::from(CF_UNICODETEXT.0), HANDLE(mem.0));
        let _ = CloseClipboard();
        set_res.map_err(|e| HelperError::fault(format!("写入剪贴板失败：{e}")))?;
    }
    Ok(())
}
