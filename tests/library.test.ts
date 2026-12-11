import { describe, expect, it, vi } from 'vitest';
import {
  LibraryService,
  LocalStorageStore,
  MemoryStore,
  MIGRATIONS,
  NotificationPoller,
  SqliteStore,
  createStore,
  detectAndParseSubscriptions,
  exportBackup,
  exportNewPipeSubscriptions,
  importBackup,
  importSubscriptions,
  parseBackup,
  parseCsv,
  parseFreeTubeSubscriptions,
  parseNewPipeSubscriptions,
  parseYouTubeTakeoutCsv,
  serializeBackup,
  type SqlExecutor,
  type StorageLike,
} from '../src/core/library';
import { defaultSettings, type VideoSummary } from '../src/core/types';

function makeService(start = 1_000) {
  let now = start;
  let counter = 0;
  const store = new MemoryStore();
  const service = new LibraryService(store, {
    now: () => now,
    idGen: () => `id-${++counter}`,
  });
  return { store, service, tick: (ms = 1000) => { now += ms; return now; } };
}

describe('MemoryStore / LocalStorageStore', () => {
  it('round-trips kv and records without aliasing', async () => {
    const store = new MemoryStore();
    const value = { nested: [1] };
    await store.setValue('k', value);
    value.nested.push(2);
    expect(await store.getValue('k')).toEqual({ nested: [1] });
    await store.putRecord('t', 'a', { x: 1 });
    expect(await store.allRecords('t')).toEqual([{ x: 1 }]);
    await store.deleteRecord('t', 'a');
    expect(await store.getRecord('t', 'a')).toBeNull();
    expect(store.kind).toBe('memory');
  });

  it('localStorage store namespaces keys and encodes ids', async () => {
    const backing = new Map<string, string>();
    const fake: StorageLike = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => { backing.set(k, v); },
      removeItem: (k) => { backing.delete(k); },
      key: (i) => [...backing.keys()][i] ?? null,
      get length() { return backing.size; },
    };
    const store = new LocalStorageStore(fake);
    await store.setValue('settings', { a: 1 });
    await store.putRecord('playlists', 'watch-later:p/1', { id: 'x' });
    expect(await store.getValue('settings')).toEqual({ a: 1 });
    expect(await store.keys()).toEqual(['settings']);
    expect(await store.allRecords('playlists')).toEqual([{ id: 'x' }]);
    await store.clearAll();
    expect(backing.size).toBe(0);
    expect(store.kind).toBe('localStorage');
  });

  it('createStore falls back to memory when forced / no localStorage', async () => {
    expect((await createStore({ forceMemory: true })).kind).toBe('memory');
    // Node test env has no localStorage and no SQLite bridge/plugin.
    expect((await createStore()).kind).toBe('memory');
  });
});

describe('SqliteStore (via fake executor)', () => {
  it('runs versioned migrations once and round-trips', async () => {
    const kv = new Map<string, string>();
    const records = new Map<string, string>();
    const meta = new Map<string, string>();
    const executed: string[] = [];
    const executor: SqlExecutor = {
      execute: async (sql, params = []) => {
        executed.push(sql);
        if (sql.includes('INTO meta')) meta.set('schema_version', String(params[1]));
        if (sql.includes('INTO kv')) kv.set(String(params[0]), String(params[1]));
        if (sql.includes('INTO records')) {
          records.set(`${params[0]}:${params[1]}`, String(params[2]));
        }
        if (sql.startsWith('DELETE FROM kv WHERE')) kv.delete(String(params[0]));
      },
      query: async (sql, params = []) => {
        if (sql.includes('FROM meta')) {
          const v = meta.get('schema_version');
          return v ? [{ value: v }] : [];
        }
        if (sql.includes('FROM kv')) {
          const v = kv.get(String(params[0]));
          return v === undefined ? [] : [{ value: v }];
        }
        if (sql.includes('FROM records') && sql.includes('id = ?')) {
          const v = records.get(`${params[0]}:${params[1]}`);
          return v === undefined ? [] : [{ data: v }];
        }
        return [];
      },
    };
    const store = new SqliteStore(executor, 'sqlite-electron', () => 42);
    await store.setValue('a', { n: 1 });
    await store.putRecord('profiles', 'p1', { id: 'p1' });
    expect(await store.getValue('a')).toEqual({ n: 1 });
    expect(await store.getRecord('profiles', 'p1')).toEqual({ id: 'p1' });
    const migrationStatements = MIGRATIONS.flatMap((m) => m.statements);
    for (const stmt of migrationStatements) {
      const count = executed.filter((s) => s === stmt).length;
      // The meta DDL also runs once as bootstrap before the version check.
      if (stmt.includes('CREATE TABLE IF NOT EXISTS meta')) expect(count).toBe(2);
      else expect(count).toBe(1);
    }
    expect(meta.get('schema_version')).toBe(String(MIGRATIONS[MIGRATIONS.length - 1].version));
  });
});

