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
./gradlew assembleRelease
```

The release build is currently unsigned (`app-release-unsigned.apk`) and must be signed with your Android release key before public distribution. GitHub Actions publishes both debug and unsigned release APK artifacts for validation.

The iOS simulator app can be built with Xcode or xcodebuild without signing. GitHub Actions also builds an unsigned arm64 iOS device app and packages it as an `.ipa` artifact. The IPA is a build artifact, not a signed install-ready release: it must be signed with an appropriate Apple distribution or development identity before installation on physical devices. No Apple sign-in is part of Tubora.

## Current scope

The mobile target builds Tubora's web renderer into separate Capacitor Android and iOS application packages. It uses the existing mobile navigation, safe-area-aware top and bottom bars, responsive settings screens, and the native splash/status-bar configuration.

Device Sync is available in Settings on mobile and desktop. Pairing is a fully device-to-device WebRTC handshake with no Tubora account, signalling relay or cloud library. The first device creates an offer QR; the second scans it and displays an answer QR; the first scans that response to complete pairing. QR codes are generated locally and can be shared with the platform share sheet; camera scanning is enabled on WebViews exposing BarcodeDetector, with manual copy/paste as a fallback. The WebRTC data channel uses DTLS plus an additional AES-GCM encryption layer. Once paired, the peer connection and five-minute sync timer remain active when the Settings panel is closed, provided the app process remains alive. The Sync with other devices button requests a fresh library snapshot from both peers; automatic sync also runs when the app returns online or becomes visible. STUN is used for network discovery only. Users may optionally configure a TURN provider if their network blocks direct peer connections. Deletion tombstones propagate removals of profiles, subscriptions, playlists, playlist items, watch history and search history.

Known release limitations: the current mobile player is still based on the shared web renderer rather than a platform-specific native player; OS-level sync while the app is suspended or terminated, background audio and bundled TURN infrastructure are not implemented. Users can enter their own TURN server credentials in Device Sync settings. Android debug and unsigned release APKs, an iOS simulator app and an unsigned iOS device IPA are produced by GitHub Actions. Android release signing, iOS signing, store preparation and real-device QA are still required before public release.
