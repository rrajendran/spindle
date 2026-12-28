//! Native shell integration: window effects, menu bar, tray.

use crate::config::{Settings, THEMES};
use tauri::{
    menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

pub const TRAY_ID: &str = "main";

pub fn apply_window_effects(win: &tauri::WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
        apply_vibrancy(win, NSVisualEffectMaterial::HudWindow, None, Some(18.0)).is_ok()
    }
    #[cfg(target_os = "windows")]
    {
        use window_vibrancy::{apply_acrylic, apply_mica};
        apply_mica(win, None).is_ok() || apply_acrylic(win, Some((18, 18, 18, 80))).is_ok()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = win;
        false
    }
}

pub fn show_main(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn hide_to_tray(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

pub fn set_tray_mode(app: &AppHandle, enabled: bool) {
    if let Some(t) = app.tray_by_id(TRAY_ID) {
        let _ = t.set_visible(enabled);
    }
    if !enabled {
        show_main(app);
    }
}

pub fn emit_menu(app: &AppHandle, id: &str) {
    if id == "tray-show" {
        return show_main(app);
    }
    if id == "quit" {
        return app.exit(0);
    }
    if id.starts_with("tray-") {
        show_main(app);
    }
    let id = id.strip_prefix("tray-").unwrap_or(id);
    let _ = app.emit("menu", id);
}

pub fn build_tray(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "tray-show", "Show Spindle", true, None::<&str>)?,
            &MenuItem::with_id(app, "tray-find", "Find…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "tray-settings", "Settings…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit Spindle", true, None::<&str>)?,
        ],
    )?;

    let mut b = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Spindle")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }

    let tray = b.build(app)?;
    tray.set_visible(visible)?;
    Ok(())
}

pub fn build_menu(app: &AppHandle, s: &Settings) -> tauri::Result<()> {
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "find", "Find…", true, Some("CmdOrCtrl+F"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
        ],
    )?;

    let mut theme_items = Vec::new();
    for (id, name) in THEMES {
        let checked = s.theme == *id;
        let label = if checked {
            format!("✓ {name}")
        } else {
            format!("   {name}")
        };
        theme_items.push(MenuItem::with_id(
            app,
            format!("theme-{id}"),
            label,
            true,
            None::<&str>,
        )?);
    }

    let theme_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = theme_items
        .iter()
        .map(|item| item as &dyn IsMenuItem<tauri::Wry>)
        .collect();
    let theme_menu = Submenu::with_items(app, "Theme", true, &theme_refs)?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &theme_menu,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "toggle-sidebar",
                "Toggle Sidebar",
                true,
                Some("CmdOrCtrl+B"),
            )?,
        ],
    )?;

    let help_menu = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(
                app,
                "check-updates",
                "Check for Updates…",
                true,
                None::<&str>,
            )?,
            &MenuItem::with_id(app, "about", "About Spindle", true, None::<&str>)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let menu = Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                "Spindle",
                true,
                &[
                    &MenuItem::with_id(app, "about", "About Spindle", true, None::<&str>)?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::show_all(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?,
            &file_menu,
            // macOS only delivers Cmd+A/C/V/X/Z to text boxes through these items.
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &view_menu,
            &help_menu,
        ],
    )?;

    #[cfg(not(target_os = "macos"))]
    let menu = Menu::with_items(app, &[&file_menu, &view_menu, &help_menu])?;

    app.set_menu(menu)?;
    Ok(())
}
