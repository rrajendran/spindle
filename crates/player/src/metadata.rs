//! Album details, covers and artist pictures from Apple's iTunes catalogue.

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

const APPLE_API: &str = "https://itunes.apple.com";
/// The Indian store carries both Indian and international music.
const COUNTRY: &str = "IN";
const MAX_COVER_BYTES: usize = 3 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct Release {
    pub id: String,
    /// "apple"
    pub source: &'static str,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    pub track_count: Option<i64>,
    pub image: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Suggestion {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub year: Option<i32>,
    pub track_number: Option<i64>,
    pub disc_number: Option<i64>,
    pub genre: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReleaseDetail {
    pub cover: String,
    pub tracks: Vec<Suggestion>,
}

async fn json(client: &Client, url: &str) -> Result<Value, String> {
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Service error: {}", resp.status()));
    }
    let text = resp.text().await.map_err(|e| format!("Read failed: {e}"))?;
    serde_json::from_str(text.trim()).map_err(|e| format!("Parse failed: {e}"))
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or("").trim().to_string()
}

fn year(value: &Value) -> Option<i32> {
    value.as_str()?.get(..4)?.parse().ok()
}

/// Letters and digits only, so punctuation and spacing do not decide a match.
fn key(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn first_artist(artists: &str) -> &str {
    artists.split([',', ';', '&']).next().unwrap_or("").trim()
}

/// Apple decorates album names; the library groups albums by the plain name.
fn clean_album(name: &str) -> String {
    let mut name = name.to_string();
    for noise in [
        " (Original Motion Picture Soundtrack)",
        " (Original Soundtrack)",
        " - Single",
        " - EP",
    ] {
        name = name.replace(noise, "");
    }
    name.trim().to_string()
}

fn apple_cover(url: &str, size: u32) -> String {
    url.replace("100x100bb", &format!("{size}x{size}bb"))
}

pub async fn search(client: &Client, album: &str, artist: &str) -> Result<Vec<Release>, String> {
    apple_search(client, album, first_artist(artist)).await
}

async fn apple_search(client: &Client, album: &str, artist: &str) -> Result<Vec<Release>, String> {
    // Film albums are often credited to the composer, not the singer on the
    // track, so the album is tried alone when the pair finds nothing.
    let mut terms = vec![format!("{album} {artist}").trim().to_string()];
    if !album.is_empty() && !artist.is_empty() {
        terms.push(album.to_string());
    }
    let wanted = key(album);
    let exact = |r: &Release| key(&clean_album(&r.title)) == wanted;
    let mut found: Vec<Release> = Vec::new();
    for term in terms {
        let url = format!(
            "{APPLE_API}/search?term={}&entity=album&limit=15&country={COUNTRY}",
            urlencoding::encode(&term)
        );
        for release in parse_apple_albums(&json(client, &url).await?, album) {
            if !found.iter().any(|r| r.id == release.id) {
                found.push(release);
            }
        }
        if found.iter().any(exact) {
            break;
        }
    }
    // A full album is a likelier match than a single that borrows its name.
    found.sort_by_key(|r| (!exact(r), std::cmp::Reverse(r.track_count)));
    Ok(found)
}

fn parse_apple_albums(data: &Value, album: &str) -> Vec<Release> {
    let wanted = key(album);
    data["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let id = r["collectionId"].as_i64()?;
            let title = text(&r["collectionName"]);
            // Apple answers loosely; unrelated albums are left out.
            if !key(&title).contains(&wanted) {
                return None;
            }
            Some(Release {
                id: id.to_string(),
                source: "apple",
                title,
                artist: text(&r["artistName"]),
                year: year(&r["releaseDate"]),
                track_count: r["trackCount"].as_i64(),
                image: apple_cover(r["artworkUrl100"].as_str().unwrap_or(""), 200),
            })
        })
        .collect()
}

pub async fn release(client: &Client, id: &str) -> Result<ReleaseDetail, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return Err("Unknown album".into());
    }
    let url = format!("{APPLE_API}/lookup?id={id}&entity=song&limit=200&country={COUNTRY}");
    Ok(parse_apple_release(&json(client, &url).await?))
}

fn parse_apple_release(data: &Value) -> ReleaseDetail {
    let results = data["results"].as_array().cloned().unwrap_or_default();
    let collection = results
        .iter()
        .find(|r| r["wrapperType"] == "collection")
        .cloned()
        .unwrap_or_default();
    let album = clean_album(&text(&collection["collectionName"]));
    let album_artist = text(&collection["artistName"]);
    ReleaseDetail {
        cover: apple_cover(collection["artworkUrl100"].as_str().unwrap_or(""), 600),
        tracks: results
            .iter()
            .filter(|r| r["wrapperType"] == "track")
            .map(|r| Suggestion {
                title: text(&r["trackName"]),
                artist: text(&r["artistName"]),
                album: album.clone(),
                album_artist: album_artist.clone(),
                year: year(&r["releaseDate"]),
                track_number: r["trackNumber"].as_i64(),
                disc_number: r["discNumber"].as_i64(),
                genre: Some(text(&r["primaryGenreName"])).filter(|g| !g.is_empty()),
            })
            .collect(),
    }
}

