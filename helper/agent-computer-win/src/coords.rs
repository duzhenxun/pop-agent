//! PerMonitorAwareV2 多显示器无损坐标换算：
//!   1. 截图像素坐标 `(img_x, img_y)` → 屏幕物理像素 `(screen_x, screen_y)`；
//!   2. 屏幕物理像素 → Win32 `SendInput` 虚拟桌面归一化坐标 `[0, 65535]`（兼容多屏与负坐标副屏）。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RectPx {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

impl RectPx {
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn center(&self) -> (i32, i32) {
        (self.left + self.width / 2, self.top + self.height / 2)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VirtualDesktop {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// 将截图像素坐标 `(img_x, img_y)` 换算为屏幕物理坐标 `(screen_x, screen_y)`。
/// 即使截图经过缩放（`image_w != window.width`），也会按比例无损还原。
pub fn screenshot_to_screen(
    window: RectPx,
    image_w: i32,
    image_h: i32,
    img_x: f64,
    img_y: f64,
) -> (i32, i32) {
    let scale_x = if image_w > 0 && window.width > 0 {
        f64::from(window.width) / f64::from(image_w)
    } else {
        1.0
    };
    let scale_y = if image_h > 0 && window.height > 0 {
        f64::from(window.height) / f64::from(image_h)
    } else {
        1.0
    };
    let sx = f64::from(window.left) + img_x * scale_x;
    let sy = f64::from(window.top) + img_y * scale_y;
    (sx.round() as i32, sy.round() as i32)
}

/// 将物理屏幕坐标映射为 Win32 `SendInput(MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)` 所需的 `0..=65535`。
pub fn screen_to_virtual_desktop_abs(
    desktop: VirtualDesktop,
    screen_x: i32,
    screen_y: i32,
) -> (i32, i32) {
    let denom_x = (desktop.width - 1).max(1) as f64;
    let denom_y = (desktop.height - 1).max(1) as f64;
    let nx = (((screen_x - desktop.left) as f64) * 65535.0 / denom_x).round();
    let ny = (((screen_y - desktop.top) as f64) * 65535.0 / denom_y).round();
    (nx.clamp(0.0, 65535.0) as i32, ny.clamp(0.0, 65535.0) as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_screenshot_pixels_with_150_percent_dpi_accurately() {
        // 窗口在副屏 (-1200, 100)，物理尺寸 1500x900；若截图缩放到 1000x600
        let win = RectPx {
            left: -1200,
            top: 100,
            width: 1500,
            height: 900,
        };
        let (sx, sy) = screenshot_to_screen(win, 1000, 600, 200.0, 300.0);
        assert_eq!((sx, sy), (-900, 550));
    }

    #[test]
    fn maps_multi_monitor_negative_coordinates_to_sendinput_space() {
        let desk = VirtualDesktop {
            left: -1920,
            top: 0,
            width: 3840,
            height: 1080,
        };
        assert_eq!(screen_to_virtual_desktop_abs(desk, -1920, 0), (0, 0));
        assert_eq!(screen_to_virtual_desktop_abs(desk, 1919, 1079), (65535, 65535));
        let (mid_x, mid_y) = screen_to_virtual_desktop_abs(desk, 0, 540);
        assert!((mid_x - 32776).abs() <= 20);
        assert!((mid_y - 32798).abs() <= 40);
    }
}
