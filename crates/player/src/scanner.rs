//! Music folder scanner and metadata extractor.

use crate::library::{Known, Library, Tags, Track};
use base64::{engine::general_purpose::STANDARD, Engine};
use lofty::config::ParseOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::mp4::{Mp4Codec, Mp4File};
use lofty::picture::PictureType;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use walkdir::WalkDir;

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp3", "m4a", "aac", "flac", "wav", "ogg", "opus", "wma", "aiff", "alac",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanProgress {
    pub total_files: u32,
    pub scanned_files: u32,
    pub added_tracks: u32,
    pub updated_tracks: u32,
    pub removed_tracks: u32,
    pub errors: u32,
}

pub struct Scanner {
    cancel: Arc<AtomicBool>,
    total: Arc<AtomicU32>,
    scanned: Arc<AtomicU32>,
    added: Arc<AtomicU32>,
    errors: Arc<AtomicU32>,
    /// One scan at a time; `cancel` and `progress` never wait for it.
    running: std::sync::Mutex<()>,
}

/// Files read at once. On a network share the time is mostly waiting for the
/// server, so reading several together is what keeps a scan quick.
/// The most characters kept of one tag.
const MAX_TAG: usize = 500;

const WORKERS: usize = 8;

impl Scanner {
    pub fn new() -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            total: Arc::new(AtomicU32::new(0)),
            scanned: Arc::new(AtomicU32::new(0)),
            added: Arc::new(AtomicU32::new(0)),
            errors: Arc::new(AtomicU32::new(0)),
            running: Default::default(),
        }
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::Relaxed);
    }

    pub fn progress(&self) -> ScanProgress {
        ScanProgress {
            total_files: self.total.load(Ordering::Relaxed),
            scanned_files: self.scanned.load(Ordering::Relaxed),
            added_tracks: self.added.load(Ordering::Relaxed),
            updated_tracks: 0,
            removed_tracks: 0,
            errors: self.errors.load(Ordering::Relaxed),
        }
    }

    pub fn scan_folder(&self, folder: &Path, library: &Library) -> Result<ScanProgress, String> {
        let _running = self.running.lock().unwrap();
        self.cancel.store(false, Ordering::Relaxed);
        self.total.store(0, Ordering::Relaxed);
        self.scanned.store(0, Ordering::Relaxed);
        self.added.store(0, Ordering::Relaxed);
        self.errors.store(0, Ordering::Relaxed);

        let files: Vec<PathBuf> = WalkDir::new(folder)
            .follow_links(true)
            .into_iter()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().is_file())
            .filter(|e| {
                e.path()
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| SUPPORTED_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
                    .unwrap_or(false)
            })
            .map(|e| e.path().to_path_buf())
            .collect();

        self.total.store(files.len() as u32, Ordering::Relaxed);

        let known = library.tracks_by_path()?;
        let next = AtomicUsize::new(0);
        let updated = AtomicU32::new(0);
        std::thread::scope(|scope| {
            for _ in 0..WORKERS.min(files.len()) {
                scope.spawn(|| {
                    while !self.cancel.load(Ordering::Relaxed) {
                        let Some(file_path) = files.get(next.fetch_add(1, Ordering::Relaxed))
                        else {
                            break;
                        };
                        self.scan_file(file_path, &known, library, &updated);
                        self.scanned.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });

        let found: HashSet<&Path> = files.iter().map(PathBuf::as_path).collect();
        let removed = library.remove_missing(folder, &found)?;
        let updated = updated.into_inner();

        Ok(ScanProgress {
            updated_tracks: updated,
            removed_tracks: removed,
            ..self.progress()
        })
    }
}

impl Scanner {
    fn scan_file(
        &self,
        file_path: &Path,
        known: &HashMap<String, Known>,
        library: &Library,
        updated: &AtomicU32,
    ) {
        let existing = known.get(file_path.to_string_lossy().as_ref());
        // A changed size means the file was rewritten since it was read.
        if let Some(seen) = existing {
            if std::fs::metadata(file_path).is_ok_and(|m| m.len() as i64 == seen.file_size) {
                // Fill in what was not read when the song was added (codecs, and
                // all its tags), leaving the rest of the track as it is.
                let mut filled = Ok(false);
                if seen.format == "M4A" {
                    filled = library
                        .set_format(&seen.id, &codec(file_path))
                        .map(|()| true);
                }
                if seen.untagged {
                    filled = filled.and_then(|_| {
                        let (_, tags) = extract_metadata(file_path)?;
                        library.set_tags(&seen.id, &tags).map(|()| true)
                    });
                }
                match filled {
                    Ok(true) => _ = updated.fetch_add(1, Ordering::Relaxed),
                    Ok(false) => {}
                    Err(e) => log::warn!("{e}"),
                }
                return;
            }
        }

        let result = extract_metadata(file_path).and_then(|(track, tags)| match existing {
            Some(seen) => {
                library.refresh_track(&Track {
                    id: seen.id.clone(),
                    ..track
                })?;
                updated.fetch_add(1, Ordering::Relaxed);
                library.set_tags(&seen.id, &tags)
            }
            None => {
                library.add_track(&track)?;
                self.added.fetch_add(1, Ordering::Relaxed);
                library.set_tags(&track.id, &tags)
            }
        });
        if let Err(e) = result {
            log::warn!("Failed to read {}: {e}", file_path.display());
            self.errors.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl Default for Scanner {
    fn default() -> Self {
        Self::new()
    }
}

/// The codec shown in track lists. An .m4a file can hold lossy AAC or lossless
/// ALAC, so those are looked inside; other types are named by their extension.
fn codec(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_uppercase();
    if ext != "M4A" {
        return ext;
    }
    let mp4 = std::fs::File::open(path).ok().and_then(|mut file| {
        Mp4File::read_from(&mut file, ParseOptions::new().read_tags(false)).ok()
    });
    match mp4.as_ref().map(|f| f.properties().codec()) {
        Some(Mp4Codec::AAC) => "AAC",
        Some(Mp4Codec::ALAC) => "ALAC",
        Some(Mp4Codec::MP3) => "MP3",
        Some(Mp4Codec::FLAC) => "FLAC",
        // Not "M4A", which marks a song whose codec has yet to be read.
        _ => "MP4",
    }
    .to_string()
}

/// Every text tag in the file. Lyrics are left out and long values cut short,
/// as all of this is held in memory with the track list.
fn text_tags(tag: Option<&Tag>) -> Tags {
    let mut tags = Tags::new();
    for item in tag.into_iter().flat_map(Tag::items) {
        let name = match item.key() {
            ItemKey::Lyrics => continue,
            ItemKey::Unknown(name) => name.clone(),
            key => format!("{key:?}"),
        };
        let Some(value) = item.value().text().filter(|v| !v.trim().is_empty()) else {
            continue;
        };
        let value: String = value.chars().take(MAX_TAG).collect();
        // A tag given more than once keeps each of its values.
        tags.entry(name)
            .and_modify(|all: &mut String| {
                all.push_str("; ");
                all.push_str(&value);
            })
            .or_insert(value);
    }
    tags
}

fn extract_metadata(path: &Path) -> Result<(Track, Tags), String> {
    let tagged_file = Probe::open(path)
        .map_err(|e| format!("Failed to open file: {e}"))?
        .read()
        .map_err(|e| format!("Failed to read file: {e}"))?;

    let properties = tagged_file.properties();
    let tag = tagged_file
        .primary_tag()
        .or_else(|| tagged_file.first_tag());

    let title = tag
        .and_then(|t| t.title().map(|s| s.to_string()))
        .unwrap_or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Unknown")
                .to_string()
        });

    let artist = tag
        .and_then(|t| t.artist().map(|s| s.to_string()))
        .unwrap_or_default();

    let album = tag
        .and_then(|t| t.album().map(|s| s.to_string()))
        .unwrap_or_default();

    let album_artist = tag
        .and_then(|t| t.get_string(&ItemKey::AlbumArtist).map(|s| s.to_string()))
        .unwrap_or_default();

    let genre = tag
        .and_then(|t| t.genre().map(|s| s.to_string()))
        .unwrap_or_default();

    let year = tag.and_then(|t| t.year()).unwrap_or(0) as i32;

    let track_number = tag.and_then(|t| t.track()).unwrap_or(0) as i32;

    let disc_number = tag.and_then(|t| t.disk()).unwrap_or(1) as i32;

    let duration_secs = properties.duration().as_secs_f64();

    let file_size = std::fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0);

    let format = codec(path);

    let bitrate = properties.audio_bitrate().unwrap_or(0) as i32;
    let sample_rate = properties.sample_rate().unwrap_or(0) as i32;

    let artwork_data = extract_artwork(tag);

    let id = uuid::Uuid::new_v4().to_string();
    let date_added = chrono::Utc::now().timestamp();

    let tags = text_tags(tag);
    let track = Track {
        id,
        path: path.to_string_lossy().to_string(),
        title,
        artist,
        album,
        album_artist,
        genre,
        year,
        track_number,
        disc_number,
        duration_secs,
        file_size,
        format,
        bitrate,
        sample_rate,
        artwork_data,
        date_added,
        last_played: None,
        play_count: 0,
    };
    Ok((track, tags))
}

fn extract_artwork(tag: Option<&lofty::tag::Tag>) -> Option<String> {
    let tag = tag?;

    let pictures = tag.pictures();
    let cover = pictures
        .iter()
        .find(|p| p.pic_type() == PictureType::CoverFront)
        .or_else(|| pictures.first())?;

    let mime = match cover.mime_type() {
        Some(lofty::picture::MimeType::Png) => "image/png",
        Some(lofty::picture::MimeType::Gif) => "image/gif",
        Some(lofty::picture::MimeType::Bmp) => "image/bmp",
        _ => "image/jpeg",
    };

    let b64 = STANDARD.encode(cover.data());
    Some(format!("data:{};base64,{}", mime, b64))
}

/// Reads the cover embedded in an audio file as a data URL.
pub fn read_artwork(path: &Path) -> Option<String> {
    let tagged_file = Probe::open(path).ok()?.read().ok()?;
    extract_artwork(
        tagged_file
            .primary_tag()
            .or_else(|| tagged_file.first_tag()),
    )
}

/// Turns a cover cached on disk by an older version into a data URL.
pub fn image_file_to_data_url(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let mime = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else {
        "image/jpeg"
    };
    Some(format!("data:{};base64,{}", mime, STANDARD.encode(bytes)))
}

pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| SUPPORTED_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A silent 8 kHz mono WAV with `samples` bytes of audio.
    fn wav(samples: u32) -> Vec<u8> {
        let mut out = b"RIFF".to_vec();
        out.extend((36 + samples).to_le_bytes());
        out.extend(b"WAVEfmt ");
        out.extend([16, 0, 0, 0, 1, 0, 1, 0]);
        out.extend(8000u32.to_le_bytes());
        out.extend(8000u32.to_le_bytes());
        out.extend([1, 0, 8, 0]);
        out.extend(b"data");
        out.extend(samples.to_le_bytes());
        out.resize(out.len() + samples as usize, 128);
        out
    }

    #[test]
    fn scan_adds_refreshes_and_removes() {
        let root = std::env::temp_dir().join(format!("saavn-scan-{}", uuid::Uuid::new_v4()));
        let music = root.join("music");
        let deep = music.join("a/b/c");
        std::fs::create_dir_all(&deep).unwrap();
        let library = Library::open(&root.join("library.db")).unwrap();
        let scanner = Scanner::new();
        let song = deep.join("song.wav");

        std::fs::write(&song, wav(800)).unwrap();
        assert_eq!(
            scanner.scan_folder(&music, &library).unwrap().added_tracks,
            1
        );
        let first = library.get_all_tracks().unwrap().remove(0);
        let playlist = library.create_playlist("p").unwrap();
        library
            .add_tracks_to_playlist(&playlist.id, std::slice::from_ref(&first.id))
            .unwrap();

        std::fs::write(&song, wav(16000)).unwrap();
        assert_eq!(
            scanner
                .scan_folder(&music, &library)
                .unwrap()
                .updated_tracks,
            1
        );
        let second = library.get_all_tracks().unwrap().remove(0);
        assert_eq!(second.id, first.id);
        assert!(second.duration_secs > first.duration_secs);
        assert_eq!(library.get_playlist_tracks(&playlist.id).unwrap().len(), 1);

        // Dropping a folder keeps the songs another folder still covers.
        let keep = [deep.to_string_lossy().into_owned()];
        assert_eq!(library.remove_folder(&music, &keep).unwrap(), 0);

        std::fs::remove_file(&song).unwrap();
        assert_eq!(
            scanner
                .scan_folder(&music, &library)
                .unwrap()
                .removed_tracks,
            1
        );
        assert!(library.get_all_tracks().unwrap().is_empty());
        assert!(library
            .get_playlist_tracks(&playlist.id)
            .unwrap()
            .is_empty());

        std::fs::write(&song, wav(800)).unwrap();
        scanner.scan_folder(&music, &library).unwrap();
        assert_eq!(library.remove_folder(&music, &[]).unwrap(), 1);
        assert!(song.exists());

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_keeps_every_tag_and_fills_in_older_songs() {
        use lofty::config::WriteOptions;
        use lofty::tag::{TagExt, TagType};

        let root = std::env::temp_dir().join(format!("saavn-tags-{}", uuid::Uuid::new_v4()));
        let music = root.join("music");
        std::fs::create_dir_all(&music).unwrap();
        let song = music.join("song.wav");
        std::fs::write(&song, wav(800)).unwrap();
        let mut tag = Tag::new(TagType::Id3v2);
        tag.insert_text(ItemKey::Composer, "Ilaiyaraaja".into());
        tag.insert_text(ItemKey::Mood, "Calm".into());
        tag.save_to_path(&song, WriteOptions::default()).unwrap();
        let database = root.join("library.db");
        let library = Library::open(&database).unwrap();
        let scanner = Scanner::new();
        scanner.scan_folder(&music, &library).unwrap();
        let tags = |library: &Library| library.get_tagged_tracks().unwrap()[0].tags.clone();
        assert_eq!(tags(&library)["Composer"], "Ilaiyaraaja");
        assert_eq!(tags(&library)["Mood"], "Calm");

        // As a library saved before tags were kept.
        rusqlite::Connection::open(&database)
            .unwrap()
            .execute("UPDATE tracks SET tags = NULL", [])
            .unwrap();
        assert!(tags(&library).is_empty());
        assert_eq!(
            scanner
                .scan_folder(&music, &library)
                .unwrap()
                .updated_tracks,
            1
        );
        assert_eq!(tags(&library)["Composer"], "Ilaiyaraaja");
        std::fs::remove_dir_all(root).unwrap();
    }
}
