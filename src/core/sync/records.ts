// Original MIT-licensed code for Tubora. Seeding + projection between the
// app's local library/settings state and granular SyncRecords.
//
// Seeding rules (the part that makes deletions and LWW behave):
// * Unchanged data keeps its existing record (and timestamp) untouched —
//   re-exporting must never look like a fresh edit, or a stale copy would
//   resurrect things the other device deleted.
// * Changed / re-added data is stamped `now` on this device.
// * A previously-live record whose entity vanished locally becomes a
//   tombstone stamped `now`, so the deletion propagates.
// * Categories the user opted out of are left completely alone: existing
//   records are preserved verbatim and nothing new is seeded (projecting
//   or tombstoning them would destroy data that merely isn't syncing).

import type {
  AppSettings, ChannelSummary, HistoryEntry, Playlist, VideoSummary,
} from '@/core/types';
import type { SyncRecord } from './merge';

/** Structural view of the persisted library state (tubora.library.v1). */
export interface LibraryLike {
  subscriptions?: ChannelSummary[];
  playlists?: Playlist[];
  playlistVideos?: Record<string, VideoSummary[]>;
  history?: HistoryEntry[];
  [key: string]: unknown;
}

/** Settings fields that may travel. Excluded on purpose: syncCategories
 *  (per-device opt-in), interests (own record/category), onboardingDone,
 *  and turnCredential (a secret; re-enter it per device). */
export const SYNCED_SETTING_KEYS = [
  'glassMode', 'theme', 'accent', 'proxyUrl', 'invidiousInstances',
  'pipedInstances', 'sponsorBlock', 'deArrow', 'audioOnlyDefault',
  'largerText', 'reduceMotion', 'stunUrl', 'turnUrl', 'turnUsername',
] as const;

export function settingsRecordData(settings: AppSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SYNCED_SETTING_KEYS) out[key] = settings[key];
  return out;
}

