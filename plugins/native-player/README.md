# @tubora/native-player

Local Capacitor 7 plugin (`TuboraNativePlayer`) giving Tubora a native
Android player: Media3 ExoPlayer in a `mediaPlayback` foreground service.
It exists because WebView `<video>`/Shaka playback of googlevideo streams
fails on-device (CORS on fetch-based loaders, codec gaps, PO-token 403s);
ExoPlayer's native HTTP stack sidesteps all three. The native
`android/`/`ios/` app projects are CI-generated, so this package lives in
the repo and is picked up by `cap sync` (it must be a dependency of the app:
`"@tubora/native-player": "file:plugins/native-player"`).

The app-side typed bridge is `src/core/playback/nativePlayer.ts` — prefer
importing from there. Feature-detect with `isNativePlayerAvailable()`
(Android + plugin present) and keep the WebView player everywhere else.

## Architecture

- **`NativePlayerService`** (Android, Java) — foreground service hosting the
  single ExoPlayer, a Media3 `MediaSession`, and a media notification
  (previous / play-pause / next / stop, async artwork). Audio focus and
  becoming-noisy (headphones unplugged → pause) are handled by ExoPlayer
  (`setAudioAttributes(..., handleAudioFocus=true)`,
  `setHandleAudioBecomingNoisy(true)`); `WAKE_MODE_NETWORK` keeps screen-off
  playback alive. Adaptive track selection is capped at 1080p; in
  audio-only mode the video track is disabled entirely.
- **`ChunkedHttpDataSource`** (Android, Java) — progressive/audio
  candidates (and generated `data:` DASH, whose single segment is the
  whole adaptive file) are fetched in bounded ≤512KiB ranges, reopening
  sequentially per chunk. Pot-less googlevideo URLs 403 on ExoPlayer's
  open-ended `Range: bytes=0-` but serve bounded ranges (verified live
  2026-12-11); HLS/route-DASH keep the normal factory (segments are
  already bounded). Seeking, per-candidate headers, redirects and
  length reporting (Content-Range/`clen` inference) are preserved; a
  403 on any chunk fails the candidate immediately, no retry loop.
- **Candidate fallthrough is native.** `load()` takes an ordered candidate
  list; on a player error, a >15s not-ready stall, or >20s continuous
  mid-playback buffering, the service walks to the next candidate preserving
  position, emitting `candidateFailed` each time. `load()` resolves when a
  candidate first reaches ready/playing and rejects only after every
  candidate failed, with a per-candidate summary. After total failure the
  service stays foreground with a paused notification (so JS can load the
  next queue item from the background, which cannot start a fresh foreground
  service on Android 12+); pressing play retries the candidate walk.
- **`TuboraNativePlayerPlugin`** — the JS contract plus the video overlay
  (below). When the service is already running, plugin methods call it
  directly instead of `startForegroundService`, so background queue
  auto-advance does not trip foreground-service start restrictions.
- **iOS** is a stub: `load()` rejects as unavailable, controls no-op,
  `getState()` reports idle. Web/desktop get the same behaviour from the
  bridge's web fallback.

Media3 is pinned to **1.8.0** in `android/build.gradle` (all five modules:
exoplayer, exoplayer-dash, exoplayer-hls, session, ui) because it builds
against the compileSdk 35 / AGP 8.7.2 that Capacitor 7 generates in CI;
bump it together with the CI Android platform, not independently.

## Bridge API

```ts
load({ candidates: [{ url, kind: 'hls'|'dash'|'progressive'|'audio', label,
                        source?, headers? }],
       startPositionMs?, autoplay?, audioOnly?, title?, artist?,
       artworkUrl?, loop? }): Promise<NativePlayerStateEvent>
play() / pause() / stop(): Promise<void>
seekTo({ positionMs }): Promise<void>
setRate({ rate }) / setVolume({ volume }) / setMuted({ muted })
setLoop({ loop }): Promise<void>
setBounds({ x, y, width, height, visible, resizeMode?, behindWebView? }): Promise<void>
setOverlayVisible({ visible }): Promise<void>
getState(): Promise<{ state, positionMs, durationMs, candidateIndex,
                      muted, volume, rate, error? }>
requestNotificationPermission(): Promise<{ granted: boolean }>

addListener('stateChanged', e => { /* state: idle|buffering|playing|paused|ended|error,
                                      positionMs, durationMs, candidateIndex, error? */ })
addListener('candidateFailed', e => { /* index, label, error, source? */ })
addListener('mediaAction', e => { /* action: play|pause|next|previous|stop|seek,
                                      positionMs? (seek only) */ })
addListener('tap', () => { /* overlay tapped; JS decides what it means */ })
```

Notes:

