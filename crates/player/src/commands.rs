//! Tauri commands for the frontend.

use crate::config::Settings;
use crate::shell;
use crate::AppState;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::ShellExt;

#[derive(Debug, Clone, Serialize)]
pub struct BootstrapData {
    pub settings: Settings,
    pub version: String,
    pub platform: String,
    pub native_glass: bool,
    pub music_path: String,
}

#[tauri::command]
pub fn bootstrap(app: AppHandle, state: State<AppState>) -> BootstrapData {
    let settings = state.settings.get();
    let native_glass = *state.native_glass.lock().unwrap();

    BootstrapData {
        settings,
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_string(),
        native_glass,
        music_path: state.music_dir.to_string_lossy().to_string(),
    }
}

#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    state: State<AppState>,
    settings: Settings,
) -> Result<(), String> {
    let old = state.settings.get();

    if old.tray_mode != settings.tray_mode {
        shell::set_tray_mode(&app, settings.tray_mode);
    }
    if old.theme != settings.theme {
        shell::build_menu(&app, &settings).ok();
    }

    let folders = settings.library_paths.clone();
    state.settings.update(settings)?;

    if old.library_paths != folders {
        for gone in old.library_paths.iter().filter(|p| !folders.contains(p)) {
            state.library.remove_folder(Path::new(gone), &folders)?;
        }
        watch_folders(app, folders);
    }
    Ok(())
}

/// Watches the library folders off the main thread: a network folder can take
/// seconds to answer.
pub fn watch_folders(app: AppHandle, folders: Vec<String>) {
    std::thread::spawn(move || {
        allow_playback_from(&app, &folders);
        if let Err(e) = app
            .state::<AppState>()
            .watcher
            .lock()
            .unwrap()
            .watch(&folders)
        {
            log::warn!("{e}");
        }
    });
}

/// Lets the player read files in folders outside the ones allowed by default.
fn allow_playback_from(app: &AppHandle, folders: &[String]) {
    for folder in folders {
        if let Err(e) = app.asset_protocol_scope().allow_directory(folder, true) {
            log::warn!("Cannot allow playback from {folder}: {e}");
        }
    }
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |path| {
        let _ = tx.send(path.map(|p| p.to_string()));
    });
    rx.recv().map_err(|e| format!("Dialog error: {e}"))
}

#[tauri::command]
pub async fn reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    app.shell()
        .open(path, None)
        .map_err(|e| format!("Reveal failed: {e}"))
}

// ============================================================================
// Library Commands
// ============================================================================

use crate::import::{self, CopySummary};
use crate::library::{Album as LibAlbum, Artist as LibArtist, LibraryStats, TaggedTrack, Track};
use crate::scanner::ScanProgress;
use std::path::{Path, PathBuf};

#[tauri::command]
pub fn get_library_stats(state: State<AppState>) -> Result<LibraryStats, String> {
    state.library.get_library_stats()
}

#[tauri::command]
pub fn get_all_tracks(state: State<AppState>) -> Result<Vec<TaggedTrack>, String> {
    state.library.get_tagged_tracks()
}

#[tauri::command]
pub fn get_recently_added(
    state: State<AppState>,
    limit: Option<i32>,
) -> Result<Vec<Track>, String> {
    state.library.get_recently_added(limit.unwrap_or(50))
}

#[tauri::command]
pub fn get_albums(state: State<AppState>) -> Result<Vec<LibAlbum>, String> {
    state.library.get_albums()
}

#[tauri::command]
pub fn get_album_tracks(
    state: State<AppState>,
    album: String,
    artist: String,
) -> Result<Vec<Track>, String> {
    state.library.get_album_tracks(&album, &artist)
}

#[tauri::command]
pub fn get_artists(state: State<AppState>) -> Result<Vec<LibArtist>, String> {
    state.library.get_artists()
}

#[tauri::command]
pub fn get_artist_tracks(state: State<AppState>, artist: String) -> Result<Vec<Track>, String> {
    state.library.get_artist_tracks(&artist)
}

#[tauri::command]
pub fn get_genres(state: State<AppState>) -> Result<Vec<String>, String> {
    state.library.get_genres()
}

#[tauri::command]
pub fn search_library(state: State<AppState>, query: String) -> Result<Vec<Track>, String> {
    state.library.search(&query)
}

