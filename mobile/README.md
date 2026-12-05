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

The mobile target reuses Tubora's web renderer and responsive layouts inside native application containers. It is a separate mobile package target, not a claim that all native integrations or the planned device-linking service are complete. Platform-specific playback, background audio, share-sheet integration, QR pairing and encrypted cross-device sync require their own implementation and validation before a public mobile release.
