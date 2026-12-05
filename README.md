# Tubora

**A privacy-focused YouTube client, built on the open-source FreeTube project.**

Tubora is an independent community fork of [FreeTube](https://github.com/FreeTubeApp/FreeTube). It aims to keep the privacy-respecting playback and library features that make FreeTube useful while developing a distinctive interface and new cross-device capabilities.

## Project status

Tubora is at the beginning of its fork and rebranding work. The inherited FreeTube features are the starting point; the items below are development goals, not claims that they are already implemented.

### Existing foundation

- Privacy-focused YouTube playback
- Local subscriptions, profiles, playlists and watch history
- SponsorBlock and DeArrow
- Built-in and Invidious extractor options
- Configurable external proxy support
- Themes, keyboard shortcuts, picture-in-picture and more

### Tubora development goals

- A complete liquid-glass-inspired interface redesign
- Electric-blue default accent with user-customisable colours
- Dark, light and system appearance options
- Adjustable transparency and blur, with reduced-motion support
- Encrypted device pairing and synchronisation for library data and settings
- More resilient proxy and connection-error handling
- Dedicated Android and iOS experiences

Device sync, the redesigned interface and mobile apps are not yet implemented. They will be developed incrementally and tested independently.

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

Tubora is distributed under **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)**, in accordance with the upstream project. See [LICENSE](./LICENSE) for the full licence text.

Changes and redistributed versions must comply with the AGPL and preserve applicable copyright and licence notices.
