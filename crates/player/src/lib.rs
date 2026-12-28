//! The Spindle music player and library manager, used by the Spindle app.

pub mod commands;
pub mod config;
pub mod extras;
pub mod import;
pub mod lastfm;
pub mod library;
pub mod metadata;
pub mod player;
pub mod scanner;
pub mod shell;
mod stats;
mod sync;
mod tags;
mod update;
pub mod watcher;

use config::SettingsStore;
use library::Library;
use player::Player;
use scanner::Scanner;
use std::{path::PathBuf, sync::Mutex};
use tauri::{Manager, WindowEvent};
use watcher::LibraryWatcher;

pub struct AppState {
    pub settings: SettingsStore,
    /// Where "Copy to Library" puts songs.
    pub music_dir: PathBuf,
    pub http_client: reqwest::Client,
    pub native_glass: Mutex<bool>,
    pub library: Library,
    pub player: Player,
    pub scanner: Scanner,
    pub watcher: Mutex<LibraryWatcher>,
}

/// The music folder used unless another was chosen. Earlier versions saved to
/// "Saavn", so that folder is kept where it already exists.
fn default_music_dir() -> PathBuf {
    let base = dirs::audio_dir()
        .or_else(dirs::download_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let earlier = base.join("Saavn");
    if earlier.is_dir() {
        earlier
    } else {
        base.join("Spindle")
    }
}

/// Starts the player. The app passes its own `tauri::generate_context!()`.
pub fn run(context: tauri::Context) {
    let debug = cfg!(debug_assertions);
    let app = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(if debug {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            shell::show_main(app);
        }))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let cfg_dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&cfg_dir)?;
            let settings = SettingsStore::open(&cfg_dir);
            let initial = settings.get();

            let music_dir = initial
                .download_path
                .clone()
                .map(PathBuf::from)
                .unwrap_or_else(default_music_dir);

            let db_path = cfg_dir.join("library.db");
            let library = Library::open(&db_path).expect("Failed to open library database");

            let player = Player::new().expect("Failed to initialize audio player");

            let http_client = reqwest::Client::builder()
                .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36")
                .build()
                .expect("HTTP client");

            app.manage(AppState {
                settings,
                music_dir,
                http_client,
                native_glass: Mutex::new(false),
                library,
                player,
                scanner: Scanner::new(),
                watcher: Mutex::new(LibraryWatcher::new()),
            });
            commands::watch_folders(app.handle().clone(), initial.library_paths.clone());

            if let Some(win) = app.get_webview_window("main") {
                let glass = shell::apply_window_effects(&win);
                *app.state::<AppState>()
                    .native_glass
                    .lock()
                    .expect("glass lock") = glass;
                if debug {
                    win.open_devtools();
                }
            }
            shell::build_menu(app.handle(), &initial)?;
            shell::build_tray(app.handle(), initial.tray_mode)?;

            log::info!(
                "Spindle {} started (debug={debug})",
                app.package_info().version
            );
            Ok(())
        })
        .on_menu_event(|app, event| shell::emit_menu(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main"
                    && window
                        .app_handle()
                        .state::<AppState>()
                        .settings
                        .get()
                        .tray_mode
                {
                    api.prevent_close();
                    shell::hide_to_tray(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::bootstrap,
            commands::update_settings,
            commands::pick_folder,
            commands::reveal_path,
            // Library
            commands::get_library_stats,
            commands::get_all_tracks,
            commands::get_recently_added,
            commands::get_albums,
            commands::get_album_tracks,
            commands::get_artists,
            commands::get_artist_tracks,
            commands::get_genres,
            commands::search_library,
            commands::delete_track,
            commands::import_folder,
            commands::copy_into_library,
            commands::get_scan_progress,
            commands::cancel_scan,
            commands::update_tracks,
            commands::read_tags,
            commands::save_tags,
            commands::get_track,
            // Album info
            commands::meta_search,
            commands::meta_release,
            commands::set_cover,
            commands::artist_image,
            // Playlists
            commands::create_playlist,
            commands::get_playlists,
            commands::get_playlist_detail,
            commands::rename_playlist,
            commands::delete_playlist,
            commands::add_to_playlist,
            commands::remove_from_playlist,
            commands::get_playlist_tracks,
            // File watching
            commands::check_library_changes,
            // Playback
            commands::play_track,
            commands::pause,
            commands::resume,
            commands::stop,
            commands::set_volume,
            commands::get_volume,
            commands::seek,
            commands::get_now_playing,
            // Listening extras
            extras::get_marks,
            extras::set_favorite,
            extras::set_rating,
            extras::mark_played,
            extras::set_play_seconds,
            extras::get_plays,
            extras::get_smart_lists,
            extras::save_smart_list,
            extras::delete_smart_list,
            sync::list_devices,
            sync::device_songs,
            sync::sync_to_device,
            sync::cancel_sync,
            update::app_version,
            update::check_update,
            update::install_update,
            extras::get_lyrics,
            extras::flush_lyrics,
            extras::export_m3u,
            extras::import_m3u,
            extras::trash_tracks,
            lastfm::lastfm_status,
            lastfm::lastfm_connect,
            lastfm::lastfm_finish,
            lastfm::lastfm_disconnect,
            lastfm::lastfm_report,
        ])
        .build(context)
        .expect("error while building Spindle");

    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => shell::show_main(app),
        _ => {
            let _ = app;
        }
    });
}
