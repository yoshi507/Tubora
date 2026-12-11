import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SuggestionCache,
  createDebouncer,
  fetchSuggestions,
  normaliseSuggestions,
  parseSuggestions,
  suggestionEndpoints,
} from '../src/core/searchSuggestions';
import {
  CACHE_PREFIX,
  clearResultCache,
  getCached,
  isFresh,
  parseCacheEntry,
  planEviction,
  setCached,
  type CacheStorage,
} from '../src/core/resultCache';

describe('parseSuggestions (live-verified payload shapes)', () => {
  it('parses Google suggest [query, [suggestions], ...]', () => {
    expect(parseSuggestions('google', ['minecr', ['minecraft', 'minecraft music'], [], {}]))
      .toEqual(['minecraft', 'minecraft music']);
    expect(parseSuggestions('google', 'nope')).toEqual([]);
    expect(parseSuggestions('google', ['q'])).toEqual([]);
  });
  it('parses Invidious {query, suggestions}', () => {
    expect(parseSuggestions('invidious', { query: 'minecr', suggestions: ['minecraft'] }))
      .toEqual(['minecraft']);
    expect(parseSuggestions('invidious', null)).toEqual([]);
    expect(parseSuggestions('invidious', {})).toEqual([]);
  });
  it('parses Piped flat array', () => {
    expect(parseSuggestions('piped', ['minecraft', 'minecraft house'])).toEqual(['minecraft', 'minecraft house']);
    expect(parseSuggestions('piped', { suggestions: ['x'] })).toEqual([]);
  });
  it('normalise trims, dedupes case-insensitively, drops non-strings, caps', () => {
    expect(normaliseSuggestions(['  Tech ', 'tech', '', 42, null, 'AI'])).toEqual(['Tech', 'AI']);
    expect(normaliseSuggestions(Array.from({ length: 20 }, (_, i) => `s${i}`))).toHaveLength(10);
    expect(normaliseSuggestions('nope')).toEqual([]);
  });
});

describe('suggestionEndpoints order', () => {
  it('native: Google first, then Invidious, then Piped', () => {
    const eps = suggestionEndpoints('a b', { native: true });
    expect(eps.map((e) => e.source)).toEqual(['google', 'invidious', 'piped']);
    expect(eps[0].url).toContain('suggestqueries.google.com');
    expect(eps[0].url).toContain('q=a%20b');
    expect(eps[1].url).toBe('https://yt.chocolatemoo53.com/api/v1/search/suggestions?q=a%20b');
    expect(eps[2].url).toBe('https://pipedapi.ducks.party/suggestions?query=a%20b');
  });
  it('web: no Google (no CORS), Invidious then Piped, custom instances honoured', () => {
    const eps = suggestionEndpoints('x', {
      native: false,
      invidiousInstances: ['https://inv.example/'],
      pipedInstances: ['https://piped.example'],
    });
    expect(eps.map((e) => e.url)).toEqual([
      'https://inv.example/api/v1/search/suggestions?q=x',
      'https://piped.example/suggestions?query=x',
    ]);
  });
});

describe('SuggestionCache', () => {
  it('keys case-insensitively and evicts least-recently-used', () => {
    const cache = new SuggestionCache(2);
    cache.set('Tech', ['tech news']);
    cache.set('ai', ['ai news']);
    expect(cache.get(' TECH ')).toEqual(['tech news']); // refreshes recency
    cache.set('linux', ['linux news']);
    expect(cache.get('ai')).toBeUndefined();
    expect(cache.get('tech')).toEqual(['tech news']);
    expect(cache.size).toBe(2);
  });
});

