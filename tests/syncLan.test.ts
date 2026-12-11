import { describe, expect, it } from 'vitest';
import { defaultSettings, type AppSettings } from '@/core/types';
import {
  SyncEngine, exchangeUrl, liveRecords, projectRecords, sanitiseRecords,
  seedRecords, type KeyValueStore, type LibraryLike, type SyncFetch,
  type SyncRecord, type SyncServerBridge,
} from '@/core/sync';

class MemoryStore implements KeyValueStore {
  map = new Map<string, string>();
  async get(k: string): Promise<string | null> { return this.map.get(k) ?? null; }
  async set(k: string, v: string): Promise<void> { this.map.set(k, v); }
}

const allCategories = {
  subscriptions: true, playlists: true, history: true,
  settings: true, interests: true,
};
function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return { ...defaultSettings, syncCategories: { ...allCategories }, ...patch };
}
const channel = (id: string) => ({ id, name: `Channel ${id}`, avatar: '' });

interface Harness {
  engine: SyncEngine;
  library: LibraryLike;
  appSettings: AppSettings;
  applied: SyncRecord[][];
}

/** Engine wired like stores/services.ts: seed from library, project back. */
function makeDevice(name: string, opts: {
  library?: LibraryLike;
  settings?: AppSettings;
  fetchFn?: SyncFetch;
  bridge?: SyncServerBridge | null;
  store?: MemoryStore;
} = {}): Harness {
  const library: LibraryLike = opts.library ?? { subscriptions: [], playlists: [], playlistVideos: {}, history: [] };
  const appSettings = opts.settings ?? settings();
  const applied: SyncRecord[][] = [];
  let engine: SyncEngine;
  engine = new SyncEngine({
    store: opts.store ?? new MemoryStore(),
    deviceName: name,
    getSettings: () => appSettings,
    fetchFn: opts.fetchFn,
    bridge: opts.bridge ?? null,
    seedLocal: async () => {
      const [existing, identity] = await Promise.all([
        engine.localRecords(), engine.identity(),
      ]);
      await engine.setLocalRecords(seedRecords({
        library, settings: appSettings, existing,
        deviceId: identity.deviceId, categories: appSettings.syncCategories,
      }));
    },
    applyRecords: (records) => {
      applied.push(records);
      const projected = projectRecords(records, library, appSettings.syncCategories);
      Object.assign(library, projected.library);
      if (projected.settingsPatch) Object.assign(appSettings, projected.settingsPatch);
      if (projected.interests) appSettings.interests = projected.interests;
    },
  });
  return { engine, library, appSettings, applied };
}

/** Fake LAN: phone fetch POSTs straight into the laptop's handler. */
function fakeLan(laptop: SyncEngine, seenBodies: string[] = []): SyncFetch {
  return async (url, init) => {
    expect(url).toBe('http://192.168.1.20:4747/tubora-sync/exchange');
    seenBodies.push(init.body);
    const { status, body } = await laptop.handleExchangeRequest(init.body);
    return { ok: status < 300, status, text: async () => body };
  };
}

