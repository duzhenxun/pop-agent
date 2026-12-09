//! 平台后端抽象：Windows 使用 `win.rs`（COM UIA + PrintWindow + SendInput）；
//! 非 Windows 宿主提供 `stub.rs` 用于本地协议单测与 Node `HelperClient` 端到端验证。

use serde::Serialize;
use serde_json::Value;
use std::time::Instant;

use crate::coords::RectPx;
use crate::error::HelperError;
use crate::settings::HelperSettings;

#[cfg(windows)]
mod win;
#[cfg(windows)]
pub use win::WindowsBackend as NativeBackend;

#[cfg(not(windows))]
mod stub;
#[cfg(not(windows))]
pub use stub::StubBackend as NativeBackend;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub bundle_id: String,
    pub pid: u32,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elevated: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotOutput {
    pub path: String,
    pub width: i32,
    pub height: i32,
    pub scale: f64,
}

#[derive(Debug, Clone)]
pub struct ObserveOutput {
    pub app: AppInfo,
    pub generation: u64,
    pub element_count: usize,
    pub text: String,
    pub window_rect: Option<RectPx>,
    pub dpi_scale: f64,
    pub vision_fallback_recommended: bool,
    pub screenshot: Option<Result<ScreenshotOutput, String>>,
}

#[derive(Debug, Clone)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum ClickTarget {
    Element(usize),
    Point { x: f64, y: f64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

pub trait PlatformBackend {
    fn init_process(&mut self);

    fn platform_name(&self) -> &'static str;

    fn capabilities_json(&self) -> Value;

    fn permissions_json(&self) -> Value;

    fn find_apps(&mut self) -> Result<Vec<AppInfo>, HelperError>;

    fn observe_app(
        &mut self,
        app_query: &str,
        full_tree: bool,
        preferred_window: Option<&str>,
        include_screenshot: bool,
        settings: &HelperSettings,
    ) -> Result<ObserveOutput, HelperError>;

    fn click_at(
        &mut self,
        app_query: &str,
        target: ClickTarget,
        button: MouseButton,
        click_times: u32,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn write_text(
        &mut self,
        app_query: &str,
        text: &str,
        element_number: Option<usize>,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn fill_value(
        &mut self,
        app_query: &str,
        element_number: usize,
        value: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn send_keys(
        &mut self,
        app_query: &str,
        key: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn paste_text(
        &mut self,
        app_query: &str,
        text: &str,
        format: Option<&str>,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn scroll_view(
        &mut self,
        app_query: &str,
        target: ClickTarget,
        direction: ScrollDirection,
        pages: u32,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn drag_item(
        &mut self,
        app_query: &str,
        start_x: f64,
        start_y: f64,
        end_x: f64,
        end_y: f64,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn invoke_action(
        &mut self,
        app_query: &str,
        element_number: usize,
        action_name: &str,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn app_commands(&mut self, app_query: &str) -> Result<Value, HelperError>;

    fn run_command(
        &mut self,
        app_query: &str,
        path: &[String],
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn wait_for(
        &mut self,
        app_query: &str,
        until: &str,
        text: Option<&str>,
        element_number: Option<usize>,
        timeout_ms: u64,
        deadline: Instant,
        settings: &HelperSettings,
    ) -> Result<Value, HelperError>;

    fn finish_turn(&mut self);
}
