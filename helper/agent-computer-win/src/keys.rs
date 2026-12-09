//! 组合键字符串解析（如 `ctrl+s`、`ctrl+shift+Tab`、`Return`、`alt+F4`、`mod+f`）→ Windows 虚拟键码 (`VK_*`)。

use crate::error::HelperError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyChord {
    pub modifiers: Vec<u16>,
    pub key: u16,
}

// 常用 Windows Virtual-Key 常量（与 WinUser.h 一致，跨平台单测无需依赖 windows crate）
pub const VK_BACK: u16 = 0x08;
pub const VK_TAB: u16 = 0x09;
pub const VK_RETURN: u16 = 0x0D;
pub const VK_SHIFT: u16 = 0x10;
pub const VK_CONTROL: u16 = 0x11;
pub const VK_MENU: u16 = 0x12; // Alt
pub const VK_ESCAPE: u16 = 0x1B;
pub const VK_SPACE: u16 = 0x20;
pub const VK_PRIOR: u16 = 0x21; // PageUp
pub const VK_NEXT: u16 = 0x22; // PageDown
pub const VK_END: u16 = 0x23;
pub const VK_HOME: u16 = 0x24;
pub const VK_LEFT: u16 = 0x25;
pub const VK_UP: u16 = 0x26;
pub const VK_RIGHT: u16 = 0x27;
pub const VK_DOWN: u16 = 0x28;
pub const VK_INSERT: u16 = 0x2D;
pub const VK_DELETE: u16 = 0x2E;
pub const VK_LWIN: u16 = 0x5B;
pub const VK_F1: u16 = 0x70;
pub const VK_OEM_1: u16 = 0xBA; // ;:
pub const VK_OEM_PLUS: u16 = 0xBB; // =+
pub const VK_OEM_COMMA: u16 = 0xBC; // ,<
pub const VK_OEM_MINUS: u16 = 0xBD; // -_
pub const VK_OEM_PERIOD: u16 = 0xBE; // .>
pub const VK_OEM_2: u16 = 0xBF; // /?
pub const VK_OEM_3: u16 = 0xC0; // `~
pub const VK_OEM_4: u16 = 0xDB; // [{
pub const VK_OEM_5: u16 = 0xDC; // \|
pub const VK_OEM_6: u16 = 0xDD; // ]}
pub const VK_OEM_7: u16 = 0xDE; // '"

pub fn parse_chord(raw: &str) -> Result<KeyChord, HelperError> {
    let parts: Vec<&str> = raw
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return Err(HelperError::bad_args("组合键不能为空"));
    }

    let mut modifiers = Vec::new();
    let (mods, key_token) = parts.split_at(parts.len() - 1);
    for m in mods {
        let vk = parse_modifier(m)
            .ok_or_else(|| HelperError::bad_args(format!("不认识的修饰键：{m}")))?;
        if !modifiers.contains(&vk) {
            modifiers.push(vk);
        }
    }

    let key = parse_key(key_token[0])
        .ok_or_else(|| HelperError::bad_args(format!("不认识的按键：{}", key_token[0])))?;
    Ok(KeyChord { modifiers, key })
}

fn parse_modifier(token: &str) -> Option<u16> {
    match token.to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "mod" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "option" | "opt" => Some(VK_MENU),
        "win" | "meta" | "super" | "cmd" | "command" => Some(VK_LWIN),
        _ => None,
    }
}

fn parse_key(token: &str) -> Option<u16> {
    let lower = token.to_ascii_lowercase();
    if lower.len() == 1 {
        let b = lower.as_bytes()[0];
        if b.is_ascii_lowercase() {
            return Some(u16::from(b.to_ascii_uppercase()));
        }
        if b.is_ascii_digit() {
            return Some(u16::from(b));
        }
        return match b as char {
            '-' => Some(VK_OEM_MINUS),
            '=' => Some(VK_OEM_PLUS),
            ',' => Some(VK_OEM_COMMA),
            '.' => Some(VK_OEM_PERIOD),
            '/' => Some(VK_OEM_2),
            ';' => Some(VK_OEM_1),
            '\'' => Some(VK_OEM_7),
            '[' => Some(VK_OEM_4),
            ']' => Some(VK_OEM_6),
            '\\' => Some(VK_OEM_5),
            '`' => Some(VK_OEM_3),
            ' ' => Some(VK_SPACE),
            _ => None,
        };
    }

    if let Some(num) = lower.strip_prefix('f') {
        if let Ok(n) = num.parse::<u16>() {
            if (1..=24).contains(&n) {
                return Some(VK_F1 + n - 1);
            }
        }
    }

    match lower.as_str() {
        "return" | "enter" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "esc" | "escape" => Some(VK_ESCAPE),
        "space" => Some(VK_SPACE),
        "backspace" | "back" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "insert" | "ins" => Some(VK_INSERT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" | "pgup" => Some(VK_PRIOR),
        "pagedown" | "pgdn" => Some(VK_NEXT),
        "left" | "arrowleft" => Some(VK_LEFT),
        "right" | "arrowright" => Some(VK_RIGHT),
        "up" | "arrowup" => Some(VK_UP),
        "down" | "arrowdown" => Some(VK_DOWN),
        "win" | "meta" | "super" => Some(VK_LWIN),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_and_cross_platform_chords() {
        let save = parse_chord("mod+s").unwrap();
        assert_eq!(save.modifiers, vec![VK_CONTROL]);
        assert_eq!(save.key, u16::from(b'S'));

        let close = parse_chord("alt+F4").unwrap();
        assert_eq!(close.modifiers, vec![VK_MENU]);
        assert_eq!(close.key, VK_F1 + 3);

        let ret = parse_chord("Return").unwrap();
        assert!(ret.modifiers.is_empty());
        assert_eq!(ret.key, VK_RETURN);
    }
}