describe('LAN exchange round-trip (phone <-> laptop)', () => {
  it('one-way pairing + first sync auto-registers the phone and merges both ways', async () => {
    const laptop = makeDevice('Laptop', {
      library: {
        subscriptions: [channel('chan-laptop')],
        playlists: [{ id: 'pl1', title: 'Mix', videoIds: ['v1'], createdAt: 1, updatedAt: 10 }],
        playlistVideos: { pl1: [{ id: 'v1', title: 'One', channelId: 'c', channelName: 'C', thumbnail: '' }] },
        history: [],
      },
      settings: settings({ interests: [] }),
    });
    const bodies: string[] = [];
    const phone = makeDevice('Phone', {
      library: {
        subscriptions: [channel('chan-phone')],
        playlists: [], playlistVideos: {},
        history: [{ videoId: 'v9', title: 'Nine', channelName: 'C', thumbnail: '', positionSec: 42, watchedAt: 500 }],
      },
      settings: settings({ interests: ['music', 'tech'] }),
      fetchFn: fakeLan(laptop.engine, bodies),
    });

    // Laptop opens Sync (pairing window) and shows a code with endpoints;
    // phone pairs from it. Laptop has never seen the phone.
    laptop.engine.openPairingWindow();
    const code = await laptop.engine.pairingCode(['192.168.1.20:4747']);
    const paired = await phone.engine.pairWith(code);
    expect(paired.endpoints).toEqual(['192.168.1.20:4747']);
    expect(await laptop.engine.devices.list()).toEqual([]);

    const result = await phone.engine.syncNow();
    expect(result.failures).toEqual([]);
    expect(result.succeeded).toHaveLength(1);
    expect(result.succeeded[0]?.peerChangeCount).toBeGreaterThan(0);

    // Laptop auto-registered the phone; both libraries unioned.
    expect((await laptop.engine.devices.list()).map((d) => d.name)).toEqual(['Phone']);
    expect(laptop.library.subscriptions?.map((c) => c.id).sort())
      .toEqual(['chan-laptop', 'chan-phone']);
    expect(phone.library.subscriptions?.map((c) => c.id).sort())
      .toEqual(['chan-laptop', 'chan-phone']);
    expect(phone.library.playlists?.[0]?.title).toBe('Mix');
    expect(phone.library.playlistVideos?.pl1?.[0]?.id).toBe('v1');
    expect(laptop.library.history?.[0]?.videoId).toBe('v9');
    // Interests: populated phone list beats the laptop's empty one.
    expect(laptop.appSettings.interests).toEqual(['music', 'tech']);

    // Payload on the wire is ciphertext, not library JSON.
    expect(bodies[0]).not.toContain('chan-phone');
    expect(bodies[0]).toContain('ciphertext');

    // Second sync is a no-op change-wise.
    const again = await phone.engine.syncNow();
    expect(again.totalChanges).toBe(0);
    expect(again.succeeded[0]?.peerChangeCount).toBe(0);
  });

  it('unknown device outside the pairing window is refused; revoked too', async () => {
    const laptop = makeDevice('Laptop');
    const phone = makeDevice('Phone', { fetchFn: fakeLan(laptop.engine) });
    await phone.engine.pairWith(await laptop.engine.pairingCode(['192.168.1.20:4747']));

    // Window never opened on the laptop.
    const refused = await phone.engine.syncNow();
    expect(refused.succeeded).toEqual([]);
    expect(refused.failures[0]?.error).toMatch(/Not paired yet/);
    expect(await laptop.engine.devices.list()).toEqual([]);

    laptop.engine.openPairingWindow();
    expect((await phone.engine.syncNow()).succeeded).toHaveLength(1);

    const phoneId = (await phone.engine.identity()).deviceId;
    await laptop.engine.devices.revoke(phoneId);
    const revoked = await phone.engine.syncNow();
    expect(revoked.succeeded).toEqual([]);
    expect(revoked.failures[0]?.error).toMatch(/revoked/);
  });

  it('tampered payload / wrong keys cannot sync', async () => {
    const laptop = makeDevice('Laptop');
    laptop.engine.openPairingWindow();
    const tamperingFetch: SyncFetch = async (_url, init) => {
      const req = JSON.parse(init.body) as { payload: { ciphertext: string } };
      req.payload.ciphertext = (req.payload.ciphertext[0] === 'A' ? 'B' : 'A')
        + req.payload.ciphertext.slice(1);
      const { status, body } = await laptop.engine.handleExchangeRequest(JSON.stringify(req));
      return { ok: status < 300, status, text: async () => body };
    };
    const phone = makeDevice('Phone', { fetchFn: tamperingFetch });
    await phone.engine.pairWith(await laptop.engine.pairingCode(['192.168.1.20:4747']));
    const result = await phone.engine.syncNow();
    expect(result.succeeded).toEqual([]);
    expect(result.failures[0]?.error).toMatch(/decrypt/);
    // Failed decrypt must not auto-pair the device.
    expect(await laptop.engine.devices.list()).toEqual([]);
  });

  it('desktop syncNow hosts via the bridge and reports waiting', async () => {
    const requests: ((req: { id: string; body: string }) => void)[] = [];
    const responses: { id: string; status: number; body: string }[] = [];
    const bridge: SyncServerBridge = {
      syncServerStart: async () => ({ port: 4747, endpoints: ['192.168.1.20:4747'] }),
      onSyncRequest: (cb) => { requests.push(cb); return () => undefined; },
      syncRespond: async (id, status, body) => { responses.push({ id, status, body }); },
    };
    const laptop = makeDevice('Laptop', { bridge });
    const result = await laptop.engine.syncNow();
    expect(result.waiting).toBe(true);
    expect(result.endpoints).toEqual(['192.168.1.20:4747']);
    expect(laptop.engine.pairingWindowOpen()).toBe(true);
    expect(requests).toHaveLength(1);

    // A phone exchange arriving through the bridge gets a response.
    const phone = makeDevice('Phone', {
      library: { subscriptions: [channel('chan-x')], playlists: [], playlistVideos: {}, history: [] },
      fetchFn: async (_url, init) => {
        requests[0]?.({ id: 'req-1', body: init.body });
        await new Promise((r) => setTimeout(r, 20));
        const res = responses.find((r) => r.id === 'req-1');
        if (!res) throw new Error('no bridge response');
        return { ok: res.status < 300, status: res.status, text: async () => res.body };
      },
    });
    await phone.engine.pairWith(await laptop.engine.pairingCode(result.endpoints));
    expect((await phone.engine.syncNow()).succeeded).toHaveLength(1);
    expect(laptop.library.subscriptions?.map((c) => c.id)).toEqual(['chan-x']);
  });

  it('deletions propagate and undo sticks', async () => {
    const laptop = makeDevice('Laptop', {
      library: { subscriptions: [channel('chan-a')], playlists: [], playlistVideos: {}, history: [] },
    });
    const phone = makeDevice('Phone', {
      library: { subscriptions: [], playlists: [], playlistVideos: {}, history: [] },
      fetchFn: fakeLan(laptop.engine),
    });
    laptop.engine.openPairingWindow();
    await phone.engine.pairWith(await laptop.engine.pairingCode(['192.168.1.20:4747']));
    await phone.engine.syncNow();
    expect(phone.library.subscriptions).toHaveLength(1);

    // Unsubscribe on the phone; the tombstone must win on the laptop even
    // though the laptop still holds (and re-seeds) the channel.
    phone.library.subscriptions = [];
    await phone.engine.syncNow();
    expect(laptop.library.subscriptions).toEqual([]);
    expect(liveRecords(await laptop.engine.localRecords(), 'subscription')).toEqual([]);

    // Undo on the laptop restores it, re-stamped so the next sync
    // propagates the restoration instead of re-deleting.
    expect(await laptop.engine.lastUndoInfo()).not.toBeNull();
    await laptop.engine.undoLastMerge();
    expect(laptop.library.subscriptions?.map((c) => c.id)).toEqual(['chan-a']);
    await phone.engine.syncNow();
    expect(phone.library.subscriptions?.map((c) => c.id)).toEqual(['chan-a']);
  });
});

