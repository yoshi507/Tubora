# @tubora/background-audio

Local Capacitor 7 plugin (`TuboraBackgroundAudio`) giving Tubora background
playback controls. Playback itself stays in the WebView — the native side only
mirrors now-playing metadata and forwards user actions to JS. The native
`android/`/`ios/` app projects are CI-generated, so this package lives in the
repo and is picked up by `cap sync` (it must be a dependency of the app, e.g.
`"@tubora/background-audio": "file:plugins/background-audio"`).

## API

```ts
setNowPlaying({ title, artist?, artworkUrl?, durationSec?, positionSec?, playing }): Promise<void>
setPlaybackState({ playing, positionSec?, durationSec? }): Promise<void>
stop(): Promise<void>
requestNotificationPermission(): Promise<{ granted: boolean }>
addListener('mediaAction', e => { /* e.action: play|pause|next|previous|seek|stop, e.positionSec? */ })
```

Feature-detect with `Capacitor.isPluginAvailable('TuboraBackgroundAudio')` and
fall back to `navigator.mediaSession` on web/desktop. Call
`requestNotificationPermission()` before the first `setNowPlaying` on
Android 13+ (the service still runs if denied, but its notification is hidden).

## Android

Java-only library (namespace `io.tubora.backgroundaudio`, no Kotlin, no
androidx.media). `BackgroundAudioService` is a foreground service of type
`mediaPlayback` hosting a platform `MediaSession` and a `MediaStyle`
notification (previous / play-pause / next / stop, async artwork). It handles
audio focus (pause on transient loss/duck, resume on gain), the
becoming-noisy broadcast (headphones unplugged → pause), and stops itself on
`onTaskRemoved`. Permissions are declared in the plugin manifest:
`FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`,
`POST_NOTIFICATIONS`, `INTERNET` (artwork). No wake lock is held.

## iOS

Swift plugin: `AVAudioSession` `.playback` category,
`MPNowPlayingInfoCenter`, `MPRemoteCommandCenter` (play/pause/toggle/next/
previous/seek/stop). Ships both a podspec and `Package.swift`, like the
upstream Capacitor plugins.

**CI note:** background audio on iOS also requires `audio` in
`UIBackgroundModes` in the generated app's `Info.plist` — that file is not
committed, so the iOS CI job must patch it after `cap add ios`.
