# Changelog

All notable changes to Tubora are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.6] - 2026-12-25

### Added
- Linux arm64 desktop builds (AppImage, .deb and .tar.gz) alongside the
  existing x64 builds, for 64-bit Raspberry Pi OS and other arm64 Linux.
  Built on a native arm64 CI runner; package architecture is verified in
  CI. Candidate until tested on a real Raspberry Pi. Electron stays on
  the existing 35.x line — no Electron/TypeScript major upgrade.

## [0.2.5] - 2026-12-13

### Fixed
- Shorts search works again. List ops (search/trending/channel) no
  longer follow the getVideo client rotation: verified live, ANDROID
  and WEB_EMBEDDED search answer HTTP 400, iOS search dies in the
  youtubei.js parser, and TVHTML5 search returns nothing — rotation
  starting at ANDROID burned both local attempts and never reached
  WEB. Search now uses WEB, then mobile-web (whose VideoWithContext
  results are now parsed), then the Invidious hedge/Piped. The list
  deadline is 15s (cold session creation alone is ~5-6s), routes that
  never ran because the deadline expired are named in diagnostics,
  identical parallel searches are deduped/cached, and a failed Shorts
  round falls back to the last-good feed cached on the device.
- Desktop VOD playback: Shaka now gets an explicit MIME type
  (`application/dash+xml` / `application/x-mpegURL`) instead of
  sniffing the parser from the URL — a generated data: DASH manifest
  was fed to the HLS parser and rejected with error 4032
  (HLS_PLAYLIST_HEADER_MISSING). Ranged generated-DASH pairs lead the
  pot-less direct muxed format (which answers 403 to every UA and
  surfaced as media error 4), and a second <=480p DASH pair is added
  so the walk is not just two candidates.
- Request detection is structural, not `instanceof Request`:
  youtubei.js's bundled fetch shim uses a different Request class in
  some runtimes, and the instanceof miss silently downgraded POSTs to
  GET-with-body.

## [0.2.4] - 2026-12-12

