# Notice & attributions

Tubora is original code, distributed under the MIT licence. It is not
affiliated with, endorsed by, or sponsored by YouTube or Google. "YouTube" is
a trademark of Google LLC.

Tubora depends on the following open-source projects; each remains under its
own licence (full texts ship in `node_modules/<package>/LICENSE` and in the
projects' repositories):

| Project | Use in Tubora | Licence |
| --- | --- | --- |
| [youtubei.js](https://github.com/LuanRT/YouTube.js) | InnerTube API client | MIT |
| [bgutils-js](https://github.com/LuanRT/BgUtils) | BotGuard attestation / PO token generation | MIT |
| [Shaka Player](https://github.com/shaka-project/shaka-player) | DASH/HLS adaptive playback | Apache-2.0 |
| [Vue](https://vuejs.org/), [Pinia](https://pinia.vuejs.org/), [vue-router](https://router.vuejs.org/) | UI framework and state | MIT |
| [Vite](https://vitejs.dev/) | Build tooling | MIT |
| [Electron](https://www.electronjs.org/) + electron-builder | Desktop shell and packaging | MIT |
| [Capacitor](https://capacitorjs.com/) | Android/iOS native wrapper | MIT |
| [qrcode](https://github.com/soldair/node-qrcode) | Sync pairing QR codes | MIT |

Runtime data services (optional, user-toggleable, contacted directly by the
client):

- [SponsorBlock](https://sponsor.ajay.app/) — community-submitted sponsor
  segment data, licensed CC BY-NC-SA 4.0 by its contributors.
- [DeArrow](https://dearrow.ajay.app/) — community titles/thumbnails, same
  licensing family as SponsorBlock.

No code from FreeTube or any other YouTube client was copied into Tubora;
feature inspiration only.
