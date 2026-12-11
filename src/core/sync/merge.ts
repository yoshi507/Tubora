// Original MIT-licensed code for Tubora. Pure merge engine.
//
// Semantics
// ---------
// * One SyncRecord per synced entity. Merge is last-writer-wins PER RECORD
//   keyed by (kind, id), with tombstones (`deleted: true`) retained so a
//   deletion can win against a stale copy still held by another device.
// * Union kinds: 'subscription' and 'playlist-item' are modelled as one
//   record per subscribed channel / per playlist entry, never as one
//   whole-list record. Concurrent adds on two devices therefore UNION
//   (both survive) instead of one list overwriting the other; removing an
//   entry tombstones just that record. This is the entire trick — the
//   per-record LWW below gives union behaviour for free as long as callers
//   keep records granular. A 'playlist' record holds only metadata
//   (title etc.), its items are separate 'playlist-item' records.
// * Deterministic + commutative: ties on updatedAt break by tombstone
//   first, then larger deviceId, then canonical JSON, so merge(a,b) and
//   merge(b,a) converge to the same set regardless of who initiates.

export interface SyncRecord<T = unknown> {
  id: string;
  kind: string;
  data: T;
  updatedAt: number;
  deviceId: string;
  deleted?: boolean;
}

export interface ChangeLogEntry {
  recordId: string;
  kind: string;
  action: 'added' | 'updated' | 'deleted';
  /** Which side the winning version came from. */
  source: 'local' | 'remote';
  updatedAt: number;
  deviceId: string;
}

export interface MergeResult<T = unknown> {
  merged: SyncRecord<T>[];
  /** Changes relative to the local set (what applying remote did). */
  changes: ChangeLogEntry[];
}

export const UNION_KINDS: ReadonlySet<string> = new Set(['subscription', 'playlist-item']);

function keyOf(r: SyncRecord): string {
  return `${r.kind}\u0000${r.id}`;
}

function canonical(r: SyncRecord): string {
  return JSON.stringify([r.kind, r.id, r.updatedAt, r.deviceId, !!r.deleted, r.data ?? null]);
}

/** Positive when `a` wins over `b`. Total order => convergence. */
function compare(a: SyncRecord, b: SyncRecord): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  if (!!a.deleted !== !!b.deleted) return a.deleted ? 1 : -1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  const ca = canonical(a); const cb = canonical(b);
  return ca === cb ? 0 : ca < cb ? -1 : 1;
}

export function cloneRecord<T>(r: SyncRecord<T>): SyncRecord<T> {
  return { ...r, data: r.data === undefined ? r.data : structuredClone(r.data) };
}

export function mergeRecords<T = unknown>(
  local: readonly SyncRecord<T>[], remote: readonly SyncRecord<T>[],
): MergeResult<T> {
  const winners = new Map<string, { record: SyncRecord<T>; source: 'local' | 'remote' }>();
  const localByKey = new Map<string, SyncRecord<T>>();

  for (const r of local) {
    localByKey.set(keyOf(r), r);
    const cur = winners.get(keyOf(r));
    if (!cur || compare(r, cur.record) > 0) winners.set(keyOf(r), { record: r, source: 'local' });
  }
  for (const r of remote) {
    const cur = winners.get(keyOf(r));
    if (!cur || compare(r, cur.record) > 0) winners.set(keyOf(r), { record: r, source: 'remote' });
  }

  const merged: SyncRecord<T>[] = [];
  const changes: ChangeLogEntry[] = [];
  for (const { record, source } of winners.values()) {
    merged.push(cloneRecord(record));
    const before = localByKey.get(keyOf(record));
    if (source === 'remote' && (!before || canonical(before) !== canonical(record))) {
      changes.push({
        recordId: record.id, kind: record.kind,
        action: !before ? (record.deleted ? 'deleted' : 'added')
          : record.deleted ? 'deleted' : 'updated',
        source, updatedAt: record.updatedAt, deviceId: record.deviceId,
      });
    }
  }
  const byKindId = (a: SyncRecord, b: SyncRecord): number =>
    a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : (a.kind < b.kind ? -1 : 1);
  merged.sort(byKindId);
  changes.sort((a, b) => byKindId(
    { kind: a.kind, id: a.recordId } as SyncRecord,
    { kind: b.kind, id: b.recordId } as SyncRecord));
  return { merged, changes };
}

/** Live (non-tombstone) records, optionally of one kind. */
export function liveRecords<T = unknown>(
  records: readonly SyncRecord<T>[], kind?: string,
): SyncRecord<T>[] {
  return records.filter((r) => !r.deleted && (kind === undefined || r.kind === kind));
}

// --- Category opt-ins -------------------------------------------------------

/** Record kind -> settings category key (AppSettings.syncCategories). */
export const KIND_TO_CATEGORY: Readonly<Record<string, string>> = {
  subscription: 'subscriptions',
  playlist: 'playlists',
  'playlist-item': 'playlists',
  history: 'history',
  settings: 'settings',
  interests: 'interests',
  profile: 'profiles',
};

/**
 * Keep only records whose category is opted in. A kind with no known
 * category is kept only if syncCategories has an explicit true under the
 * kind's own name — unknown data never syncs by default.
 */
export function filterByCategories<T = unknown>(
  records: readonly SyncRecord<T>[], syncCategories: Record<string, boolean>,
): SyncRecord<T>[] {
  return records.filter((r) => {
    const category = KIND_TO_CATEGORY[r.kind] ?? r.kind;
    return syncCategories[category] === true;
  });
}

export function categoryEnabled(kind: string, syncCategories: Record<string, boolean>): boolean {
  return syncCategories[KIND_TO_CATEGORY[kind] ?? kind] === true;
}

// --- Snapshot / undo --------------------------------------------------------

export interface SyncSnapshot<T = unknown> {
  version: 1;
  createdAt: number;
  records: SyncRecord<T>[];
}

export function createSnapshot<T = unknown>(
  records: readonly SyncRecord<T>[], now: number = Date.now(),
): SyncSnapshot<T> {
  return { version: 1, createdAt: now, records: records.map(cloneRecord) };
}

/** Returns a fresh deep copy; mutating it cannot corrupt the snapshot. */
export function restoreSnapshot<T = unknown>(snapshot: SyncSnapshot<T>): SyncRecord<T>[] {
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.records)) {
    throw new Error('Invalid sync snapshot');
  }
  return snapshot.records.map(cloneRecord);
}