describe('profiles + subscriptions', () => {
  it('creates a default profile, scopes subscriptions per profile', async () => {
    const { service } = makeService();
    const def = await service.init();
    expect(def.name).toBe('Default');
    const other = await service.createProfile('Kids');
    await service.subscribe({ id: 'UCaaa', name: 'Alpha', avatar: 'a.png' });
    await service.subscribe({ id: 'UCbbb', name: 'Beta' }, other.id);
    expect((await service.listSubscriptions()).map((s) => s.channelId)).toEqual(['UCaaa']);
    expect((await service.listSubscriptions(other.id)).map((s) => s.channelId)).toEqual(['UCbbb']);
    expect(await service.isSubscribed('UCaaa')).toBe(true);
    await service.unsubscribe('UCaaa');
    expect(await service.isSubscribed('UCaaa')).toBe(false);
  });

  it('re-subscribing keeps original subscribedAt; delete cascades, last profile protected', async () => {
    const { service, tick } = makeService();
    const def = await service.init();
    const first = await service.subscribe({ id: 'UCaaa', name: 'Alpha' });
    tick(5000);
    const again = await service.subscribe({ id: 'UCaaa', name: 'Alpha Renamed' });
    expect(again.subscribedAt).toBe(first.subscribedAt);
    expect(again.name).toBe('Alpha Renamed');
    await expect(service.deleteProfile(def.id)).rejects.toThrow(/last profile/);

    const other = await service.createProfile('Other');
    await service.subscribe({ id: 'UCzzz', name: 'Zed' }, other.id);
    await service.setActiveProfile(other.id);
    await service.deleteProfile(other.id);
    expect((await service.getActiveProfile()).id).toBe(def.id);
    expect(await service.listSubscriptions(other.id)).toEqual([]);
  });
});

describe('playlists + watch later', () => {
  it('CRUD, dedupe add, reorder validation, move', async () => {
    const { service } = makeService();
    await service.init();
    const pl = await service.createPlaylist('Faves');
    await service.addToPlaylist(pl.id, 'v1');
    await service.addToPlaylist(pl.id, 'v2');
    await service.addToPlaylist(pl.id, 'v1');
    expect((await service.getPlaylist(pl.id))?.videoIds).toEqual(['v1', 'v2']);
    await service.moveInPlaylist(pl.id, 1, 0);
    expect((await service.getPlaylist(pl.id))?.videoIds).toEqual(['v2', 'v1']);
    await expect(service.reorderPlaylist(pl.id, ['v1'])).rejects.toThrow(/same set/);
    await service.reorderPlaylist(pl.id, ['v1', 'v2']);
    await service.removeFromPlaylist(pl.id, 'v1');
    expect((await service.getPlaylist(pl.id))?.videoIds).toEqual(['v2']);
    await service.renamePlaylist(pl.id, 'Best');
    expect((await service.listPlaylists())[0].title).toBe('Best');
    await service.deletePlaylist(pl.id);
    expect(await service.listPlaylists()).toEqual([]);
  });

  it('watch later is a lazy special playlist excluded from normal list', async () => {
    const { service } = makeService();
    await service.init();
    await service.addToWatchLater('v9');
    expect(await service.isInWatchLater('v9')).toBe(true);
    expect(await service.listPlaylists()).toEqual([]);
    expect(await service.listPlaylists(undefined, { includeWatchLater: true })).toHaveLength(1);
    await service.removeFromWatchLater('v9');
    expect(await service.isInWatchLater('v9')).toBe(false);
  });
});

