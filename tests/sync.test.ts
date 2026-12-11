import { describe, expect, it } from 'vitest';
import { defaultSettings } from '@/core/types';
import {
  BridgePeerDiscovery, PairedDeviceRegistry, SyncEngine, SyncLog, SyncPeer,
  buildIceConfig, createHello, createSnapshot, decodePairingPayload,
  decodeSignal, decryptFromWire, deriveSessionKey, encodePairingPayload,
  encryptToWire, filterByCategories, liveRecords, loadOrCreateIdentity,
  mergeRecords, normaliseEndpoint, pairingStringFor, restoreSnapshot,
  verifyHello, type KeyValueStore, type SyncRecord,
} from '@/core/sync';

class MemoryStore implements KeyValueStore {
  map = new Map<string, string>();
  async get(k: string): Promise<string | null> { return this.map.get(k) ?? null; }
  async set(k: string, v: string): Promise<void> { this.map.set(k, v); }
}

const rec = (
  id: string, kind: string, updatedAt: number, deviceId = 'dev-a',
  data: unknown = { v: updatedAt }, deleted = false,
): SyncRecord => ({ id, kind, data, updatedAt, deviceId, ...(deleted ? { deleted: true } : {}) });

describe('device identity + hello', () => {
  it('creates, persists and reloads the same identity', async () => {
    const store = new MemoryStore();
    const first = await loadOrCreateIdentity(store, 'Phone');
    const second = await loadOrCreateIdentity(store, 'Ignored name');
    expect(second.deviceId).toBe(first.deviceId);
    expect(second.name).toBe('Phone');
    expect(first.publicKeyJwk.crv).toBe('P-256');
    expect(first.ecdhPublicKeyJwk.crv).toBe('P-256');
  });

  it('different stores get different device ids', async () => {
    const a = await loadOrCreateIdentity(new MemoryStore());
    const b = await loadOrCreateIdentity(new MemoryStore());
    expect(a.deviceId).not.toBe(b.deviceId);
  });

  it('signed hello verifies, tampered/stale/wrong-key hellos fail', async () => {
    const me = await loadOrCreateIdentity(new MemoryStore(), 'Me');
    const other = await loadOrCreateIdentity(new MemoryStore(), 'Other');
    const hello = await createHello(me, 1_000_000);
    expect(await verifyHello(hello, me.publicKeyJwk, { now: 1_000_100 })).toBe(true);
    expect(await verifyHello({ ...hello, name: 'Evil' }, me.publicKeyJwk, { now: 1_000_100 })).toBe(false);
    expect(await verifyHello(hello, other.publicKeyJwk, { now: 1_000_100 })).toBe(false);
    expect(await verifyHello(hello, me.publicKeyJwk, { now: 1_000_000 + 10 * 60_000 })).toBe(false);
  });
});

describe('pairing payload', () => {
  it('round-trips through base64url', async () => {
    const id = await loadOrCreateIdentity(new MemoryStore(), 'Laptop');
    const code = pairingStringFor(id, ['192.168.1.20:4747']);
    expect(code).not.toMatch(/[+/=]/);
    const decoded = await decodePairingPayload(code);
    expect(decoded.deviceId).toBe(id.deviceId);
    expect(decoded.name).toBe('Laptop');
    expect(decoded.endpoints).toEqual(['192.168.1.20:4747']);
    expect(decoded.ecdhPublicKeyJwk?.x).toBe(id.ecdhPublicKeyJwk.x);
    expect(decoded.nonce.length).toBeGreaterThan(8);
  });

  it('rejects garbage and tampered device ids', async () => {
    await expect(decodePairingPayload('not a code!!')).rejects.toThrow(/pairing code/i);
    const id = await loadOrCreateIdentity(new MemoryStore());
    const payload = await decodePairingPayload(pairingStringFor(id));
    const tampered = encodePairingPayload({ ...payload, deviceId: 'someone-else' });
    await expect(decodePairingPayload(tampered)).rejects.toThrow(/does not match/);
  });
});

