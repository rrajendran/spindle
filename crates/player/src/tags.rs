//! Reads and writes the tags stored inside audio files.

use crate::library::Track;
use base64::{engine::general_purpose::STANDARD, Engine};
use lofty::config::{ParseOptions, WriteOptions};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::mp4::{Ilst, Mp4File};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, ItemValue, MergeTag, SplitTag, Tag, TagExt};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;

/// Tags the library does not keep, so they live only in the file.
const EXTRA: &[(&str, ItemKey)] = &[
    ("composer", ItemKey::Composer),
    ("lyricist", ItemKey::Lyricist),
    ("conductor", ItemKey::Conductor),
    ("label", ItemKey::Label),
    ("copyright", ItemKey::CopyrightMessage),
    ("bpm", ItemKey::IntegerBpm),
    ("grouping", ItemKey::ContentGroup),
    ("comment", ItemKey::Comment),
    ("lyrics", ItemKey::Lyrics),
];

#[derive(Debug, Serialize)]
pub struct TagItem {
    pub name: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Default, Serialize)]
pub struct FileTags {
    pub extra: HashMap<String, String>,
    pub all: Vec<TagItem>,
}

/// "AlbumArtist" becomes "Album Artist".
fn spaced(name: &str) -> String {
    let mut out = String::new();
    let mut last = ' ';
    for c in name.chars() {
        if c.is_uppercase() && last.is_lowercase() {
            out.push(' ');
        }
        out.push(c);
        last = c;
    }
    out
}

pub fn read(path: &Path) -> Result<FileTags, String> {
    let file = Probe::open(path)
        .map_err(|e| format!("Failed to open file: {e}"))?
        .read()
        .map_err(|e| format!("Failed to read file: {e}"))?;
    let mut out = FileTags::default();

    for tag in file.tags() {
        for item in tag.items() {
            let value = match item.value() {
                ItemValue::Text(text) | ItemValue::Locator(text) => text.clone(),
                ItemValue::Binary(bytes) => format!("Binary data, {} bytes", bytes.len()),
            };
            let key = item
                .key()
                .map_key(tag.tag_type(), true)
                .unwrap_or_default()
                .to_string();
            let name = match item.key() {
                ItemKey::Unknown(raw) => raw.clone(),
                known => spaced(&format!("{known:?}")),
            };
            out.all.push(TagItem { name, key, value });
        }
        for picture in tag.pictures() {
            out.all.push(TagItem {
                name: "Picture".into(),
                key: spaced(&format!("{:?}", picture.pic_type())),
                value: format!(
                    "{}, {} KB",
                    picture.mime_type().map_or("image", |m| m.as_str()),
                    picture.data().len().div_ceil(1024)
                ),
            });
        }
    }

    if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
        for (name, key) in EXTRA {
            let mut value = tag.get_string(key);
            // Some files use the neighbouring key for the same thing.
            if value.is_none() {
                value = match *name {
                    "bpm" => tag.get_string(&ItemKey::Bpm),
                    "label" => tag.get_string(&ItemKey::Publisher),
                    _ => None,
                };
            }
            if let Some(value) = value {
                out.extra.insert((*name).into(), value.to_string());
            }
        }
    }
    Ok(out)
}

fn picture(data_url: &str) -> Result<Picture, String> {
    let (head, body) = data_url.split_once(";base64,").ok_or("Bad image")?;
    let mime = match head {
        "data:image/jpeg" => MimeType::Jpeg,
        "data:image/png" => MimeType::Png,
        _ => return Err("Artwork must be a JPEG or PNG image".into()),
    };
    let bytes = STANDARD.decode(body).map_err(|_| "Bad image")?;
    Ok(Picture::new_unchecked(
        PictureType::CoverFront,
        Some(mime),
        None,
        bytes,
    ))
}