#[tauri::command]
pub fn delete_track(state: State<AppState>, id: String) -> Result<(), String> {
    state.library.delete_track(&id)
}

#[tauri::command]
pub async fn import_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder: Option<String>,
) -> Result<ScanProgress, String> {
    let folder_path = if let Some(path) = folder {
        PathBuf::from(path)
    } else {
        let (tx, rx) = std::sync::mpsc::channel();
        app.dialog().file().pick_folder(move |path| {
            let _ = tx.send(path.map(|p| PathBuf::from(p.to_string())));
        });
        match rx.recv() {
            Ok(Some(path)) => path,
            Ok(None) => return Ok(state.scanner.progress()),
            Err(e) => return Err(format!("Dialog error: {e}")),
        }
    };

    let scanned = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.scanner.scan_folder(&folder_path, &state.library)
    })
    .await
    .map_err(|e| format!("Scan failed: {e}"))?;

    match scanned {
        Ok(progress) => {
            log::info!(
                "Scan complete: {} added, {} updated, {} removed",
                progress.added_tracks,
                progress.updated_tracks,
                progress.removed_tracks
            );
            Ok(progress)
        }
        Err(e) => {
            log::error!("Scan failed: {e}");
            Err(format!("Scan failed: {e}"))
        }
    }
}

/// Copies a folder's songs into the music folder, which the caller then adds
/// to the library. The originals are left alone.
#[tauri::command]
pub async fn copy_into_library(
    app: AppHandle,
    state: State<'_, AppState>,
    folder: String,
) -> Result<CopySummary, String> {
    let dest = state.music_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        import::copy_into(Path::new(&folder), &dest, |done, total| {
            let _ = app.emit("copy-progress", (done, total));
        })
    })
    .await
    .map_err(|e| format!("Copy failed: {e}"))?
}

#[tauri::command]
pub fn get_scan_progress(state: State<AppState>) -> ScanProgress {
    state.scanner.progress()
}

#[tauri::command]
pub fn cancel_scan(state: State<AppState>) {
    state.scanner.cancel();
}

// ============================================================================
// Playback Commands
// ============================================================================

use crate::player::NowPlaying;

#[tauri::command]
pub fn play_track(state: State<AppState>, id: String) -> Result<Track, String> {
    let track = state
        .library
        .get_track(&id)?
        .ok_or_else(|| "Track not found".to_string())?;

    state
        .player
        .set_track(&id, &track.path, track.duration_secs);
    Ok(track)
}

#[tauri::command]
pub fn pause(state: State<AppState>) {
    state.player.set_state(false);
}

#[tauri::command]
pub fn resume(state: State<AppState>) {
    state.player.set_state(true);
}

#[tauri::command]
pub fn stop(state: State<AppState>) {
    state.player.stop();
}

#[tauri::command]
pub fn set_volume(state: State<AppState>, volume: f32) {
    state.player.set_volume(volume);
}

#[tauri::command]
pub fn get_volume(state: State<AppState>) -> f32 {
    state.player.get_volume()
}

#[tauri::command]
pub fn seek(state: State<AppState>, position: f64) {
    state.player.set_position(position);
}

#[tauri::command]
pub fn get_now_playing(state: State<AppState>) -> Option<NowPlaying> {
    state.player.now_playing()
}

// ============================================================================
// Bulk Edit Commands
// ============================================================================

use crate::library::TrackUpdate;

#[tauri::command]
pub fn update_tracks(
    state: State<AppState>,
    ids: Vec<String>,
    updates: TrackUpdate,
) -> Result<usize, String> {
    state.library.update_tracks(&ids, &updates)
}

