//! 界面编号元素树格式化与密码框启发式保护（与 macOS `Snapshot.swift` 输出格式保持一致）。

use crate::coords::RectPx;

#[derive(Debug, Clone)]
pub struct ElementSummary {
    pub number: usize,
    pub role: String,
    pub name: String,
    pub automation_id: String,
    pub value: String,
    pub description: String,
    pub enabled: bool,
    pub focused: bool,
    pub is_password: bool,
    pub rect: Option<RectPx>,
    pub indent: usize,
}

/// 清洗并截断单行文本，防止值里的换行或引号撑断「一行一个元素」格式。
pub fn clean_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if out.chars().count() >= max_chars {
            out.push('…');
            break;
        }
        match ch {
            '\n' | '\r' | '\t' => out.push(' '),
            '"' => out.push('\''),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

/// 除 UIA `IsPassword` 属性外，再叠加一层名称/ID 启发式拦截密码框。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn looks_like_password_field(is_password: bool, name: &str, automation_id: &str) -> bool {
    if is_password {
        return true;
    }
    let hay = format!("{} {}", name.to_ascii_lowercase(), automation_id.to_ascii_lowercase());
    hay.contains("password") || hay.contains("passwd") || hay.contains("密码") || hay.contains("口令")
}

/// 渲染单行：`  #12 Button "保存" id=btnSave value="..." enabled=false focused (100,200,80,32)`
pub fn format_element_line(el: &ElementSummary) -> String {
    let indent = "  ".repeat(el.indent);
    let mut parts = vec![format!("{indent}#{} {}", el.number, el.role)];
    let name = clean_text(&el.name, 80);
    let id = clean_text(&el.automation_id, 60);
    let desc = clean_text(&el.description, 80);
    let val = if el.is_password {
        String::from("•••")
    } else {
        clean_text(&el.value, 120)
    };

    if !name.is_empty() {
        parts.push(format!("\"{name}\""));
    }
    if !id.is_empty() && id != name {
        parts.push(format!("id={id}"));
    }
    if !desc.is_empty() && desc != name {
        parts.push(format!("desc=\"{desc}\""));
    }
    if !val.is_empty() && val != name {
        parts.push(format!("value=\"{val}\""));
    }
    if !el.enabled {
        parts.push("enabled=false".to_string());
    }
    if el.focused {
        parts.push("focused".to_string());
    }
    if let Some(r) = el.rect {
        if r.width > 0 && r.height > 0 {
            parts.push(format!("({},{},{},{})", r.left, r.top, r.width, r.height));
        }
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_password_and_escapes_newlines() {
        let el = ElementSummary {
            number: 7,
            role: "Edit".into(),
            name: "登录\n密码".into(),
            automation_id: "pwdInput".into(),
            value: "secret123".into(),
            description: "".into(),
            enabled: true,
            focused: true,
            is_password: true,
            rect: Some(RectPx {
                left: 10,
                top: 20,
                width: 200,
                height: 32,
            }),
            indent: 1,
        };
        let line = format_element_line(&el);
        assert!(line.contains("#7 Edit \"登录 密码\""));
        assert!(line.contains("value=\"•••\""));
        assert!(!line.contains("secret123"));
        assert!(line.contains("focused (10,20,200,32)"));
    }
}
