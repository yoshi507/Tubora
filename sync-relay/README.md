# Tubora encrypted pairing relay

The relay is a small, stateless WebSocket signalling service used to connect two Tubora devices. It **does not receive, store or decrypt library data**. Once connected, the devices exchange data over a WebRTC data channel protected by DTLS and an additional AES-GCM encryption layer derived from the one-time pairing code.

The relay only forwards WebRTC offer, answer and ICE messages. It sees the devices' network addresses and a random room identifier while they are paired.

## Run locally

```sh
cd sync-relay
npm install
npm start
```

The server listens on port 8787 by default. Set `PORT` to change it.

## Deploy securely

For internet pairing, expose the service through a TLS reverse proxy and use a `wss://` URL in Tubora. Example Caddy site:

```text
sync.example.net {
    reverse_proxy 127.0.0.1:8787
}
```

You can also run the included Dockerfile:

```sh
docker build -t tubora-sync-relay .
docker run --restart unless-stopped -p 127.0.0.1:8787:8787 tubora-sync-relay
```

Place a TLS reverse proxy in front of the container. Do not expose an unencrypted `ws://` relay to the public internet.

## Security and limits

- No user accounts, database, file storage or persistent pairing records.
- Pairing room identifiers are random and short-lived.
- The secret portion of the pairing code is never sent to this server.
- Messages are limited to 16 KiB and connections are rate-limited.
- The client uses WebRTC with a public STUN server. Networks that block direct peer-to-peer traffic may require a TURN service; TURN configuration is not bundled yet.
- Pairing performs an encrypted library merge when connected. Conflicting records use the newer pairing snapshot timestamp, so keep device clocks accurate. Run it again to transfer later changes. Deletions are not propagated as tombstones yet.

This relay is intentionally simple. Keep it updated and terminate TLS at a trusted reverse proxy.
