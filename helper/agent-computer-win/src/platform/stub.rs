//! 非 Windows 宿主的桩后端：仅用于在 macOS / Linux 上跑 `cargo test` 及 `--stdio` 协议测试。

use serde_json::{json, Value};
use std::time::Instant;

use crate::error::HelperError;
use crate::platform::{
    AppInfo, ClickTarget, MouseButton, ObserveOutput, PlatformBackend, ScrollDirection,
};
use crate::settings::HelperSettings;

#[derive(Default)]
pub struct StubBackend {
    generation: u64,
}

impl PlatformBackend for StubBackend {
    fn init_process(&mut self) {}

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
            "uipiRestricted": true,
        })
    }

    fn find_apps(&mut self) -> Result<Vec<AppInfo>, HelperError> {
        Ok(Vec::new())
    }

    fn observe_app(
        &mut self,
        app_query: &str,
        _full_tree: bool,
        _preferred_window: Option<&str>,
        _include_screenshot: bool,
        _settings: &HelperSettings,
    ) -> Result<ObserveOutput, HelperError> {
        self.generation += 1;
        Err(HelperError::not_supported(format!(
            "当前在非 Windows 宿主运行桩后端，无法实际观察窗口：{app_query}"
        )))
    }

    fn click_at(
        &mut self,
        _app_query: &str,
        _target: ClickTarget,
        _button: MouseButton,
        _click_times: u32,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn write_text(
        &mut self,
        _app_query: &str,
        _text: &str,
        _element_number: Option<usize>,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn fill_value(
        &mut self,
        _app_query: &str,
        _element_number: usize,
        _value: &str,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn send_keys(
        &mut self,
        _app_query: &str,
        _key: &str,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn paste_text(
        &mut self,
        _app_query: &str,
        _text: &str,
        _format: Option<&str>,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn scroll_view(
        &mut self,
        _app_query: &str,
        _target: ClickTarget,
        _direction: ScrollDirection,
        _pages: u32,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn drag_item(
        &mut self,
        _app_query: &str,
        _start_x: f64,
        _start_y: f64,
        _end_x: f64,
        _end_y: f64,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn invoke_action(
        &mut self,
        _app_query: &str,
        _element_number: usize,
        _action_name: &str,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn app_commands(&mut self, _app_query: &str) -> Result<Value, HelperError> {
        Ok(json!({ "commands": [] }))
    }

    fn run_command(
        &mut self,
        _app_query: &str,
        _path: &[String],
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn wait_for(
        &mut self,
        _app_query: &str,
        _until: &str,
        _text: Option<&str>,
        _element_number: Option<usize>,
        _timeout_ms: u64,
        _deadline: Instant,
        _settings: &HelperSettings,
    ) -> Result<Value, HelperError> {
        Err(HelperError::not_supported("仅在 Windows 上执行原生操作"))
    }

    fn finish_turn(&mut self) {}
}