/// Downloads a cover as a data URL, the form the library stores covers in.
pub async fn cover(client: &Client, url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "Bad cover address")?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https" || !host.ends_with(".mzstatic.com") {
        return Err("Cover is not from Apple".into());
    }
    let resp = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("Cover download failed: {e}"))?;
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|m| resp.status().is_success() && m.starts_with("image/"))
        .ok_or("Cover download failed")?
        .to_string();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Cover download failed: {e}"))?;
    if bytes.is_empty() || bytes.len() > MAX_COVER_BYTES {
        return Err("Cover is empty or too large".into());
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(&bytes)))
}

pub async fn artist_image(client: &Client, name: &str) -> Result<Option<String>, String> {
    apple_portrait(client, first_artist(name)).await
}

/// Apple's search has no pictures; the artist's Apple Music page names one.
async fn apple_portrait(client: &Client, name: &str) -> Result<Option<String>, String> {
    let url = format!(
        "{APPLE_API}/search?term={}&entity=musicArtist&limit=5&country={COUNTRY}",
        urlencoding::encode(name)
    );
    let data = json(client, &url).await?;
    let Some(page) = data["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| key(&text(&r["artistName"])) == key(name))
        .find_map(|r| r["artistLinkUrl"].as_str())
        .filter(|link| link.starts_with("https://music.apple.com/"))
    else {
        return Ok(None);
    };
    let html = client
        .get(page)
        .send()
        .await
        .and_then(|resp| resp.error_for_status())
        .map_err(|e| format!("Request failed: {e}"))?
        .text()
        .await
        .map_err(|e| format!("Read failed: {e}"))?;
    Ok(page_portrait(&html))
}

/// The page's preview picture, cropped square. Artists without a photo get
/// Apple's own logo, which is not served from the picture host.
fn page_portrait(html: &str) -> Option<String> {
    let (_, rest) = html.split_once("<meta property=\"og:image\" content=\"")?;
    let url = rest.split('"').next()?;
    let (base, _) = url.rsplit_once('/')?;
    let host = base.strip_prefix("https://")?.split('/').next()?;
    host.ends_with(".mzstatic.com")
        .then(|| format!("{base}/300x300cc.jpg"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_an_apple_album() {
        let data = serde_json::json!({"results": [
            {"wrapperType": "collection", "collectionName": "3 (Original Soundtrack)",
             "artistName": "Anirudh", "artworkUrl100": "https://a.mzstatic.com/100x100bb.jpg"},
            {"wrapperType": "track", "trackName": "Kolaveri", "artistName": "Dhanush",
             "releaseDate": "2011-11-16T12:00:00Z", "trackNumber": 6, "discNumber": 1}
        ]});
        let detail = parse_apple_release(&data);
        assert_eq!(detail.cover, "https://a.mzstatic.com/600x600bb.jpg");
        assert_eq!(detail.tracks[0].album, "3");
        assert_eq!(detail.tracks[0].year, Some(2011));
        assert_eq!(detail.tracks[0].track_number, Some(6));
    }

    #[test]
    fn takes_the_artist_picture_from_the_page() {
        let page = |url: &str| format!("<meta property=\"og:image\" content=\"{url}\">");
        assert_eq!(
            page_portrait(&page("https://is1-ssl.mzstatic.com/a/b.png/1200x630cw.png")),
            Some("https://is1-ssl.mzstatic.com/a/b.png/300x300cc.jpg".into())
        );
        assert_eq!(
            page_portrait(&page("https://music.apple.com/assets/meta/apple-music.png")),
            None
        );
    }

    /// Live: an album with tracks and a cover, and an artist's picture.
    #[tokio::test]
    async fn finds_an_album_and_an_artist() {
        let client = Client::new();
        let found = search(&client, "Aashiqui 2", "Arijit Singh").await.unwrap();
        let first = found.first().expect("an album");
        let detail = release(&client, &first.id).await.unwrap();
        assert!(!detail.tracks.is_empty() && !detail.tracks[0].title.is_empty());
        assert!(cover(&client, &detail.cover).await.is_ok());
        let url = artist_image(&client, "A. R. Rahman")
            .await
            .unwrap()
            .expect("a picture");
        assert!(cover(&client, &url).await.is_ok());
    }
}
