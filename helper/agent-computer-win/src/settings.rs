//! 读取与 `server/computer/settings.ts` 共享的 `settings.json` 与 `allow-protected.txt`。

use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct HelperSettings {
    pub activate_target: bool,
    pub borrow_front: bool,
    pub preview_enabled: bool,
    pub watermark_enabled: bool,
    pub pointer_enabled: bool,
    pub pointer_speed: f64,
    pub typing_key_delay_ms: u64,
    pub unprotected_apps: Vec<String>,
}

impl Default for HelperSettings {
    fn default() -> Self {
        Self {
            activate_target: false,
            borrow_front: true,
            preview_enabled: true,
            watermark_enabled: true,
            pointer_enabled: true,
            pointer_speed: 1.0,
            typing_key_delay_ms: 12,
            unprotected_apps: Vec::new(),
        }
    }
}

/// 数据目录：Windows 落到 `%LOCALAPPDATA%\AgentComputer`，其它平台退回 `$HOME/.config/AgentComputer`。
pub fn support_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let trimmed = local.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("AgentComputer");
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Local")
                .join("AgentComputer");
        }
        PathBuf::from(".").join("AgentComputer")
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("AgentComputer");
            }
        }
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        PathBuf::from(home).join(".config").join("AgentComputer")
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn screenshots_dir() -> PathBuf {
    support_dir().join("screenshots")
}

impl HelperSettings {
    pub fn load() -> Self {
        let mut settings = Self::default();
        let dir = support_dir();
        if let Ok(raw) = fs::read_to_string(dir.join("settings.json")) {
            if let Ok(root) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(v) = root.pointer("/focus/activateTarget").and_then(|v| v.as_bool()) {
                    settings.activate_target = v;
                }
                if let Some(v) = root.pointer("/focus/borrowFront").and_then(|v| v.as_bool()) {
                    settings.borrow_front = v;
                }
                if let Some(v) = root.pointer("/preview/enabled").and_then(|v| v.as_bool()) {
                    settings.preview_enabled = v;
                }
                if let Some(v) = root.pointer("/watermark/enabled").and_then(|v| v.as_bool()) {
                    settings.watermark_enabled = v;
                }
                if let Some(v) = root.pointer("/pointer/enabled").and_then(|v| v.as_bool()) {
                    settings.pointer_enabled = v;
                }
                if let Some(v) = root.pointer("/pointer/speed").and_then(|v| v.as_f64()) {
                    settings.pointer_speed = v.clamp(0.25, 4.0);
                }
                if let Some(v) = root.pointer("/typing/keyDelayMs").and_then(|v| v.as_u64()) {
                    settings.typing_key_delay_ms = v.clamp(0, 200);
                }
            }
        }
        if let Ok(raw) = fs::read_to_string(dir.join("allow-protected.txt")) {
            let mut list = Vec::new();
            for line in raw.lines() {
                let active = line.split('#').next().unwrap_or("");
                for item in active.split(',') {
                    let id = item.trim();
                    if !id.is_empty() && !list.iter().any(|x: &String| x.eq_ignore_ascii_case(id)) {
                        list.push(id.to_string());
                    }
                }
            }
            settings.unprotected_apps = list;
        }
        settings
    }
}
