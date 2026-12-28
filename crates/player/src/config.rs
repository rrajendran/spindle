//! Settings storage.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::RwLock;

pub const THEMES: &[(&str, &str)] = &[
    ("system", "System"),
    ("light", "Light"),
    ("dark", "Dark"),
    ("midnight", "Midnight"),
    ("aurora", "Aurora"),
    ("sunset", "Sunset"),
    ("ocean", "Ocean"),
    ("forest", "Forest"),
    ("rose", "Rose"),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub theme: String,
    /// Where "Copy to Library" puts songs; the name dates from earlier versions.
    pub download_path: Option<String>,
    /// Music folders scanned into the library and watched for changes.
    pub library_paths: Vec<String>,
    /// The single folder saved by earlier versions; moved into `library_paths`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub library_path: Option<String>,
    pub tray_mode: bool,
    pub visualizer: String,
    /// One of the playhead styles listed in ui/src/waveform.js.
    pub seek_style: String,
    /// How the album list is drawn: one of ALBUM_VIEWS in ui/src/main.js.
    pub album_view: String,
}

impl Settings {
    fn migrate(mut self) -> Self {
        if let Some(path) = self.library_path.take() {
            if self.library_paths.is_empty() {
                self.library_paths.push(path);
            }
        }
        self
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "system".to_string(),
            download_path: None,
            library_paths: Vec::new(),
            library_path: None,
            tray_mode: false,
            visualizer: "classic".to_string(),
            seek_style: "waveform".to_string(),
            album_view: "cards".to_string(),
        }
    }
}

pub struct SettingsStore {
    path: PathBuf,
    settings: RwLock<Settings>,
}

impl SettingsStore {
    pub fn open(config_dir: &std::path::Path) -> Self {
        let path = config_dir.join("settings.json");
        let settings = if path.exists() {
            fs::read_to_string(&path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            Settings::default()
        };

        Self {
            path,
            settings: RwLock::new(settings.migrate()),
        }
    }

    pub fn get(&self) -> Settings {
        self.settings.read().unwrap().clone()
    }

    pub fn update(&self, new_settings: Settings) -> Result<(), String> {
        let json =
            serde_json::to_string_pretty(&new_settings).map_err(|e| format!("Serialize: {e}"))?;
        fs::write(&self.path, json).map_err(|e| format!("Write settings: {e}"))?;
        *self.settings.write().unwrap() = new_settings;
        Ok(())
    }

    pub fn reset(&self) -> Result<Settings, String> {
        let defaults = Settings::default();
        self.update(defaults.clone())?;
        Ok(defaults)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_library_folder_becomes_a_list() {
        let old: Settings = serde_json::from_str(r#"{"library_path":"/music"}"#).unwrap();
        let new = old.migrate();
        assert_eq!(new.library_paths, ["/music"]);
        assert!(new.library_path.is_none());
    }
}
