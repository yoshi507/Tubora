# Encrypted LAN sync

Goal: keep subscriptions, playlists, history (and optionally settings) in
step between your own devices — phone, desktop, tablet — with **no Tubora
server and no account**. Devices talk directly on the local network; anything
that leaves a device is end-to-end encrypted to a paired device's key.

Status: this document is the design/interface contract. Discovery plugins
(mDNS) are planned, not implemented (see [ANDROID.md](ANDROID.md)); until
then pairing/transport pieces should be treated as work in progress and the
manual fallbacks below are the reliable path.

## What syncs

Per-category toggles live in `AppSettings.syncCategories`
(`src/core/types.ts`), defaulting to:

| Category        | Default |
| --------------- | ------- |
| `subscriptions` | on      |
| `playlists`     | on      |
| `history`       | on      |
| `settings`      | off (device-specific UI choices usually shouldn't travel) |

Downloads, cached media and PO tokens never sync.

## Pairing (first time)

Trust is established out-of-band, never by discovery alone:

1. Device A shows a QR code containing: its peer id, LAN address/port, and
   the fingerprint (SHA-256) of its long-term sync public key, plus a
   short-lived one-time pairing secret.
2. Device B scans the QR (or the user types the address + fingerprint
   manually — the fallback when cameras/mDNS are unavailable).
3. B connects, both sides prove possession of their private keys, and each
   shows a short confirmation code derived from both public keys. The user
   confirms the codes match on both screens.
4. Each device stores the other's public key as a trusted peer. Later
   connections authenticate against that key; a changed key is a hard error
   until the user re-pairs.

Keys are generated per install and stored in platform secure storage where
available (Keychain/Keystore via Capacitor, OS keychain on desktop); they are
never synced, exported in plaintext, or sent to any server.

## Discovery (after pairing)

- Preferred: mDNS/Bonjour advertisement of `_tubora-sync._tcp` with TXT
  records `{peerId, name, keyFingerprint}` (native plugin on mobile; Node
  mDNS in the Electron main process on desktop). A discovered peer is only a
  hint — the connection still has to authenticate against the paired key.
- Fallback: manual `IP:port` entry, and "last known address" retry.
- Plain web builds have no mDNS and no listening socket: they can act as a
  client to a paired device's address if the browser allows it, but cannot be
  discovered. This is a platform limitation, not a bug.

## Transport & encryption

- Primary transport is a direct encrypted channel between the two devices on
  the LAN (WebRTC data channel with manual/mDNS-assisted signalling, or a
  TLS WebSocket to the peer's listener where the platform allows one).
- `AppSettings` carries optional `stunUrl` / `turnUrl` / `turnUsername` /
  `turnCredential` for users who run their own STUN/TURN to sync across
  networks. Defaults are empty: out of the box, sync is LAN-only and contacts
  no third party. A TURN server only ever relays ciphertext.
- Payloads are encrypted with an authenticated cipher (e.g. XChaCha20-Poly1305
  or AES-GCM) using session keys derived from the paired long-term keys
  (X25519 + HKDF). Sync messages carry per-record versions/timestamps so
  merges are deterministic: last-writer-wins per record, with tombstones for
  deletions, and both sides converge to the same state regardless of order.

## Threat model, honestly

- Protects against: passive snooping on the LAN, a malicious/compromised
  relay or TURN server, other apps/devices impersonating a paired peer.
- Does not protect against: a compromised paired device (it has the data),
  traffic analysis (a network observer can see two devices syncing), or
  YouTube seeing playback requests — sync privacy is separate from playback
  privacy.
- If a device is lost, unpair it on the remaining devices; its key stops
  being trusted. There is no remote wipe and no account recovery — by design.
