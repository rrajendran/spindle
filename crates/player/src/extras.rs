//! Listening extras: favorites and ratings, lyrics, playlist files and clean-up.

use crate::library::{Mark, Track};
use crate::stats::{Play, SmartList};
use crate::AppState;
use lofty::file::TaggedFileExt;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub fn get_marks(state: State<AppState>) -> Result<Vec<Mark>, String> {
    state.library.get_marks()
}

#[tauri::command]
pub fn set_favorite(
    state: State<AppState>,
    ids: Vec<String>,
    favorite: bool,
) -> Result<(), String> {
    state.library.set_favorite(&ids, favorite)
}

#[tauri::command]
pub fn set_rating(state: State<AppState>, ids: Vec<String>, rating: u8) -> Result<(), String> {
    state.library.set_rating(&ids, rating.min(5))
}

/// Counts a play once enough of the song has been heard. Returns the history
/// row, so the time listened can be filled in when the song ends.
#[tauri::command]
pub fn mark_played(state: State<AppState>, id: String, seconds: f64) -> Result<i64, String> {
    state.library.update_play_count(&id)?;
    state.library.add_play(&id, seconds)
}

#[tauri::command]
pub fn set_play_seconds(state: State<AppState>, play: i64, seconds: f64) -> Result<(), String> {
    state.library.set_play_seconds(play, seconds)
}

#[tauri::command]
pub fn get_plays(state: State<AppState>) -> Result<Vec<Play>, String> {
    state.library.get_plays()
}

#[tauri::command]
pub fn get_smart_lists(state: State<AppState>) -> Result<Vec<SmartList>, String> {
    state.library.smart_lists()
}

#[tauri::command]
pub fn save_smart_list(state: State<AppState>, list: SmartList) -> Result<(), String> {
    state.library.save_smart_list(&list)
}

#[tauri::command]
pub fn delete_smart_list(state: State<AppState>, id: String) -> Result<(), String> {
    state.library.delete_smart_list(&id)
}

#[derive(Debug, Serialize)]
pub struct Lyrics {
    /// Lines with `[mm:ss.xx]` stamps when `synced`, plain text otherwise.
    pub text: String,
    pub synced: bool,
    pub source: &'static str,
}

fn lyrics_from(text: String, source: &'static str) -> Option<Lyrics> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    let synced = text.lines().any(|line| {
        line.strip_prefix('[')
            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
    });
    Some(Lyrics {
        text,
        synced,
        source,
    })
}

fn local_lyrics(path: &Path) -> Option<Lyrics> {
    if let Ok(text) = std::fs::read_to_string(path.with_extension("lrc")) {
        if let Some(found) = lyrics_from(text, "the .lrc file beside the song") {
            return Some(found);
        }
    }
    tag_lyrics(path)
}

fn tag_lyrics(path: &Path) -> Option<Lyrics> {
    let file = lofty::read_from_path(path).ok()?;
    let tag = file.primary_tag().or_else(|| file.first_tag())?;
    lyrics_from(
        tag.get_string(&lofty::tag::ItemKey::Lyrics)?.to_string(),
        "the song file",
    )
}

/// Looks beside the song, then in its tags, then (if allowed) on lrclib.net.
#[tauri::command]
pub async fn get_lyrics(
    state: State<'_, AppState>,
    id: String,
    online: bool,
) -> Result<Option<Lyrics>, String> {
    let track = state
        .library
        .get_track(&id)?
        .ok_or_else(|| "Track not found".to_string())?;
    let path = Path::new(&track.path);
    let in_file = tag_lyrics(path);
    if let Some(found) = local_lyrics(path) {
        // A .lrc file beside the song is copied into its tags too.
        if in_file.is_none() {
            state.library.set_pending_lyrics(&id, &found.text)?;
        }
        return Ok(Some(found));
    }
    let waiting = state.library.pending_lyrics()?;
    if let Some((_, text)) = waiting.into_iter().find(|(track, _)| *track == id) {
        return Ok(lyrics_from(text, "lrclib.net"));
    }
    if !online || track.title.is_empty() {
        return Ok(None);
    }

    // Notes such as (From "Film") are not part of the name lyrics are filed under.
    let title = track
        .title
        .split(['(', '['])
        .next()
        .unwrap_or_default()
        .trim();
    let artist = track.artist.split(',').next().unwrap_or_default().trim();
    let response = state
        .http_client
        .get("https://lrclib.net/api/search")
        .query(&[("track_name", title), ("artist_name", artist)])
        .send()
        .await
        .map_err(|e| format!("Lyrics lookup failed: {e}"))?;
    let results: Vec<serde_json::Value> = response
        .json()
        .await
        .map_err(|e| format!("Lyrics lookup failed: {e}"))?;

    // The closest in length is the most likely to be the same recording.
    let best = results
        .iter()
        .filter(|r| r["syncedLyrics"].is_string() || r["plainLyrics"].is_string())
        .min_by_key(|r| {
            let off = (r["duration"].as_f64().unwrap_or(0.0) - track.duration_secs).abs();
            (off > 4.0, !r["syncedLyrics"].is_string(), off as u64)
        });
    let Some(best) = best else {
        return Ok(None);
    };
    // Stamps from a different cut would highlight the wrong lines.
    let close = (best["duration"].as_f64().unwrap_or(0.0) - track.duration_secs).abs() <= 4.0;
    let synced = best["syncedLyrics"].as_str().filter(|_| close);
    let found = synced
        .or_else(|| best["plainLyrics"].as_str())
        .and_then(|text| lyrics_from(text.to_string(), "lrclib.net"));
    // Only a match of the same length is trusted enough to keep in the file.
    if let Some(found) = found.as_ref().filter(|_| close) {
        state.library.set_pending_lyrics(&id, &found.text)?;
    }
    Ok(found)
}

