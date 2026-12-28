//! Playback state management. Actual audio playback happens in the frontend via HTML5 Audio API.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackState {
    Stopped,
    Playing,
    Paused,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NowPlaying {
    pub track_id: String,
    pub path: String,
    pub state: PlaybackState,
    pub position_secs: f64,
    pub duration_secs: f64,
    pub volume: f32,
}

struct PlayerState {
    current_track: Option<CurrentTrack>,
    volume: f32,
    state: PlaybackState,
}

struct CurrentTrack {
    id: String,
    path: String,
    duration_secs: f64,
    position_secs: f64,
}

pub struct Player {
    inner: Arc<Mutex<PlayerState>>,
}

impl Player {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            inner: Arc::new(Mutex::new(PlayerState {
                current_track: None,
                volume: 1.0,
                state: PlaybackState::Stopped,
            })),
        })
    }

    pub fn set_track(&self, track_id: &str, path: &str, duration_secs: f64) {
        let mut state = self.inner.lock();
        state.current_track = Some(CurrentTrack {
            id: track_id.to_string(),
            path: path.to_string(),
            duration_secs,
            position_secs: 0.0,
        });
        state.state = PlaybackState::Playing;
    }

    pub fn set_state(&self, playing: bool) {
        let mut state = self.inner.lock();
        if state.current_track.is_some() {
            state.state = if playing {
                PlaybackState::Playing
            } else {
                PlaybackState::Paused
            };
        }
    }

    pub fn stop(&self) {
        let mut state = self.inner.lock();
        state.current_track = None;
        state.state = PlaybackState::Stopped;
    }

    pub fn set_position(&self, position_secs: f64) {
        let mut state = self.inner.lock();
        if let Some(ref mut track) = state.current_track {
            track.position_secs = position_secs;
        }
    }

    pub fn set_volume(&self, volume: f32) {
        let mut state = self.inner.lock();
        state.volume = volume.clamp(0.0, 1.0);
    }

    pub fn get_volume(&self) -> f32 {
        self.inner.lock().volume
    }

    pub fn get_state(&self) -> PlaybackState {
        self.inner.lock().state
    }

    pub fn now_playing(&self) -> Option<NowPlaying> {
        let state = self.inner.lock();
        state.current_track.as_ref().map(|track| NowPlaying {
            track_id: track.id.clone(),
            path: track.path.clone(),
            state: state.state,
            position_secs: track.position_secs,
            duration_secs: track.duration_secs,
            volume: state.volume,
        })
    }
}

impl Default for Player {
    fn default() -> Self {
        Self::new().expect("Failed to create player")
    }
}
