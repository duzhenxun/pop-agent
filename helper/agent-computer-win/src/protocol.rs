//! `turbo-1` JSON-RPC 2.0 协议分发层（与 macOS `Protocol.swift` 保持字段与语义完全一致）。

use serde_json::{json, Value};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::error::HelperError;
use crate::platform::{ClickTarget, MouseButton, PlatformBackend, ScrollDirection};
use crate::settings::HelperSettings;

pub const API_VERSION: &str = "turbo-1";
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct Dispatcher<B: PlatformBackend> {
    backend: B,
    settings: HelperSettings,
}

impl<B: PlatformBackend> Dispatcher<B> {
    pub fn new(mut backend: B) -> Self {
        backend.init_process();
        Self {
            backend,
            settings: HelperSettings::load(),
        }
    }

    pub fn handle_message(&mut self, message: Value) -> Value {
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let params = message
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        match self.execute(method, &Value::Object(params)) {
            Ok(result) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result,
            }),
            Err(err) => err.to_jsonrpc_error(id),
        }
    }

    fn execute(&mut self, method: &str, params: &Value) -> Result<Value, HelperError> {
        match method {
            "hello" => self.hello(params),
            "request" => self.request(params),
            _ => Err(HelperError::new(
                "noSuchMethod",
                format!("不认识的方法：{method}"),
                false,
            )),
        }
    }

    fn hello(&self, params: &Value) -> Result<Value, HelperError> {
        let client_ver = params
            .get("clientApiVersion")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if client_ver != API_VERSION {
            return Err(HelperError::new(
                "protocolMismatch",
                format!("客户端 API 版本是 {client_ver}，Agent Computer 只支持 {API_VERSION}"),
                false,
            ));
        }
        Ok(json!({
            "serverApiVersion": API_VERSION,
            "helperVersion": format!("{HELPER_VERSION}-win"),
            "pid": std::process::id(),
            "platform": self.backend.platform_name(),
            "permissions": self.backend.permissions_json(),
            "capabilities": self.backend.capabilities_json(),
        }))
    }

    fn request(&mut self, params: &Value) -> Result<Value, HelperError> {
        let req_type = params
            .get("requestType")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let payload = params.get("payload").unwrap_or(&Value::Null);
        let deadline = deadline_from(params);

        match req_type {
            "findApps" => {
                let apps = self.backend.find_apps()?;
                Ok(json!({ "apps": apps }))
            }
            "accessStatus" | "requestAccess" => Ok(self.backend.permissions_json()),
            "observeApp" => self.observe_app(payload),
            "act" => self.act(payload),
            "appCommands" => {
                let app = require_str(payload, "app", "应用名")?;
                self.backend.app_commands(app)
            }
            "waitFor" => self.wait_for(payload, deadline),
            "previewPanel" => {
                let show = payload.get("show").and_then(Value::as_bool).unwrap_or(false);
                Ok(json!({ "ok": true, "show": show }))
            }
            "settingsChanged" => {
                self.settings = HelperSettings::load();
                Ok(json!({
                    "ok": true,
                    "preview": self.settings.preview_enabled,
                    "pointer": self.settings.pointer_enabled,
                }))
            }
            "finishTurn" => {
                self.backend.finish_turn();
                Ok(json!({ "ok": true }))
            }
            "asr.status" => Ok(json!({
                "authorized": false,
                "locale": "",
                "onDevice": false,
                "message": "Windows 驱动暂未内置离线语音识别",
            })),
            _ => Err(HelperError::new(
                "noSuchMethod",
                format!("不支持的 requestType：{req_type}"),
                false,
            )),
        }
    }

    fn observe_app(&mut self, payload: &Value) -> Result<Value, HelperError> {
        let app = require_str(payload, "app", "应用名")?;
        let full_tree = payload
            .get("fullTree")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let preferred_window = payload.get("window").and_then(Value::as_str);
        let include_screenshot = payload
            .get("includeScreenshot")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let out = self.backend.observe_app(
            app,
            full_tree,
            preferred_window,
            include_screenshot,
            &self.settings,
        )?;

        let mut map = serde_json::Map::new();
        map.insert("app".into(), serde_json::to_value(&out.app).unwrap_or(Value::Null));
        map.insert("generation".into(), json!(out.generation));
        map.insert("elementCount".into(), json!(out.element_count));
        map.insert("text".into(), json!(out.text));
        map.insert("dpiScale".into(), json!(out.dpi_scale));
        map.insert("coordinateSpace".into(), json!("screenshot-pixels"));
        if let Some(rect) = out.window_rect {
            map.insert(
                "windowRect".into(),
                json!({ "left": rect.left, "top": rect.top, "width": rect.width, "height": rect.height }),
            );
        }
        map.insert(
            "visionFallbackRecommended".into(),
            json!(out.vision_fallback_recommended),
        );
        if let Some(shot_res) = out.screenshot {
            match shot_res {
                Ok(shot) => {
                    map.insert(
                        "screenshot".into(),
                        serde_json::to_value(shot).unwrap_or(Value::Null),
                    );
                }
                Err(reason) => {
                    map.insert("screenshot".into(), json!({ "error": reason }));
                }
            }
        }
        Ok(Value::Object(map))
    }

    fn act(&mut self, payload: &Value) -> Result<Value, HelperError> {
        let app = require_str(payload, "app", "应用名")?;
        let step = payload
            .get("step")
            .and_then(Value::as_object)
            .ok_or_else(|| HelperError::bad_args("act 需要 step 对象"))?;
        let step_val = Value::Object(step.clone());
        let kind = require_str(&step_val, "type", "step.type")?;

        match kind {
            "clickAt" => {
                let target = parse_target(&step_val)?;
                let button = match step_val.get("button").and_then(Value::as_str).unwrap_or("left") {
                    "right" => MouseButton::Right,
                    "middle" => MouseButton::Middle,
                    _ => MouseButton::Left,
                };
                let times = step_val
                    .get("clickTimes")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .clamp(1, 3) as u32;
                self.backend.click_at(app, target, button, times, &self.settings)
            }
            "writeText" => {
                let text = require_str(&step_val, "text", "text")?;
                let element = step_val
                    .get("elementNumber")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                self.backend.write_text(app, text, element, &self.settings)
            }
            "fillValue" => {
                let element = step_val
                    .get("elementNumber")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| HelperError::bad_args("fillValue 需要 elementNumber"))?
                    as usize;
                let value = step_val
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HelperError::bad_args("fillValue 需要 value"))?;
                self.backend.fill_value(app, element, value, &self.settings)
            }
            "sendKeys" | "pressKeys" => {
                let key = require_str(&step_val, "key", "key")?;
                self.backend.send_keys(app, key, &self.settings)
            }
            "pasteText" => {
                let text = require_str(&step_val, "text", "text")?;
                let format = step_val.get("format").and_then(Value::as_str);
                self.backend.paste_text(app, text, format, &self.settings)
            }
            "scrollView" => {
                let target = parse_target(&step_val)?;
                let direction = match require_str(&step_val, "direction", "direction")? {
                    "up" => ScrollDirection::Up,
                    "down" => ScrollDirection::Down,
                    "left" => ScrollDirection::Left,
                    "right" => ScrollDirection::Right,
                    other => {
                        return Err(HelperError::bad_args(format!(
                            "方向必须是 up/down/left/right（收到 {other}）"
                        )))
                    }
                };
                let pages = step_val
                    .get("pages")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .clamp(1, 20) as u32;
                self.backend
                    .scroll_view(app, target, direction, pages, &self.settings)
            }
            "dragItem" => {
                let sx = require_f64(&step_val, "startX")?;
                let sy = require_f64(&step_val, "startY")?;
                let ex = require_f64(&step_val, "endX")?;
                let ey = require_f64(&step_val, "endY")?;
                self.backend
                    .drag_item(app, sx, sy, ex, ey, &self.settings)
            }
            "invokeAction" => {
                let element = step_val
                    .get("elementNumber")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| HelperError::bad_args("invokeAction 需要 elementNumber"))?
                    as usize;
                let name = require_str(&step_val, "name", "name")?;
                self.backend
                    .invoke_action(app, element, name, &self.settings)
            }
            "runCommand" => {
                let path: Vec<String> = step_val
                    .get("path")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToString::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                if path.is_empty() {
                    return Err(HelperError::bad_args("runCommand 需要 path 数组"));
                }
                self.backend.run_command(app, &path, &self.settings)
            }
            _ => Err(HelperError::not_supported(format!("不支持的动作 {kind}"))),
        }
    }

    fn wait_for(&mut self, payload: &Value, deadline: Instant) -> Result<Value, HelperError> {
        let app = require_str(payload, "app", "应用名")?;
        let until = require_str(payload, "until", "until")?;
        let text = payload.get("text").and_then(Value::as_str);
        let element = payload
            .get("elementNumber")
            .and_then(Value::as_u64)
            .map(|v| v as usize);
        let timeout_ms = payload
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(10_000)
            .clamp(200, 60_000);
        self.backend
            .wait_for(app, until, text, element, timeout_ms, deadline, &self.settings)
    }
}

