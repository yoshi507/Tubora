# Encrypted LAN sync

Keep subscriptions, playlists, history, home interests (and optionally
settings) in step between your own devices — phone, laptop, tablet — with
**no Tubora server and no account**. Devices talk directly on the local
network; payloads are end-to-end encrypted to a paired device's key.

Status: implemented as a serverless LAN HTTP exchange (below). mDNS
discovery and the WebRTC transport (`src/core/sync/transport.ts`) remain
unused extras; sync does not need them.

## How to use it (phone ↔ laptop)

1. Put both devices on the **same Wi-Fi**.
2. On the **laptop first**: open **Sync** and leave Tubora open. Copy its
   pairing code.
3. On the **phone**: open **Sync**, paste the laptop's code, tap
   **Pair device**. It syncs straight away. Pairing is one-way — the
   laptop registers the phone automatically on that first verified sync,
   so there is no code to copy back.
4. After that, press **Sync now** on the phone whenever Tubora is open on
   the laptop. Tubora also tries automatically when the app comes to the
   foreground and a few seconds after library changes. On the laptop,
   **Sync now** starts the server and waits for the phone.

If the laptop's address changes (new DHCP lease), a successful sync
updates it automatically; if it can't connect, re-paste a fresh pairing
code or edit the device's **Address** on the Sync page.

## What syncs

Per-category toggles on the Sync page (`AppSettings.syncCategories`):

| Category        | Default |
| --------------- | ------- |
| `subscriptions` | on      |
| `playlists`     | on      |
| `history`       | on      |
| `interests`     | on      |
| `settings`      | off (theme/instances are often device-specific) |

Turning a category off keeps that data on the device only — a sync never
deletes or overwrites it there. Downloads, cached media, PO tokens, the
TURN credential and the sync opt-ins themselves never sync.

Merge is last-writer-wins per record (one record per subscription /
playlist item / history entry / settings / interests) with tombstones, so
concurrent adds on two devices union and deletions propagate. **Undo last
merge** on the Sync page restores the pre-merge state and re-stamps it so
the undo itself propagates on the next sync.

## Protocol

- Desktop (Electron) hosts a tiny HTTP server via the bridge
  (`window.tuboraBridge.syncServerStart / onSyncRequest / syncRespond`);
  `POST /tubora-sync/exchange` is forwarded to the renderer. It starts
  when the app opens, so a paired phone can sync whenever Tubora is
  running on the laptop.
- The phone POSTs `{ deviceId, hello, pairing, payload }`: a signed
  hello (ECDSA P-256), its pairing payload (public keys), and its records
  AES-GCM-encrypted with an ECDH-derived session key. The laptop verifies
  the hello against the paired key (key changes are a hard error),
  decrypts, merges, and replies in the same round trip with its merged
  set encrypted the same way. One round trip syncs both directions.
- First contact: an unknown device is only auto-registered inside a
  **pairing window** — 10 minutes after the user opens the Sync page or
  presses Sync now on the laptop — and only after its hello verifies and
  its payload decrypts. Outside the window it is refused. Auto-pairing is
  logged, toasted, and revocable from the Sync page. Honest limit: anyone
  on the LAN who initiates during that window could pair, so only open it
  on networks you trust.
- Revoked devices are refused until explicitly re-paired. Device ids are
  a hash of the signing public key, so a pairing code cannot be tampered
  with to point at different keys.
- On Android/iOS the request goes through CapacitorHttp (WebView fetch is
  CORS/mixed-content blocked from a plain-http LAN address). Plain web
  builds can only act as a client where the browser allows it, and cannot
  host.

## Threat model, honestly

- Protects against: passive snooping on the LAN (payloads are ciphertext;
  only device ids/names and timing are visible), other devices
  impersonating a paired peer, a changed/swapped device key.
- Does not protect against: a compromised paired device (it has the
  data), traffic analysis, someone pairing during an open pairing window
  on a hostile network, or YouTube seeing playback requests.
- If a device is lost, revoke it on the remaining devices; its key stops
  being trusted. There is no remote wipe and no account recovery — by
  design.
