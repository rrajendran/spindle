//! Play history for the monthly figures, and saved smart playlist rules.

use crate::library::Library;
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
pub struct Play {
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub played_at: i64,
    pub seconds: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SmartList {
    pub id: String,
    pub name: String,
    /// The conditions, as the page wrote them.
    pub rules: serde_json::Value,
}

fn failed(e: rusqlite::Error) -> String {
    format!("Database error: {e}")
}

impl Library {
    pub fn add_play(&self, track_id: &str, seconds: f64) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO plays (track_id, title, artist, played_at, seconds)
             SELECT id, title, artist, ?2, ?3 FROM tracks WHERE id = ?1",
            params![track_id, chrono::Utc::now().timestamp(), seconds],
        )
        .map_err(failed)?;
        Ok(conn.last_insert_rowid())
    }

    pub fn set_play_seconds(&self, play: i64, seconds: f64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE plays SET seconds = ?2 WHERE id = ?1",
            params![play, seconds],
        )
        .map_err(failed)?;
        Ok(())
    }

    pub fn get_plays(&self) -> Result<Vec<Play>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT track_id, title, artist, played_at, seconds FROM plays")
            .map_err(failed)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(Play {
                    track_id: row.get(0)?,
                    title: row.get(1)?,
                    artist: row.get(2)?,
                    played_at: row.get(3)?,
                    seconds: row.get(4)?,
                })
            })
            .map_err(failed)?;
        rows.collect::<Result<_, _>>().map_err(failed)
    }

    pub fn smart_lists(&self) -> Result<Vec<SmartList>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, name, rules FROM smart_lists ORDER BY name COLLATE NOCASE")
            .map_err(failed)?;
        let rows = stmt
            .query_map([], |row| {
                let rules: String = row.get(2)?;
                Ok(SmartList {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    rules: serde_json::from_str(&rules).unwrap_or_default(),
                })
            })
            .map_err(failed)?;
        rows.collect::<Result<_, _>>().map_err(failed)
    }

    pub fn save_smart_list(&self, list: &SmartList) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO smart_lists (id, name, rules) VALUES (?1, ?2, ?3)",
            params![list.id, list.name, list.rules.to_string()],
        )
        .map_err(failed)?;
        Ok(())
    }

    pub fn delete_smart_list(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM smart_lists WHERE id = ?1", params![id])
            .map_err(failed)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_smart_lists_and_play_time() {
        let dir = std::env::temp_dir().join(format!("spindle-stats-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let library = Library::open(&dir.join("library.db")).unwrap();
        let list = SmartList {
            id: "a".into(),
            name: "Melody".into(),
            rules: serde_json::json!({"match": "all"}),
        };
        library.save_smart_list(&list).unwrap();
        assert_eq!(library.smart_lists().unwrap()[0].rules["match"], "all");
        library.delete_smart_list("a").unwrap();
        assert!(library.smart_lists().unwrap().is_empty());

        library
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO tracks (id, path, title, artist, date_added) VALUES ('t', '/t', 'T', 'A', 0)",
                [],
            )
            .unwrap();
        let play = library.add_play("t", 60.0).unwrap();
        library.set_play_seconds(play, 200.0).unwrap();
        assert_eq!(library.get_plays().unwrap()[0].seconds, 200.0);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
