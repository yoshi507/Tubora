/*
 * Live search autocomplete.
 *
 * Endpoint order (live-tested 2026-12-11, all HTTP 200 for q=minecraft):
 *   - CORS-free transport (CapacitorHttp on native, the Electron
 *     main-process bridge on desktop): Google suggest first — it is the
 *     canonical YouTube autocomplete — then Invidious, then Piped.
 *   - Plain web fetch: Invidious then Piped (both send
 *     Access-Control-Allow-Origin: *); Google sends no CORS header, so it
 *     would only fail in a browser and is skipped there.
 * First endpoint that returns suggestions wins; failures fall through.
 * Results are cached per query in memory so backspacing is instant.
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { getElectronHttpBridge, resolvePlatformFetch } from './httpFetch';

export type SuggestionSource = 'google' | 'invidious' | 'piped';

export interface SuggestionEndpoint {
  source: SuggestionSource;
  url: string;
}

export const GOOGLE_SUGGEST_BASE = 'https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=';
export const DEFAULT_INVIDIOUS = 'https://yt.chocolatemoo53.com';
export const DEFAULT_PIPED = 'https://pipedapi.ducks.party';
export const MAX_SUGGESTIONS = 10;

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/** Ordered endpoints to try for a query. Pure, for tests. */
export function suggestionEndpoints(
  query: string,
  opts: { native?: boolean; invidiousInstances?: string[]; pipedInstances?: string[] } = {},
): SuggestionEndpoint[] {
  const q = encodeURIComponent(query.trim());
  const invidious = (opts.invidiousInstances?.length ? opts.invidiousInstances : [DEFAULT_INVIDIOUS])
    .slice(0, 2)
    .map((base) => ({ source: 'invidious' as const, url: `${trimSlash(base)}/api/v1/search/suggestions?q=${q}` }));
  const piped = (opts.pipedInstances?.length ? opts.pipedInstances : [DEFAULT_PIPED])
    .slice(0, 2)
    .map((base) => ({ source: 'piped' as const, url: `${trimSlash(base)}/suggestions?query=${q}` }));
  const google = { source: 'google' as const, url: `${GOOGLE_SUGGEST_BASE}${q}` };
  return opts.native ? [google, ...invidious, ...piped] : [...invidious, ...piped];
}

/** Trim, drop empties/dupes (case-insensitive), cap. Pure, for tests. */
export function normaliseSuggestions(list: unknown, limit = MAX_SUGGESTIONS): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    const key = s.toLowerCase();
    if (!s || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Parse one endpoint's payload. Shapes (live-verified):
 *   google:    ["minecr", ["minecraft", ...], [], {...}]
 *   invidious: {"query":"minecr","suggestions":["minecraft", ...]}
 *   piped:     ["minecraft", "minecraft house tutorial", ...] (flat list)
 */
export function parseSuggestions(source: SuggestionSource, payload: unknown): string[] {
  if (source === 'google') {
    return Array.isArray(payload) ? normaliseSuggestions(payload[1]) : [];
  }
  if (source === 'invidious') {
    const suggestions = (payload as { suggestions?: unknown } | null)?.suggestions;
    return normaliseSuggestions(suggestions);
  }
  return normaliseSuggestions(payload);
}

/** Small LRU-ish in-memory cache keyed by normalised query. */
export class SuggestionCache {
  private map = new Map<string, string[]>();
  constructor(private capacity = 60) {}
  private key(query: string) { return query.trim().toLowerCase(); }
  get(query: string): string[] | undefined {
    const k = this.key(query);
    const hit = this.map.get(k);
    if (hit) { this.map.delete(k); this.map.set(k, hit); } // refresh recency
    return hit;
  }
  set(query: string, suggestions: string[]): void {
    const k = this.key(query);
    this.map.delete(k);
    this.map.set(k, suggestions);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  get size(): number { return this.map.size; }
}

export interface Debouncer<A extends unknown[]> {
  schedule(..._args: A): void;
  cancel(): void;
  readonly pending: boolean;
}

/** Trailing-edge debounce; only the last scheduled call runs. */
export function createDebouncer<A extends unknown[]>(
  fn: (..._args: A) => void,
  delayMs: number,
): Debouncer<A> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(...args: A) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; fn(...args); }, delayMs);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    get pending() { return timer !== null; },
  };
}

export type FetchJson = (_url: string, _signal?: AbortSignal) => Promise<unknown>;

/** True when the transport bypasses CORS (native or Electron bridge),
 *  so the Google endpoint — no CORS header — is usable. */
export function hasCorsFreeTransport(): boolean {
  try {
    return Capacitor.isNativePlatform() || getElectronHttpBridge() !== undefined;
  } catch {
    return getElectronHttpBridge() !== undefined;
  }
}

/**
 * Default transport: CapacitorHttp on native, Electron bridge on
 * desktop (both CORS-free), bound global fetch on plain web. Never a
 * bare `fetch` reference — unbound it throws "Illegal invocation".
 */
export const defaultFetchJson: FetchJson = async (url, signal) => {
  if (Capacitor.isNativePlatform()) {
    // CapacitorHttp has no AbortSignal; callers ignore stale results.
    const res = await CapacitorHttp.get({ url, connectTimeout: 4000, readTimeout: 4000 });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  }
  const res = await resolvePlatformFetch()(url, {
    signal, headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

export interface FetchSuggestionsOptions {
  native?: boolean;
  invidiousInstances?: string[];
  pipedInstances?: string[];
  fetchJson?: FetchJson;
  signal?: AbortSignal;
  cache?: SuggestionCache;
  /** Per-endpoint timeout; a hung endpoint must not block fallbacks. */
  timeoutMs?: number;
}

const sharedCache = new SuggestionCache();

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('suggestions timeout')), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

/**
 * Fetch suggestions, trying endpoints in order. Returns [] when every
 * route fails (autocomplete is an enhancement, never an error surface).
 * Aborted requests also resolve [] — the caller has moved on.
 */
export async function fetchSuggestions(query: string, opts: FetchSuggestionsOptions = {}): Promise<string[]> {
  const q = query.trim();
  if (!q) return [];
  const cache = opts.cache ?? sharedCache;
  const cached = cache.get(q);
  if (cached) return cached;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const endpoints = suggestionEndpoints(q, {
    native: opts.native ?? hasCorsFreeTransport(),
    invidiousInstances: opts.invidiousInstances,
    pipedInstances: opts.pipedInstances,
  });
  for (const endpoint of endpoints) {
    if (opts.signal?.aborted) return [];
    try {
      const payload = await withTimeout(fetchJson(endpoint.url, opts.signal), opts.timeoutMs ?? 3000);
      const suggestions = parseSuggestions(endpoint.source, payload);
      if (suggestions.length) {
        cache.set(q, suggestions);
        return suggestions;
      }
    } catch {
      if (opts.signal?.aborted) return [];
      // fall through to the next route
    }
  }
  return [];
}