#[tauri::command]
pub async fn read_tags(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<Vec<tags::FileTags>, String> {
    ids.iter()
        .map(|id| {
            let track = state.library.get_track(id)?.ok_or("Song not found")?;
            tags::read(std::path::Path::new(&track.path))
        })
        .collect()
}

/// Saves an edit to the library and into each song file. `cover` is absent to
/// keep the artwork, empty to remove it, or a data URL to replace it. Returns a
/// line for each file that could not be written.
#[tauri::command]
pub async fn save_tags(
    state: State<'_, AppState>,
    ids: Vec<String>,
    updates: TrackUpdate,
    extra: std::collections::HashMap<String, String>,
    cover: Option<String>,
) -> Result<Vec<String>, String> {
    let mut failed = Vec::new();
    for id in &ids {
        let one = std::slice::from_ref(id);
        state.library.update_tracks(one, &updates)?;
        if let Some(cover) = &cover {
            state.library.set_artwork(one, cover)?;
        }
        let track = state.library.get_track(id)?.ok_or("Song not found")?;
        // The library's cover may be newer than the file's, so it is written too.
        let stored = track.artwork_data.clone().unwrap_or_default();
        let in_file = crate::scanner::read_artwork(std::path::Path::new(&track.path));
        let new_cover = match &cover {
            Some(cover) => Some(cover.as_str()),
            None => {
                (!stored.is_empty() && in_file.as_ref() != Some(&stored)).then_some(stored.as_str())
            }
        };
        // Lyrics typed or cleared here replace any waiting to be written.
        if extra.contains_key("lyrics") {
            state.library.remove_pending_lyrics(id)?;
        }
        match tags::write(&track, &extra, new_cover) {
            // The new size stops the next scan from reading the file again.
            Ok(size) => state.library.set_file_size(id, size)?,
            Err(e) => failed.push(format!("{}: {e}", track.title)),
        }
    }
    Ok(failed)
}

#[tauri::command]
pub fn get_track(state: State<AppState>, id: String) -> Result<Option<Track>, String> {
    state.library.get_track(&id)
}

// ============================================================================
// Album Info Commands
// ============================================================================

use crate::metadata::{self, Release, ReleaseDetail};
use crate::tags;

#[tauri::command]
pub async fn meta_search(
    state: State<'_, AppState>,
    album: String,
    artist: String,
) -> Result<Vec<Release>, String> {
    metadata::search(&state.http_client, &album, &artist).await
}

#[tauri::command]
pub async fn meta_release(state: State<'_, AppState>, id: String) -> Result<ReleaseDetail, String> {
    metadata::release(&state.http_client, &id).await
}

#[tauri::command]
pub async fn set_cover(
    state: State<'_, AppState>,
    ids: Vec<String>,
    url: String,
) -> Result<(), String> {
    let artwork = metadata::cover(&state.http_client, &url).await?;
    state.library.set_artwork(&ids, &artwork)
}

#[tauri::command]
pub async fn artist_image(
    state: State<'_, AppState>,
    name: String,
) -> Result<Option<String>, String> {
    metadata::artist_image(&state.http_client, &name).await
}

// ============================================================================
// Playlist Commands
// ============================================================================

use crate::library::LibPlaylist;

#[tauri::command]
pub fn create_playlist(state: State<AppState>, name: String) -> Result<LibPlaylist, String> {
    state.library.create_playlist(&name)
}

#[tauri::command]
pub fn get_playlists(state: State<AppState>) -> Result<Vec<LibPlaylist>, String> {
    state.library.get_playlists()
}

#[tauri::command]
pub fn get_playlist_detail(
    state: State<AppState>,
    id: String,
) -> Result<Option<LibPlaylist>, String> {
    state.library.get_playlist(&id)
}

#[tauri::command]
pub fn rename_playlist(state: State<AppState>, id: String, name: String) -> Result<(), String> {
    state.library.rename_playlist(&id, &name)
}

#[tauri::command]
pub fn delete_playlist(state: State<AppState>, id: String) -> Result<(), String> {
    state.library.delete_playlist(&id)
}

#[tauri::command]
pub fn add_to_playlist(
    state: State<AppState>,
    playlist_id: String,
    track_ids: Vec<String>,
) -> Result<usize, String> {
    state
        .library
        .add_tracks_to_playlist(&playlist_id, &track_ids)
}

#[tauri::command]
pub fn remove_from_playlist(
    state: State<AppState>,
    playlist_id: String,
    track_id: String,
) -> Result<(), String> {
    state
        .library
        .remove_track_from_playlist(&playlist_id, &track_id)
}

#[tauri::command]
pub fn get_playlist_tracks(
    state: State<AppState>,
    playlist_id: String,
) -> Result<Vec<Track>, String> {
    state.library.get_playlist_tracks(&playlist_id)
}

// ============================================================================
// File Watching Commands
// ============================================================================

#[tauri::command]
pub fn check_library_changes(state: State<AppState>) -> bool {
    let watcher = state.watcher.lock().unwrap();
    let has_changes = watcher.has_pending_changes();
    if has_changes {
        watcher.clear_pending();
    }
    has_changes
}
