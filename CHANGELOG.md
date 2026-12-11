# Changelog

All notable changes to Tubora are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-11

### Fixed

- Android release APK is now signed with a proper release keystore
  (GitHub Actions secrets), so it installs as a normal signed app and
  future updates install over the top. Note: because the signing key
  differs from the old Tubora fork, existing installs must be uninstalled
  once before installing 0.1.2.

## [0.1.1] - 2026-12-11

### Added

- Native Android background-audio plugin (`plugins/background-audio`):
  foreground service (`mediaPlayback`) with MediaSession, persistent
  notification with artwork and play/pause/next/previous/stop actions,
  lock-screen controls, audio-focus duck/pause/resume, headphone-unplug
  pause, Android 13+ notification permission handling. iOS side sets the
  playback audio session with Now Playing info and remote commands
  (simulator CI only, no signed build).
- Player wiring both ways: track/state/position sync to the notification,
  notification/lock-screen actions control playback; web/desktop keep the
  Media Session API fallback.

## [0.1.0] - 2026-12-11

First ground-up release. Original MIT codebase (Vue 3 + TypeScript),
replacing earlier prototypes.

### Added

- Core client: browse/search/watch via youtubei.js (InnerTube), Shaka Player
  adaptive playback, local subscriptions/playlists/history/profiles.
- Liquid-glass UI with Full/Reduced/Off glass modes, themes and accent colour.
- Music mode with audio-only playback and downloads.
- SponsorBlock and DeArrow integration (toggleable), optional proxy and
  Invidious/Piped instance fallbacks.
- Electron desktop shell (Linux/Windows/macOS): single-instance window,
  context-isolated `window.tuboraBridge`, hardware media keys, native
  download save dialog, and PO token generation with bgutils-js running
  BotGuard in a hidden view (cold-start fallback).
- Capacitor Android app; native projects generated in CI, never committed.
- Encrypted LAN sync design with QR pairing and per-category toggles
  (discovery plugin still in progress — see
  `docs/ANDROID.md` and `docs/SYNC.md`).
- CI/release automation: `ci.yml`, `android.yml` (plus non-blocking iOS
  simulator check), `desktop.yml`, and one-dispatch `release.yml` publishing
  Android + desktop assets to a GitHub release.

### Known gaps

- Desktop builds unsigned/unnotarised; Android signed only when release
  secrets are configured; no installable iOS build.
- Background-audio foreground service and mDNS discovery plugins not yet
  implemented.
