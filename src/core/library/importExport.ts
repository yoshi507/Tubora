import type { AppSettings, HistoryEntry, Profile } from '@/core/types';
import {
  TABLES,
  type LibraryService,
  type SearchHistoryEntry,
  type StoredHistoryEntry,
  type StoredPlaylist,
  type Subscription,
} from './library';

export interface ImportedSubscription {
  channelId: string;
  name: string;
  avatar?: string;
}

function dedupe(subs: ImportedSubscription[]): ImportedSubscription[] {
  const byId = new Map<string, ImportedSubscription>();
  for (const sub of subs) {
    if (!sub.channelId) continue;
    const existing = byId.get(sub.channelId);
    if (!existing) {
      byId.set(sub.channelId, { ...sub, name: sub.name || sub.channelId });
    } else {
      if ((!existing.name || existing.name === existing.channelId) && sub.name) {
        existing.name = sub.name;
      }
      if (!existing.avatar && sub.avatar) existing.avatar = sub.avatar;
    }
  }
  return [...byId.values()];
}

/** Extract a channel id from a YouTube channel/user/custom URL, if present. */
export function channelIdFromUrl(url: string): string | null {
  if (!url) return null;
  const channel = url.match(/\/channel\/([A-Za-z0-9_-]+)/);
  if (channel) return channel[1];
  // Bare id (UC…) passed as-is.
  if (/^UC[A-Za-z0-9_-]{10,}$/.test(url.trim())) return url.trim();
  return null;
}

/* ------------------------------------------------------------------ */
/* FreeTube / Tubora-legacy subscriptions                              */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function subscriptionFromFreeTubeItem(item: any): ImportedSubscription | null {
  if (!item || typeof item !== 'object') return null;
  const channelId = String(item.id ?? item.channelId ?? item._id ?? '').trim();
  // NeDB profile documents use _id for the profile, not a channel; those are
  // handled by flattening their `subscriptions` array before reaching here.
  if (!channelId) return null;
  return {
    channelId,
    name: String(item.name ?? item.channelName ?? channelId),
    avatar: typeof item.thumbnail === 'string'
      ? item.thumbnail
      : typeof item.avatar === 'string' ? item.avatar : undefined,
  };
}

/**
 * Parse a FreeTube (or Tubora-legacy) subscriptions export. Accepts:
 * - a JSON array of `{ id, name, thumbnail }` channel objects,
 * - a JSON object with a `subscriptions` array (profile export),
 * - NeDB-style data: one JSON document per line, where each line is either
 *   a channel object or a profile document containing `subscriptions`.
 * Malformed lines are skipped rather than failing the whole import.
 */
export function parseFreeTubeSubscriptions(text: string): ImportedSubscription[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const collected: ImportedSubscription[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const consume = (doc: any): void => {
    if (Array.isArray(doc)) {
      doc.forEach(consume);
    } else if (doc && typeof doc === 'object' && Array.isArray(doc.subscriptions)) {
      doc.subscriptions.forEach(consume);
    } else {
      const sub = subscriptionFromFreeTubeItem(doc);
      if (sub) collected.push(sub);
    }
  };

  try {
    consume(JSON.parse(trimmed));
    return dedupe(collected);
  } catch {
    // Fall through to NeDB line mode.
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    try { consume(JSON.parse(l)); } catch { /* skip malformed line */ }
  }
  return dedupe(collected);
}

/* ------------------------------------------------------------------ */
/* NewPipe subscriptions                                               */
/* ------------------------------------------------------------------ */

/**
 * Parse a NewPipe subscriptions export:
 * `{ app_version, subscriptions: [{ service_id, url, name }] }`.
 * service_id 0 is YouTube; other services are skipped. A bare array of the
 * same subscription objects is also accepted.
 */
export function parseNewPipeSubscriptions(text: string): ImportedSubscription[] {
  const parsed: unknown = JSON.parse(text);
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { subscriptions?: unknown }).subscriptions)
      ? ((parsed as { subscriptions: unknown[] }).subscriptions)
      : [];
  const out: ImportedSubscription[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.service_id !== undefined && rec.service_id !== 0) continue;
    const url = typeof rec.url === 'string' ? rec.url : '';
    const channelId = channelIdFromUrl(url);
    if (!channelId) continue;
    out.push({
      channelId,
      name: typeof rec.name === 'string' && rec.name ? rec.name : channelId,
    });
  }
  return dedupe(out);
}