describe('merge engine', () => {
  it('last-writer-wins per record with change log', () => {
    const local = [rec('1', 'history', 100), rec('2', 'history', 100)];
    const remote = [rec('1', 'history', 200, 'dev-b'), rec('3', 'history', 50, 'dev-b')];
    const { merged, changes } = mergeRecords(local, remote);
    expect(merged).toHaveLength(3);
    expect(merged.find((r) => r.id === '1')?.updatedAt).toBe(200);
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: '1', action: 'updated', source: 'remote' }),
      expect.objectContaining({ recordId: '3', action: 'added', source: 'remote' }),
    ]));
  });

  it('older remote never overwrites newer local; no changes reported', () => {
    const { merged, changes } = mergeRecords(
      [rec('1', 'history', 300)], [rec('1', 'history', 200, 'dev-b')]);
    expect(merged[0]?.updatedAt).toBe(300);
    expect(changes).toEqual([]);
  });

  it('tombstones win when newer and are retained', () => {
    const { merged, changes } = mergeRecords(
      [rec('1', 'subscription', 100)],
      [rec('1', 'subscription', 200, 'dev-b', null, true)]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.deleted).toBe(true);
    expect(liveRecords(merged)).toEqual([]);
    expect(changes[0]?.action).toBe('deleted');
  });

  it('a newer live record resurrects over an older tombstone', () => {
    const { merged } = mergeRecords(
      [rec('1', 'subscription', 200, 'dev-a', null, true)],
      [rec('1', 'subscription', 300, 'dev-b')]);
    expect(merged[0]?.deleted).toBeUndefined();
  });

  it('union semantics: concurrent subscription / playlist-item adds both survive', () => {
    const local = [rec('chan-a', 'subscription', 100), rec('pl1:v1', 'playlist-item', 100)];
    const remote = [rec('chan-b', 'subscription', 90, 'dev-b'), rec('pl1:v2', 'playlist-item', 90, 'dev-b')];
    const { merged } = mergeRecords(local, remote);
    expect(liveRecords(merged, 'subscription').map((r) => r.id).sort())
      .toEqual(['chan-a', 'chan-b']);
    expect(liveRecords(merged, 'playlist-item')).toHaveLength(2);
  });

  it('is commutative and deterministic, including exact ties', () => {
    const a = [rec('1', 'history', 100, 'dev-a', { v: 'a' }), rec('2', 'history', 100, 'dev-a')];
    const b = [rec('1', 'history', 100, 'dev-b', { v: 'b' }), rec('2', 'history', 100, 'dev-a', null, true)];
    const ab = mergeRecords(a, b).merged;
    const ba = mergeRecords(b, a).merged;
    expect(ab).toEqual(ba);
    // tombstone wins the tie on record 2
    expect(ab.find((r) => r.id === '2')?.deleted).toBe(true);
  });

  it('same id in different kinds does not collide', () => {
    const { merged } = mergeRecords(
      [rec('x', 'subscription', 100)], [rec('x', 'history', 100, 'dev-b')]);
    expect(merged).toHaveLength(2);
  });

  it('does not mutate inputs', () => {
    const local = [rec('1', 'history', 100, 'dev-a', { nested: [1] })];
    const { merged } = mergeRecords(local, []);
    (merged[0]?.data as { nested: number[] }).nested.push(2);
    expect((local[0]?.data as { nested: number[] }).nested).toEqual([1]);
  });

  it('snapshot/restore round-trips as a deep copy (undo)', () => {
    const records = [rec('1', 'playlist', 100, 'dev-a', { title: 'Mix' })];
    const snap = createSnapshot(records, 123);
    const restored = restoreSnapshot(snap);
    expect(restored).toEqual(records);
    (restored[0]?.data as { title: string }).title = 'Changed';
    expect((snap.records[0]?.data as { title: string }).title).toBe('Mix');
    expect(() => restoreSnapshot({ version: 2 } as never)).toThrow(/snapshot/i);
  });

  it('category opt-ins filter by kind; unknown kinds stay home', () => {
    const records = [
      rec('1', 'subscription', 1), rec('2', 'playlist-item', 1),
      rec('3', 'settings', 1), rec('4', 'mystery', 1), rec('5', 'history', 1),
    ];
    const kept = filterByCategories(records, defaultSettings.syncCategories);
    expect(kept.map((r) => r.id)).toEqual(['1', '2', '5']);
    expect(filterByCategories(records, { mystery: true }).map((r) => r.id)).toEqual(['4']);
  });
});

