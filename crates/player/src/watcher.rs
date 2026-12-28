//! File system watcher for auto-reloading library.

use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebouncedEvent, DebouncedEventKind, Debouncer};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Audio files, plus folders and anything deleted or renamed away: moving or
/// removing a folder reports only the folder, not the songs inside it.
fn is_relevant(path: &Path) -> bool {
    crate::scanner::is_audio_file(path) || path.is_dir() || !path.exists()
}

pub struct LibraryWatcher {
    debouncer: Option<Debouncer<RecommendedWatcher>>,
    pending_changes: Arc<Mutex<bool>>,
}

impl LibraryWatcher {
    pub fn new() -> Self {
        Self {
            debouncer: None,
            pending_changes: Arc::new(Mutex::new(false)),
        }
    }

    /// Replaces whatever was watched with these folders. A folder that cannot
    /// be watched, such as an unplugged drive, is skipped.
    pub fn watch(&mut self, paths: &[String]) -> Result<(), String> {
        self.stop();

        let pending = self.pending_changes.clone();

        let mut debouncer = new_debouncer(
            Duration::from_secs(2),
            move |res: Result<Vec<DebouncedEvent>, notify::Error>| {
                if let Ok(events) = res {
                    for event in events {
                        if matches!(
                            event.kind,
                            DebouncedEventKind::Any | DebouncedEventKind::AnyContinuous
                        ) && is_relevant(&event.path)
                        {
                            log::info!("Library change detected: {}", event.path.display());
                            if let Ok(mut p) = pending.lock() {
                                *p = true;
                            }
                        }
                    }
                }
            },
        )
        .map_err(|e| format!("Failed to create debouncer: {e}"))?;

        for path in paths {
            match debouncer
                .watcher()
                .watch(Path::new(path), RecursiveMode::Recursive)
            {
                Ok(()) => log::info!("Watching library folder: {path}"),
                Err(e) => log::warn!("Failed to watch {path}: {e}"),
            }
        }
        self.debouncer = Some(debouncer);

        Ok(())
    }

    /// Dropping the debouncer ends all of its watches.
    pub fn stop(&mut self) {
        self.debouncer = None;
    }

    pub fn has_pending_changes(&self) -> bool {
        self.pending_changes.lock().map(|p| *p).unwrap_or(false)
    }

    pub fn clear_pending(&self) {
        if let Ok(mut p) = self.pending_changes.lock() {
            *p = false;
        }
    }
}

impl Default for LibraryWatcher {
    fn default() -> Self {
        Self::new()
    }
}