const MANAGED_KINDS: Record<string, string[]> = {
  subscriptions: ['subscription'],
  playlists: ['playlist', 'playlist-item'],
  history: ['history'],
  settings: ['settings'],
  interests: ['interests'],
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

interface Desired { kind: string; id: string; data: unknown; initialUpdatedAt: number }

function desiredRecords(
  library: LibraryLike, settings: AppSettings,
  categories: Record<string, boolean>, now: number,
): Desired[] {
  const out: Desired[] = [];
  if (categories.subscriptions === true) {
    for (const channel of library.subscriptions ?? []) {
      if (channel?.id) out.push({ kind: 'subscription', id: channel.id, data: channel, initialUpdatedAt: now });
    }
  }
  if (categories.playlists === true) {
    for (const playlist of library.playlists ?? []) {
      if (!playlist?.id) continue;
      const at = playlist.updatedAt || now;
      out.push({ kind: 'playlist', id: playlist.id, data: playlist, initialUpdatedAt: at });
      const videos = library.playlistVideos?.[playlist.id] ?? [];
      const byId = new Map(videos.filter((v) => v?.id).map((v) => [v.id, v]));
      const ids = playlist.videoIds?.length ? playlist.videoIds : videos.map((v) => v.id);
      ids.forEach((videoId, position) => {
        out.push({
          kind: 'playlist-item', id: `${playlist.id}:${videoId}`,
          data: { playlistId: playlist.id, videoId, position, video: byId.get(videoId) ?? null },
          initialUpdatedAt: at,
        });
      });
    }
  }
  if (categories.history === true) {
    for (const entry of library.history ?? []) {
      if (entry?.videoId) {
        out.push({
          kind: 'history', id: entry.videoId, data: entry,
          initialUpdatedAt: entry.watchedAt || now,
        });
      }
    }
  }
  if (categories.settings === true) {
    out.push({ kind: 'settings', id: 'settings', data: settingsRecordData(settings), initialUpdatedAt: now });
  }
  if (categories.interests === true) {
    const interests = Array.isArray(settings.interests) ? settings.interests : [];
    // An empty first-run list must not beat a populated one on first sync.
    out.push({
      kind: 'interests', id: 'interests', data: { interests },
      initialUpdatedAt: interests.length ? now : 0,
    });
  }
  return out;
}

export function seedRecords(opts: {
  library: LibraryLike;
  settings: AppSettings;
  existing: readonly SyncRecord[];
  deviceId: string;
  categories: Record<string, boolean>;
  now?: number;
}): SyncRecord[] {
  const now = opts.now ?? Date.now();
  const managedKinds = new Set(
    Object.entries(MANAGED_KINDS)
      .filter(([category]) => opts.categories[category] === true)
      .flatMap(([, kinds]) => kinds));
  const keyOf = (kind: string, id: string) => `${kind}\u0000${id}`;
  const existingByKey = new Map(opts.existing.map((r) => [keyOf(r.kind, r.id), r]));
  const desired = desiredRecords(opts.library, opts.settings, opts.categories, now);
  const desiredKeys = new Set(desired.map((d) => keyOf(d.kind, d.id)));
  const out: SyncRecord[] = [];

  for (const d of desired) {
    const before = existingByKey.get(keyOf(d.kind, d.id));
    if (before && !before.deleted
        && stableStringify(before.data) === stableStringify(d.data)) {
      out.push(before); // unchanged: keep original timestamp/device
    } else if (before) {
      out.push({
        id: d.id, kind: d.kind, data: d.data,
        updatedAt: now, deviceId: opts.deviceId,
      });
    } else {
      out.push({
        id: d.id, kind: d.kind, data: d.data,
        updatedAt: d.initialUpdatedAt, deviceId: opts.deviceId,
      });
    }
  }
  for (const record of opts.existing) {
    if (desiredKeys.has(keyOf(record.kind, record.id))) continue;
    if (managedKinds.has(record.kind) && !record.deleted) {
      // Entity deleted locally since last seed: tombstone it so the
      // deletion wins on the peer instead of the peer copy coming back.
      out.push({ ...record, deleted: true, updatedAt: now, deviceId: opts.deviceId });
    } else {
      out.push(record); // tombstone, disabled category, or unknown kind
    }
  }
  return out;
}

// --- Projection -------------------------------------------------------------

export interface ProjectionResult {
  /** New library state (enabled collections rebuilt, the rest preserved). */
  library: LibraryLike;
  settingsPatch: Partial<AppSettings> | null;
  interests: string[] | null;
}

function liveData<T>(records: readonly SyncRecord[], kind: string): SyncRecord<T>[] {
  return records.filter((r) => r.kind === kind && !r.deleted) as SyncRecord<T>[];
}

/**
 * Project merged records back into library/settings state. Only enabled
 * categories are rebuilt — a disabled category's local state is never
 * touched by a sync it opted out of.
 */
export function projectRecords(
  records: readonly SyncRecord[],
  currentLibrary: LibraryLike,
  categories: Record<string, boolean>,
): ProjectionResult {
  const library: LibraryLike = { ...currentLibrary };
  let settingsPatch: Partial<AppSettings> | null = null;
  let interests: string[] | null = null;

  if (categories.subscriptions === true) {
    library.subscriptions = liveData<ChannelSummary>(records, 'subscription')
      .filter((r) => r.data?.id)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => r.data);
  }
  if (categories.playlists === true) {
    const items = liveData<{ playlistId: string; videoId: string; position: number; video: VideoSummary | null }>(
      records, 'playlist-item');
    const playlistVideos: Record<string, VideoSummary[]> = {};
    const itemIds = new Map<string, string[]>();
    for (const item of [...items].sort((a, b) => (a.data?.position ?? 0) - (b.data?.position ?? 0))) {
      if (!item.data?.playlistId || !item.data?.videoId) continue;
      const ids = itemIds.get(item.data.playlistId) ?? [];
      ids.push(item.data.videoId);
      itemIds.set(item.data.playlistId, ids);
      if (item.data.video?.id) {
        (playlistVideos[item.data.playlistId] ??= []).push(item.data.video);
      }
    }
    library.playlists = liveData<Playlist>(records, 'playlist')
      .filter((r) => r.data?.id)
      .sort((a, b) => (b.data.updatedAt ?? 0) - (a.data.updatedAt ?? 0))
      .map((r) => ({
        ...r.data,
        videoIds: itemIds.get(r.data.id) ?? r.data.videoIds ?? [],
      }));
    library.playlistVideos = playlistVideos;
  }
  if (categories.history === true) {
    library.history = liveData<HistoryEntry>(records, 'history')
      .filter((r) => r.data?.videoId)
      .sort((a, b) => (b.data.watchedAt ?? 0) - (a.data.watchedAt ?? 0))
      .slice(0, 300)
      .map((r) => r.data);
  }
  if (categories.settings === true) {
    const record = liveData<Record<string, unknown>>(records, 'settings')[0];
    if (record?.data) {
      settingsPatch = {};
      for (const key of SYNCED_SETTING_KEYS) {
        if (key in record.data) {
          (settingsPatch as Record<string, unknown>)[key] = record.data[key];
        }
      }
    }
  }
  if (categories.interests === true) {
    const record = liveData<{ interests?: unknown }>(records, 'interests')[0];
    if (record?.data && Array.isArray(record.data.interests)) {
      interests = record.data.interests.filter(
        (x): x is string => typeof x === 'string');
    }
  }
  return { library, settingsPatch, interests };
}
