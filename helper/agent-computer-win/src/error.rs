//! 错误模型：与 macOS `Support.swift` 和 `server/computer/helper-client.ts` 对齐。

use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub struct HelperError {
    pub name: String,
    pub message: String,
    pub retryable: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl HelperError {
    pub fn new(name: impl Into<String>, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
            retryable,
        }
    }

    pub fn bad_args(message: impl Into<String>) -> Self {
        Self::new("badArguments", message, false)
    }

    pub fn not_supported(message: impl Into<String>) -> Self {
        Self::new("notSupported", message, false)
    }

    pub fn app_missing(message: impl Into<String>) -> Self {
        Self::new("appMissing", message, false)
    }

    pub fn elevated_target(message: impl Into<String>) -> Self {
        Self::new("elevatedTarget", message, false)
    }

    pub fn password_protected(message: impl Into<String>) -> Self {
        Self::new("passwordProtected", message, false)
    }

    pub fn user_active(message: impl Into<String>) -> Self {
        Self::new("userActive", message, true)
    }

    pub fn timed_out(message: impl Into<String>) -> Self {
        Self::new("timedOut", message, true)
    }

    pub fn fault(message: impl Into<String>) -> Self {
        Self::new("helperFault", message, false)
    }

    pub fn code(&self) -> i64 {
        match self.name.as_str() {
            "badArguments" => -32602,
            "noSuchMethod" => -32601,
            "accessMissing" => 4010,
            "elevatedTarget" => 4011,
            "passwordProtected" => 4012,
            "appMissing" => 4013,
            "notSupported" => 4014,
            "timedOut" => 4015,
            "userActive" | "userTookOver" => 4016,
            _ => -32603,
        }
    }

    pub fn to_jsonrpc_error(&self, id: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": self.code(),
                "message": self.message,
                "data": {
                    "name": self.name,
                    "retryable": self.retryable,
                }
            }
        })
    }
}

impl std::fmt::Display for HelperError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.name, self.message)
    }
}

impl std::error::Error for HelperError {}