describe('ECDH + AES-GCM channel crypto', () => {
  it('both sides derive the same key; round-trip works, tamper fails', async () => {
    const a = await loadOrCreateIdentity(new MemoryStore(), 'A');
    const b = await loadOrCreateIdentity(new MemoryStore(), 'B');
    const keyA = await deriveSessionKey(a.ecdhKey.privateKey, b.ecdhPublicKeyJwk);
    const keyB = await deriveSessionKey(b.ecdhKey.privateKey, a.ecdhPublicKeyJwk);
    const wire = await encryptToWire(keyA, 'hello sync 🔒');
    expect(wire).not.toContain('hello');
    expect(await decryptFromWire(keyB, wire)).toBe('hello sync 🔒');
    const parsed = JSON.parse(wire) as { iv: string; ciphertext: string };
    const flipped = (parsed.ciphertext[0] === 'A' ? 'B' : 'A') + parsed.ciphertext.slice(1);
    await expect(decryptFromWire(keyB, JSON.stringify({ ...parsed, ciphertext: flipped })))
      .rejects.toThrow();
    // a third device cannot decrypt
    const c = await loadOrCreateIdentity(new MemoryStore(), 'C');
    const keyC = await deriveSessionKey(c.ecdhKey.privateKey, a.ecdhPublicKeyJwk);
    await expect(decryptFromWire(keyC, wire)).rejects.toThrow();
  });

  it('uses a fresh IV per message', async () => {
    const a = await loadOrCreateIdentity(new MemoryStore());
    const b = await loadOrCreateIdentity(new MemoryStore());
    const key = await deriveSessionKey(a.ecdhKey.privateKey, b.ecdhPublicKeyJwk);
    const one = JSON.parse(await encryptToWire(key, 'same')) as { iv: string };
    const two = JSON.parse(await encryptToWire(key, 'same')) as { iv: string };
    expect(one.iv).not.toBe(two.iv);
  });
});

describe('transport config + signal codec', () => {
  it('no STUN/TURN configured => no ice servers (host candidates only)', () => {
    expect(buildIceConfig(defaultSettings)).toEqual({ iceServers: [] });
  });

  it('user STUN/TURN settings are honoured, nothing else added', () => {
    const config = buildIceConfig({
      stunUrl: 'stun:stun.example.org:3478', turnUrl: 'turn:turn.example.org:3478',
      turnUsername: 'u', turnCredential: 'p',
    });
    expect(config.iceServers).toEqual([
      { urls: 'stun:stun.example.org:3478' },
      { urls: 'turn:turn.example.org:3478', username: 'u', credential: 'p' },
    ]);
  });

  it('offer/answer exchange via injected peer connections', async () => {
    // Minimal fake RTCPeerConnection: enough to exercise SyncPeer wiring.
    class FakeChannel {
      readyState = 'open';
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      peer: FakeChannel | null = null;
      send(data: string): void { this.peer?.onmessage?.({ data }); }
      close(): void { this.readyState = 'closed'; }
    }
    class FakePC {
      connectionState: RTCPeerConnectionState = 'new';
      iceGatheringState: RTCIceGatheringState = 'complete';
      localDescription: { type: string; sdp: string } | null = null;
      onconnectionstatechange: (() => void) | null = null;
      ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
      onicegatheringstatechange: (() => void) | null = null;
      channel = new FakeChannel();
      static last: FakePC | null = null;
      constructor() { FakePC.last = this; }
      createDataChannel(): FakeChannel { return this.channel; }
      async createOffer(): Promise<{ type: 'offer'; sdp: string }> { return { type: 'offer', sdp: 'sdp-offer' }; }
      async createAnswer(): Promise<{ type: 'answer'; sdp: string }> { return { type: 'answer', sdp: 'sdp-answer' }; }
      async setLocalDescription(d: { type: string; sdp: string }): Promise<void> { this.localDescription = d; }
      async setRemoteDescription(d: { type: string }): Promise<void> {
        if (d.type === 'offer') {
          // link channels both ways like a real connection would
          const initiator = FakePC.initiator;
          if (initiator) {
            initiator.channel.peer = this.channel;
            this.channel.peer = initiator.channel;
          }
          this.ondatachannel?.({ channel: this.channel });
        }
      }
      close(): void { /* noop */ }
      static initiator: FakePC | null = null;
    }

    const aId = await loadOrCreateIdentity(new MemoryStore(), 'A');
    const bId = await loadOrCreateIdentity(new MemoryStore(), 'B');
    const keyA = await deriveSessionKey(aId.ecdhKey.privateKey, bId.ecdhPublicKeyJwk);
    const keyB = await deriveSessionKey(bId.ecdhKey.privateKey, aId.ecdhPublicKeyJwk);

    const received: string[] = [];
    const peerA = new SyncPeer({
      sessionKey: keyA,
      createPeerConnection: () => {
        const pc = new FakePC(); FakePC.initiator = pc;
        return pc as unknown as RTCPeerConnection;
      },
    });
    const peerB = new SyncPeer({
      sessionKey: keyB,
      onMessage: (t) => received.push(t),
      createPeerConnection: () => new FakePC() as unknown as RTCPeerConnection,
    });

    const offer = await peerA.createOffer();
    expect(decodeSignal(offer)).toEqual({ type: 'offer', sdp: 'sdp-offer' });
    const answer = await peerB.acceptOffer(offer);
    expect(decodeSignal(answer).type).toBe('answer');
    await peerA.acceptAnswer(answer);
    await expect(peerA.acceptAnswer(offer)).rejects.toThrow(/answer/);

    await peerA.send('encrypted hello');
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual(['encrypted hello']);
    peerA.close(); peerB.close();
  });
});

