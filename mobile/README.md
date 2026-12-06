# Tubora Mobile

This folder contains the Capacitor project definition for dedicated Android and iOS application packages. The native shells bundle Tubora's separately compiled web renderer; they do not load the desktop Electron interface.

## Build prerequisites

- Node.js 20 or newer
- The root project's pnpm dependencies
- Android builds: Android SDK and JDK 21
- iOS builds: macOS with Xcode

## Local setup

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run pack:web
cd mobile
npm install
npx cap add android
npx cap sync android
```

For iOS, run `npx cap add ios` on macOS, then `npx cap sync ios`.

The Android debug package can be built with:

```sh
cd android
./gradlew assembleDebug
```

The iOS simulator app can be built with Xcode or xcodebuild without signing.

## Current scope

The mobile target builds Tubora's web renderer into separate Capacitor Android and iOS application packages. It uses the existing mobile navigation, safe-area-aware top and bottom bars, responsive settings screens, and the native splash/status-bar configuration.

Device Sync is available in Settings on mobile and desktop. Pairing uses a one-time code, WebRTC data channels, and AES-GCM encryption. Pairing codes are rendered locally as QR codes and can be handed off with the platform share sheet. In-app camera scanning is enabled on WebViews that expose the BarcodeDetector API; manual code entry remains available as a fallback. After pairing, the peer connection and five-minute sync timer remain active when the Settings panel is closed, provided the app process remains alive. The Sync with other devices button in Settings requests a fresh library snapshot from both peers; automatic sync also runs when the app returns online or becomes visible. The relay only forwards signalling data; it does not receive library snapshots. Deletion tombstones propagate removals of profiles, subscriptions, playlists, playlist items, watch history and search history.

Known release limitations: the current mobile player is still based on the shared web renderer rather than a platform-specific native player; OS-level sync while the app is suspended or terminated, background audio and bundled TURN infrastructure are not implemented. Users can enter their own TURN server credentials in Device Sync settings. Android debug and iOS simulator builds are produced by GitHub Actions, but store signing and real-device QA are still required before release.
