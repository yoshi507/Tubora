# Changelog

All notable changes to Tubora are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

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
  (discovery/background-audio native plugins still in progress — see
  `docs/ANDROID.md` and `docs/SYNC.md`).
- CI/release automation: `ci.yml`, `android.yml` (plus non-blocking iOS
  simulator check), `desktop.yml`, and one-dispatch `release.yml` publishing
  Android + desktop assets to a GitHub release.

### Known gaps

- Desktop builds unsigned/unnotarised; Android signed only when release
  secrets are configured; no installable iOS build.
- Background-audio foreground service and mDNS discovery plugins not yet
  implemented.