describe('history + continue watching + search history', () => {
  it('continueWatching = >10s and <90% of known duration, recent first', async () => {
    const { service } = makeService();
    await service.init();
    const base = { channelName: 'C', thumbnail: 't' };
    await service.recordHistory({ ...base, videoId: 'barely', title: 'B', positionSec: 10, durationSec: 100, watchedAt: 1 });
    await service.recordHistory({ ...base, videoId: 'mid', title: 'M', positionSec: 50, durationSec: 100, watchedAt: 2 });
    await service.recordHistory({ ...base, videoId: 'done', title: 'D', positionSec: 95, durationSec: 100, watchedAt: 3 });
    await service.recordHistory({ ...base, videoId: 'unknown-dur', title: 'U', positionSec: 50, watchedAt: 4 });
    await service.recordHistory({ ...base, videoId: 'newer-mid', title: 'N', positionSec: 11, durationSec: 100, watchedAt: 5 });
    expect((await service.continueWatching()).map((h) => h.videoId))
      .toEqual(['newer-mid', 'mid']);
    // Re-record updates in place.
    await service.recordHistory({ ...base, videoId: 'mid', title: 'M', positionSec: 99, durationSec: 100, watchedAt: 6 });
    expect((await service.listHistory()).filter((h) => h.videoId === 'mid')).toHaveLength(1);
    expect((await service.continueWatching()).map((h) => h.videoId)).toEqual(['newer-mid']);
  });

  it('search history dedupes case-insensitively, newest first', async () => {
    const { service } = makeService();
    await service.init();
    await service.addSearch('lofi', undefined, 100);
    await service.addSearch('rust', undefined, 200);
    await service.addSearch('Lofi', undefined, 300);
    expect(await service.addSearch('   ')).toBeNull();
    expect((await service.listSearchHistory()).map((s) => s.query)).toEqual(['Lofi', 'rust']);
    await service.clearSearchHistory();
    expect(await service.listSearchHistory()).toEqual([]);
  });
});

describe('settings', () => {
  it('merges over defaults, deep-merges syncCategories', async () => {
    const { service } = makeService();
    expect(await service.getSettings()).toEqual(defaultSettings);
    const updated = await service.setSettings({
      glassMode: 'off',
      syncCategories: { settings: true },
    });
    expect(updated.glassMode).toBe('off');
    expect(updated.syncCategories).toEqual({
      subscriptions: true, playlists: true, history: true, settings: true,
    });
    expect(updated.accent).toBe(defaultSettings.accent);
    expect(await service.resetSettings()).toEqual(defaultSettings);
  });
});

describe('subscription parsers', () => {
  it('FreeTube JSON array + profile object + NeDB lines', () => {
    const array = JSON.stringify([
      { id: 'UCaaa1111111', name: 'Alpha', thumbnail: 'a.png' },
      { id: 'UCbbb2222222', name: 'Beta' },
      { id: 'UCaaa1111111', name: 'Alpha dupe' },
    ]);
    expect(parseFreeTubeSubscriptions(array)).toEqual([
      { channelId: 'UCaaa1111111', name: 'Alpha', avatar: 'a.png' },
      { channelId: 'UCbbb2222222', name: 'Beta', avatar: undefined },
    ]);

    const nedb = [
      JSON.stringify({
        _id: 'profile-1', name: 'Default',
        subscriptions: [{ id: 'UCccc3333333', name: 'Gamma', thumbnail: 'g.png' }],
      }),
      'not json at all',
      JSON.stringify({ id: 'UCddd4444444', name: 'Delta' }),
    ].join('\n');
    expect(parseFreeTubeSubscriptions(nedb).map((s) => s.channelId))
      .toEqual(['UCccc3333333', 'UCddd4444444']);
  });

  it('NewPipe JSON, skipping non-YouTube services; export round-trips', () => {
    const text = JSON.stringify({
      app_version: '0.27.0',
      subscriptions: [
        { service_id: 0, url: 'https://www.youtube.com/channel/UCaaa1111111', name: 'Alpha' },
        { service_id: 1, url: 'https://soundcloud.com/someone', name: 'Nope' },
      ],
    });
    const parsed = parseNewPipeSubscriptions(text);
    expect(parsed).toEqual([{ channelId: 'UCaaa1111111', name: 'Alpha' }]);
    expect(parseNewPipeSubscriptions(exportNewPipeSubscriptions(parsed))).toEqual(parsed);
    expect(detectAndParseSubscriptions(text).format).toBe('newpipe');
  });

  it('YouTube Takeout CSV with quoted commas', () => {
    const csv = [
      'Channel Id,Channel Url,Channel Title',
      'UCaaa1111111,https://www.youtube.com/channel/UCaaa1111111,"Alpha, The Channel"',
      ',https://www.youtube.com/channel/UCbbb2222222,Beta',
    ].join('\r\n');
    expect(parseYouTubeTakeoutCsv(csv)).toEqual([
      { channelId: 'UCaaa1111111', name: 'Alpha, The Channel' },
      { channelId: 'UCbbb2222222', name: 'Beta' },
    ]);
    expect(detectAndParseSubscriptions(csv).format).toBe('takeout-csv');
    expect(parseCsv('a,"b""c",d')).toEqual([['a', 'b"c', 'd']]);
  });

  it('importSubscriptions counts added vs skipped', async () => {
    const { service } = makeService();
    await service.init();
    const subs = [
      { channelId: 'UCaaa1111111', name: 'Alpha' },
      { channelId: 'UCbbb2222222', name: 'Beta' },
    ];
    expect(await importSubscriptions(service, subs)).toEqual({ added: 2, skipped: 0 });
    expect(await importSubscriptions(service, subs)).toEqual({ added: 0, skipped: 2 });
  });
});

