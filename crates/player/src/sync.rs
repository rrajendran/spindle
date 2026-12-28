//! Copying songs to a USB drive or an Android phone.
//!
//! Drives are folders. Android phones are reached with `adb` (USB debugging),
//! as macOS and Windows do not show them as folders. iPhones do not accept files.

use crate::library::Track;
use crate::AppState;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, State};

const ANDROID_MUSIC: &str = "/sdcard/Music";
const FOLDER: &str = "Spindle";
const AUDIO: [&str; 9] = [
    "mp3", "m4a", "aac", "flac", "wav", "ogg", "opus", "aif", "aiff",
];

static CANCEL: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize)]
pub struct Device {
    /// "drive:<folder>" or "adb:<serial>"; empty when it cannot be used.
    pub id: String,
    pub name: String,
    /// "drive" or "phone"
    pub kind: &'static str,
    /// Why nothing can be copied, when `id` is empty.
    pub note: String,
    pub free: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct DeviceSong {
    /// Relative to the device's Music folder.
    pub path: String,
    pub size: u64,
    pub in_library: bool,
}

#[derive(Debug, Serialize)]
pub struct Synced {
    pub copied: usize,
    pub skipped: usize,
    pub failed: Vec<String>,
    pub cancelled: bool,
}

fn run(program: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(program);
    command.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // no console window
    }
    let out = command.output().map_err(|e| format!("{program}: {e}"))?;
    if !out.status.success() {
        let text = String::from_utf8_lossy(&out.stderr);
        return Err(text.trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Apps started from the Dock have a short PATH, so the usual places are tried.
fn adb() -> Option<String> {
    let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
    let home = dirs::home_dir().unwrap_or_default();
    let mut places: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    places.extend([
        home.join("Library/Android/sdk/platform-tools"),
        home.join("Android/Sdk/platform-tools"),
        home.join("AppData/Local/Android/Sdk/platform-tools"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);
    places
        .into_iter()
        .map(|p| p.join(exe))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Serial, model and state from `adb devices -l`.
fn parse_adb(text: &str) -> Vec<(String, String, String)> {
    text.lines()
        .skip(1)
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let serial = parts.next()?;
            let state = parts.next()?;
            let model = parts
                .find_map(|p| p.strip_prefix("model:"))
                .unwrap_or("Android phone")
                .replace('_', " ");
            Some((serial.to_string(), model, state.to_string()))
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn drive_folders() -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir("/Volumes") else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|path| {
            // Only real external disks: not the system disk or mounted installers.
            run("diskutil", &["info", &path.to_string_lossy()]).is_ok_and(|info| {
                let value = |key: &str| {
                    info.lines()
                        .find_map(|l| l.trim().strip_prefix(key))
                        .map(str::trim)
                        .unwrap_or_default()
                        .to_string()
                };
                value("Protocol:") != "Disk Image"
                    && (value("Device Location:") == "External"
                        || value("Removable Media:") == "Removable")
            })
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn drive_folders() -> Vec<PathBuf> {
    let user = std::env::var("USER").unwrap_or_default();
    [format!("/media/{user}"), format!("/run/media/{user}")]
        .iter()
        .filter_map(|root| std::fs::read_dir(root).ok())
        .flat_map(|entries| entries.flatten().map(|e| e.path()))
        .filter(|p| p.is_dir())
        .collect()
}

#[cfg(windows)]
fn drive_folders() -> Vec<PathBuf> {
    let query = "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2' | ForEach-Object DeviceID";
    run("powershell", &["-NoProfile", "-Command", query])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| PathBuf::from(format!("{l}\\")))
        .filter(|p| p.is_dir())
        .collect()
}

/// Phones plugged in by cable, whether or not they can be written to.
#[cfg(target_os = "macos")]
fn usb_phones() -> Vec<String> {
    const MARKS: [&str; 8] = [
        "iPhone", "Android", "Pixel", "Galaxy", "SAMSUNG", "OnePlus", "Redmi", "Xiaomi",
    ];
    run("ioreg", &["-p", "IOUSB", "-w0"])
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split("+-o ").nth(1)?.split('@').next())
        .filter(|name| MARKS.iter().any(|m| name.contains(m)))
        .map(|name| name.replace('_', " "))
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn usb_phones() -> Vec<String> {
    Vec::new()
}

#[cfg(unix)]
fn free_space(path: &Path) -> Option<u64> {
    let out = run("df", &["-Pk", &path.to_string_lossy()]).ok()?;
    let line = out.lines().last()?;
    // The mount point may contain spaces, so count from the capacity column.
    let columns: Vec<&str> = line.split_whitespace().collect();
    let capacity = columns.iter().position(|c| c.ends_with('%'))?;
    columns
        .get(capacity.checked_sub(1)?)?
        .parse::<u64>()
        .ok()
        .map(|kb| kb * 1024)
}

#[cfg(not(unix))]
fn free_space(_path: &Path) -> Option<u64> {
    None
}

fn devices() -> Vec<Device> {
    let mut found: Vec<Device> = drive_folders()
        .into_iter()
        .map(|path| Device {
            id: format!("drive:{}", path.to_string_lossy()),
            name: path
                .file_name()
                .unwrap_or(path.as_os_str())
                .to_string_lossy()
                .into_owned(),
            kind: "drive",
            note: String::new(),
            free: free_space(&path),
        })
        .collect();

    let mut phones = 0;
    let adb = adb();
    if let Some(adb) = &adb {
        for (serial, model, state) in parse_adb(&run(adb, &["devices", "-l"]).unwrap_or_default()) {
            phones += 1;
            let ready = state == "device";
            found.push(Device {
                id: if ready {
                    format!("adb:{serial}")
                } else {
                    String::new()
                },
                name: model,
                kind: "phone",
                note: if ready {
                    String::new()
                } else {
                    "Unlock the phone and allow USB debugging.".into()
                },
                free: None,
            });
        }
    }
    if phones == 0 {
        for name in usb_phones() {
            let note = if name.contains("iPhone") {
                "iPhones do not accept copied music files."
            } else if adb.is_none() {
                "To copy to this phone, install Android platform tools (brew install android-platform-tools) and turn on USB debugging."
            } else {
                "Turn on USB debugging in the phone's developer options."
            };
            found.push(Device {
                id: String::new(),
                name,
                kind: "phone",
                note: note.into(),
                free: None,
            });
        }
    }
    found
}

/// Names that every phone and drive file system accepts.
fn safe(name: &str) -> String {
    let options = sanitize_filename::Options {
        windows: true,
        truncate: true,
        replacement: "_",
    };
    let cleaned = sanitize_filename::sanitize_with_options(name.trim(), options);
    if cleaned.is_empty() {
        "Unknown".into()
    } else {
        cleaned
    }
}

/// Where a song goes, below the Spindle folder.
fn target(track: &Track) -> (String, String) {
    let file = Path::new(&track.path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    (safe(&track.album), safe(&file))
}

/// Quotes a value for the phone's shell.
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Lines of `size|path` below the phone's Music folder.
fn parse_sizes(text: &str, root: &str) -> Vec<(String, u64)> {
    text.lines()
        .filter_map(|line| {
            let (size, path) = line.trim_end_matches('\r').split_once('|')?;
            let path = path.strip_prefix(root)?.trim_start_matches('/');
            Some((path.to_string(), size.parse().ok()?))
        })
        .collect()
}

fn is_audio(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| AUDIO.contains(&ext.to_lowercase().as_str()))
}

/// Every song in the device's Music folder, with its size.
fn files_on(device: &str) -> Result<Vec<(String, u64)>, String> {
    let mut files = if let Some(serial) = device.strip_prefix("adb:") {
        let adb = adb().ok_or("Android platform tools are not installed")?;
        let script = format!(
            "[ -d {ANDROID_MUSIC} ] && find {ANDROID_MUSIC}/ -type f -exec stat -c '%s|%n' {{}} +; true"
        );
        let out = run(&adb, &["-s", serial, "shell", &script])?;
        parse_sizes(&out, ANDROID_MUSIC)
    } else {
        let root = drive_root(device)?.join("Music");
        walkdir::WalkDir::new(&root)
            .max_depth(8)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .filter_map(|e| {
                let path = e.path().strip_prefix(&root).ok()?;
                Some((
                    path.to_string_lossy().replace('\\', "/"),
                    e.metadata().ok()?.len(),
                ))
            })
            .collect()
    };
    // Names starting with a dot are the system's own files.
    files.retain(|(p, _)| is_audio(p) && !p.split('/').any(|part| part.starts_with('.')));
    files.sort();
    Ok(files)
}

/// Writes only to folders that are still listed as removable drives.
fn drive_root(device: &str) -> Result<PathBuf, String> {
    let path = device.strip_prefix("drive:").ok_or("Unknown device")?;
    drive_folders()
        .into_iter()
        .find(|p| p.to_string_lossy() == path)
        .ok_or_else(|| "The drive is no longer connected".to_string())
}

#[tauri::command]
pub async fn list_devices() -> Result<Vec<Device>, String> {
    tauri::async_runtime::spawn_blocking(devices)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn device_songs(
    state: State<'_, AppState>,
    device: String,
) -> Result<Vec<DeviceSong>, String> {
    let ours: HashSet<(String, u64)> = state
        .library
        .get_all_tracks()?
        .iter()
        .map(|t| (target(t).1.to_lowercase(), t.file_size as u64))
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(files_on(&device)?
            .into_iter()
            .map(|(path, size)| {
                let name = path.rsplit('/').next().unwrap_or(&path).to_lowercase();
                DeviceSong {
                    in_library: ours.contains(&(name, size)),
                    path,
                    size,
                }
            })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A named list of songs, written as a playlist file beside them.
#[derive(Debug, serde::Deserialize)]
pub struct SyncList {
    pub name: String,
    pub ids: Vec<String>,
}

fn playlist_text(entries: &[(String, &Track)]) -> String {
    let mut out = "#EXTM3U\n".to_string();
    for (path, t) in entries {
        out.push_str(&format!(
            "#EXTINF:{},{} - {}\n{path}\n",
            t.duration_secs.round() as i64,
            t.artist,
            t.title
        ));
    }
    out
}

fn copy_all(
    app: &AppHandle,
    device: &str,
    tracks: &[Track],
    lists: &[(String, Vec<Track>)],
) -> Result<Synced, String> {
    let existing: HashSet<(String, u64)> = files_on(device)?.into_iter().collect();
    let phone = match device.strip_prefix("adb:") {
        Some(serial) => Some((
            adb().ok_or("Android platform tools are not installed")?,
            serial,
        )),
        None => None,
    };
    let root = match phone {
        Some(_) => None,
        None => Some(drive_root(device)?.join("Music").join(FOLDER)),
    };
    let mut done = Synced {
        copied: 0,
        skipped: 0,
        failed: Vec::new(),
        cancelled: false,
    };

    for (index, track) in tracks.iter().enumerate() {
        if CANCEL.load(Ordering::Relaxed) {
            done.cancelled = true;
            return Ok(done);
        }
        let _ = app.emit("sync-progress", (index, tracks.len(), &track.title));
        let (album, file) = target(track);
        let relative = format!("{FOLDER}/{album}/{file}");
        let size = std::fs::metadata(&track.path).map(|m| m.len()).ok();
        let Some(size) = size else {
            done.failed
                .push(format!("{}: file is missing", track.title));
            continue;
        };
        if existing.contains(&(relative.clone(), size)) {
            done.skipped += 1;
            continue;
        }
        let result = match (&phone, &root) {
            (Some((adb, serial)), _) => {
                let folder = format!("{ANDROID_MUSIC}/{FOLDER}/{album}");
                run(
                    adb,
                    &[
                        "-s",
                        serial,
                        "shell",
                        &format!("mkdir -p {}", quoted(&folder)),
                    ],
                )
                .and_then(|_| {
                    let remote = format!("{ANDROID_MUSIC}/{relative}");
                    run(adb, &["-s", serial, "push", &track.path, &remote])
                })
                .map(drop)
            }
            (None, Some(root)) => {
                let folder = root.join(&album);
                std::fs::create_dir_all(&folder)
                    .and_then(|_| std::fs::copy(&track.path, folder.join(&file)))
                    .map(drop)
                    .map_err(|e| e.to_string())
            }
            _ => Err("Unknown device".into()),
        };
        match result {
            Ok(()) => done.copied += 1,
            Err(e) => done.failed.push(format!("{}: {e}", track.title)),
        }
    }

    for (name, songs) in lists {
        let entries: Vec<(String, &Track)> = songs
            .iter()
            .map(|t| {
                let (album, file) = target(t);
                (format!("{album}/{file}"), t)
            })
            .collect();
        let file = format!("{}.m3u8", safe(name));
        let text = playlist_text(&entries);
        let result = match (&phone, &root) {
            (Some((adb, serial)), _) => {
                let local = std::env::temp_dir().join(format!("spindle-{}", uuid::Uuid::new_v4()));
                let result = std::fs::write(&local, text)
                    .map_err(|e| e.to_string())
                    .and_then(|_| {
                        let remote = format!("{ANDROID_MUSIC}/{FOLDER}/{file}");
                        run(
                            adb,
                            &["-s", serial, "push", &local.to_string_lossy(), &remote],
                        )
                    })
                    .map(drop);
                let _ = std::fs::remove_file(local);
                result
            }
            (None, Some(root)) => std::fs::create_dir_all(root)
                .and_then(|_| std::fs::write(root.join(&file), text))
                .map_err(|e| e.to_string()),
            _ => Err("Unknown device".into()),
        };
        if let Err(e) = result {
            done.failed.push(format!("{name}: {e}"));
        }
    }
    Ok(done)
}

/// Copies the songs that are not on the device yet. Nothing on it is removed.
#[tauri::command]
pub async fn sync_to_device(
    app: AppHandle,
    state: State<'_, AppState>,
    device: String,
    ids: Vec<String>,
    lists: Vec<SyncList>,
) -> Result<Synced, String> {
    let mut tracks = Vec::new();
    let mut taken = HashSet::new();
    for id in &ids {
        if taken.insert(id.clone()) {
            tracks.extend(state.library.get_track(id)?);
        }
    }
    let mut named = Vec::new();
    for list in lists {
        let mut songs = Vec::new();
        for id in &list.ids {
            songs.extend(state.library.get_track(id)?);
        }
        named.push((list.name, songs));
    }
    CANCEL.store(false, Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || copy_all(&app, &device, &tracks, &named))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_sync() {
    CANCEL.store(true, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_phone_list() {
        let text = "List of devices attached\nR5 device usb:1 model:Pixel_8 device:x\nZZ unauthorized usb:2\n\n";
        assert_eq!(
            parse_adb(text),
            [
                ("R5".into(), "Pixel 8".into(), "device".into()),
                ("ZZ".into(), "Android phone".into(), "unauthorized".into())
            ]
        );
    }

    #[test]
    fn reads_phone_files_and_keeps_names_safe() {
        assert_eq!(
            parse_sizes("5|/sdcard/Music//A/b.mp3\r\nbad\n", ANDROID_MUSIC),
            [("A/b.mp3".to_string(), 5)]
        );
        assert_eq!(safe("What? / Now:"), "What_ _ Now_");
        assert_eq!(safe("  "), "Unknown");
        assert_eq!(quoted("it's"), r"'it'\''s'");
    }
}