/// Writes waiting lyrics into their files, skipping songs the player has open.
/// Returns the songs that were written.
#[tauri::command]
pub async fn flush_lyrics(
    state: State<'_, AppState>,
    busy: Vec<String>,
) -> Result<Vec<String>, String> {
    let mut written = Vec::new();
    for (id, text) in state.library.pending_lyrics()? {
        if busy.contains(&id) {
            continue;
        }
        let Some(track) = state.library.get_track(&id)? else {
            state.library.remove_pending_lyrics(&id)?;
            continue;
        };
        let path = Path::new(&track.path);
        if tag_lyrics(path).is_some() {
            state.library.remove_pending_lyrics(&id)?;
            continue;
        }
        match crate::tags::add_lyrics(path, &text) {
            Ok(size) => {
                // The new size stops the next scan from reading the file again.
                state.library.set_file_size(&id, size)?;
                state.library.remove_pending_lyrics(&id)?;
                written.push(id);
            }
            Err(e) => log::warn!("Lyrics not saved to {}: {e}", track.path),
        }
    }
    Ok(written)
}

fn to_m3u(tracks: &[Track]) -> String {
    let mut out = "#EXTM3U\n".to_string();
    for t in tracks {
        out.push_str(&format!(
            "#EXTINF:{},{} - {}\n{}\n",
            t.duration_secs.round() as i64,
            t.artist,
            t.title,
            t.path
        ));
    }
    out
}

/// The files a playlist names, with relative entries resolved against `base`.
fn m3u_paths(text: &str, base: &Path) -> Vec<PathBuf> {
    text.trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| match line.strip_prefix("file://") {
            Some(url) => PathBuf::from(
                urlencoding::decode(url)
                    .map(|s| s.into_owned())
                    .unwrap_or_else(|_| url.to_string()),
            ),
            None => base.join(line),
        })
        .collect()
}

/// Writes the songs to a playlist file the person picks. False if cancelled.
#[tauri::command]
pub async fn export_m3u(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    ids: Vec<String>,
) -> Result<bool, String> {
    let mut tracks = Vec::new();
    for id in &ids {
        tracks.extend(state.library.get_track(id)?);
    }
    let file_name = format!("{}.m3u8", sanitize_filename::sanitize(name));
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_file_name(file_name)
        .add_filter("Playlist", &["m3u8", "m3u"])
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.recv().map_err(|e| format!("Dialog error: {e}"))? else {
        return Ok(false);
    };
    std::fs::write(path.to_string(), to_m3u(&tracks)).map_err(|e| format!("Export failed: {e}"))?;
    Ok(true)
}

#[derive(Debug, Serialize)]
pub struct Imported {
    pub name: String,
    pub added: usize,
    pub missing: usize,
}

/// Makes a playlist from a file the person picks, using songs already in the library.
#[tauri::command]
pub async fn import_m3u(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<Imported>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .add_filter("Playlist", &["m3u8", "m3u"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.recv().map_err(|e| format!("Dialog error: {e}"))? else {
        return Ok(None);
    };
    let path = PathBuf::from(path.to_string());
    let bytes = std::fs::read(&path).map_err(|e| format!("Import failed: {e}"))?;
    let base = path.parent().unwrap_or(Path::new(""));
    let listed = m3u_paths(&String::from_utf8_lossy(&bytes), base);

    let mut ids = Vec::new();
    let mut missing = 0;
    for file in &listed {
        match state.library.get_track_by_path(&file.to_string_lossy())? {
            Some(track) => ids.push(track.id),
            None => missing += 1,
        }
    }
    let name = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Imported".to_string());
    if ids.is_empty() {
        return Ok(Some(Imported {
            name,
            added: 0,
            missing,
        }));
    }
    let playlist = state.library.create_playlist(&name)?;
    let added = state.library.add_tracks_to_playlist(&playlist.id, &ids)?;
    Ok(Some(Imported {
        name,
        added,
        missing,
    }))
}

/// Moves the files to the system Trash, where they can still be recovered.
#[tauri::command]
pub async fn trash_tracks(state: State<'_, AppState>, ids: Vec<String>) -> Result<usize, String> {
    let mut moved = 0;
    for id in &ids {
        let Some(track) = state.library.get_track(id)? else {
            continue;
        };
        trash::delete(&track.path).map_err(|e| format!("Could not move {}: {e}", track.path))?;
        state.library.delete_track(id)?;
        moved += 1;
    }
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_playlist_entries() {
        let text = "\u{feff}#EXTM3U\r\n#EXTINF:1,a\r\nsub/a.mp3\r\n\r\nfile:///m/b%20c.mp3\r\n";
        assert_eq!(
            m3u_paths(text, Path::new("/base")),
            [
                PathBuf::from("/base/sub/a.mp3"),
                PathBuf::from("/m/b c.mp3")
            ]
        );
    }

    #[test]
    fn tells_synced_lyrics_from_plain() {
        assert!(lyrics_from("[00:01.00] hi".into(), "x").unwrap().synced);
        assert!(!lyrics_from("[Chorus]\nhi".into(), "x").unwrap().synced);
        assert!(lyrics_from("  ".into(), "x").is_none());
    }
}