/// Changes only what differs, so untouched tags stay as they were.
fn apply(
    tag: &mut Tag,
    track: &Track,
    extra: &HashMap<String, String>,
    cover: Option<&str>,
) -> Result<(), String> {
    for (key, value) in [
        (ItemKey::TrackTitle, &track.title),
        (ItemKey::TrackArtist, &track.artist),
        (ItemKey::AlbumTitle, &track.album),
        (ItemKey::AlbumArtist, &track.album_artist),
        (ItemKey::Genre, &track.genre),
    ] {
        if tag.get_string(&key).unwrap_or("") == value {
            continue;
        }
        if value.is_empty() {
            tag.remove_key(&key);
        } else {
            tag.insert_text(key, value.clone());
        }
    }

    if tag.year().unwrap_or(0) as i32 != track.year {
        tag.remove_year();
        tag.remove_key(&ItemKey::RecordingDate);
        if track.year > 0 {
            tag.set_year(track.year as u32);
        }
    }
    if tag.track().unwrap_or(0) as i32 != track.track_number {
        tag.remove_track();
        if track.track_number > 0 {
            tag.set_track(track.track_number as u32);
        }
    }
    // A file without a disc number reads as disc 1.
    if tag.disk().unwrap_or(1) as i32 != track.disc_number {
        tag.remove_disk();
        if track.disc_number > 0 {
            tag.set_disk(track.disc_number as u32);
        }
    }

    for (name, key) in EXTRA {
        let Some(value) = extra.get(*name) else {
            continue;
        };
        match *name {
            "bpm" => tag.remove_key(&ItemKey::Bpm),
            "label" => tag.remove_key(&ItemKey::Publisher),
            _ => {}
        }
        tag.remove_key(key);
        if !value.is_empty() && !tag.insert_text(key.clone(), value.clone()) {
            // Vorbis comments keep the tempo under the other key.
            if *name != "bpm" || !tag.insert_text(ItemKey::Bpm, value.clone()) {
                return Err(format!("This file type cannot hold {name}"));
            }
        }
    }

    if let Some(cover) = cover {
        let new = (!cover.is_empty()).then(|| picture(cover)).transpose()?;
        for index in (0..tag.pictures().len()).rev() {
            let kind = tag.pictures()[index].pic_type();
            // Removing takes every picture; replacing keeps back covers and the like.
            if new.is_none() || matches!(kind, PictureType::CoverFront | PictureType::Other) {
                tag.remove_picture(index);
            }
        }
        if let Some(new) = new {
            tag.push_picture(new);
        }
    }
    Ok(())
}

type Change<'a> = &'a dyn Fn(&mut Tag) -> Result<(), String>;

fn write_into(path: &Path, change: Change) -> Result<(), String> {
    let open = || std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"));
    let probe = Probe::new(std::io::BufReader::new(open()?))
        .guess_file_type()
        .map_err(|e| format!("Failed to read file: {e}"))?;

    // MP4 is handled on its own: the generic tag would drop some of its atoms.
    if probe.file_type() == Some(lofty::file::FileType::Mp4) {
        let mp4 = Mp4File::read_from(&mut open()?, ParseOptions::new())
            .map_err(|e| format!("Failed to read file: {e}"))?;
        let (rest, mut tag) = mp4.ilst().cloned().unwrap_or_default().split_tag();
        change(&mut tag)?;
        let merged: Ilst = rest.merge_tag(tag);
        return merged
            .save_to_path(path, WriteOptions::default())
            .map_err(|e| format!("Save tags failed: {e}"));
    }

    let mut file = probe
        .read()
        .map_err(|e| format!("Failed to read file: {e}"))?;
    let kind = file.primary_tag_type();
    if file.primary_tag().is_none() {
        let mut tag = file.first_tag().cloned().unwrap_or_else(|| Tag::new(kind));
        tag.re_map(kind);
        file.insert_tag(tag);
    }
    let tag = file.primary_tag_mut().ok_or("This file cannot hold tags")?;
    change(tag)?;
    tag.save_to_path(path, WriteOptions::default())
        .map_err(|e| format!("Save tags failed: {e}"))
}

