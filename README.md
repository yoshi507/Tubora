# Tubora

**A privacy-focused YouTube client, built on the open-source FreeTube project.**

Tubora is an independent community fork of [FreeTube](https://github.com/FreeTubeApp/FreeTube). It aims to keep the privacy-respecting playback and library features that make FreeTube useful while developing a distinctive interface and new cross-device capabilities.

## Project status

Tubora is an active fork and rebrand. It retains the upstream FreeTube playback and library foundation while introducing its own visual identity and cross-platform build targets.

### Inherited features

- Privacy-focused YouTube playback
- Local subscriptions, profiles, playlists and watch history
- SponsorBlock and DeArrow
- Built-in and Invidious extractor options
- Configurable external proxy support
- Themes, keyboard shortcuts, picture-in-picture and more

### Tubora work in progress

- Tubora branding, application identity and deep-link scheme
- Liquid-glass styling across the top navigation, side navigation and cards
- Electric-blue default accent, with existing colour customisation retained
- Adjustable glass transparency and blur in Theme Settings
- Responsive mobile layout and Capacitor Android/iOS build scaffolding
- Encrypted peer-to-peer device pairing through an offline offer/answer QR exchange, library merge, deletion tombstones, and automatic sync every five minutes while the app is running
- Fork-specific desktop build and release workflows

### Still to implement before a full release

- OS-level background sync while the app is closed or suspended, and optional TURN fallback for restrictive networks
- A fully native mobile playback engine and background audio integrations
- More resilient proxy and YouTube IP-block recovery, with clear failure reporting
- Replacement Windows and macOS binary application icons
- Successful full desktop packaging and platform QA; Android debug and iOS simulator builds already pass in CI, but store signing and native integrations remain

The mobile target currently packages the responsive web renderer in native application shells. It is not yet a feature-complete native mobile client. Device pairing uses an offline two-step WebRTC offer/answer exchange: scan the first device's QR code on the second, then scan the response QR on the first. No Tubora account, signalling relay, cloud database or library storage is involved. Once paired, encrypted library snapshots travel over the direct WebRTC data channel; Settings offers manual two-way sync and automatic sync every five minutes or when the app becomes visible or the network returns while the app process remains alive. The Settings panel may be closed after pairing. Deletion tombstones cover profiles, subscriptions, playlists, playlist items, watch history and search history. Google's public STUN service is used only for network discovery; users may optionally configure a TURN provider for networks that block direct connections. Sync pauses when the operating system suspends or terminates the app.

## Development

Tubora inherits FreeTube's Electron and Vue-based application architecture.

Requirements and setup:

- Git
- Node.js (use the version specified by the upstream project)
- pnpm

```sh
git clone https://github.com/yoshi507/Tubora.git
cd Tubora
pnpm install
pnpm run dev
```

Run the existing lint checks with:

```sh
pnpm run lint
```

## Upstream project and acknowledgements

Tubora is based on [FreeTube](https://github.com/FreeTubeApp/FreeTube) by the FreeTube contributors. The upstream project and its contributors retain their original copyright and attribution. Tubora is an independent fork and is not an official FreeTube release.

## Licence

Tubora is distributed under **GNU Affero General Public License version 3 only (AGPL-3.0-only)**, in accordance with the upstream project. See [LICENSE](./LICENSE) for the full licence text.

Changes and redistributed versions must comply with the AGPL and preserve applicable copyright and licence notices.
