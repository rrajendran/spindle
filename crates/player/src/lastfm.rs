//! Last.fm scrobbling with the person's own API key.

use crate::AppState;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_shell::ShellExt;

const API: &str = "https://ws.audioscrobbler.com/2.0/";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Account {
    api_key: String,
    secret: String,
    session_key: String,
    username: String,
    /// Waiting for the person to approve it in the browser.
    token: String,
}

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("lastfm.json"))
        .map_err(|e| e.to_string())
}

fn load(app: &AppHandle) -> Account {
    file(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, account: &Account) -> Result<(), String> {
    let path = file(app)?;
    let text = serde_json::to_string(account).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("Save Last.fm account: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).ok();
    }
    Ok(())
}

/// Last.fm's request signature: sorted names and values, then the shared secret.
fn sign(params: &BTreeMap<&str, String>, secret: &str) -> String {
    let mut hash = Md5::new();
    for (name, value) in params {
        hash.update(name.as_bytes());
        hash.update(value.as_bytes());
    }
    hash.update(secret.as_bytes());
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

async fn call(
    client: &reqwest::Client,
    account: &Account,
    method: &str,
    mut params: BTreeMap<&str, String>,
) -> Result<serde_json::Value, String> {
    params.insert("method", method.to_string());
    params.insert("api_key", account.api_key.clone());
    let signature = sign(&params, &account.secret);
    params.insert("api_sig", signature);
    params.insert("format", "json".to_string());
    let reply: serde_json::Value = client
        .post(API)
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Last.fm: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Last.fm: {e}"))?;
    match reply["message"].as_str() {
        Some(message) if reply["error"].is_number() => Err(format!("Last.fm: {message}")),
        _ => Ok(reply),
    }
}

#[derive(Serialize)]
pub struct Status {
    connected: bool,
    pending: bool,
    username: String,
}

#[tauri::command]
pub fn lastfm_status(app: AppHandle) -> Status {
    let account = load(&app);
    Status {
        connected: !account.session_key.is_empty(),
        pending: !account.token.is_empty(),
        username: account.username,
    }
}

/// First half of signing in: opens Last.fm so the person can allow Spindle.
#[tauri::command]
pub async fn lastfm_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    api_key: String,
    secret: String,
) -> Result<(), String> {
    let mut account = Account {
        api_key: api_key.trim().to_string(),
        secret: secret.trim().to_string(),
        ..Account::default()
    };
    let reply = call(
        &state.http_client,
        &account,
        "auth.getToken",
        BTreeMap::new(),
    )
    .await?;
    account.token = reply["token"]
        .as_str()
        .ok_or("Last.fm sent no token")?
        .to_string();
    save(&app, &account)?;
    let url = format!(
        "https://www.last.fm/api/auth/?api_key={}&token={}",
        urlencoding::encode(&account.api_key),
        urlencoding::encode(&account.token)
    );
    #[allow(deprecated)]
    app.shell()
        .open(url, None)
        .map_err(|e| format!("Open browser: {e}"))
}

/// Second half, once the person has allowed access in the browser.
#[tauri::command]
pub async fn lastfm_finish(app: AppHandle, state: State<'_, AppState>) -> Result<String, String> {
    let mut account = load(&app);
    let params = BTreeMap::from([("token", account.token.clone())]);
    let reply = call(&state.http_client, &account, "auth.getSession", params).await?;
    account.session_key = reply["session"]["key"]
        .as_str()
        .ok_or("Last.fm sent no session")?
        .to_string();
    account.username = reply["session"]["name"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    account.token.clear();
    save(&app, &account)?;
    Ok(account.username)
}

#[tauri::command]
pub fn lastfm_disconnect(app: AppHandle) -> Result<(), String> {
    save(&app, &Account::default())
}

/// Reports the song playing now, or scrobbles it when `started_at` is given.
#[tauri::command]
pub async fn lastfm_report(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    started_at: Option<i64>,
) -> Result<(), String> {
    let account = load(&app);
    if account.session_key.is_empty() {
        return Ok(());
    }
    let Some(track) = state.library.get_track(&id)? else {
        return Ok(());
    };
    if track.artist.is_empty() || track.title.is_empty() {
        return Ok(());
    }
    let mut params = BTreeMap::from([
        ("sk", account.session_key.clone()),
        ("artist", track.artist),
        ("track", track.title),
        ("duration", (track.duration_secs.round() as i64).to_string()),
    ]);
    if !track.album.is_empty() {
        params.insert("album", track.album);
    }
    let method = match started_at {
        Some(at) => {
            params.insert("timestamp", at.to_string());
            "track.scrobble"
        }
        None => "track.updateNowPlaying",
    };
    call(&state.http_client, &account, method, params).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_sorted_parameters() {
        let params = BTreeMap::from([("b", "2".to_string()), ("a", "1".to_string())]);
        // md5("a1b2secret")
        let expected: String = Md5::digest(b"a1b2secret")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(sign(&params, "secret"), expected);
    }
}
