/*
 * Stale-while-revalidate result cache (localStorage-backed).
 *
 * Search results and home-section results are stored with a timestamp so a
 * repeat visit paints instantly from cache while a fresh copy loads in the
 * background, instead of showing skeletons/blank sections for seconds.
 * Everything is best-effort: quota errors, corrupt JSON and unavailable
 * storage all degrade to "no cache", never to a crash.
 */

export interface CacheEntry<T> {
  /** Stored-at time, epoch ms. */
  t: number;
  v: T;
}

export interface CachedResult<T> {
  value: T;
  ageMs: number;
  /** True while younger than the caller's TTL. */
  fresh: boolean;
}

export interface CacheStorage {
  getItem(_key: string): string | null;
  setItem(_key: string, _value: string): void;
  removeItem(_key: string): void;
  readonly length: number;
  key(_index: number): string | null;
}

export const CACHE_PREFIX = 'tubora.cache.v1.';
/** Hard cap for the whole result cache, well under the ~5MB localStorage quota. */
export const CACHE_MAX_BYTES = 1_500_000;
export const CACHE_MAX_ENTRIES = 60;
/** Entries older than this are treated as absent (too stale to show). */
export const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function defaultStorage(): CacheStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null; // storage blocked (private mode / WebView policy)
  }
}

export function cacheKey(key: string): string {
  return CACHE_PREFIX + encodeURIComponent(key).slice(0, 180);
}

/** Pure freshness check, exported for tests. */
export function isFresh(entry: Pick<CacheEntry<unknown>, 't'>, ttlMs: number, now: number): boolean {
  return now - entry.t >= 0 && now - entry.t < ttlMs;
}

/** Parse a stored entry; null for anything malformed. Pure, for tests. */
export function parseCacheEntry<T>(raw: string | null): CacheEntry<T> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CacheEntry<T>>;
    if (typeof parsed?.t !== 'number' || !Number.isFinite(parsed.t) || !('v' in parsed)) return null;
    return { t: parsed.t, v: parsed.v as T };
  } catch {
    return null;
  }
}

export interface PrunableEntry {
  key: string;
  t: number;
  bytes: number;
}

/**
 * Pure eviction plan: which keys to drop so the cache fits the caps,
 * oldest first. `keepKey` (the entry just written) is never evicted.
 */
export function planEviction(
  entries: PrunableEntry[],
  opts: { maxBytes?: number; maxEntries?: number; keepKey?: string } = {},
): string[] {
  const maxBytes = opts.maxBytes ?? CACHE_MAX_BYTES;
  const maxEntries = opts.maxEntries ?? CACHE_MAX_ENTRIES;
  const sorted = [...entries].sort((a, b) => a.t - b.t); // oldest first
  let bytes = sorted.reduce((sum, e) => sum + e.bytes, 0);
  let count = sorted.length;
  const drop: string[] = [];
  for (const entry of sorted) {
    if (bytes <= maxBytes && count <= maxEntries) break;
    if (entry.key === opts.keepKey) continue;
    drop.push(entry.key);
    bytes -= entry.bytes;
    count -= 1;
  }
  return drop;
}

function listEntries(storage: CacheStorage): PrunableEntry[] {
  const out: PrunableEntry[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(CACHE_PREFIX)) continue;
    const raw = storage.getItem(key);
    const entry = parseCacheEntry(raw);
    // Corrupt entries count as oldest so eviction removes them first.
    out.push({ key, t: entry?.t ?? 0, bytes: (raw?.length ?? 0) * 2 });
  }
  return out;
}

/**
 * Read a cached value. Returns stale values too (flagged via `fresh`) so
 * callers can paint instantly and revalidate; only entries older than
 * CACHE_MAX_AGE_MS (or corrupt) count as a miss.
 */
export function getCached<T>(
  key: string,
  ttlMs: number,
  opts: { storage?: CacheStorage | null; now?: number } = {},
): CachedResult<T> | null {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  if (!storage) return null;
  const now = opts.now ?? Date.now();
  let entry: CacheEntry<T> | null = null;
  try {
    entry = parseCacheEntry<T>(storage.getItem(cacheKey(key)));
  } catch {
    return null;
  }
  if (!entry || now - entry.t > CACHE_MAX_AGE_MS) return null;
  return { value: entry.v, ageMs: Math.max(0, now - entry.t), fresh: isFresh(entry, ttlMs, now) };
}

/** Store a value, evicting oldest entries to stay under the caps. Never throws. */
export function setCached<T>(
  key: string,
  value: T,
  opts: { storage?: CacheStorage | null; now?: number; maxBytes?: number; maxEntries?: number } = {},
): boolean {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  if (!storage) return false;
  const fullKey = cacheKey(key);
  let raw: string;
  try {
    raw = JSON.stringify({ t: opts.now ?? Date.now(), v: value } satisfies CacheEntry<T>);
  } catch {
    return false; // unserialisable payload
  }
  if (raw.length * 2 > (opts.maxBytes ?? CACHE_MAX_BYTES)) return false; // single entry too big
  try {
    storage.setItem(fullKey, raw);
  } catch {
    // Quota: evict everything else in our cache and retry once.
    try {
      for (const e of listEntries(storage)) if (e.key !== fullKey) storage.removeItem(e.key);
      storage.setItem(fullKey, raw);
    } catch {
      return false;
    }
  }
  try {
    const drop = planEviction(listEntries(storage), {
      maxBytes: opts.maxBytes,
      maxEntries: opts.maxEntries,
      keepKey: fullKey,
    });
    for (const k of drop) storage.removeItem(k);
  } catch {
    /* eviction is housekeeping only */
  }
  return true;
}

export function clearResultCache(storage: CacheStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    for (const e of listEntries(storage)) storage.removeItem(e.key);
  } catch {
    /* ignore */
  }
}
