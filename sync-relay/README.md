# Tubora encrypted pairing relay

The relay is a small, stateless WebSocket signalling service used to connect two Tubora devices. It **does not receive, store or decrypt library data**. Once connected, the devices exchange data over a WebRTC data channel protected by DTLS and an additional AES-GCM encryption layer derived from the one-time pairing code.

The relay only forwards WebRTC offer, answer and ICE messages. It sees the devices' network addresses and a random room identifier while they are paired.

## Run locally

Requires Node.js 20 or newer.

```sh
npm install
npm start
```

The server listens on port 8787 by default. Set `PORT` to change it. `GET /healthz` returns a small JSON health response for monitoring and container health checks.

## Deploy on Vercel

Tubora's hosted signalling relay also has a Vercel Functions implementation in `api/ws.js`. The project is linked to this repository at the `sync-relay` root and uses the `fra1` region.

1. Provision an Upstash Redis database for the Vercel team and connect it to the `tubora-sync-relay` project.
2. Ensure the project has `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in its Production and Preview environments. Keep both values encrypted; never commit them.
3. Deploy the `development` branch to the linked Vercel project.
4. Check `https://tubora-sync-relay-lol-creative.vercel.app/api/healthz`. It must return HTTP 200 and `{"status":"ok","service":"tubora-sync-relay"}`.
5. Set the Device Sync WebSocket URL to `wss://tubora-sync-relay-lol-creative.vercel.app/api/ws`.

The Vercel endpoint uses WebSockets with Fluid Compute and Redis-backed room state so that separate function instances can exchange signalling messages. Vercel Hobby function connections have a finite maximum duration; clients must reconnect and rejoin when a connection closes. The relay health endpoint checks Redis reachability as well as environment configuration.

**Current deployment status:** the Vercel project and functions are deployed, but the relay is not ready until an Upstash Redis database is connected and the two environment variables are present. The health endpoint deliberately returns HTTP 503 until then.

## Deploy with Docker Compose and automatic HTTPS

1. Point a DNS name (for example, `sync.example.net`) at the server's public IP address.
2. Copy `.env.example` to `.env` and set `SYNC_DOMAIN` to that DNS name.
3. Allow inbound TCP ports 80 and 443 through the server firewall. Allow UDP 443 if you want HTTP/3.
4. From this directory, run:

```sh
cp .env.example .env
# Edit .env and set SYNC_DOMAIN
docker compose up -d --build
```

Caddy obtains and renews the TLS certificate automatically. Use `wss://your-domain` as the relay URL in Tubora. The relay itself is not published directly to the internet; only Caddy's HTTPS ports are exposed.

Check relay health from the host with `curl -fsS https://your-domain/healthz`. Docker also monitors the relay container and waits for it to become healthy before starting Caddy.

To inspect or stop the services:

```sh
docker compose logs -f
docker compose down
```

The Docker Compose stack deploys the **signalling relay only**. It does not host TURN. Tubora uses a public STUN server for ordinary peer-to-peer connections; if a network blocks direct WebRTC traffic, configure a trusted TURN URI, username and credential in Tubora's Device Sync settings. TURN credentials are held by the client and are not sent to this signalling relay. No public Tubora relay or TURN service is operated by this repository.

## Security and limits

- No user accounts, database, file storage or persistent pairing records.
- Pairing room identifiers are random and short-lived.
- The secret portion of the pairing code is never sent to this server.
- Messages are limited to 16 KiB and connections are rate-limited.
- The relay forwards signalling messages only; library snapshots travel directly between peers over the encrypted WebRTC data channel.
- Device Sync merges subscriptions, playlists, profiles, settings, watch history and search history. Deletion tombstones propagate supported removals so deleted records are not reintroduced by an older peer snapshot.
- Conflicting record fields use the newer pairing snapshot timestamp; keep device clocks accurate and run sync again after making changes on either device.
- The peer connection and automatic sync timer operate only while Tubora remains running. OS suspension or termination pauses syncing.

Terminate TLS at a trusted reverse proxy. Keep the relay and host operating system updated, and keep TURN credentials private.