fn require_str<'a>(obj: &'a Value, key: &str, label: &str) -> Result<&'a str, HelperError> {
    let val = obj
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default();
    if val.is_empty() {
        return Err(HelperError::bad_args(format!("缺少参数：{label}")));
    }
    Ok(val)
}

fn require_f64(obj: &Value, key: &str) -> Result<f64, HelperError> {
    obj.get(key)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .ok_or_else(|| HelperError::bad_args(format!("缺少合法数值参数：{key}")))
}

fn parse_target(step: &Value) -> Result<ClickTarget, HelperError> {
    if let Some(el) = step.get("elementNumber").and_then(Value::as_u64) {
        return Ok(ClickTarget::Element(el as usize));
    }
    if let (Some(x), Some(y)) = (
        step.get("x").and_then(Value::as_f64),
        step.get("y").and_then(Value::as_f64),
    ) {
        if x.is_finite() && y.is_finite() {
            return Ok(ClickTarget::Point { x, y });
        }
    }
    Err(HelperError::bad_args(
        "请指定 elementNumber，或同时指定 x 与 y（截图像素坐标）",
    ))
}

fn deadline_from(params: &Value) -> Instant {
    let fallback = Instant::now() + Duration::from_secs(120);
    let Some(target_ms) = params.get("deadlineUnixMillis").and_then(Value::as_u64) else {
        return fallback;
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if target_ms <= now_ms {
        return Instant::now();
    }
    let remain = target_ms.saturating_sub(now_ms).min(300_000);
    Instant::now() + Duration::from_millis(remain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::NativeBackend;

    #[test]
    fn hello_handshake_validates_version_and_reports_win32_capabilities() {
        let mut dispatcher = Dispatcher::new(NativeBackend::default());
        let ok = dispatcher.handle_message(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "hello",
            "params": { "clientApiVersion": "turbo-1", "clientName": "pop-agent" }
        }));
        assert_eq!(ok["result"]["serverApiVersion"], "turbo-1");
        assert_eq!(ok["result"]["platform"], "win32");
        assert_eq!(ok["result"]["permissions"]["requiresPrivacyGrants"], false);
        assert_eq!(ok["result"]["capabilities"]["uia"], true);
        assert_eq!(ok["result"]["capabilities"]["visionFallback"], true);

        let mismatch = dispatcher.handle_message(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "hello",
            "params": { "clientApiVersion": "wrong-99" }
        }));
        assert_eq!(mismatch["error"]["data"]["name"], "protocolMismatch");
    }
}
