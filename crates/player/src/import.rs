//! Copying a folder's songs into the library's own folder.

use crate::scanner::is_audio_file;
use serde::Serialize;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

#[derive(Debug, Serialize)]
pub struct CopySummary {
    /// The folder the library should include.
    pub folder: String,
    pub copied: u32,
    pub skipped: u32,
    pub failed: u32,
}

/// Copies every song under `source` into `dest/<source name>/`, keeping the
/// subfolders. A song already there is skipped, and nothing is overwritten.
pub fn copy_into(
    source: &Path,
    dest: &Path,
    progress: impl Fn(usize, usize),
) -> Result<CopySummary, String> {
    if !source.is_dir() {
        return Err("The folder cannot be reached".into());
    }
    if source.starts_with(dest) || dest.starts_with(source) {
        return Err("Choose a folder outside the library folder, or open it in place".into());
    }
    let songs: Vec<PathBuf> = WalkDir::new(source)
        .follow_links(true)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file() && is_audio_file(e.path()))
        .map(|e| e.into_path())
        .collect();

    let root = dest.join(source.file_name().unwrap_or("Imported".as_ref()));
    let mut summary = CopySummary {
        folder: dest.to_string_lossy().into_owned(),
        copied: 0,
        skipped: 0,
        failed: 0,
    };
    for (done, song) in songs.iter().enumerate() {
        progress(done, songs.len());
        let target = root.join(song.strip_prefix(source).unwrap_or(song));
        match copy_song(song, &target) {
            Ok(true) => summary.copied += 1,
            Ok(false) => summary.skipped += 1,
            Err(e) => {
                log::warn!("Failed to copy {}: {e}", song.display());
                summary.failed += 1;
            }
        }
    }
    Ok(summary)
}

/// False if the same song is already there.
fn copy_song(song: &Path, target: &Path) -> std::io::Result<bool> {
    let size = std::fs::metadata(song)?.len();
    let stem = target.file_stem().unwrap_or_default().to_string_lossy();
    let ext = target.extension().unwrap_or_default().to_string_lossy();
    let mut target = target.to_path_buf();
    let mut n = 1;
    while let Ok(existing) = std::fs::metadata(&target) {
        if existing.len() == size {
            return Ok(false);
        }
        n += 1;
        target.set_file_name(format!("{stem} ({n}).{ext}"));
    }

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A copy cut short, say by a dropped share, never looks like a song.
    let part = target.with_extension("part");
    if let Err(e) = std::fs::copy(song, &part).and_then(|_| std::fs::rename(&part, &target)) {
        std::fs::remove_file(&part).ok();
        return Err(e);
    }
    let lyrics = song.with_extension("lrc");
    if lyrics.is_file() {
        std::fs::copy(lyrics, target.with_extension("lrc")).ok();
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_once_and_never_overwrites() {
        let root = std::env::temp_dir().join(format!("saavn-copy-{}", uuid::Uuid::new_v4()));
        let (source, dest) = (root.join("Old"), root.join("library"));
        std::fs::create_dir_all(source.join("album")).unwrap();
        std::fs::write(source.join("album/a.mp3"), b"one").unwrap();
        std::fs::write(source.join("notes.txt"), b"x").unwrap();

        let first = copy_into(&source, &dest, |_, _| {}).unwrap();
        assert_eq!((first.copied, first.skipped, first.failed), (1, 0, 0));
        assert_eq!(copy_into(&source, &dest, |_, _| {}).unwrap().skipped, 1);

        std::fs::write(source.join("album/a.mp3"), b"changed").unwrap();
        assert_eq!(copy_into(&source, &dest, |_, _| {}).unwrap().copied, 1);
        assert_eq!(std::fs::read(dest.join("Old/album/a.mp3")).unwrap(), b"one");
        assert!(dest.join("Old/album/a (2).mp3").exists());
        assert!(!dest.join("Old/notes.txt").exists());
        assert!(copy_into(&dest.join("Old"), &dest, |_, _| {}).is_err());

        std::fs::remove_dir_all(&root).unwrap();
    }
}