- `stateChanged` fires on every transition and, while playing, about every
  500ms with the position. `durationMs` is 0 while unknown/live.
- Notification/lock-screen play, pause and seek act natively **and** emit
  `mediaAction` so JS state stays in sync. Next/previous only emit the
  event — the queue lives in JS, which answers by calling `load()` again.
  Stop emits the event and tears down overlay + service.
- A second `load()` supersedes a pending one (the older promise rejects).
  `stop()` likewise rejects a pending `load()`.
- Candidate ordering lives in the bridge (`buildNativePlaybackCandidates`)
  and interleaves routes (stream URLs can be bound to the client/network
  that minted them), with pot-bearing routes first (pot-less iOS adaptive
  URLs 403 on large ranges; labels/diagnostics carry `pot`): video is
  pot HLS (Invidious before pot-less iOS) → other HLS → muxed → DASH →
  … → LBRY; audio is pot audio → pot HLS → iOS AAC → Invidious audio →
  HLS → proxied muxed → remaining audio → … (no pot anywhere = the
  previous iOS-first order). Video-only (no-audio)
  progressive formats are never candidates on their own; adaptive pairs
  are reached through a DASH manifest (route-provided, or generated by
  the bridge when adaptive formats are all a Short returned).
- Per-candidate `headers` (allowlisted natively: User-Agent, Referer,
  Origin, Accept-Language) are applied to that candidate's manifest,
  segment and media requests by rebuilding the HTTP data-source factory
  per attempt; they never leak into the next candidate. `source` is the
  route/client that minted the URL, for diagnostics.

## Bounds / overlay behaviour

Video mode renders into a native overlay added to the Activity content
view. JS positions it with `setBounds`:

```ts
const r = placeholder.getBoundingClientRect();
await TuboraNativePlayer.setBounds({
  x: r.x, y: r.y, width: r.width, height: r.height, visible: true,
});
```

Coordinates are CSS pixels (= dp); native multiplies by display density
to get device pixels for layout, and aligns the overlay to the WebView
viewport origin inside the content view (system-bar insets can offset
the two). Call `setBounds` on scroll/resize/route changes and whenever
the placeholder moves. `visible: false` hides the overlay without
stopping playback (mini-player, background, navigating away);
audio-only loads never create an overlay.
`setOverlayVisible({ visible: false })` hides the overlay independently
of bounds (comments sheet open) — bounds updates do not resurrect it —
and `visible: true` restores it at the last bounds, playback untouched.

Two overlay modes:

- **Above the WebView (default, Watch)** — a `PlayerView` (resize mode
  `fit`, black background, no built-in controller) over the placeholder.
  Overlay taps emit `tap` (vertical flings emit `swipe`) and do nothing
  natively. Web UI cannot draw over the video area in this mode —
  controls must live outside the bounds rect (or hide the overlay while
  shown).
- **Behind the WebView (`behindWebView: true`, Shorts)** — a
  `TextureView` in an `AspectRatioFrameLayout` inserted below the
  WebView, which the plugin makes transparent (restoring its original
  background when above-mode bounds arrive or on `stop()`). With
  full-viewport bounds and `resizeMode: 'zoom'` (aspect-fill,
  centre-crop) the video is full-bleed with no letterbox bars, and web
  chrome — header, action rail, channel/title, progress, bottom nav —
  draws and receives touches over it, so no occlusion insets shrink or
  offset the picture. The page must paint nothing (transparent
  backgrounds) over the bounds. Taps/swipes land on the WebView in this
  mode, not the plugin.

Activity destroy detaches the overlay but the service keeps playing; on
resume it reattaches if bounds were visible.

## Permissions

Declared in the plugin manifest: `FOREGROUND_SERVICE`,
`FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `POST_NOTIFICATIONS` (runtime on
Android 13+; call `requestNotificationPermission()` before the first
`load()` — playback works if denied, the notification is just hidden),
`INTERNET`, `WAKE_LOCK`.

Do not run this and `@tubora/background-audio` at the same time: both post
playback notifications/sessions. When the native player is active it owns
background playback; the background-audio bridge is for the WebView player.

## Limitations

- Android only; iOS/web/desktop must use the WebView player.
- No captions/subtitle rendering, no PiP, no playback-speed pitch control
  beyond ExoPlayer defaults, no DRM.
- One media item at a time (no native playlist); queue/advance is JS-driven
  via `mediaAction` next/previous and the `ended` state.
- Stall fallthrough is time-based (15s to first ready, 20s buffering); a
  very slow network can burn through candidates that would eventually work.
- The above-WebView overlay cannot be composited under web UI (the
  behind-WebView mode exists for that) and neither mode follows WebView
  scrolling by itself — JS must keep bounds in sync.
