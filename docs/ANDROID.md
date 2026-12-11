# Android (and iOS) via Capacitor

Tubora's mobile apps are the same Vue web app wrapped with
[Capacitor 7](https://capacitorjs.com/). The native projects are **generated,
not committed**: `android/` and `ios/` are in `.gitignore`, and CI creates them
fresh on every run. That keeps the repo small and avoids merge pain in
generated Gradle/Xcode files — at the cost that native customisations must be
applied by script/plugin, not by hand-editing the generated project.

## How CI builds it

`.github/workflows/android.yml` (push to `main` + manual dispatch):

1. JDK 17 (Temurin) + Android SDK, Node 22 + pnpm 10.
2. `pnpm install --frozen-lockfile && pnpm build:web`
3. `npx cap add android` (only if `android/` is absent) then `npx cap sync android`
4. `./gradlew assembleDebug assembleRelease` in `android/`
5. APKs uploaded as the **`tubora-android`** artifact.

The release APK is signed only when the signing secrets are configured
(see [RELEASE.md](RELEASE.md)); otherwise it is `app-release-unsigned.apk`,
which cannot be installed directly — use the debug APK for sideloading tests.

A second, non-blocking job in the same workflow builds iOS for the simulator
on a macOS runner (`npx cap add ios`, `cap sync ios`, unsigned
`xcodebuild -sdk iphonesimulator`). It is `continue-on-error: true`: iOS is
best-effort until someone with a Mac/Apple Developer account owns it. There is
no signed iOS build and no App Store path yet.

## Capacitor config

`capacitor.config.ts` (owned outside this workstream; shown for reference):

```ts
import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'io.tubora.app',
  appName: 'Tubora',
  webDir: 'dist',
  backgroundColor: '#0b1020',
};
export default config;
```

Plugins already in `package.json`: `@capacitor/core`, `@capacitor/filesystem`
(downloads), `@capacitor/splash-screen`, `@capacitor/status-bar`, plus
`@capacitor/android` / `@capacitor/ios` / `@capacitor/cli` as devDependencies.

Local flow (needs Android Studio / SDK + JDK 17):

```bash
pnpm install
pnpm build:web
npx cap add android        # once; generates android/ (gitignored)
npx cap sync android       # after every web build / plugin change
npx cap open android       # or: cd android && ./gradlew assembleDebug
```

## Background audio: foreground-service plugin (planned)

Status: **not implemented yet.** The WebView will keep audio playing while the
app is backgrounded on many devices, but Android can kill the process and
there are no lock-screen controls. The planned fix is a small local Capacitor
plugin (working name `TuboraBackgroundAudio`) with a foreground service of
type `mediaPlayback` and a `MediaSession`.

Because `android/` is generated, the plugin must live outside it — as a local
plugin package in the repo (e.g. `plugins/background-audio/` with its own
`android/` source folder, registered via Capacitor's plugin discovery) so
`cap sync` picks it up in CI. Do not hand-edit the generated project.

Planned TypeScript interface (renderer side):

```ts
export interface NowPlayingInfo {
  title: string;
  artist?: string;        // channel name
  artworkUrl?: string;
  durationSec?: number;
  positionSec?: number;
  playing: boolean;
}

export interface BackgroundAudioPlugin {
  /** Start/refresh the foreground service + notification. */
  setNowPlaying(info: NowPlayingInfo): Promise<void>;
  /** Update position/play state without rebuilding the notification. */
  setPlaybackState(state: { playing: boolean; positionSec?: number }): Promise<void>;
  /** Stop the service and remove the notification. */
  stop(): Promise<void>;
  /** Lock-screen / notification / headset actions. Returns listener handle. */
  addListener(
    event: 'mediaAction',
    cb: (e: { action: 'play' | 'pause' | 'next' | 'previous' | 'seek'; positionSec?: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}
```

Native side sketch (Kotlin):

- `Service` with `startForeground(id, notification, FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)`
  (API 29+; declare `android:foregroundServiceType="mediaPlayback"` and the
  `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MEDIA_PLAYBACK` permissions in the
  plugin's `AndroidManifest.xml`, plus `POST_NOTIFICATIONS` runtime permission
  handling on API 33+).
- `MediaSessionCompat` (or platform `MediaSession`) fed from `setNowPlaying`,
  with a `MediaStyle` notification showing play/pause/next/previous.
- Actions are forwarded to JS via `notifyListeners('mediaAction', …)`; the
  web player remains the single source of truth for playback.
- The service must stop itself when playback ends or the task is swiped away
  (`onTaskRemoved`), and must not hold a wake lock beyond what playback needs.

The web layer should feature-detect: `Capacitor.isPluginAvailable('TuboraBackgroundAudio')`
and fall back to the Media Session API (`navigator.mediaSession`) on web/desktop.

## mDNS discovery plugin (planned, for LAN sync)

Status: **not implemented yet.** Encrypted LAN sync (see [SYNC.md](SYNC.md))
needs devices to find each other without a server. Browsers cannot do mDNS,
so mobile needs a native plugin; desktop can use the same interface backed by
a Node mDNS implementation in the Electron main process (not yet wired).

Planned interface:

```ts
export interface DiscoveredPeer {
  /** Stable per-install peer id (not a hardware identifier). */
  peerId: string;
  name: string;          // user-visible device name
  host: string;          // LAN IP or .local hostname
  port: number;
  /** SHA-256 fingerprint of the peer's sync public key, for pairing checks. */
  keyFingerprint: string;
}

export interface MdnsPlugin {
  /** Advertise this device as _tubora-sync._tcp with TXT records {peerId, name, fp}. */
  startAdvertising(opts: { peerId: string; name: string; port: number; keyFingerprint: string }): Promise<void>;
  stopAdvertising(): Promise<void>;
  startDiscovery(): Promise<void>;
  stopDiscovery(): Promise<void>;
  addListener(event: 'peerFound' | 'peerLost', cb: (peer: DiscoveredPeer) => void): Promise<{ remove: () => Promise<void> }>;
}
```

Native side sketch: Android `NsdManager` (`registerService` /
`discoverServices` for `_tubora-sync._tcp`), iOS `NWBrowser`/`NWListener`
(Bonjour, needs `NSLocalNetworkUsageDescription` + `NSBonjourServices` in
Info.plist). Discovery only finds candidates — pairing still requires the QR
code / fingerprint confirmation in SYNC.md; never trust a discovered peer
just because it advertises the right service type. A manual "enter IP:port"
fallback must always exist (mDNS is blocked on some networks, and there is no
mDNS at all in a plain browser tab).

## Signing

See [RELEASE.md](RELEASE.md) for keystore generation and the exact GitHub
Actions secret names. Short version: keys are never committed; CI decodes the
keystore from a secret and patches a `signingConfigs` block into the generated
`android/app/build.gradle` at build time.