/** Export subscriptions in NewPipe's JSON format. */
export function exportNewPipeSubscriptions(
  subs: Pick<Subscription, 'channelId' | 'name'>[] | ImportedSubscription[],
): string {
  return JSON.stringify(
    {
      app_version: 'tubora-1',
      app_version_int: 1,
      subscriptions: subs.map((s) => ({
        service_id: 0,
        url: `https://www.youtube.com/channel/${s.channelId}`,
        name: s.name,
      })),
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------ */
/* YouTube Takeout CSV                                                 */
/* ------------------------------------------------------------------ */

/** Small RFC-4180-style CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

/**
 * Parse a YouTube Takeout subscriptions CSV
 * (`Channel Id,Channel Url,Channel Title`, header names matched loosely).
 */
export function parseYouTubeTakeoutCsv(text: string): ImportedSubscription[] {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idIdx = header.findIndex((h) => h.includes('channel id') || h === 'id');
  const urlIdx = header.findIndex((h) => h.includes('url'));
  const titleIdx = header.findIndex((h) => h.includes('title') || h.includes('name'));
  const hasHeader = idIdx !== -1 || urlIdx !== -1;
  const out: ImportedSubscription[] = [];
  for (const row of hasHeader ? rows.slice(1) : rows) {
    const rawId = idIdx !== -1 ? row[idIdx]?.trim() : '';
    const channelId = rawId || (urlIdx !== -1 ? channelIdFromUrl(row[urlIdx] ?? '') : null);
    if (!channelId) continue;
    const name = titleIdx !== -1 ? row[titleIdx]?.trim() : '';
    out.push({ channelId, name: name || channelId });
  }
  return dedupe(out);
}

export type SubscriptionFormat = 'freetube' | 'newpipe' | 'takeout-csv' | 'unknown';

/** Sniff the format of a subscriptions export and parse it. */
export function detectAndParseSubscriptions(
  text: string,
): { format: SubscriptionFormat; subscriptions: ImportedSubscription[] } {
  const trimmed = text.trim();
  if (!trimmed) return { format: 'unknown', subscriptions: [] };
  if (/^channel id\s*,/i.test(trimmed) || /^[^[{]*,.*channel/i.test(trimmed.split('\n')[0])) {
    return { format: 'takeout-csv', subscriptions: parseYouTubeTakeoutCsv(text) };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      Array.isArray((parsed as { subscriptions?: unknown }).subscriptions) &&
      ((parsed as { subscriptions: Record<string, unknown>[] }).subscriptions[0]?.url !== undefined ||
        'app_version' in (parsed as object))
    ) {
      return { format: 'newpipe', subscriptions: parseNewPipeSubscriptions(text) };
    }
    return { format: 'freetube', subscriptions: parseFreeTubeSubscriptions(text) };
  } catch {
    // Not single-document JSON: NeDB lines or CSV without a recognised header.
    const subs = parseFreeTubeSubscriptions(text);
    if (subs.length) return { format: 'freetube', subscriptions: subs };
    const csvSubs = parseYouTubeTakeoutCsv(text);
    if (csvSubs.length) return { format: 'takeout-csv', subscriptions: csvSubs };
    return { format: 'unknown', subscriptions: [] };
  }
}

/** Import parsed subscriptions into a profile. Returns added/skipped counts. */
export async function importSubscriptions(
  service: LibraryService,
  subs: ImportedSubscription[],
  profileId?: string,
): Promise<{ added: number; skipped: number }> {
  let added = 0;
  let skipped = 0;
  for (const sub of dedupe(subs)) {
    if (await service.isSubscribed(sub.channelId, profileId)) {
      skipped++;
    } else {
      await service.subscribe(
        { id: sub.channelId, name: sub.name, avatar: sub.avatar }, profileId);
      added++;
    }
  }
  return { added, skipped };
}

/* ------------------------------------------------------------------ */
/* Full backup                                                         */
/* ------------------------------------------------------------------ */

export const BACKUP_FORMAT = 'tubora-backup';
export const BACKUP_VERSION = 1;

export interface TuboraBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: number;
  activeProfileId: string | null;
  profiles: Profile[];
  subscriptions: Subscription[];
  playlists: StoredPlaylist[];
  history: StoredHistoryEntry[];
  searchHistory: SearchHistoryEntry[];
  settings: AppSettings;
}

export function serializeBackup(backup: TuboraBackup): string {
  return JSON.stringify(backup, null, 2);
}

/** Parse and validate a backup document. Throws on anything unrecognised. */
export function parseBackup(text: string): TuboraBackup {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('Backup is not a JSON object');
  const b = parsed as Partial<TuboraBackup>;
  if (b.format !== BACKUP_FORMAT) throw new Error(`Not a Tubora backup (format: ${String(b.format)})`);
  if (typeof b.version !== 'number' || b.version > BACKUP_VERSION) {
    throw new Error(`Unsupported backup version: ${String(b.version)}`);
  }
  const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  return {
    format: BACKUP_FORMAT,
    version: b.version,
    exportedAt: typeof b.exportedAt === 'number' ? b.exportedAt : 0,
    activeProfileId: typeof b.activeProfileId === 'string' ? b.activeProfileId : null,
    profiles: arr<Profile>(b.profiles),
    subscriptions: arr<Subscription>(b.subscriptions),
    playlists: arr<StoredPlaylist>(b.playlists),
    history: arr<StoredHistoryEntry>(b.history),
    searchHistory: arr<SearchHistoryEntry>(b.searchHistory),
    settings: b.settings as AppSettings,
  };
}

export async function exportBackup(
  service: LibraryService,
  now: () => number = Date.now,
): Promise<TuboraBackup> {
  const store = service.store;
  const [profiles, subscriptions, playlists, history, searchHistory, settings, active] =
    await Promise.all([
      store.allRecords<Profile>(TABLES.profiles),
      store.allRecords<Subscription>(TABLES.subscriptions),
      store.allRecords<StoredPlaylist>(TABLES.playlists),
      store.allRecords<StoredHistoryEntry>(TABLES.history),
      store.allRecords<SearchHistoryEntry>(TABLES.searchHistory),
      service.getSettings(),
      service.getActiveProfile().catch(() => null),
    ]);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now(),
    activeProfileId: active?.id ?? null,
    profiles, subscriptions, playlists, history, searchHistory, settings,
  };
}

export interface ImportBackupResult {
  profiles: number;
  subscriptions: number;
  playlists: number;
  history: number;
  searchHistory: number;
}

/**
 * Import a backup. `replace` (default) wipes existing library data first;
 * `merge` upserts by id, keeping anything not present in the backup.
 * Settings from the backup are applied either way (merged over defaults).
 */
export async function importBackup(
  service: LibraryService,
  backup: TuboraBackup | string,
  options: { mode?: 'replace' | 'merge' } = {},
): Promise<ImportBackupResult> {
  const data = typeof backup === 'string' ? parseBackup(backup) : backup;
  const store = service.store;
  if ((options.mode ?? 'replace') === 'replace') {
    await Promise.all(Object.values(TABLES).map((t) => store.clearTable(t)));
    await service.resetSettings();
  }
  await Promise.all([
    ...data.profiles.map((p) => store.putRecord(TABLES.profiles, p.id, p)),
    ...data.subscriptions.map((s) =>
      store.putRecord(TABLES.subscriptions, `${s.profileId}:${s.channelId}`, s)),
    ...data.playlists.map((p) => store.putRecord(TABLES.playlists, p.id, p)),
    ...data.history.map((h: StoredHistoryEntry & HistoryEntry) =>
      store.putRecord(TABLES.history, `${h.profileId}:${h.videoId}`, h)),
    ...data.searchHistory.map((s) => store.putRecord(TABLES.searchHistory, s.id, s)),
  ]);
  if (data.settings) await service.setSettings(data.settings);
  // Restore the active profile if it exists in the imported data, else
  // fall back to init() so the invariant (≥1 profile, active set) holds.
  if (data.activeProfileId && data.profiles.some((p) => p.id === data.activeProfileId)) {
    await service.setActiveProfile(data.activeProfileId);
  } else {
    await service.init();
  }
  return {
    profiles: data.profiles.length,
    subscriptions: data.subscriptions.length,
    playlists: data.playlists.length,
    history: data.history.length,
    searchHistory: data.searchHistory.length,
  };
}