describe('backup export/import', () => {
  it('round-trips a full library into a fresh service (replace mode)', async () => {
    const { service } = makeService();
    await service.init();
    await service.subscribe({ id: 'UCaaa1111111', name: 'Alpha' });
    const pl = await service.createPlaylist('Faves');
    await service.addToPlaylist(pl.id, 'v1');
    await service.addToWatchLater('v2');
    await service.recordHistory({
      videoId: 'v1', title: 'One', channelName: 'Alpha', thumbnail: 't',
      positionSec: 42, durationSec: 100,
    });
    await service.addSearch('alpha');
    await service.setSettings({ glassMode: 'reduced' });

    const backup = await exportBackup(service, () => 9999);
    expect(backup.format).toBe('tubora-backup');
    expect(backup.version).toBe(1);
    expect(backup.exportedAt).toBe(9999);
    const text = serializeBackup(backup);
    expect(parseBackup(text).subscriptions).toHaveLength(1);
    expect(() => parseBackup('{"format":"nope","version":1}')).toThrow(/Not a Tubora backup/);
    expect(() => parseBackup('{"format":"tubora-backup","version":99}')).toThrow(/Unsupported/);

    const { service: restored } = makeService();
    await restored.init();
    await restored.subscribe({ id: 'UCold', name: 'Old' });
    const result = await importBackup(restored, text);
    expect(result).toEqual({
      profiles: 1, subscriptions: 1, playlists: 2, history: 1, searchHistory: 1,
    });
    expect((await restored.listSubscriptions()).map((s) => s.channelId))
      .toEqual(['UCaaa1111111']); // replace wiped UCold
    expect((await restored.getWatchLater()).videoIds).toEqual(['v2']);
    expect((await restored.continueWatching()).map((h) => h.videoId)).toEqual(['v1']);
    expect((await restored.getSettings()).glassMode).toBe('reduced');
  });
});

describe('NotificationPoller', () => {
  const video = (id: string): VideoSummary => ({
    id, title: `Video ${id}`, channelId: 'UCaaa', channelName: 'Alpha', thumbnail: 't',
  });

  it('seeds on first sight, emits on change, dedupes across pollers via store', async () => {
    const store = new MemoryStore();
    let latest: VideoSummary | null = video('v1');
    const seen: string[] = [];
    const make = () => new NotificationPoller({
      store,
      fetchLatest: async () => latest,
      getChannels: async () => [{ channelId: 'UCaaa', name: 'Alpha' }],
      onNewVideo: (e) => seen.push(e.video.id),
      systemNotifications: false,
      now: () => 1234,
    });
    expect(await make().pollOnce()).toEqual([]); // seed, no spam
    latest = video('v2');
    const events = await make().pollOnce(); // fresh poller, same store
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ channelId: 'UCaaa', detectedAt: 1234 });
    expect(seen).toEqual(['v2']);
    expect(await make().pollOnce()).toEqual([]); // deduped
  });

  it('emitOnFirstSeen, per-channel errors, start/stop with injected timers', async () => {
    const store = new MemoryStore();
    const errors: string[] = [];
    let intervalFn: (() => void) | null = null;
    const poller = new NotificationPoller({
      store,
      fetchLatest: async (channelId) => {
        if (channelId === 'UCbad') throw new Error('boom');
        return video('v1');
      },
      getChannels: async () => [
        { channelId: 'UCbad', name: 'Bad' },
        { channelId: 'UCaaa', name: 'Alpha' },
      ],
      onError: (channelId) => errors.push(channelId),
      emitOnFirstSeen: true,
      systemNotifications: false,
      setIntervalFn: (fn) => { intervalFn = fn; return 7; },
      clearIntervalFn: vi.fn(),
    });
    expect(await poller.pollOnce()).toHaveLength(1);
    expect(errors).toEqual(['UCbad']);

    poller.start();
    expect(poller.isRunning).toBe(true);
    expect(intervalFn).not.toBeNull();
    poller.stop();
    expect(poller.isRunning).toBe(false);
  });
});
