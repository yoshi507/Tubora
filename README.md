# Tubora

A privacy-focused YouTube client with a liquid-glass UI, a music mode,
downloads, and encrypted device-to-device sync. No account, no Tubora server:
the app talks to YouTube directly from your device and keeps your
subscriptions, playlists and history on-device.

Built from scratch (original MIT code) with Vue 3 + TypeScript, wrapped with
Electron on desktop and Capacitor on mobile.

## Features

- Browse, search and watch without a Google account; subscriptions,
  playlists, history and profiles stored locally
- Liquid-glass UI with Full / Reduced / Off glass modes, dark/light/system
  themes and accent colour
- Music mode with audio-only playback and downloads
- SponsorBlock segment skipping and DeArrow titles/thumbnails (both optional)
- Optional proxy URL and Invidious/Piped instance fallbacks
- Encrypted LAN sync between your own devices, paired by QR code
  (see [docs/SYNC.md](docs/SYNC.md) — discovery plugins still in progress)
- Desktop: hardware media keys, native save dialog for downloads, PO token
  generation via BotGuard in a hidden view

## Platforms

| Platform | How | Status |
| --- | --- | --- |
| Android | Capacitor, APK from CI | Primary mobile target; signed when release secrets are set |
| Linux | Electron AppImage / .deb / .tar.gz, x64 + arm64 (64-bit Raspberry Pi OS) | Unsigned; arm64 candidate, Pi test pending |
| Windows | Electron NSIS installer + portable .exe | Unsigned (SmartScreen will warn) |
| macOS | Electron .dmg / .zip | Unsigned, not notarised (Gatekeeper will warn) |
| iOS | Capacitor | Unsigned simulator compile-check in CI only; no installable build |
| Web | Static `dist/` | Works in a browser; no mDNS sync discovery, PO tokens best-effort |

## Build from Termux (no local toolchain)

Everything builds in GitHub Actions. With `gh` installed and logged in, from
a clone of this repo (add `-R OWNER/REPO` to any command to run it from
anywhere):

```bash
# CI: typecheck + lint + test + web build
gh workflow run ci.yml
gh run watch

# Android APK (also runs automatically on push to main)
gh workflow run android.yml
gh run watch
gh run download --name tubora-android        # grab the APK artifact

# Desktop installers (Linux/Windows/macOS matrix)
gh workflow run desktop.yml
gh run watch
gh run download --name tubora-desktop-linux  # or -windows / -macos

# Full release: Android + desktop, published as a GitHub release in one go
gh workflow run release.yml -f version=0.1.0
gh run watch
gh release view v0.1.0
gh release download v0.1.0                   # download every asset
```

Workflow summary:

| Workflow | Trigger | Inputs | Output |
| --- | --- | --- | --- |
| `ci.yml` (CI) | push, PR, dispatch | — | `tubora-web-dist` artifact |
| `android.yml` (Android) | push to `main`, dispatch | — | `tubora-android` APK artifact; non-blocking iOS simulator check |
| `desktop.yml` (Desktop) | dispatch | — | `tubora-desktop-{linux,windows,macos}` artifacts |
| `release.yml` (Release) | dispatch | `version` (default `0.1.0`) | GitHub release `v<version>` with Android + desktop assets |

Android release signing (optional but recommended) is covered in
[docs/RELEASE.md](docs/RELEASE.md).

## Local development

Requires Node 22+ and pnpm 10.

```bash
pnpm install
pnpm dev              # Vite dev server (web)
pnpm typecheck
pnpm lint
pnpm test
pnpm build:web        # -> dist/

pnpm electron:dev     # build web, launch Electron
# or, against the dev server:
TUBORA_DEV_URL=http://localhost:5173 pnpm exec electron .

pnpm pack:desktop     # electron-builder packages -> release/
```

Android locally (needs JDK 17 + Android SDK; native projects are generated
and gitignored — see [docs/ANDROID.md](docs/ANDROID.md)):

```bash
pnpm build:web
npx cap add android   # once
npx cap sync android
cd android && ./gradlew assembleDebug
```

## Architecture

One Vue codebase, thin native shells. Details in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); sync design in
[docs/SYNC.md](docs/SYNC.md); Android/iOS specifics and native plugins
(background-audio foreground service; mDNS still planned) in
[docs/ANDROID.md](docs/ANDROID.md).

## Privacy

- No Tubora account, server, analytics or tracking in the client.
- Requests go to YouTube/InnerTube directly (plus SponsorBlock/DeArrow if
  enabled, or your own proxy/Invidious/Piped instances if configured). Those
  services see your IP address like any other client.
- Sync is end-to-end encrypted between paired devices on your LAN; optional
  STUN/TURN is bring-your-own and only ever relays ciphertext.

## Honest status / known gaps

- Early (0.1.x) ground-up rewrite; expect rough edges.
- Android background audio uses a native foreground-service/MediaSession
  plugin (`plugins/background-audio`): lock-screen/notification controls,
  audio-focus and headphone-unplug handling. If playback stops with the
  screen off, exempt Tubora from battery optimisation in system settings.
- iOS has no signed/installable build (simulator CI only); the mDNS
  discovery plugin is still planned, so sync discovery is limited on mobile.
- Desktop builds are unsigned/unnotarised.
- PO token generation depends on YouTube's BotGuard attestation accepting
  the environment; it can fail, in which case a degraded cold-start token is
  used and some playback may be refused. YouTube can change InnerTube at any
  time and break clients like this one.
- Not affiliated with YouTube or Google.

## Licence & attribution

MIT — see `LICENSE` (to be added with the first release) and
[NOTICE.md](NOTICE.md). Tubora is original code built on open-source
libraries, notably:

- [youtubei.js](https://github.com/LuanRT/YouTube.js) — InnerTube client
- [bgutils-js](https://github.com/LuanRT/BgUtils) — BotGuard / PO tokens
- [Shaka Player](https://github.com/shaka-project/shaka-player) — DASH/HLS playback
- [SponsorBlock](https://sponsor.ajay.app/) and [DeArrow](https://dearrow.ajay.app/) — community segment/title data
- Vue, Pinia, vue-router, Vite, Electron, Capacitor
