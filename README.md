<p align="center">
  <img src="docs/icon.png" alt="Spindle app icon" width="160">
</p>

<h1 align="center">Spindle</h1>

A desktop music player and library organiser.

Built with [Tauri 2](https://tauri.app/): Rust, with plain HTML, CSS and JavaScript screens. No Node.js needed.

## Features

- Library player with queue, lyrics, equalizer, ratings and your own smart playlists
- Edit song tags, and look up album details and covers
- Monthly listening stats
- Copy playlists, albums and artists to a USB drive or an Android phone (USB debugging and `adb` needed)
- Updates itself from GitHub releases
- Clean modern glass UI
- Menu bar / system tray support
- Cross-platform: macOS, Windows, Linux

## Layout

- `crates/player`: the player library, with the screens in `crates/player/ui`
- `src-tauri`: the Spindle app

## Installation

Download the latest release for your platform from the [Releases](../../releases) page.

## Development

### Prerequisites

- [Rust](https://rustup.rs/) (1.75+)
- Tauri CLI: `cargo install tauri-cli --version "^2" --locked`
- Platform-specific dependencies:
  - **macOS**: Xcode Command Line Tools
  - **Linux**: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev`
  - **Windows**: WebView2 (included in Windows 11, install on Windows 10)

### Setup

```bash
cargo tauri dev
```

### Build

```bash
cargo tauri build
```

Builds are output to `target/release/bundle/`.

### Release

The update signing key is in `.secrets/updater.key`, which is not committed. Keep a backup: installed copies only accept updates signed with it.

1. Once: `gh secret set TAURI_SIGNING_PRIVATE_KEY < .secrets/updater.key`
2. Set the version in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`.
3. Push a tag such as `v0.2.0`. GitHub builds a draft release for macOS, Windows and Linux.
4. Publish the draft. Installed copies then offer the update.

The repository must be public, or installed copies cannot download updates.

## License

MIT