/// Changes a copy first and then swaps it in, so a failure leaves the song
/// intact. Returns the new file size.
fn replace(path: &Path, change: Change) -> Result<i64, String> {
    let name = path.file_name().ok_or("Bad file path")?.to_string_lossy();
    let copy = path.with_file_name(format!(".{name}.spindle-tmp"));
    std::fs::copy(path, &copy).map_err(|e| format!("Could not copy file: {e}"))?;

    let result = write_into(&copy, change).and_then(|()| {
        let size = std::fs::metadata(&copy).map_err(|e| e.to_string())?.len();
        std::fs::rename(&copy, path).map_err(|e| format!("Could not replace file: {e}"))?;
        Ok(size as i64)
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&copy);
    }
    result
}

/// Writes the track's details into its file.
pub fn write(
    track: &Track,
    extra: &HashMap<String, String>,
    cover: Option<&str>,
) -> Result<i64, String> {
    replace(Path::new(&track.path), &|tag| {
        apply(tag, track, extra, cover)
    })
}

/// Adds lyrics to a file and leaves every other tag alone.
pub fn add_lyrics(path: &Path, text: &str) -> Result<i64, String> {
    replace(path, &|tag| {
        if tag.insert_text(ItemKey::Lyrics, text.to_string()) {
            Ok(())
        } else {
            Err("This file type cannot hold lyrics".into())
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    fn track(path: &Path) -> Track {
        Track {
            id: "1".into(),
            path: path.to_string_lossy().into(),
            title: "Title".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            album_artist: "Band".into(),
            genre: "Tamil".into(),
            year: 2023,
            track_number: 3,
            disc_number: 1,
            duration_secs: 0.0,
            file_size: 0,
            format: String::new(),
            bitrate: 0,
            sample_rate: 0,
            artwork_data: None,
            date_added: 0,
            last_played: None,
            play_count: 0,
        }
    }

    fn round_trip(path: &Path) {
        let extra: HashMap<String, String> = EXTRA
            .iter()
            .map(|(name, _)| {
                let value = if *name == "bpm" { "120" } else { name };
                (name.to_string(), value.to_string())
            })
            .collect();
        let size = write(&track(path), &extra, Some(PNG)).unwrap();
        assert_eq!(size as u64, std::fs::metadata(path).unwrap().len());

        let read_back = read(path).unwrap();
        assert_eq!(read_back.extra, extra, "{}", path.display());
        assert!(read_back.all.iter().any(|t| t.value == "Title"));
        assert!(read_back.all.iter().any(|t| t.name == "Picture"));
        assert_eq!(crate::scanner::read_artwork(path).unwrap(), PNG);

        add_lyrics(path, "[00:01.00] line one\n[00:02.00] line two").unwrap();
        let read_back = read(path).unwrap();
        assert_eq!(
            read_back.extra["lyrics"],
            "[00:01.00] line one\n[00:02.00] line two"
        );
        assert_eq!(read_back.extra["comment"], "comment");

        // Emptying a tag and the cover removes them and leaves the rest.
        let cleared = HashMap::from([("lyrics".to_string(), String::new())]);
        write(&track(path), &cleared, Some("")).unwrap();
        let read_back = read(path).unwrap();
        assert!(!read_back.extra.contains_key("lyrics"));
        assert_eq!(read_back.extra["comment"], "comment");
        assert!(crate::scanner::read_artwork(path).is_none());
    }

    #[test]
    fn tags_round_trip() {
        let dir = std::env::temp_dir().join(format!("saavn-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let mut wav = b"RIFF".to_vec();
        wav.extend(836u32.to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend([16, 0, 0, 0, 1, 0, 1, 0]);
        wav.extend(8000u32.to_le_bytes());
        wav.extend(8000u32.to_le_bytes());
        wav.extend([1, 0, 8, 0]);
        wav.extend(b"data");
        wav.extend(800u32.to_le_bytes());
        wav.resize(wav.len() + 800, 128);
        let song = dir.join("song.wav");
        std::fs::write(&song, wav).unwrap();
        round_trip(&song);

        // macOS can make the M4A files that downloads are saved as.
        if cfg!(target_os = "macos") {
            let m4a = dir.join("song.m4a");
            let status = std::process::Command::new("afconvert")
                .args(["-f", "m4af", "-d", "aac"])
                .arg(&song)
                .arg(&m4a)
                .status()
                .unwrap();
            assert!(status.success());
            round_trip(&m4a);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