describe('seeding + projection', () => {
  it('unchanged records keep timestamps; removals tombstone; disabled categories untouched', () => {
    const library: LibraryLike = {
      subscriptions: [channel('a')],
      playlists: [], playlistVideos: {}, history: [],
    };
    const first = seedRecords({
      library, settings: settings({ interests: ['music'] }), existing: [],
      deviceId: 'dev-1', categories: allCategories, now: 1000,
    });
    const sub = first.find((r) => r.kind === 'subscription');
    expect(sub?.updatedAt).toBe(1000);

    const reseeded = seedRecords({
      library, settings: settings({ interests: ['music'] }), existing: first,
      deviceId: 'dev-1', categories: allCategories, now: 9999,
    });
    expect(reseeded.find((r) => r.kind === 'subscription')?.updatedAt).toBe(1000);
    expect(reseeded.find((r) => r.kind === 'interests')?.updatedAt).toBe(1000);

    const removed = seedRecords({
      library: { ...library, subscriptions: [] },
      settings: settings({ interests: ['music'] }), existing: reseeded,
      deviceId: 'dev-1', categories: allCategories, now: 5000,
    });
    const tomb = removed.find((r) => r.kind === 'subscription');
    expect(tomb).toMatchObject({ deleted: true, updatedAt: 5000 });

    // Category off: existing record preserved verbatim, nothing seeded.
    const disabled = seedRecords({
      library: { ...library, subscriptions: [] },
      settings: settings(), existing: first, deviceId: 'dev-1',
      categories: { ...allCategories, subscriptions: false }, now: 7777,
    });
    expect(disabled.find((r) => r.kind === 'subscription'))
      .toMatchObject({ updatedAt: 1000 });
    expect(disabled.find((r) => r.kind === 'subscription')?.deleted).toBeUndefined();
  });

  it('projection rebuilds only enabled categories and applies settings/interests', () => {
    const records: SyncRecord[] = [
      { id: 'a', kind: 'subscription', data: channel('a'), updatedAt: 5, deviceId: 'd' },
      { id: 'settings', kind: 'settings', data: { theme: 'light', turnCredential: 'nope' }, updatedAt: 5, deviceId: 'd' },
      { id: 'interests', kind: 'interests', data: { interests: ['sport'] }, updatedAt: 5, deviceId: 'd' },
    ];
    const current: LibraryLike = {
      subscriptions: [channel('keep-me')], history: [],
      playlists: [], playlistVideos: {}, watchLater: [{ id: 'w' }],
    };
    const off = projectRecords(records, current, { subscriptions: false });
    expect(off.library.subscriptions?.map((c) => c.id)).toEqual(['keep-me']);
    expect(off.settingsPatch).toBeNull();
    expect(off.interests).toBeNull();

    const on = projectRecords(records, current, allCategories);
    expect(on.library.subscriptions?.map((c) => c.id)).toEqual(['a']);
    expect(on.library.watchLater).toEqual([{ id: 'w' }]); // untouched collections survive
    expect(on.settingsPatch).toEqual({ theme: 'light' }); // secret never projected
    expect(on.interests).toEqual(['sport']);
  });

  it('settings record never carries secrets or per-device opt-ins', () => {
    const seeded = seedRecords({
      library: {}, existing: [], deviceId: 'd', categories: allCategories, now: 1,
      settings: settings({ turnCredential: 'secret', theme: 'dark' }),
    });
    const data = seeded.find((r) => r.kind === 'settings')?.data as Record<string, unknown>;
    expect(data.theme).toBe('dark');
    expect(data).not.toHaveProperty('turnCredential');
    expect(data).not.toHaveProperty('syncCategories');
    expect(data).not.toHaveProperty('interests');
  });
});