describe('discovery + registry + log', () => {
  it('without a bridge: manual endpoints only, with an honest reason', async () => {
    const discovery = new BridgePeerDiscovery(undefined);
    const result = await discovery.discover(['192.168.1.20:4747', 'bad endpoint', 'https://host.local:9/x']);
    expect(result.peers).toEqual([
      { endpoint: '192.168.1.20:4747', source: 'manual' },
      { endpoint: 'host.local:9', source: 'manual' },
    ]);
    expect(result.reason).toMatch(/mDNS/);
  });

  it('with a bridge: mDNS peers merge with manual, deduped', async () => {
    const discovery = new BridgePeerDiscovery({
      discoverPeers: async () => [
        { endpoint: '10.0.0.5:4747', name: 'Tablet' },
        { endpoint: '192.168.1.20:4747' },
      ],
    });
    const result = await discovery.discover(['192.168.1.20:4747']);
    expect(result.peers).toHaveLength(2);
    expect(result.peers[1]).toMatchObject({ endpoint: '10.0.0.5:4747', source: 'mdns-bridge' });
    expect(result.reason).toBeUndefined();
  });

  it('normaliseEndpoint rejects junk', () => {
    expect(normaliseEndpoint('')).toBeNull();
    expect(normaliseEndpoint('a b')).toBeNull();
    expect(normaliseEndpoint('my-pc')).toBe('my-pc');
  });

  it('registry add/rename/revoke/list persists; re-pair un-revokes', async () => {
    const store = new MemoryStore();
    const registry = new PairedDeviceRegistry(store);
    const peer = await loadOrCreateIdentity(new MemoryStore(), 'Tablet');
    const payload = await decodePairingPayload(pairingStringFor(peer));
    await registry.add(payload, 100);
    expect((await registry.list()).map((d) => d.name)).toEqual(['Tablet']);
    await registry.rename(peer.deviceId, 'Kitchen tablet');
    expect((await registry.get(peer.deviceId))?.name).toBe('Kitchen tablet');
    await registry.revoke(peer.deviceId);
    expect(await registry.list()).toEqual([]);
    expect((await registry.list({ includeRevoked: true }))[0]?.revoked).toBe(true);
    await registry.add(payload, 200);
    expect((await registry.list())[0]?.revoked).toBe(false);
    await expect(registry.rename('nope', 'x')).rejects.toThrow(/Unknown/);
  });

  it('sync log persists and caps', async () => {
    const log = new SyncLog(new MemoryStore());
    await log.append({ direction: 'merge', status: 'ok', changeCount: 2 }, 1000);
    await log.append({ direction: 'error', status: 'error', message: 'boom' }, 2000);
    const entries = await log.list();
    expect(entries).toHaveLength(2);
    expect(entries[1]?.message).toBe('boom');
    await log.clear();
    expect(await log.list()).toEqual([]);
  });
});

