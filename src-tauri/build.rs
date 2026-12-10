fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "desktop_zoom",
                "desktop_open_url",
                "desktop_show_upgrade_dialog",
                "desktop_sync_menu_shortcuts",
                "desktop_set_window_title",
                "desktop_update_status",
                "desktop_check_update",
                "desktop_install_and_restart",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
