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
- Encrypted peer-to-peer device pairing, library merge, foreground auto-sync every five minutes while paired, and sync on app resume, using a self-hosted WebSocket signalling relay
- Fork-specific desktop build and release workflows

### Still to implement before a full release

- Background sync, deletion propagation and bundled TURN infrastructure for device pairing
- A fully native mobile playback engine and background audio integrations
- More resilient proxy and YouTube IP-block recovery, with clear failure reporting
- Replacement Windows and macOS binary application icons
- Successful full desktop packaging and platform QA; Android debug and iOS simulator builds already pass in CI, but store signing and native integrations remain

The mobile target currently packages the responsive web renderer in native application shells. It is not yet a feature-complete native mobile client. Device pairing transfers encrypted library snapshots directly between peers and syncs automatically every five minutes, or when the app becomes visible or the network returns while the peer connection remains alive, as long as the Device Sync settings panel stays open. It requires a self-hosted WSS signalling relay, supports user-configured TURN servers for restrictive networks, but requires the user to provide a TURN service, does not synchronise deletions, and does not run as a background service.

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