### Fixed
- Live streams play on desktop. WEB/iOS return no HLS/DASH manifest and
  no muxed format for live, and live adaptive formats carry no
  init/index segment ranges, so the generated DASH manifest was the
  only candidate and Shaka rejected it (error 4002,
  DASH_NO_SEGMENT_INFO). Extraction now also asks the mobile-web
  client, which returns a live HLS manifest, whenever a video is live
  (or adaptive-only) with no HLS route; live HLS leads the desktop
  candidate walk. If HLS segments still fail, a live merged-MSE
  fallback fetches iOS adaptive video+audio fMP4 segment snapshots
  through the Electron bridge and appends them to MSE SourceBuffers
  (desktop equivalent of Android's merged pair).
- Generated adaptive DASH manifests now carry SegmentBase
  indexRange/Initialization ranges (captured from local, Invidious and
  Piped routes), so Shaka can parse them for VOD; a range-less
  generated manifest is no longer offered to Shaka as a
  guaranteed-failure candidate.
- Playback diagnostics are complete and bounded: live/format/manifest
  context lines are always included, and stringified Shaka errors
  collapse to `Shaka error <code> (<name>)` instead of a stack trace
  that truncated the attempts list.
- Candidate-exhaustion re-resolve treats a format gaining segment
  ranges as a new candidate worth retrying.

## [0.2.3] - 2026-12-12

### Fixed
- Desktop playback actually plays instead of sitting on the thumbnail:
  - Candidate order: pot-less googlevideo HLS/DASH manifests (segments
    answer 403) no longer lead the desktop walk; trusted pot/proxied
    adaptive first, then the muxed plain-src safety net, then the
    pot-less manifests. Shaka candidates also stall out faster.
  - Shaka attempts now call play() during the attempt (they could sit
    paused on the poster until timeout), and a candidate only counts
    as working when time actually advances (or canplay with autoplay
    genuinely blocked) — a frozen first frame is a failure that falls
    through to the next stream.
  - Shaka http(s) loads on desktop go through the main-process bridge
    (scheme plugin), removing renderer CORS/preflight failures on
    googlevideo segments; route-bound headers (iOS UA) are applied,
    and segment HTTP errors are logged for diagnostics.
  - A wedged Shaka unload() after a failed load no longer blocks the
    candidate walk forever (hard timeout, player recreated).
  - Silent video-only streams are only tried when nothing with audio
    exists; accepting one masked total failure and blocked the
    enrichment re-resolve.
  - Shaka ABR prefers AVC and caps at 720p so weak desktop hardware
    is not asked to software-decode 1080p AV1/VP9.
  - Electron presents the iOS client UA for googlevideo media hosts
    (stream URLs are client-bound; plain-src loads cannot set headers).
  - Watch page shows a loading overlay naming the stream being tried
    instead of a silent thumbnail, and the stream label on desktop too.

## [0.2.2] - 2026-12-11

### Fixed
- Cross-platform parity pass (Android / iOS / Windows / macOS / Linux /
  web audited feature by feature):
  - Desktop in-app downloads actually persist: the Electron downloads
    bridge (`userData/downloads`) is implemented in main+preload; before
    this they silently fell back to in-memory storage on every desktop OS.
  - Media keys no longer stolen system-wide by globalShortcut (which
    also double-toggled); Media Session (SMTC/Now Playing/MPRIS) owns them.
  - Windows notification identity (AppUserModelId); macOS local-network
    usage description for sync.
  - Sync: desktop-as-client goes through the Electron HTTP bridge (no
    CORS/Private-Network-Access block), sync server answers PNA
    preflight, pairing endpoints prefer real LAN addresses, Sync page
    explains Windows Private-network/firewall, macOS Local Network and
    Linux firewall steps, and warns that phone/web codes can't host.
  - iOS: generated Info.plist now declares background audio, the narrow
    ATS local-networking exception and local-network usage description
    (LAN sync was ATS-blocked as shipped); iOS simulator CI is blocking;
    fullscreen falls back to
    webkitEnterFullscreen and reverts UI on rejection; native-HLS
    detection reads manifests[]; notification permission is no longer
    prompted on iOS where nothing uses it.
  - Capacitor download file URLs go through convertFileSrc so offline
    playback can load them from the WebView.
  - Release workflow is gated on typecheck+tests, refuses to publish
    without Android signing secrets, stamps a monotonic versionCode and
    verifies the APK signature with apksigner before staging.

## [0.2.1] - 2026-12-11

### Fixed
- Desktop/Linux actually works: every route failed with "Failed to
  execute 'fetch' on 'Window': Illegal invocation" because bare
  `fetch` references were called unbound (CapacitorHttp masked it on
  Android). Extraction now routes through a main-process HTTP bridge
  (net.fetch, CORS-free) on Electron, CapacitorHttp on mobile, and a
  bound global fetch elsewhere — no bare fetch references remain.
  Shaka segment/caption CORS injection, notification/fullscreen/
  clipboard permissions, PO-token bridge unwrap, Google-first search
  suggestions and pot/HLS-first desktop playback candidates included.
- Sync is real: encrypted LAN sync phone <-> laptop with no server.
  The desktop hosts a local exchange endpoint; pairing is one-way
  (paste the laptop code on the phone, first sync runs immediately,
  laptop auto-registers the phone inside a 10-minute pairing window).
  Subscriptions, playlists, history, settings and interests merge
  last-writer-wins with tombstones, undo, sync log and auto-sync on
  foreground/change. Stub devices from earlier builds need re-pairing.

## [0.2.0] - 2026-12-11

### Fixed
- Seeking: pot-less iOS googlevideo URLs refuse far-offset ranges (403),
  so enrichment (PO-token Invidious formats/HLS, which seek fine) now
  retries, runs non-blocking in the background, merges into the cache,
  and playback re-resolves once on candidate exhaustion instead of
  walking doomed iOS pairs at the seek position. Cached candidate lists
  without pot/HLS expire in 60s instead of 10 minutes. Chunked source
  validates Content-Range alignment so misaligned bytes fail cleanly
  instead of corrupting the MP4 parser.
- Shorts actually load: the opaque html background no longer covers the
  behind-WebView video, bounds are sent before load, transparency is
  restored on every exit path, and the mini-player hides on /shorts.
- Performance: search/trending hedge Invidious against local (first
  non-empty wins), dead instances removed with persisted 6h health
  cooldowns, ladder backoff sleeps removed, per-op deadlines,
  DeArrow/SponsorBlock timeouts and off the playback critical path,
  hq thumbnails instead of maxres (~10x fewer bytes), music rows lose
  per-row backdrop blur, existing Full-glass installs migrate to
  Reduced once on mobile, list render caps, instant watch paint from
  summary data.

### Added
- Fullscreen watch playback (native immersive + orientation lock,
  back exits, auto-hiding controls) and skip back/forward 10s buttons,
  keyboard j/l/arrows, f for fullscreen.

## [0.1.9] - 2026-12-11

### Fixed
- Shorts play full-bleed: the native video now sits behind the WebView
  filling the viewport with aspect-fill cropping, so header, action rail,
  channel/title and progress draw over the video instead of the video
  being shrunk into an offset letterboxed rect. Feed prefers flagged/
  vertical shorts and drops known-landscape clips when alternatives exist;
  missing channel names are backfilled from resolved details.
- Music home sections actually render their results: section state was
  mutated through a raw object bypassing Vue reactivity, so the timeout
  fired but skeletons never cleared. Sections now have a 12s deadline
  with staggered fallbacks (interest mix, trending) and diagnostic
  error/retry cards. Same reactivity fix applied to Home sections.
- Watch page no longer overflows horizontally at phone widths: layout
  columns can shrink below min-content, up-next rows/chips wrap, long
  titles and URLs break, and an overflow-x guard stops right-edge
  cropping (Subscribe, titles) at 360-412px.

## [0.1.8] - 2026-12-11

### Fixed
- Watch playback no longer bets everything on one generated `data:` DASH
  manifest. Adaptive video+audio now pair natively via ExoPlayer
  MergingMediaSource (multiple heights/routes for fallthrough), remaining
  DASH loads its manifest outside the bounded-range wrapper, and error
  diagnostics include the cause chain. Enrichment deadline raised to 12s
  with parallel instance races — the Invidious instance took 7.2s for a
  video whose HLS/PO-token formats were being discarded at 7s, leaving a
  single candidate.
- UI no longer pinch-zooms: viewport locked, WebView zoom disabled
  natively (system font scaling still works).
- Music home sections load with cache + timeout and per-section
  error/retry instead of skeleton cards forever; home deferred sections
  have an observer failsafe and the same load timeout.
- Settings custom accent colour is a rainbow circle in the swatch row,
  not a stray square under it.

## [0.1.7] - 2026-12-11

### Fixed
- Root cause of stream 403s: iOS-client googlevideo URLs reject
  open-ended/large Range requests (ExoPlayer's progressive default) while
  serving bounded ranges. Native playback now uses a chunked HTTP data
  source capping each Range to 512 KiB with sequential reopen, so iOS
  AAC/adaptive streams play and seek.
- PO-token-bearing Invidious formats/HLS are ordered before iOS adaptive
  candidates (they serve open-ended ranges directly).

## [0.1.6] - 2026-12-11

### Fixed
- Playback candidates are route-diverse and source-tagged (iOS HLS/AAC,
  Invidious HLS/audio, proxied muxed, DASH) with per-candidate request
  headers applied in ExoPlayer, instead of a wall of same-route AAC
  formats that 403 together. Shorts with only adaptive formats get a
  generated DASH candidate instead of "no playable stream". Retry
  re-mints fresh stream URLs instead of reusing cached ones.
- Playback errors are concise (no duplicated wall of text) with a
  Copy diagnostics button naming route/client/status per candidate.

### Added
- Comments are a button with count + top-comment preview opening a
  bottom sheet (mobile) / panel (desktop) with the full paginated
  comment list (infinite scroll + load more), replies expansion and
  Top/Newest sort. Up next is reachable without scrolling past comments.

## [0.1.5] - 2026-12-11

### Fixed
- Android playback uses a native Media3 ExoPlayer engine (foreground
  service + positioned video overlay) instead of the WebView player, whose
  googlevideo streams failed on-device. Watch, music (screen-off +
  lock-screen controls) and Shorts (loop, tap, swipe) all play natively
  with automatic candidate fallthrough; web/desktop keep the WebView
  player. Video-only streams are never offered without audio.
- All emoji UI icons replaced with a proper inline SVG icon set
  (Shorts nav, like/dislike, mute, and every other control).
- Like/view/subscriber counts formatted accurately (8.4K, 8K — never
  fake-precise 8000), exact values in tooltips.

## [0.1.4] - 2026-12-11

### Fixed
- Playback actually plays: watch page never set a stream src (element
  race), local WEB streams are PO-token 403s — now iOS-client streams/HLS,
  proxied Piped muxed and Invidious enrichment are merged, and the player
  walks playback candidates with stall/error fallthrough and honest
  retry UI instead of silent 0:00. Music uses the audio-only pipeline.
- Description (descriptionHtml) and comments merge across routes instead
  of showing "none returned".
- No white screen on launch/resume: themed boot splash, deferred init,
  page transition delay removed.

### Added
- Shorts on the phone nav bar (Home/Shorts/Subs/Library/More) and rail;
  top bar is wordmark + search icon + profile (no input pill).
- Search history + live autocomplete suggestions, autofocus, skeletons,
  stale-while-revalidate caching for search and home sections.

### Performance
- Mobile glass blur capped, no backdrop-filter on scrolling cards,
  Reduced glass default on mobile, right-sized lazy thumbnails,
  deferred below-fold home sections, code-split player/extraction.

## [0.1.3] - 2026-12-11

### Fixed

- Search/trending/music no longer die with "no routes": local InnerTube
  session generation fixed (locally generated sessions made search return
  HTTP 400), dead default Invidious/Piped instances replaced and merged
  with built-in fallbacks, live Invidious instance discovery, native
  CapacitorHttp fetch on Android/iOS to bypass WebView CORS, circuit
  breaker half-open recovery so routes can never all be skipped, and
  empty results fall through to the next route.
- Error cards now list routes tried by name with the failure reason
  instead of "[object Object]".
- Adaptive-only videos get a generated DASH manifest so playback has
  audio+video instead of silent video-only.

### Added

- Interest-based homepage: first run asks "What do you want to see?"
  (category chips + your own topics), then Home builds per-interest
  sections plus continue watching, subscriptions and trending, each
  loading independently. Editable via Customise on Home or Settings.
- Music home uses your interests too, with per-section errors instead
  of a full-page failure.
- Shorts: first-open interest picker, then a full-screen vertical
  snap-scrolling feed built from those interests — autoplay/pause on
  scroll, like/dislike/save/share/mute, progress, channel info,
  swipe + desktop keyboard navigation. Entry in More / desktop rail;
  phone bottom bar stays four items.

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
