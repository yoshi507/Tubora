# Android (and iOS) via Capacitor

Tubora's mobile apps are the same Vue web app wrapped with
[Capacitor 7](https://capacitorjs.com/). The native projects are **generated,
not committed**: `android/` and `ios/` are in `.gitignore`, and CI creates them
fresh on every run. That keeps the repo small and avoids merge pain in
generated Gradle/Xcode files — at the cost that native customisations must be
applied by script/plugin, not by hand-editing the generated project.

## How CI builds it

`.github/workflows/android.yml` (push to `main` + manual dispatch):

1. JDK 21 (Temurin) + Android SDK, Node 22 + pnpm 10.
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

Local flow (needs Android Studio / SDK + JDK 21):

```bash
pnpm install
pnpm build:web
npx cap add android        # once; generates android/ (gitignored)
npx cap sync android       # after every web build / plugin change
npx cap open android       # or: cd android && ./gradlew assembleDebug
```

## Background audio: foreground-service plugin (implemented)

Status: **implemented** as the local Capacitor plugin in
`plugins/background-audio/` (`@tubora/background-audio`, a `file:`
dependency, so `cap sync` discovers it in CI). The web player remains the
single source of truth for playback; the native side mirrors state and
forwards controls.

Android (`io.tubora.backgroundaudio`):

- Foreground service with `android:foregroundServiceType="mediaPlayback"`;
  permissions `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`,
  `POST_NOTIFICATIONS` (runtime-requested on first play, API 33+).
- Platform `MediaSession` + `Notification.MediaStyle` notification with
  artwork, title/artist and previous/play-pause/next/stop actions;
  lock-screen and headset controls arrive in JS as `mediaAction` events.
- Audio focus: pause on transient loss/duck, resume on gain if it was
  playing; abandon on user pause/stop. Headphone-unplug
  (`ACTION_AUDIO_BECOMING_NOISY`) pauses. Service stops on task removal,
  playback end, or the stop action; sticky only while playing.
- If screen-off playback still stops on a device, exempt Tubora from
  battery optimisation (Settings → Apps → Tubora → Battery → Unrestricted)
  — some OEM skins kill foreground services aggressively.

iOS: the plugin sets `AVAudioSession` `.playback`, Now Playing info and
remote commands; CI patches `UIBackgroundModes: audio` into the generated
`Info.plist`. iOS remains simulator-CI only, no signed build.

TypeScript bridge: `src/core/playback/backgroundAudio.ts` (typed plugin
interface, Media Session API web fallback, feature-detected, never throws),
wired in `PlayerController` — load/play/pause/seek/throttled position sync
out, `mediaAction` controls in.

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