describe('exchange helpers', () => {
  it('exchangeUrl normalises endpoints', () => {
    expect(exchangeUrl('192.168.1.20:4747')).toBe('http://192.168.1.20:4747/tubora-sync/exchange');
    expect(exchangeUrl('http://laptop.local:4747/whatever')).toBe('http://laptop.local:4747/tubora-sync/exchange');
    expect(exchangeUrl('not an endpoint')).toBeNull();
  });

  it('sanitiseRecords drops malformed records', () => {
    expect(sanitiseRecords([
      { id: 'a', kind: 'subscription', data: {}, updatedAt: 1, deviceId: 'd' },
      { id: '', kind: 'subscription', updatedAt: 1, deviceId: 'd' },
      { id: 'b', kind: 'history', updatedAt: 'soon', deviceId: 'd' },
      'junk',
    ])).toHaveLength(1);
    expect(() => sanitiseRecords('nope')).toThrow(/records/);
  });

  it('stub-UI devices are migrated out of the registry with a notice', async () => {
    const store = new MemoryStore();
    await store.set('tubora.sync.devices.v1', JSON.stringify([
      { id: 'abc123', name: 'Old Phone', pairedAt: 1 },
    ]));
    const { engine } = makeDevice('Laptop', { store });
    expect(await engine.migrateStubDevices()).toEqual(['Old Phone']);
    expect(await engine.devices.list({ includeRevoked: true })).toEqual([]);
    // Idempotent, notice remembered.
    expect(await engine.migrateStubDevices()).toEqual(['Old Phone']);
  });
});