describe('SyncEngine', () => {
  function makeEngine(store = new MemoryStore()) {
    const applied: SyncRecord[][] = [];
    const engine = new SyncEngine({
      store,
      getSettings: () => defaultSettings,
      applyRecords: (records) => { applied.push(records); },
      deviceName: 'Phone',
    });
    return { engine, applied, store };
  }

  it('pairs, exports only opted-in categories, imports + undo', async () => {
    const { engine, applied } = makeEngine();
    const peerId = await loadOrCreateIdentity(new MemoryStore(), 'Laptop');
    const device = await engine.pairWith(pairingStringFor(peerId));
    expect(device.name).toBe('Laptop');
    await expect(engine.pairWith(await engine.pairingCode())).rejects.toThrow(/this device/);

    await engine.setLocalRecords([
      rec('chan-a', 'subscription', 100),
      rec('settings', 'settings', 100), // settings category off by default
    ]);
    expect((await engine.exportRecords()).map((r) => r.id)).toEqual(['chan-a']);

    const result = await engine.importRecords([
      rec('chan-b', 'subscription', 90, peerId.deviceId),
      rec('settings', 'settings', 999, peerId.deviceId), // must be ignored
    ], peerId.deviceId);
    const ids = result.merged.map((r) => `${r.kind}:${r.id}`).sort();
    expect(ids).toEqual(['settings:settings', 'subscription:chan-a', 'subscription:chan-b']);
    // local settings record untouched by the newer remote one
    expect(result.merged.find((r) => r.kind === 'settings')?.updatedAt).toBe(100);
    expect(applied.at(-1)).toEqual(result.merged);
    expect(result.changes).toHaveLength(1);

    const undone = await engine.restore(result.undoSnapshot);
    expect(undone.map((r) => r.id).sort()).toEqual(['chan-a', 'settings']);
    expect((await engine.logEntries()).map((e) => e.direction)).toContain('merge');
  });

  it('handleWireMessage verifies hello and merges sync-records', async () => {
    const { engine } = makeEngine();
    const peerId = await loadOrCreateIdentity(new MemoryStore(), 'Laptop');
    const device = await engine.pairWith(pairingStringFor(peerId));

    const hello = await createHello(peerId);
    const reply = await engine.handleWireMessage(
      JSON.stringify({ type: 'hello', hello }), device);
    expect(reply).toContain('tubora-hello');

    const badReply = await engine.handleWireMessage(
      JSON.stringify({ type: 'hello', hello: { ...hello, name: 'Evil' } }), device);
    expect(badReply).toBeNull();

    const ack = await engine.handleWireMessage(JSON.stringify({
      type: 'sync-records',
      records: [rec('chan-x', 'subscription', 10, peerId.deviceId)],
    }), device);
    expect(JSON.parse(ack ?? '{}')).toEqual({ type: 'sync-ack', changeCount: 1 });
    expect((await engine.localRecords()).map((r) => r.id)).toEqual(['chan-x']);
  });

  it('createPeer refuses unknown/revoked devices', async () => {
    const { engine } = makeEngine();
    await expect(engine.createPeer('nope')).rejects.toThrow(/Unknown/);
    const peerId = await loadOrCreateIdentity(new MemoryStore(), 'Laptop');
    await engine.pairWith(pairingStringFor(peerId));
    await engine.devices.revoke(peerId.deviceId);
    await expect(engine.createPeer(peerId.deviceId)).rejects.toThrow(/revoked/);
  });
});