describe('createDebouncer', () => {
  afterEach(() => vi.useRealTimers());
  it('only the last scheduled call runs, after the delay', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = createDebouncer(fn, 150);
    d.schedule('m');
    d.schedule('mi');
    d.schedule('min');
    expect(d.pending).toBe(true);
    vi.advanceTimersByTime(149);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('min');
    expect(d.pending).toBe(false);
  });
  it('cancel drops the pending call', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = createDebouncer(fn, 150);
    d.schedule('x');
    d.cancel();
    vi.runAllTimers();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('fetchSuggestions', () => {
  it('falls through failing/empty endpoints to the first with results', async () => {
    const fetchJson = vi.fn(async (url: string) => {
      if (url.includes('google')) throw new Error('down');
      if (url.includes('chocolatemoo53')) return { query: 'q', suggestions: [] };
      return ['minecraft'];
    });
    const out = await fetchSuggestions('minecr', { native: true, fetchJson, cache: new SuggestionCache() });
    expect(out).toEqual(['minecraft']);
    expect(fetchJson).toHaveBeenCalledTimes(3);
  });
  it('caches per query (second call does no network)', async () => {
    const fetchJson = vi.fn(async () => ({ query: 'minecr', suggestions: ['minecraft'] }));
    const cache = new SuggestionCache();
    await fetchSuggestions('minecr', { native: false, fetchJson, cache });
    await fetchSuggestions('MINECR', { native: false, fetchJson, cache });
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });
  it('returns [] for empty query, all-routes-down, and aborted requests', async () => {
    const fetchJson = vi.fn(async () => { throw new Error('down'); });
    expect(await fetchSuggestions('  ', { fetchJson })).toEqual([]);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(await fetchSuggestions('x', { native: false, fetchJson, cache: new SuggestionCache() })).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    expect(await fetchSuggestions('x', { native: false, fetchJson, signal: controller.signal, cache: new SuggestionCache() }))
      .toEqual([]);
  });
  it('times out a hung endpoint and tries the next', async () => {
    const fetchJson = vi.fn((url: string) => (url.includes('chocolatemoo53')
      ? new Promise(() => { /* hangs */ })
      : Promise.resolve(['minecraft'])));
    const out = await fetchSuggestions('minecr', {
      native: false, fetchJson, cache: new SuggestionCache(), timeoutMs: 20,
    });
    expect(out).toEqual(['minecraft']);
  });
});

/* ------------------------------ resultCache ----------------------------- */

class FakeStorage implements CacheStorage {
  map = new Map<string, string>();
  failNextSet = false;
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) {
    if (this.failNextSet) { this.failNextSet = false; throw new Error('QuotaExceededError'); }
    this.map.set(k, v);
  }
  removeItem(k: string) { this.map.delete(k); }
}

describe('resultCache', () => {
  it('round-trips and reports freshness against the TTL', () => {
    const storage = new FakeStorage();
    expect(setCached('search:tech|all', { videos: [1] }, { storage, now: 1000 })).toBe(true);
    const fresh = getCached('search:tech|all', 30_000, { storage, now: 20_000 });
    expect(fresh).toEqual({ value: { videos: [1] }, ageMs: 19_000, fresh: true });
    const stale = getCached('search:tech|all', 30_000, { storage, now: 60_000 });
    expect(stale?.fresh).toBe(false); // stale still returned for SWR paint
    expect(stale?.value).toEqual({ videos: [1] });
  });
  it('misses on absent, corrupt, and >24h-old entries', () => {
    const storage = new FakeStorage();
    expect(getCached('nope', 1000, { storage })).toBeNull();
    storage.setItem(`${CACHE_PREFIX}bad`, '{not json');
    expect(getCached('bad', 1000, { storage })).toBeNull();
    setCached('old', [1], { storage, now: 0 });
    expect(getCached('old', 1000, { storage, now: 25 * 60 * 60 * 1000 })).toBeNull();
    expect(getCached('x', 1000, { storage: null })).toBeNull();
  });
  it('isFresh / parseCacheEntry pure helpers', () => {
    expect(isFresh({ t: 100 }, 50, 149)).toBe(true);
    expect(isFresh({ t: 100 }, 50, 150)).toBe(false);
    expect(isFresh({ t: 100 }, 50, 90)).toBe(false); // clock skew
    expect(parseCacheEntry('{"t":1,"v":[2]}')).toEqual({ t: 1, v: [2] });
    expect(parseCacheEntry('{"v":1}')).toBeNull();
    expect(parseCacheEntry(null)).toBeNull();
  });
  it('planEviction drops oldest first until caps fit, never the kept key', () => {
    const entries = [
      { key: 'a', t: 1, bytes: 100 },
      { key: 'b', t: 2, bytes: 100 },
      { key: 'c', t: 3, bytes: 100 },
    ];
    expect(planEviction(entries, { maxBytes: 200, maxEntries: 10 })).toEqual(['a']);
    expect(planEviction(entries, { maxBytes: 10_000, maxEntries: 2 })).toEqual(['a']);
    expect(planEviction(entries, { maxBytes: 100, maxEntries: 10, keepKey: 'a' })).toEqual(['b', 'c']);
    expect(planEviction(entries, { maxBytes: 10_000, maxEntries: 10 })).toEqual([]);
  });
  it('setCached evicts oldest entries over the entry cap', () => {
    const storage = new FakeStorage();
    for (let i = 0; i < 5; i++) setCached(`k${i}`, [i], { storage, now: i, maxEntries: 3 });
    expect(getCached('k0', 1000, { storage, now: 10 })).toBeNull();
    expect(getCached('k1', 1000, { storage, now: 10 })).toBeNull();
    expect(getCached('k4', 1000, { storage, now: 10 })?.value).toEqual([4]);
  });
  it('quota error: evicts other cache entries and retries once', () => {
    const storage = new FakeStorage();
    setCached('other', [1], { storage, now: 1 });
    storage.failNextSet = true;
    expect(setCached('mine', [2], { storage, now: 2 })).toBe(true);
    expect(getCached('mine', 1000, { storage, now: 3 })?.value).toEqual([2]);
    expect(getCached('other', 1000, { storage, now: 3 })).toBeNull();
  });
  it('refuses a single entry bigger than the cap; clear removes only cache keys', () => {
    const storage = new FakeStorage();
    expect(setCached('big', 'x'.repeat(5000), { storage, maxBytes: 1000 })).toBe(false);
    setCached('a', [1], { storage });
    storage.setItem('tubora.library.v1', '{}');
    clearResultCache(storage);
    expect(getCached('a', 1000, { storage })).toBeNull();
    expect(storage.getItem('tubora.library.v1')).toBe('{}');
  });
});
