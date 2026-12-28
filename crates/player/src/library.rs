//! Music library database management.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Track {
    pub id: String,
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    pub year: i32,
    pub track_number: i32,
    pub disc_number: i32,
    pub duration_secs: f64,
    pub file_size: i64,
    pub format: String,
    pub bitrate: i32,
    pub sample_rate: i32,
    pub artwork_data: Option<String>,
    pub date_added: i64,
    pub last_played: Option<i64>,
    pub play_count: i32,
}

/// The text tags of a file, such as Composer or Bpm, by name.
pub type Tags = std::collections::BTreeMap<String, String>;

/// A track with its file's tags, as the library hands it to the app.
#[derive(Debug, Clone, Serialize)]
pub struct TaggedTrack {
    #[serde(flatten)]
    pub track: Track,
    pub tags: Tags,
}

/// What a scan needs to know about a file it has seen before.
#[derive(Debug, Clone)]
pub struct Known {
    pub id: String,
    pub file_size: i64,
    pub format: String,
    /// Added before all tags were kept.
    pub untagged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Album {
    pub name: String,
    pub artist: String,
    pub year: i32,
    pub track_count: i32,
    pub artwork_data: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Artist {
    pub name: String,
    pub album_count: i32,
    pub track_count: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibPlaylist {
    pub id: String,
    pub name: String,
    pub track_count: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What the person has said about a song.
#[derive(Debug, Clone, Serialize)]
pub struct Mark {
    pub id: String,
    pub favorite: bool,
    pub rating: u8,
}

pub struct Library {
    pub(crate) conn: Mutex<Connection>,
}

/// The individual names in an Artist tag such as "A, B & C".
fn split_artists(tag: &str) -> impl Iterator<Item = &str> {
    tag.split([',', ';', '&'])
        .map(str::trim)
        .filter(|name| !name.is_empty())
}

impl Library {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        let conn =
            Connection::open(db_path).map_err(|e| format!("Failed to open database: {e}"))?;

        let lib = Self {
            conn: Mutex::new(conn),
        };

        lib.init_schema()?;
        lib.add_tags_column()?;
        lib.repair_artwork()?;
        Ok(lib)
    }

    fn init_schema(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY,
                path TEXT UNIQUE NOT NULL,
                title TEXT NOT NULL,
                artist TEXT DEFAULT '',
                album TEXT DEFAULT '',
                album_artist TEXT DEFAULT '',
                genre TEXT DEFAULT '',
                year INTEGER DEFAULT 0,
                track_number INTEGER DEFAULT 0,
                disc_number INTEGER DEFAULT 1,
                duration_secs REAL DEFAULT 0,
                file_size INTEGER DEFAULT 0,
                format TEXT DEFAULT '',
                bitrate INTEGER DEFAULT 0,
                sample_rate INTEGER DEFAULT 0,
                artwork_data TEXT,
                date_added INTEGER NOT NULL,
                last_played INTEGER,
                play_count INTEGER DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
            CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
            CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre);
            CREATE INDEX IF NOT EXISTS idx_tracks_date_added ON tracks(date_added);

            CREATE TABLE IF NOT EXISTS playlists (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS playlist_tracks (
                playlist_id TEXT NOT NULL,
                track_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                added_at INTEGER NOT NULL,
                PRIMARY KEY (playlist_id, track_id),
                FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
                FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS track_marks (
                track_id TEXT PRIMARY KEY,
                favorite INTEGER NOT NULL DEFAULT 0,
                rating INTEGER NOT NULL DEFAULT 0
            );

            -- Lyrics found online, waiting to be written into their file.
            CREATE TABLE IF NOT EXISTS pending_lyrics (
                track_id TEXT PRIMARY KEY,
                text TEXT NOT NULL
            );

            -- One row per counted play, kept even if the song is later removed.
            CREATE TABLE IF NOT EXISTS plays (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                track_id TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                played_at INTEGER NOT NULL,
                seconds REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS smart_lists (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                rules TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS folders (
                path TEXT PRIMARY KEY,
                last_scan INTEGER
            );
            "#,
        )
        .map_err(|e| format!("Schema init failed: {e}"))?;
        Ok(())
    }

    fn add_tags_column(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let has: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('tracks') WHERE name = 'tags'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| format!("Schema check failed: {e}"))?;
        if !has {
            conn.execute("ALTER TABLE tracks ADD COLUMN tags TEXT", [])
                .map_err(|e| format!("Schema update failed: {e}"))?;
        }
        Ok(())
    }

    pub fn set_tags(&self, id: &str, tags: &Tags) -> Result<(), String> {
        let json = serde_json::to_string(tags).map_err(|e| format!("Save tags failed: {e}"))?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tracks SET tags = ?2 WHERE id = ?1",
            params![id, json],
        )
        .map_err(|e| format!("Save tags failed: {e}"))?;
        Ok(())
    }

    pub fn get_tagged_tracks(&self) -> Result<Vec<TaggedTrack>, String> {
        let tracks = self.get_all_tracks()?;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, tags FROM tracks WHERE tags IS NOT NULL")
            .map_err(|e| format!("Prepare failed: {e}"))?;
        let mut tags: std::collections::HashMap<String, String> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| format!("Query failed: {e}"))?
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Collect failed: {e}"))?;
        Ok(tracks
            .into_iter()
            .map(|track| {
                let tags = tags
                    .remove(&track.id)
                    .and_then(|json| serde_json::from_str(&json).ok())
                    .unwrap_or_default();
                TaggedTrack { track, tags }
            })
            .collect())
    }

    /// Replaces cover file paths left over from the old `artwork_path` column
    /// with data URLs. Rows whose cover cannot be read are left unchanged.
    fn repair_artwork(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let stale: Vec<(String, String, String)> = conn
            .prepare(
                "SELECT id, path, artwork_data FROM tracks
                 WHERE artwork_data != '' AND artwork_data NOT LIKE 'data:%'",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| format!("Query failed: {e}"))?
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Collect failed: {e}"))?;

        for (id, audio_path, cached_cover) in stale {
            let artwork = crate::scanner::read_artwork(Path::new(&audio_path))
                .or_else(|| crate::scanner::image_file_to_data_url(Path::new(&cached_cover)));
            if let Some(artwork) = artwork {
                conn.execute(
                    "UPDATE tracks SET artwork_data = ?1 WHERE id = ?2",
                    params![artwork, id],
                )
                .map_err(|e| format!("Artwork repair failed: {e}"))?;
            }
        }
        Ok(())
    }

    pub fn add_track(&self, track: &Track) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"INSERT OR REPLACE INTO tracks
               (id, path, title, artist, album, album_artist, genre, year,
                track_number, disc_number, duration_secs, file_size, format,
                bitrate, sample_rate, artwork_data, date_added, last_played, play_count)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"#,
            params![
                track.id, track.path, track.title, track.artist, track.album,
                track.album_artist, track.genre, track.year, track.track_number,
                track.disc_number, track.duration_secs, track.file_size, track.format,
                track.bitrate, track.sample_rate, track.artwork_data, track.date_added,
                track.last_played, track.play_count
            ],
        )
        .map_err(|e| format!("Insert track failed: {e}"))?;
        Ok(())
    }

    /// Re-reads a file's metadata, keeping the track's id, playlists and history.
    pub fn refresh_track(&self, track: &Track) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tracks SET title = ?2, artist = ?3, album = ?4, album_artist = ?5,
                genre = ?6, year = ?7, track_number = ?8, disc_number = ?9,
                duration_secs = ?10, file_size = ?11, format = ?12, bitrate = ?13,
                sample_rate = ?14, artwork_data = ?15
             WHERE id = ?1",
            params![
                track.id,
                track.title,
                track.artist,
                track.album,
                track.album_artist,
                track.genre,
                track.year,
                track.track_number,
                track.disc_number,
                track.duration_secs,
                track.file_size,
                track.format,
                track.bitrate,
                track.sample_rate,
                track.artwork_data
            ],
        )
        .map_err(|e| format!("Update track failed: {e}"))?;
        Ok(())
    }

    pub fn set_format(&self, id: &str, format: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tracks SET format = ?2 WHERE id = ?1",
            params![id, format],
        )
        .map_err(|e| format!("Update format failed: {e}"))?;
        Ok(())
    }

    /// What is known of every track, by path.
    pub fn tracks_by_path(&self) -> Result<std::collections::HashMap<String, Known>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT path, id, file_size, format, tags IS NULL FROM tracks")
            .map_err(|e| format!("Prepare failed: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    Known {
                        id: row.get(1)?,
                        file_size: row.get(2)?,
                        format: row.get(3)?,
                        untagged: row.get(4)?,
                    },
                ))
            })
            .map_err(|e| format!("Query failed: {e}"))?;
        rows.collect::<Result<_, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    /// Forgets tracks under `folder` whose file is gone; `found` are the files
    /// just seen there. Does nothing when the folder itself is unreachable,
    /// such as an unplugged drive or a network share that dropped.
    pub fn remove_missing(
        &self,
        folder: &Path,
        found: &std::collections::HashSet<&Path>,
    ) -> Result<u32, String> {
        if !folder.is_dir() {
            return Ok(0);
        }
        // The disk is checked without holding the database, which the rest of
        // the app needs while a slow share answers.
        let gone: Vec<String> = self
            .tracks_by_path()?
            .into_iter()
            .filter(|(path, _)| {
                let path = Path::new(path);
                path.starts_with(folder)
                    && !found.contains(path)
                    && matches!(path.try_exists(), Ok(false))
            })
            .map(|(_, known)| known.id)
            .collect();
        if !folder.is_dir() {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        for id in &gone {
            conn.execute(
                "DELETE FROM playlist_tracks WHERE track_id = ?1",
                params![id],
            )
            .and_then(|_| conn.execute("DELETE FROM tracks WHERE id = ?1", params![id]))
            .map_err(|e| format!("Delete failed: {e}"))?;
        }
        Ok(gone.len() as u32)
    }

    /// Forgets the tracks of a folder dropped from the library, except those
    /// also inside a folder that is kept. Files on disk are not touched.
    pub fn remove_folder(&self, folder: &Path, keep: &[String]) -> Result<u32, String> {
        let gone: Vec<String> = self
            .get_all_tracks()?
            .into_iter()
            .filter(|t| {
                let path = Path::new(&t.path);
                path.starts_with(folder) && !keep.iter().any(|k| path.starts_with(k))
            })
            .map(|t| t.id)
            .collect();
        let conn = self.conn.lock().unwrap();
        for id in &gone {
            conn.execute(
                "DELETE FROM playlist_tracks WHERE track_id = ?1",
                params![id],
            )
            .and_then(|_| conn.execute("DELETE FROM tracks WHERE id = ?1", params![id]))
            .map_err(|e| format!("Delete failed: {e}"))?;
        }
        Ok(gone.len() as u32)
    }

    pub fn get_marks(&self) -> Result<Vec<Mark>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT track_id, favorite, rating FROM track_marks")
            .map_err(|e| format!("Prepare failed: {e}"))?;
        let marks = stmt
            .query_map([], |row| {
                Ok(Mark {
                    id: row.get(0)?,
                    favorite: row.get(1)?,
                    rating: row.get(2)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;
        marks
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn set_favorite(&self, ids: &[String], favorite: bool) -> Result<(), String> {
        self.set_mark(
            "INSERT INTO track_marks (track_id, favorite) VALUES (?1, ?2)
             ON CONFLICT(track_id) DO UPDATE SET favorite = ?2",
            ids,
            u8::from(favorite),
        )
    }

    pub fn set_rating(&self, ids: &[String], rating: u8) -> Result<(), String> {
        self.set_mark(
            "INSERT INTO track_marks (track_id, rating) VALUES (?1, ?2)
             ON CONFLICT(track_id) DO UPDATE SET rating = ?2",
            ids,
            rating,
        )
    }

    fn set_mark(&self, sql: &str, ids: &[String], value: u8) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        for id in ids {
            conn.execute(sql, params![id, value])
                .map_err(|e| format!("Save failed: {e}"))?;
        }
        Ok(())
    }

    pub fn get_track(&self, id: &str) -> Result<Option<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks WHERE id = ?1",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let result = stmt.query_row(params![id], |row| {
            Ok(Track {
                id: row.get(0)?,
                path: row.get(1)?,
                title: row.get(2)?,
                artist: row.get(3)?,
                album: row.get(4)?,
                album_artist: row.get(5)?,
                genre: row.get(6)?,
                year: row.get(7)?,
                track_number: row.get(8)?,
                disc_number: row.get(9)?,
                duration_secs: row.get(10)?,
                file_size: row.get(11)?,
                format: row.get(12)?,
                bitrate: row.get(13)?,
                sample_rate: row.get(14)?,
                artwork_data: row.get(15)?,
                date_added: row.get(16)?,
                last_played: row.get(17)?,
                play_count: row.get(18)?,
            })
        });

        match result {
            Ok(track) => Ok(Some(track)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(format!("Query failed: {e}")),
        }
    }

    pub fn get_track_by_path(&self, path: &str) -> Result<Option<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks WHERE path = ?1",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let result = stmt.query_row(params![path], |row| {
            Ok(Track {
                id: row.get(0)?,
                path: row.get(1)?,
                title: row.get(2)?,
                artist: row.get(3)?,
                album: row.get(4)?,
                album_artist: row.get(5)?,
                genre: row.get(6)?,
                year: row.get(7)?,
                track_number: row.get(8)?,
                disc_number: row.get(9)?,
                duration_secs: row.get(10)?,
                file_size: row.get(11)?,
                format: row.get(12)?,
                bitrate: row.get(13)?,
                sample_rate: row.get(14)?,
                artwork_data: row.get(15)?,
                date_added: row.get(16)?,
                last_played: row.get(17)?,
                play_count: row.get(18)?,
            })
        });

        match result {
            Ok(track) => Ok(Some(track)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(format!("Query failed: {e}")),
        }
    }

    pub fn get_all_tracks(&self) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks ORDER BY artist, album, disc_number, track_number",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map([], |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn get_recently_added(&self, limit: i32) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks ORDER BY date_added DESC LIMIT ?1",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map(params![limit], |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn get_albums(&self) -> Result<Vec<Album>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                r#"SELECT album,
                      COALESCE(NULLIF(album_artist, ''), artist) as artist,
                      MAX(year) as year,
                      COUNT(*) as track_count,
                      MAX(artwork_data) as artwork_data
               FROM tracks
               WHERE album != ''
               GROUP BY album, COALESCE(NULLIF(album_artist, ''), artist)
               ORDER BY artist, album"#,
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let albums = stmt
            .query_map([], |row| {
                Ok(Album {
                    name: row.get(0)?,
                    artist: row.get(1)?,
                    year: row.get(2)?,
                    track_count: row.get(3)?,
                    artwork_data: row.get(4)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        albums
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn get_album_tracks(&self, album: &str, artist: &str) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();

        let (sql, params_list): (&str, Vec<&dyn rusqlite::ToSql>) = if artist.is_empty() {
            (
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
                 FROM tracks
                 WHERE LOWER(album) = LOWER(?1)
                 ORDER BY disc_number, track_number, artist",
                vec![&album as &dyn rusqlite::ToSql],
            )
        } else {
            (
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
                 FROM tracks
                 WHERE album = ?1 AND (album_artist = ?2 OR artist = ?2)
                 ORDER BY disc_number, track_number",
                vec![
                    &album as &dyn rusqlite::ToSql,
                    &artist as &dyn rusqlite::ToSql,
                ],
            )
        };

        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map(rusqlite::params_from_iter(params_list), |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    /// Artists come from the Artist tag only; a tag naming several people
    /// counts the song under each of them.
    pub fn get_artists(&self) -> Result<Vec<Artist>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT artist, album FROM tracks WHERE artist != ''")
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        let mut grouped: std::collections::BTreeMap<
            String,
            (std::collections::HashSet<String>, i32),
        > = Default::default();
        for row in rows {
            let (artist, album) = row.map_err(|e| format!("Collect failed: {e}"))?;
            let names: std::collections::HashSet<&str> = split_artists(&artist).collect();
            for name in names {
                let entry = grouped.entry(name.to_string()).or_default();
                entry.0.insert(album.clone());
                entry.1 += 1;
            }
        }

        Ok(grouped
            .into_iter()
            .map(|(name, (albums, track_count))| Artist {
                name,
                album_count: albums.len() as _,
                track_count,
            })
            .collect())
    }

    pub fn get_artist_tracks(&self, artist: &str) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks
             WHERE instr(artist, ?1) > 0
             ORDER BY album, disc_number, track_number",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map(params![artist], |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        let mut tracks = tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))?;
        // instr also matches part of a longer name, so keep whole names only.
        tracks.retain(|t| split_artists(&t.artist).any(|name| name == artist));
        Ok(tracks)
    }

    pub fn get_genres(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT DISTINCT genre FROM tracks WHERE genre != '' ORDER BY genre")
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let genres = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| format!("Query failed: {e}"))?;

        genres
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn delete_track(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM tracks WHERE id = ?1", params![id])
            .map_err(|e| format!("Delete failed: {e}"))?;
        Ok(())
    }

    pub fn update_play_count(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE tracks SET play_count = play_count + 1, last_played = ?1 WHERE id = ?2",
            params![now, id],
        )
        .map_err(|e| format!("Update failed: {e}"))?;
        Ok(())
    }

    pub fn update_tracks(&self, ids: &[String], updates: &TrackUpdate) -> Result<usize, String> {
        let conn = self.conn.lock().unwrap();
        let mut updated = 0;

        for id in ids {
            let mut set_parts = Vec::new();
            let mut params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

            if let Some(ref title) = updates.title {
                set_parts.push("title = ?");
                params.push(Box::new(title.clone()));
            }
            if let Some(ref artist) = updates.artist {
                set_parts.push("artist = ?");
                params.push(Box::new(artist.clone()));
            }
            if let Some(ref album) = updates.album {
                set_parts.push("album = ?");
                params.push(Box::new(album.clone()));
            }
            if let Some(ref album_artist) = updates.album_artist {
                set_parts.push("album_artist = ?");
                params.push(Box::new(album_artist.clone()));
            }
            if let Some(ref genre) = updates.genre {
                set_parts.push("genre = ?");
                params.push(Box::new(genre.clone()));
            }
            if let Some(year) = updates.year {
                set_parts.push("year = ?");
                params.push(Box::new(year));
            }
            if let Some(track_number) = updates.track_number {
                set_parts.push("track_number = ?");
                params.push(Box::new(track_number));
            }
            if let Some(disc_number) = updates.disc_number {
                set_parts.push("disc_number = ?");
                params.push(Box::new(disc_number));
            }

            if set_parts.is_empty() {
                continue;
            }

            params.push(Box::new(id.clone()));
            let sql = format!("UPDATE tracks SET {} WHERE id = ?", set_parts.join(", "));

            let param_refs: Vec<&dyn rusqlite::ToSql> = params.iter().map(|p| p.as_ref()).collect();
            match conn.execute(&sql, param_refs.as_slice()) {
                Ok(n) => updated += n,
                Err(e) => return Err(format!("Update failed: {e}")),
            }
        }

        Ok(updated)
    }

    pub fn set_artwork(&self, ids: &[String], artwork: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        for id in ids {
            conn.execute(
                "UPDATE tracks SET artwork_data = ?1 WHERE id = ?2",
                params![artwork, id],
            )
            .map_err(|e| format!("Save cover failed: {e}"))?;
        }
        Ok(())
    }

    pub fn set_pending_lyrics(&self, id: &str, text: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO pending_lyrics (track_id, text) VALUES (?1, ?2)",
            params![id, text],
        )
        .map_err(|e| format!("Save lyrics failed: {e}"))?;
        Ok(())
    }

    pub fn remove_pending_lyrics(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM pending_lyrics WHERE track_id = ?1",
            params![id],
        )
        .map_err(|e| format!("Save lyrics failed: {e}"))?;
        Ok(())
    }

    /// `(track id, lyrics)` for every song still to be written.
    pub fn pending_lyrics(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT track_id, text FROM pending_lyrics")
            .map_err(|e| format!("Prepare failed: {e}"))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| format!("Query failed: {e}"))?;
        rows.collect::<Result<_, _>>()
            .map_err(|e| format!("Query failed: {e}"))
    }

    pub fn set_file_size(&self, id: &str, size: i64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tracks SET file_size = ?2 WHERE id = ?1",
            params![id, size],
        )
        .map_err(|e| format!("Update track failed: {e}"))?;
        Ok(())
    }

    pub fn search(&self, query: &str) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let pattern = format!("%{query}%");
        let mut stmt = conn
            .prepare(
                "SELECT id, path, title, artist, album, album_artist, genre, year,
                    track_number, disc_number, duration_secs, file_size, format,
                    bitrate, sample_rate, artwork_data, date_added, last_played, play_count
             FROM tracks
             WHERE title LIKE ?1 OR artist LIKE ?1 OR album LIKE ?1
             ORDER BY title LIMIT 100",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map(params![pattern], |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn get_library_stats(&self) -> Result<LibraryStats, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT COUNT(*), COUNT(DISTINCT artist), COUNT(DISTINCT album), SUM(duration_secs)
             FROM tracks",
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        stmt.query_row([], |row| {
            Ok(LibraryStats {
                track_count: row.get(0)?,
                artist_count: row.get(1)?,
                album_count: row.get(2)?,
                total_duration_secs: row.get::<_, Option<f64>>(3)?.unwrap_or(0.0),
            })
        })
        .map_err(|e| format!("Query failed: {e}"))
    }

    // ========================================================================
    // Playlist Management
    // ========================================================================

    pub fn create_playlist(&self, name: &str) -> Result<LibPlaylist, String> {
        let conn = self.conn.lock().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT INTO playlists (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, name, now, now],
        )
        .map_err(|e| format!("Create playlist failed: {e}"))?;

        Ok(LibPlaylist {
            id,
            name: name.to_string(),
            track_count: 0,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn get_playlists(&self) -> Result<Vec<LibPlaylist>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                r#"SELECT p.id, p.name, COUNT(pt.track_id) as track_count, p.created_at, p.updated_at
                   FROM playlists p
                   LEFT JOIN playlist_tracks pt ON p.id = pt.playlist_id
                   GROUP BY p.id
                   ORDER BY p.name"#,
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let playlists = stmt
            .query_map([], |row| {
                Ok(LibPlaylist {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    track_count: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        playlists
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }

    pub fn get_playlist(&self, id: &str) -> Result<Option<LibPlaylist>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                r#"SELECT p.id, p.name, COUNT(pt.track_id) as track_count, p.created_at, p.updated_at
                   FROM playlists p
                   LEFT JOIN playlist_tracks pt ON p.id = pt.playlist_id
                   WHERE p.id = ?1
                   GROUP BY p.id"#,
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let result = stmt.query_row(params![id], |row| {
            Ok(LibPlaylist {
                id: row.get(0)?,
                name: row.get(1)?,
                track_count: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        });

        match result {
            Ok(playlist) => Ok(Some(playlist)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(format!("Query failed: {e}")),
        }
    }

    pub fn rename_playlist(&self, id: &str, name: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE playlists SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![name, now, id],
        )
        .map_err(|e| format!("Rename playlist failed: {e}"))?;
        Ok(())
    }

    pub fn delete_playlist(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
            params![id],
        )
        .map_err(|e| format!("Delete playlist tracks failed: {e}"))?;
        conn.execute("DELETE FROM playlists WHERE id = ?1", params![id])
            .map_err(|e| format!("Delete playlist failed: {e}"))?;
        Ok(())
    }

    pub fn add_tracks_to_playlist(
        &self,
        playlist_id: &str,
        track_ids: &[String],
    ) -> Result<usize, String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        let mut max_pos: i32 = conn
            .query_row(
                "SELECT COALESCE(MAX(position), 0) FROM playlist_tracks WHERE playlist_id = ?1",
                params![playlist_id],
                |row| row.get(0),
            )
            .unwrap_or(0);

        let mut added = 0;
        for track_id in track_ids {
            max_pos += 1;
            match conn.execute(
                "INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?1, ?2, ?3, ?4)",
                params![playlist_id, track_id, max_pos, now],
            ) {
                Ok(n) => added += n,
                Err(e) => log::warn!("Failed to add track to playlist: {e}"),
            }
        }

        conn.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        )
        .ok();

        Ok(added)
    }

    pub fn remove_track_from_playlist(
        &self,
        playlist_id: &str,
        track_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
            params![playlist_id, track_id],
        )
        .map_err(|e| format!("Remove track failed: {e}"))?;

        conn.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        )
        .ok();

        Ok(())
    }

    pub fn get_playlist_tracks(&self, playlist_id: &str) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                r#"SELECT t.id, t.path, t.title, t.artist, t.album, t.album_artist, t.genre, t.year,
                          t.track_number, t.disc_number, t.duration_secs, t.file_size, t.format,
                          t.bitrate, t.sample_rate, t.artwork_data, t.date_added, t.last_played, t.play_count
                   FROM tracks t
                   JOIN playlist_tracks pt ON t.id = pt.track_id
                   WHERE pt.playlist_id = ?1
                   ORDER BY pt.position"#,
            )
            .map_err(|e| format!("Prepare failed: {e}"))?;

        let tracks = stmt
            .query_map(params![playlist_id], |row| {
                Ok(Track {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    album_artist: row.get(5)?,
                    genre: row.get(6)?,
                    year: row.get(7)?,
                    track_number: row.get(8)?,
                    disc_number: row.get(9)?,
                    duration_secs: row.get(10)?,
                    file_size: row.get(11)?,
                    format: row.get(12)?,
                    bitrate: row.get(13)?,
                    sample_rate: row.get(14)?,
                    artwork_data: row.get(15)?,
                    date_added: row.get(16)?,
                    last_played: row.get(17)?,
                    play_count: row.get(18)?,
                })
            })
            .map_err(|e| format!("Query failed: {e}"))?;

        tracks
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Collect failed: {e}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TrackUpdate {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track_number: Option<i32>,
    pub disc_number: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryStats {
    pub track_count: i32,
    pub artist_count: i32,
    pub album_count: i32,
    pub total_duration_secs: f64,
}

#[cfg(test)]
mod tests {
    use super::split_artists;

    #[test]
    fn artist_tag_splits_into_names() {
        let names: Vec<_> = split_artists("A.R. Rahman, Arivu & Vivek; ").collect();
        assert_eq!(names, ["A.R. Rahman", "Arivu", "Vivek"]);
    }
}
