/**
 * Extraction core for Tubora (original MIT code).
 *
 * Route ladder: local InnerTube (youtubei.js, rotating clients) ->
 * Invidious instances -> Piped instances, with health scoring, per-route
 * timeouts, overall op deadlines and a circuit breaker per route. No
 * backoff sleeps on the user-facing ladder (they only added latency);
 * search/trending hedge Invidious against local after a short head start.
 * Video enrichment (pot/HLS top-up) runs in the background past a short
 * grace window so watch render / playback start never wait on it.
 *
 * Route list hygiene: the user's configured instances are tried first, then
 * built-in known-good defaults are appended (de-duplicated) so a stored list
 * full of dead instances cannot rot the ladder; empty stored lists therefore
 * still fall back to the defaults. Invidious candidates can also be topped
 * up from api.invidious.io discovery (fail-soft, cached) after the built-ins.
 *
 * Circuit breaker: a route that keeps failing cools down briefly, but if
 * *every* candidate route is cooling down the ladder half-opens — it ignores
 * the circuits and attempts the routes anyway (best-first) instead of
 * reporting "no routes".
 *
 * PO-token reality check (mobile): a full BotGuard mint needs the attestation
 * challenge interpreter JS executed in a real browser context bound to a
 * YouTube origin. Electron can do this in a hidden BrowserWindow and hand the
 * token over via `window.tuboraBridge.generatePoToken`. Capacitor WebViews
 * (WKWebView / Android WebView) run our app from a non-YouTube origin, so the
 * bgutils attempt below is best-effort only and frequently yields nothing
 * usable; the null fallback plus the Invidious/Piped ladder is the real
 * mobile safety net. Do not promise users PO tokens on mobile.
 */
import { Innertube, ClientType } from 'youtubei.js';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
  formatRouteAttempt, formatRouteAttempts, summariseRouteAttempts,
} from './routeFormat';
import type { RouteAttempt, RouteKind } from './routeFormat';

export { formatRouteAttempt, formatRouteAttempts, summariseRouteAttempts };
export type { RouteAttempt, RouteKind };
import type {
  AppSettings, CaptionTrack, ChannelSummary, CommentItem, CommentPage,
  CommentSort, StreamByteRange, StreamFormat, StreamManifest, StreamSource, VideoDetails,
  VideoSummary,
} from '@/core/types';
import { cardThumbnailUrl, urlHasPotToken } from '@/core/types';

export { cardThumbnailUrl, urlHasPotToken };
import { dedupeComments } from '@/core/comments';
import {
  asRequest, boundGlobalFetch, createElectronFetch, getElectronBridge,
  getElectronHttpBridge,
} from '@/core/httpFetch';
import type { ElectronHttpBridge } from '@/core/httpFetch';

export { createElectronFetch, boundGlobalFetch };
export type { ElectronHttpBridge };

/* ------------------------------------------------------------------ types */

export interface RouteHealthStats {
  successes: number; failures: number; consecutiveFailures: number;
  avgLatencyMs?: number; lastFailureAt?: number;
}
export interface SearchFilter {
  type?: 'all' | 'video' | 'channel' | 'playlist' | 'movie';
  sortBy?: 'relevance' | 'rating' | 'upload_date' | 'view_count';
  uploadDate?: 'all' | 'hour' | 'today' | 'week' | 'month' | 'year';
  duration?: 'all' | 'short' | 'medium' | 'long';
}
export interface SponsorSegment {
  category: string; startSec: number; endSec: number;
  uuid?: string; actionType?: string;
}
export const SPONSOR_CATEGORIES = [
  'sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
  'preview', 'music_offtopic', 'filler', 'poi_highlight',
] as const;

export class BlockedError extends Error {
  readonly code = 'BLOCKED' as const;
  readonly routesTried: RouteAttempt[];
  readonly guidance: string;
  constructor(routesTried: RouteAttempt[], cause?: string) {
    const guidance =
      'YouTube appears to be blocking this connection (bot check / rate limit) ' +
      'and every fallback route failed too. Try again in a few minutes, switch ' +
      'network or VPN endpoint, set a proxy in Settings, or add different ' +
      'Invidious/Piped instances in Settings.';
    const summary = routesTried.length
      ? summariseRouteAttempts(routesTried)
      : cause;
    super(`Blocked on all routes${summary ? `: ${summary}` : ''}. ${guidance}`);
    this.name = 'BlockedError';
    this.routesTried = routesTried;
    this.guidance = guidance;
  }
}
export class ExtractionError extends Error {
  readonly code = 'EXTRACTION_FAILED' as const;
  readonly routesTried: RouteAttempt[];
  constructor(message: string, routesTried: RouteAttempt[]) {
    super(message);
    this.name = 'ExtractionError';
    this.routesTried = routesTried;
  }
}

/* ------------------------------------------------------------ pure helpers */

const BLOCK_PATTERNS = [
  /sign in to confirm/i, /not a bot/i, /unusual traffic/i,
  /captcha/i, /botguard/i, /please try again later/i,
  /this content isn'?t available/i, /LOGIN_REQUIRED/i,
];
/** True when a status/body pair looks like a bot-check, 403 or 429 block. */
export function detectBlock(status: number, bodyText = ''): boolean {
  if (status === 403 || status === 429) return true;
  if (status >= 400 && BLOCK_PATTERNS.some((re) => re.test(bodyText))) return true;
  // Playability bodies can arrive with HTTP 200.
  return /sign in to confirm you'?re not a bot/i.test(bodyText);
}
export function isBlockError(err: unknown): boolean {
  if (err instanceof BlockedError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const status = (err as { status?: number } | null)?.status ?? 0;
  return detectBlock(status, msg) || /\b(403|429)\b/.test(msg);
}

/** 0..100, higher is healthier. No attempts yet = neutral 50. */
export function healthScore(stats: RouteHealthStats): number {
  const total = stats.successes + stats.failures;
  if (total === 0) return 50;
  const successPart = (stats.successes / total) * 70;
  const latency = stats.avgLatencyMs ?? 1500;
  const latencyPart = 30 * (1 - Math.min(latency / 5000, 1));
  const streakPenalty = Math.min(stats.consecutiveFailures * 5, 30);
  return Math.max(0, Math.min(100, Math.round(successPart + latencyPart - streakPenalty)));
}

/** Exponential backoff with jitter. `rand` injectable for tests. */
export function backoffDelay(
  attempt: number, baseMs = 400, capMs = 8000, rand: () => number = Math.random,
): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exp * (0.5 + rand() * 0.5));
}

/**
 * Apply the user's proxy setting to a URL. `proxyUrl` may contain a `{url}`
 * placeholder; a trailing `?`/`=`/`/` is treated as a prefix; otherwise it is
 * treated as a CORS-proxy origin and `/?url=` is appended. (SOCKS/HTTP CONNECT
 * proxies cannot be used from a WebView fetch at all — this is a URL proxy.)
 */
export function applyProxy(url: string, proxyUrl: string): string {
  const proxy = proxyUrl.trim();
  if (!proxy) return url;
  if (proxy.includes('{url}')) return proxy.replace('{url}', encodeURIComponent(url));
  if (/[?=/]$/.test(proxy)) return proxy + encodeURIComponent(url);
  return `${proxy.replace(/\/$/, '')}/?url=${encodeURIComponent(url)}`;
}

export function parseDurationText(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const parts = text.trim().split(':').map((p) => Number(p));
  if (parts.some((p) => Number.isNaN(p)) || parts.length > 3) return undefined;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
export function parseCountText(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = text.replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return undefined;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? '').toLowerCase()] ?? 1;
  return Math.round(parseFloat(m[1]) * mult);
}

/* ------------------------------------- built-in instances / discovery */

/**
 * Known-good fallbacks appended after the user's instances (verified live
 * 2026-12-11: yt.chocolatemoo53.com has API+CORS enabled and answers
 * search/trending; pipedapi.ducks.party answers search). These live here,
 * not only in settings defaults, so already-stored settings benefit too.
 */
export const BUILTIN_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
] as const;
export const BUILTIN_PIPED_INSTANCES = [
  'https://pipedapi.ducks.party',
] as const;
/**
 * Former defaults removed in v0.2.0: inv.nadeko.net and
 * invidious.nerdvpn.de have their APIs disabled ("Endpoint disabled")
 * and pipedapi.kavin.rocks was down, yet stored settings kept retrying
 * them on every ladder run. mergeInstances filters these hosts out
 * wherever they appear (stored defaults included) so they cost zero
 * requests; discovery results are filtered the same way.
 */
export const DEAD_INSTANCE_HOSTS = [
  'inv.nadeko.net', 'invidious.nerdvpn.de', 'pipedapi.kavin.rocks',
] as const;
function isDeadInstance(instance: string): boolean {
  try {
    return (DEAD_INSTANCE_HOSTS as readonly string[])
      .includes(new URL(instance).host.toLowerCase());
  } catch { return false; }
}

function normaliseInstance(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * User instances first, then built-in defaults (then any discovered
 * instances) that are not already present. An empty user list therefore
 * falls back to the defaults instead of leaving the ladder with no
 * instance routes at all.
 */
export function mergeInstances(
  userInstances: readonly string[] | undefined,
  builtinInstances: readonly string[],
  discoveredInstances: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(userInstances ?? []), ...builtinInstances, ...discoveredInstances]) {
    const instance = normaliseInstance(raw ?? '');
    const key = instance.toLowerCase();
    if (!instance || seen.has(key) || isDeadInstance(instance)) continue;
    seen.add(key);
    out.push(instance);
  }
  return out;
}

export const INVIDIOUS_DISCOVERY_URL = 'https://api.invidious.io/instances.json';

/**
 * Parse api.invidious.io/instances.json: `[name, info]` tuples. Keeps
 * https instances with the API enabled, CORS-capable ones first (web
 * builds need CORS; native builds bypass it), capped so a huge directory
 * cannot turn one search into dozens of requests.
 */
export function parseInvidiousInstances(data: unknown, cap = 8): string[] {
  if (!Array.isArray(data)) return [];
  const candidates: { uri: string; cors: boolean }[] = [];
  for (const entry of data) {
    if (!Array.isArray(entry)) continue;
    const info = rec(entry[1]);
    if (info.type !== 'https' || info.api !== true) continue;
    const uri = normaliseInstance(str(info.uri));
    if (uri) candidates.push({ uri, cors: info.cors === true });
  }
  return mergeInstances(
    candidates.filter((c) => c.cors).map((c) => c.uri),
    candidates.filter((c) => !c.cors).map((c) => c.uri),
  ).slice(0, cap);
}

/* ------------------------------------------------------ native fetch shim */

/** Structural view of CapacitorHttp (injectable for tests). */
export interface NativeHttpClient {
  request(options: {
    url: string; method?: string; data?: unknown;
    headers?: Record<string, string>;
    connectTimeout?: number; readTimeout?: number;
  }): Promise<{
    data: unknown; status: number;
    headers: Record<string, string>; url: string;
  }>;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => { out[key] = value; });
  return out;
}

async function bodyToNativeData(
  body: BodyInit | null | undefined,
  headers: Record<string, string>,
): Promise<unknown> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) {
    headers['content-type'] ??= 'application/x-www-form-urlencoded;charset=UTF-8';
    return body.toString();
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // Native CapacitorHttp cannot take FormData on Android/iOS; extraction
    // traffic is JSON, so serialise fields rather than failing outright.
    const fields: Record<string, string> = {};
    body.forEach((value, key) => { fields[key] = typeof value === 'string' ? value : value.name; });
    headers['content-type'] ??= 'application/json';
    return JSON.stringify(fields);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer
      ? new Uint8Array(body)
      : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return new TextDecoder().decode(bytes);
  }
  return String(body);
}

/**
 * A `fetch` implementation backed by CapacitorHttp. On Android/iOS the
 * WebView's own fetch is CORS-blocked from youtube.com and most instances
 * (the app runs from a non-YouTube origin); CapacitorHttp performs the
 * request in native code, bypassing CORS entirely. Builds a real
 * `Response` so callers (youtubei.js included) can use text()/json()/
 * arrayBuffer() as usual. Aborts reject promptly even though the native
 * request itself cannot be cancelled.
 */
export function createNativeFetch(http: NativeHttpClient): typeof fetch {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = asRequest(input);
    const url = typeof input === 'string' ? input
      : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = {
      ...headersToRecord(request?.headers),
      ...headersToRecord(init.headers),
    };
    let body: BodyInit | null | undefined = init.body;
    if ((body === null || body === undefined) && request
      && method !== 'GET' && method !== 'HEAD') {
      body = await request.clone().text().catch(() => undefined);
    }
    const data = await bodyToNativeData(body, headers);
    const signal = init.signal ?? request?.signal;
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    const nativeRequest = http.request({
      url, method, headers,
      ...(data !== undefined ? { data } : {}),
    });
    const result = signal
      ? await Promise.race([
        nativeRequest,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(
            new DOMException('The operation was aborted.', 'AbortError'),
          ), { once: true });
        }),
      ])
      : await nativeRequest;
    if (!result || typeof result.status !== 'number' || result.status === 0) {
      throw new TypeError(`Native request to ${new URL(url).host} failed`);
    }
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(result.headers ?? {})) {
      try { responseHeaders.set(key, String(value)); } catch { /* skip bad header */ }
    }
    const payload = result.data;
    const text = payload === null || payload === undefined ? ''
      : typeof payload === 'string' ? payload
        : typeof payload === 'object' ? JSON.stringify(payload)
          : String(payload);
    if (!responseHeaders.has('content-type') && typeof payload === 'object' && payload !== null) {
      responseHeaders.set('content-type', 'application/json');
    }
    const nullBody = result.status === 204 || result.status === 205
      || result.status === 304;
    const response = new Response(nullBody ? null : text, {
      status: result.status, headers: responseHeaders,
    });
    // Response.url is read-only and empty for constructed responses; some
    // clients inspect it (redirects), so restore the native final URL.
    try {
      Object.defineProperty(response, 'url', { value: result.url || url });
    } catch { /* non-fatal */ }
    return response;
  };
}

/** True on a Capacitor native platform (Android/iOS), guarded for web/tests. */
export function isNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/**
 * Pick the fetch implementation for extraction, in precedence order:
 * explicitly injected (tests) > Capacitor native (CapacitorHttp,
 * CORS-free) > Electron main-process bridge (net.fetch, CORS-free) >
 * bound global fetch. The global fetch is ALWAYS wrapped via
 * boundGlobalFetch: returning the bare reference and calling it unbound
 * throws "Failed to execute 'fetch' on 'Window': Illegal invocation"
 * in Chromium/Electron (the desktop outage this fixes).
 */
export function resolveExtractionFetch(opts: {
  fetchFn?: typeof fetch;
  nativeHttp?: NativeHttpClient;
  isNativePlatform?: () => boolean;
  /** Pass null to disable Electron detection (tests). */
  electronBridge?: ElectronHttpBridge | null;
  /** Global-fetch seam for tests (unbound-fetch simulation). */
  globalFetch?: typeof fetch;
} = {}): typeof fetch {
  if (opts.fetchFn) return opts.fetchFn;
  const native = opts.isNativePlatform
    ? (() => { try { return opts.isNativePlatform(); } catch { return false; } })()
    : isNativePlatform();
  if (native) {
    return createNativeFetch(opts.nativeHttp ?? (CapacitorHttp as NativeHttpClient));
  }
  const bridge = opts.electronBridge === undefined
    ? getElectronHttpBridge() : (opts.electronBridge ?? undefined);
  if (bridge) return createElectronFetch(bridge);
  return boundGlobalFetch(opts.globalFetch);
}

/** Wrap a generated DASH manifest as a data URL Shaka can load directly. */
export function dashManifestDataUrl(manifestXml: string): string {
  const bytes = new TextEncoder().encode(manifestXml);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:application/dash+xml;base64,${btoa(binary)}`;
}


/**
 * UA the iOS YouTube client presents. iOS-minted googlevideo URLs are
 * handed to the native player with this header so the request matches
 * the client that minted them (the player otherwise sends a Chrome UA).
 * Live checks showed the URLs also serve under other UAs from some
 * networks, so this is belt-and-braces, not a claimed root-cause fix.
 */
export const IOS_YOUTUBE_USER_AGENT =
  'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)';
export const IOS_STREAM_HEADERS: Record<string, string> = {
  'User-Agent': IOS_YOUTUBE_USER_AGENT,
};

function headersForSource(
  source: StreamSource | undefined,
): Record<string, string> | undefined {
  return source === 'ios' ? { ...IOS_STREAM_HEADERS } : undefined;
}

function manifestList(
  entries: {
    url?: string; kind: 'hls' | 'dash'; source: StreamSource;
    /** Route's formats are pot-bearing, so its segments are too. */
    hasPotToken?: boolean;
  }[],
): StreamManifest[] {
  const out: StreamManifest[] = [];
  for (const e of entries) {
    if (!e.url) continue;
    const headers = headersForSource(e.source);
    out.push({
      url: e.url, kind: e.kind, source: e.source,
      ...(headers ? { headers } : {}),
      ...(e.hasPotToken || urlHasPotToken(e.url) ? { hasPotToken: true } : {}),
    });
  }
  return out;
}

/** Spread helper: tag a format only when its URL really carries a pot. */
function potTag(url: string): { hasPotToken: true } | Record<string, never> {
  return urlHasPotToken(url) ? { hasPotToken: true } : {};
}

/**
 * Parse an init/index byte range from any route shape: youtubei
 * `{start, end}` (strings), Invidious `"0-740"`, Piped separate
 * start/end fields (handled by rangeFields). Ranges are what make a
 * generated DASH SegmentBase manifest parseable by Shaka at all
 * (missing indexRange = error 4002); live formats carry none.
 */
export function parseByteRange(raw: unknown): StreamByteRange | undefined {
  if (typeof raw === 'string') {
    const m = raw.match(/^(\d+)-(\d+)$/);
    return m ? { start: Number(m[1]), end: Number(m[2]) } : undefined;
  }
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    const start = Number(r.start); const end = Number(r.end);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return { start, end };
    }
  }
  return undefined;
}
function rangeOf(start: unknown, end: unknown): StreamByteRange | undefined {
  const s = Number(start); const e = Number(end);
  return Number.isFinite(s) && Number.isFinite(e) && e >= s && (s > 0 || e > 0)
    ? { start: s, end: e } : undefined;
}
/** Spread helper: init/index ranges + content length when reported. */
function rangeFields(f: Record<string, unknown>): Partial<StreamFormat> {
  const initRange = parseByteRange(f.init_range ?? f.initRange ?? f.init)
    ?? rangeOf(f.initStart, f.initEnd);
  const indexRange = parseByteRange(f.index_range ?? f.indexRange ?? f.index)
    ?? rangeOf(f.indexStart, f.indexEnd);
  const clen = Number(f.content_length ?? f.contentLength ?? f.clen);
  return {
    ...(initRange ? { initRange } : {}),
    ...(indexRange ? { indexRange } : {}),
    ...(Number.isFinite(clen) && clen > 0 ? { contentLength: clen } : {}),
  };
}

/** itag from a route field or the URL's itag query param. */
function itagOf(raw: unknown, url: string): number | undefined {
  const n = typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw ? Number(raw) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
  const m = url.match(/[?&]itag=(\d+)/);
  return m ? Number(m[1]) : undefined;
}

/* ------------------------------------------------------- PO token providers */

export interface PoTokenContext { videoId?: string; visitorData?: string }
export interface PoTokenProvider {
  readonly name: string;
  getToken(ctx: PoTokenContext): Promise<string | null>;
  invalidate?(): void;
}

interface PoTokenBridge {
  // Main process resolves { poToken, expiresAt, kind } (bridge.d.ts);
  // a bare string is also accepted for older/alternate shells.
  generatePoToken?: (identifier: string) =>
    Promise<string | { poToken?: string } | null>;
}
function bridge(): PoTokenBridge | undefined {
  return getElectronBridge() as PoTokenBridge | undefined;
}

/** Electron: main process mints in a hidden window, renderer just asks. */
export class ElectronPoTokenProvider implements PoTokenProvider {
  readonly name = 'electron-bridge';
  private cached: { token: string; at: number } | null = null;
  async getToken(ctx: PoTokenContext): Promise<string | null> {
    try {
      const b = bridge();
      if (!b || typeof b.generatePoToken !== 'function') return null;
      // The bridge mints bound to an identifier and rejects empty ones;
      // visitor data is the session binding, video id the fallback.
      const identifier = ctx.visitorData ?? ctx.videoId;
      if (!identifier) return null;
      if (!ctx.videoId && this.cached && Date.now() - this.cached.at < 10 * 60_000) {
        return this.cached.token;
      }
      const result = await b.generatePoToken(identifier);
      const token = typeof result === 'string' ? result : result?.poToken;
      if (token && !ctx.videoId) this.cached = { token, at: Date.now() };
      return token || null;
    } catch { return null; }
  }
  invalidate(): void { this.cached = null; }
}

/**
 * Best-effort bgutils attempt. With a `requestKey` it tries the full
 * challenge -> BotGuard VM -> WebPoMinter flow; without one (or if that
 * throws, common in Capacitor WebViews) it falls back to a cold-start token
 * bound to the visitor id, which YouTube may or may not accept. Any failure
 * returns null — callers must cope with no token.
 */
export class BgUtilsPoTokenProvider implements PoTokenProvider {
  readonly name = 'bgutils';
  constructor(private opts: { requestKey?: string; fetchFn?: typeof fetch } = {}) {}
  async getToken(ctx: PoTokenContext): Promise<string | null> {
    try {
      if (!ctx.visitorData) return null;
      const { BG } = await import('bgutils-js');
      if (this.opts.requestKey) {
        try {
          const challenge = await BG.Challenge.create({
            fetch: this.opts.fetchFn ?? resolveExtractionFetch(),
            globalObj: globalThis as Record<string, unknown>,
            identifier: ctx.visitorData,
            requestKey: this.opts.requestKey,
          });
          if (challenge) {
            const script = challenge.interpreterJavascript
              .privateDoNotAccessOrElseSafeScriptWrappedValue;
            if (script) new Function(script)();
            const client = await BG.BotGuardClient.create({
              program: challenge.program, globalName: challenge.globalName,
              globalObj: globalThis as Record<string, unknown>,
            });
            const signal: unknown[] = [];
            const snapshot = await client.snapshot({
              contentBinding: ctx.videoId ? { encryptedVideoId: ctx.videoId } : {},
              webPoSignalOutput: signal as never,
            });
            void snapshot;
            // Full minting needs the integrity-token exchange wired to the
            // snapshot result; where that is unavailable we deliberately
            // degrade to the cold-start token below rather than fake one.
          }
        } catch { /* fall through to cold-start */ }
      }
      return BG.PoToken.generateColdStartToken(ctx.visitorData) || null;
    } catch { return null; }
  }
}

export class NullPoTokenProvider implements PoTokenProvider {
  readonly name = 'null';
  async getToken(): Promise<string | null> { return null; }
}

/** First non-null token wins. */
export class ChainPoTokenProvider implements PoTokenProvider {
  readonly name = 'chain';
  constructor(private providers: PoTokenProvider[]) {}
  async getToken(ctx: PoTokenContext): Promise<string | null> {
    for (const p of this.providers) {
      try { const t = await p.getToken(ctx); if (t) return t; } catch { /* next */ }
    }
    return null;
  }
  invalidate(): void { for (const p of this.providers) p.invalidate?.(); }
}
export function defaultPoTokenProvider(fetchFn?: typeof fetch): PoTokenProvider {
  return new ChainPoTokenProvider([
    new ElectronPoTokenProvider(),
    new BgUtilsPoTokenProvider({ fetchFn }),
    new NullPoTokenProvider(),
  ]);
}

/* ------------------------------------------- Invidious / Piped pure parsers */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>;
const rec = (v: unknown): AnyRec => (v && typeof v === 'object' ? (v as AnyRec) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined =>
  (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
function absUrl(url: string, base?: string): string {
  if (!url) return '';
  if (/^https?:\/\//.test(url) || !base) return url;
  return `${base.replace(/\/$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
}
function invThumb(v: AnyRec, base?: string): string {
  const thumbs = Array.isArray(v.videoThumbnails) ? v.videoThumbnails : [];
  // hq ('high', 480px) over maxres (1280px, ~10x bytes) for cards;
  // cardThumbnailUrl also rewrites a maxres/sd URL on any host.
  const best = thumbs.find((t: AnyRec) => t.quality === 'high')
    ?? thumbs.find((t: AnyRec) => t.quality === 'medium')
    ?? thumbs.find((t: AnyRec) => t.quality !== 'maxresdefault')
    ?? thumbs[0];
  return cardThumbnailUrl(absUrl(str(best?.url), base))
    || (v.videoId ? `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg` : '');
}
export function parseInvidiousSummary(raw: unknown, base?: string): VideoSummary | null {
  const v = rec(raw);
  const id = str(v.videoId);
  if (!id) return null;
  return {
    id, title: str(v.title) || 'Untitled', channelId: str(v.authorId),
    channelName: str(v.author), thumbnail: invThumb(v, base),
    durationSec: num(v.lengthSeconds), viewCount: num(v.viewCount),
    publishedText: str(v.publishedText) || undefined, isLive: Boolean(v.liveNow),
  };
}
/**
 * Invidious frequently returns `description: ""` with the real text only in
 * `descriptionHtml` (verified live 2026-12-11 on yt.chocolatemoo53.com:
 * description length 0, descriptionHtml length 3045 for a video with a full
 * description). Piped descriptions can also carry markup. Strip tags to
 * plain text, preserving line breaks and link targets.
 */
export function stripHtmlDescription(html: string): string {
  if (!html) return '';
  if (!/<[a-z][^>]*>/i.test(html)) return html.trim();
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi,
      (_m, href: string, label: string) =>
        label.replace(/<[^>]+>/g, '').trim() === href ? href : `${label.replace(/<[^>]+>/g, '')} (${href})`)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Merge two routes' views of the same video, keeping the best of each:
 * longest description, union of formats/captions (by URL/language), longest
 * related list, manifests and scalar metadata filled from whichever route
 * has them. This is what lets playback try a Piped proxied muxed stream,
 * an iOS-client HLS manifest and Invidious adaptive formats for one video
 * instead of betting everything on whichever route answered first.
 */
export function mergeVideoDetails(base: VideoDetails, extra: VideoDetails): VideoDetails {
  // Dedupe by itag+source (same itag from a different route is a
  // different, diversifying URL and must survive; the same itag from
  // the same route is a duplicate). Untagged/no-itag formats dedupe
  // by URL. This stops a pile of WEB duplicates crowding out the
  // iOS/Invidious routes playback actually needs to fall through to.
  const formats: StreamFormat[] = [];
  const seenFormats = new Map<string, number>();
  for (const f of [...base.formats, ...extra.formats]) {
    if (!f.url) continue;
    const key = f.itag !== undefined
      ? `itag:${f.source ?? 'unknown'}:${f.itag}:${f.hasAudio ? 'a' : ''}${f.hasVideo ? 'v' : ''}`
      : `url:${f.url}`;
    const existingIdx = seenFormats.get(key) ?? seenFormats.get(`url:${f.url}`);
    if (existingIdx !== undefined) {
      // Same itag+route, but the later copy is pot-bearing and the kept
      // one is not: swap it in — pot provenance decides playability.
      const kept = formats[existingIdx];
      const keptPot = kept.hasPotToken ?? urlHasPotToken(kept.url);
      const newPot = f.hasPotToken ?? urlHasPotToken(f.url);
      if (newPot && !keptPot) formats[existingIdx] = f;
      else if (!kept.indexRange && f.indexRange) {
        // Same stream, but the later copy knows its segment ranges —
        // without them a generated DASH manifest is Shaka-unparseable.
        formats[existingIdx] = {
          ...kept,
          initRange: kept.initRange ?? f.initRange,
          indexRange: f.indexRange,
          contentLength: kept.contentLength ?? f.contentLength,
        };
      }
      continue;
    }
    seenFormats.set(key, formats.length);
    seenFormats.set(`url:${f.url}`, formats.length);
    formats.push(f);
  }
  const captions = [...base.captions];
  const seenLangs = new Set(captions.map((c) => c.languageCode));
  for (const c of extra.captions) {
    if (!seenLangs.has(c.languageCode)) { seenLangs.add(c.languageCode); captions.push(c); }
  }
  // Manifests: union by URL, route tags preserved. Legacy fields point
  // at the most trustworthy route: pot-bearing HLS first (pot-less iOS
  // HLS segments 403 on large ranges), then iOS, Invidious, Piped.
  const manifests: StreamManifest[] = [];
  const seenManifests = new Map<string, number>();
  const addManifest = (m: StreamManifest) => {
    if (!m.url) return;
    const existingIdx = seenManifests.get(m.url);
    if (existingIdx !== undefined) {
      // Same manifest seen again with pot provenance: keep the flag.
      if (m.hasPotToken && !manifests[existingIdx].hasPotToken) {
        manifests[existingIdx] = { ...manifests[existingIdx], hasPotToken: true };
      }
      return;
    }
    seenManifests.set(m.url, manifests.length);
    manifests.push(m);
  };
  for (const d of [base, extra]) {
    for (const m of d.manifests ?? []) addManifest(m);
    if (d.hlsManifestUrl) addManifest({ url: d.hlsManifestUrl, kind: 'hls' });
    if (d.dashManifestUrl) addManifest({ url: d.dashManifestUrl, kind: 'dash' });
  }
  const manifestPot = (m: StreamManifest) =>
    (m.hasPotToken ?? urlHasPotToken(m.url)) ? 0 : 1;
  const hlsRank = (m: StreamManifest) => manifestPot(m) * 10
    + (m.source === 'invidious' && manifestPot(m) === 0 ? 0
      : m.source === 'ios' ? 1
        : m.source === 'invidious' ? 2 : m.source === 'piped' ? 3 : 4);
  const bestHls = manifests.filter((m) => m.kind === 'hls')
    .sort((a, b) => hlsRank(a) - hlsRank(b))[0];
  const firstDash = manifests.find((m) => m.kind === 'dash');
  const description = (extra.description?.trim().length ?? 0)
    > (base.description?.trim().length ?? 0) ? extra.description : base.description;
  return {
    ...base,
    title: base.title && base.title !== 'Untitled' ? base.title : extra.title,
    channelId: base.channelId || extra.channelId,
    channelName: base.channelName || extra.channelName,
    thumbnail: base.thumbnail || extra.thumbnail,
    durationSec: base.durationSec ?? extra.durationSec,
    viewCount: base.viewCount ?? extra.viewCount,
    publishedText: base.publishedText ?? extra.publishedText,
    isLive: base.isLive ?? extra.isLive,
    description: description ?? '',
    likeCount: base.likeCount ?? extra.likeCount,
    formats,
    dashManifestUrl: firstDash?.url,
    hlsManifestUrl: bestHls?.url,
    manifests,
    captions,
    related: extra.related.length > base.related.length ? extra.related : base.related,
  };
}

/** True when a format URL is served by a proxy/instance, not googlevideo. */
export function isProxiedStreamUrl(url: string): boolean {
  try {
    const host = new URL(url).host.toLowerCase();
    return !host.endsWith('googlevideo.com') && !host.endsWith('youtube.com')
      && !host.endsWith('odycdn.com');
  } catch { return false; }
}

export function parseInvidiousVideo(raw: unknown, base?: string): VideoDetails {
  const v = rec(raw);
  const summary = parseInvidiousSummary(v, base) ?? {
    id: str(v.videoId), title: str(v.title), channelId: '', channelName: '', thumbnail: '',
  };
  const formats: StreamFormat[] = [];
  for (const f of Array.isArray(v.formatStreams) ? v.formatStreams : []) {
    if (!f?.url) continue;
    const url = absUrl(str(f.url), base);
    formats.push({
      url, mimeType: str(f.type),
      qualityLabel: str(f.qualityLabel) || undefined,
      bitrate: num(Number(f.bitrate)) || undefined, hasAudio: true, hasVideo: true,
      source: 'invidious', itag: itagOf(f.itag, url), ...potTag(url),
      ...rangeFields(f),
    });
  }
  for (const f of Array.isArray(v.adaptiveFormats) ? v.adaptiveFormats : []) {
    if (!f?.url) continue;
    const mime = str(f.type);
    const url = absUrl(str(f.url), base);
    const size = str(f.size).match(/(\d+)x(\d+)/);
    formats.push({
      url, mimeType: mime,
      qualityLabel: str(f.qualityLabel) || undefined,
      bitrate: num(Number(f.bitrate)) || undefined,
      hasAudio: mime.startsWith('audio'), hasVideo: mime.startsWith('video'),
      audioOnly: mime.startsWith('audio'),
      source: 'invidious', itag: itagOf(f.itag, url), ...potTag(url),
      width: num(Number(f.width)) || (size ? Number(size[1]) : undefined),
      height: num(Number(f.height)) || (size ? Number(size[2]) : undefined),
      ...rangeFields(f),
    });
  }
  const captions: CaptionTrack[] = (Array.isArray(v.captions) ? v.captions : [])
    .filter((c: AnyRec) => c?.url)
    .map((c: AnyRec) => ({
      languageCode: str(c.language_code) || str(c.languageCode),
      name: str(c.label) || str(c.language_code),
      baseUrl: absUrl(str(c.url), base),
    }));
  return {
    ...summary,
    // description is often "" while descriptionHtml carries the real text.
    description: str(v.description).trim()
      || stripHtmlDescription(str(v.descriptionHtml)),
    likeCount: num(v.likeCount),
    formats,
    dashManifestUrl: str(v.dashUrl) ? absUrl(str(v.dashUrl), base) : undefined,
    hlsManifestUrl: str(v.hlsUrl) ? absUrl(str(v.hlsUrl), base) : undefined,
    // Invidious HLS (instance /api/manifest/hls_variant/...) is a
    // genuinely different route from iOS HLS and is tagged as such;
    // its DASH (companion) route is kept but ordered after HLS.
    // Invidious (VISIONOS) formats are pot-bearing; its HLS/DASH
    // segments inherit that even though the manifest URL itself is not.
    manifests: manifestList([
      { url: str(v.hlsUrl) ? absUrl(str(v.hlsUrl), base) : undefined, kind: 'hls', source: 'invidious', hasPotToken: formats.some((f) => f.hasPotToken) },
      { url: str(v.dashUrl) ? absUrl(str(v.dashUrl), base) : undefined, kind: 'dash', source: 'invidious', hasPotToken: formats.some((f) => f.hasPotToken) },
    ]),
    captions,
    related: (Array.isArray(v.recommendedVideos) ? v.recommendedVideos : [])
      .map((r: unknown) => parseInvidiousSummary(r, base))
      .filter((r): r is VideoSummary => r !== null),
  };
}
function pipedIdFromUrl(url: string): string {
  const m = url.match(/[?&]v=([\w-]+)/) ?? url.match(/\/(?:watch|channel)\/([\w-]+)/);
  return m ? m[1] : '';
}
export function parsePipedSummary(raw: unknown): VideoSummary | null {
  const v = rec(raw);
  const id = str(v.id) || pipedIdFromUrl(str(v.url));
  if (!id || (v.type && v.type !== 'stream')) return null;
  return {
    id, title: str(v.title) || 'Untitled',
    channelId: pipedIdFromUrl(str(v.uploaderUrl)),
    channelName: str(v.uploaderName) || str(v.uploader),
    thumbnail: cardThumbnailUrl(str(v.thumbnail)),
    durationSec: num(v.duration) !== undefined && (v.duration as number) >= 0
      ? num(v.duration) : undefined,
    viewCount: num(v.views),
    publishedText: str(v.uploadedDate) || undefined,
    isLive: v.isShort ? false : undefined,
    isShort: v.isShort ? true : undefined,
  };
}
export function parsePipedVideo(raw: unknown, videoId = ''): VideoDetails {
  const v = rec(raw);
  const formats: StreamFormat[] = [];
  for (const f of Array.isArray(v.videoStreams) ? v.videoStreams : []) {
    if (!f?.url) continue;
    const videoOnly = Boolean(f.videoOnly);
    formats.push({
      url: str(f.url), mimeType: str(f.mimeType) || str(f.format),
      qualityLabel: str(f.quality) || undefined, bitrate: num(f.bitrate),
      hasVideo: true, hasAudio: !videoOnly,
      source: 'piped', itag: itagOf(f.itag, str(f.url)), ...potTag(str(f.url)),
      width: num(f.width), height: num(f.height), ...rangeFields(f),
    });
  }
  for (const f of Array.isArray(v.audioStreams) ? v.audioStreams : []) {
    if (!f?.url) continue;
    formats.push({
      url: str(f.url), mimeType: str(f.mimeType) || str(f.format),
      qualityLabel: str(f.quality) || undefined, bitrate: num(f.bitrate),
      hasVideo: false, hasAudio: true, audioOnly: true,
      source: 'piped', itag: itagOf(f.itag, str(f.url)), ...potTag(str(f.url)),
      ...rangeFields(f),
    });
  }
  return {
    id: videoId, title: str(v.title) || 'Untitled',
    channelId: pipedIdFromUrl(str(v.uploaderUrl)),
    channelName: str(v.uploader),
    thumbnail: cardThumbnailUrl(str(v.thumbnailUrl))
      || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
    durationSec: num(v.duration), viewCount: num(v.views),
    publishedText: str(v.uploadDate) || undefined,
    description: stripHtmlDescription(str(v.description)), likeCount: num(v.likes),
    formats,
    dashManifestUrl: str(v.dash) || undefined,
    hlsManifestUrl: str(v.hls) || undefined,
    manifests: manifestList([
      { url: str(v.hls) || undefined, kind: 'hls', source: 'piped', hasPotToken: formats.some((f) => f.hasPotToken) },
      { url: str(v.dash) || undefined, kind: 'dash', source: 'piped', hasPotToken: formats.some((f) => f.hasPotToken) },
    ]),
    captions: (Array.isArray(v.subtitles) ? v.subtitles : [])
      .filter((s: AnyRec) => s?.url)
      .map((s: AnyRec) => ({
        languageCode: str(s.code), name: str(s.name), baseUrl: str(s.url),
      })),
    related: (Array.isArray(v.relatedStreams) ? v.relatedStreams : [])
      .map((r: unknown) => parsePipedSummary(r))
      .filter((r): r is VideoSummary => r !== null),
  };
}


/* --------------------------------------------------------- comment parsers */

/**
 * Raw page straight off a route, before continuation tokens are wrapped
 * in the service's opaque cursor registry. `continuation` here is the
 * route's own token (Invidious/Piped) — never hand it to the UI.
 */
export interface RawCommentPage {
  comments: CommentItem[];
  continuation?: string;
  totalCount?: number;
  totalCountText?: string;
  disabled?: boolean;
}

function invidiousComment(raw: unknown, base?: string): CommentItem {
  const c = rec(raw);
  const thumbs = Array.isArray(c.authorThumbnails) ? c.authorThumbnails : [];
  const replies = rec(c.replies);
  const replyCount = num(replies.replyCount);
  return {
    id: str(c.commentId), author: str(c.author),
    avatar: absUrl(str(thumbs.at(-1)?.url) || str(c.authorThumbnail), base),
    // contentHtml fallback mirrors the description handling: some
    // instances leave `content` empty and only ship the HTML form.
    text: str(c.content) || stripHtmlDescription(str(c.contentHtml)),
    likeCount: num(c.likeCount),
    likeText: num(c.likeCount) !== undefined ? String(c.likeCount) : undefined,
    publishedText: str(c.publishedText) || undefined,
    replyCount,
    replyCountText: replyCount !== undefined ? String(replyCount) : undefined,
    // Raw route token; wrapped into an opaque cursor by the service.
    repliesContinuation: str(replies.continuation) || undefined,
    isPinned: c.isPinned === true || undefined,
    isHearted: Boolean(c.creatorHeart) || undefined,
    authorIsChannelOwner: c.authorIsChannelOwner === true || undefined,
  };
}

/** Invidious /api/v1/comments/:id (+ ?continuation= / ?sort_by=top|new). */
export function parseInvidiousComments(data: unknown, base?: string): RawCommentPage {
  const d = rec(data);
  const items = Array.isArray(d.comments) ? d.comments : [];
  return {
    comments: dedupeComments(items.map((i) => invidiousComment(i, base))),
    continuation: str(d.continuation) || undefined,
    totalCount: num(d.commentCount),
  };
}

function pipedComment(raw: unknown): CommentItem {
  const c = rec(raw);
  const replyCount = num(c.replyCount);
  return {
    id: str(c.commentId), author: str(c.author),
    avatar: str(c.thumbnail),
    // Piped commentText can carry markup; strip to plain text like
    // descriptions so the UI never renders raw tags.
    text: stripHtmlDescription(str(c.commentText)),
    likeCount: num(c.likeCount),
    likeText: num(c.likeCount) !== undefined ? String(c.likeCount) : undefined,
    publishedText: str(c.commentedTime) || undefined,
    replyCount,
    replyCountText: replyCount !== undefined ? String(replyCount) : undefined,
    // Raw route token (pass back as ?nextpage=); wrapped by the service.
    repliesContinuation: str(c.repliesPage) || undefined,
    isPinned: c.pinned === true || undefined,
    isHearted: c.hearted === true || undefined,
  };
}

/** Piped /comments/:id (+ ?nextpage=). No total count, no sort support. */
export function parsePipedComments(data: unknown): RawCommentPage {
  const d = rec(data);
  const items = Array.isArray(d.comments) ? d.comments : [];
  return {
    comments: dedupeComments(items.map(pipedComment)),
    continuation: str(d.nextpage) || undefined,
    disabled: d.disabled === true || undefined,
  };
}

/** One youtubei.js CommentView (top-level or reply) -> CommentItem. */
export function parseLocalComment(raw: unknown): CommentItem | null {
  const c = rec(raw);
  if (!Object.keys(c).length) return null;
  const author = rec(c.author);
  const replyCountText = str(c.reply_count) || undefined;
  return {
    id: str(c.comment_id),
    author: str(author.name),
    avatar: str(rec(author.best_thumbnail).url)
      || str((Array.isArray(author.thumbnails) ? author.thumbnails[0] : undefined)?.url),
    text: textOf(c.content),
    likeText: str(c.like_count) || undefined,
    // Only purely numeric text becomes a count; "8.4K" stays text so the
    // UI never invents exact-looking precision from a rounded source.
    likeCount: /^\d[\d,]*$/.test(str(c.like_count).trim())
      ? parseCountText(str(c.like_count)) : undefined,
    publishedText: str(c.published_time) || undefined,
    replyCount: replyCountText && /^\d[\d,]*$/.test(replyCountText.trim())
      ? parseCountText(replyCountText) : undefined,
    replyCountText,
    isPinned: c.is_pinned === true || undefined,
    isHearted: c.is_hearted === true || undefined,
    authorIsChannelOwner: c.author_is_channel_owner === true || undefined,
  };
}

/* ------------------------------------------------ SponsorBlock / DeArrow */

/** Hard caps so branding/segments can never stall watch/playback. */
export const DEARROW_TIMEOUT_MS = 800;
export const SPONSORBLOCK_TIMEOUT_MS = 1_500;

/** fetch with a hard deadline: aborts the request and also races it, so
 *  a fetch implementation that ignores signals still cannot hang us. */
async function fetchWithTimeout(
  fetchFn: typeof fetch, url: string, timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchFn(url, { signal: ctrl.signal }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(new Error(`timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function fetchSponsorSegments(
  videoId: string,
  opts: {
    fetchFn?: typeof fetch; categories?: readonly string[];
    baseUrl?: string; timeoutMs?: number;
  } = {},
): Promise<SponsorSegment[]> {
  try {
    const cats = opts.categories ?? SPONSOR_CATEGORIES;
    const url = `${opts.baseUrl ?? 'https://sponsor.ajay.app'}/api/skipSegments`
      + `?videoID=${encodeURIComponent(videoId)}`
      + `&categories=${encodeURIComponent(JSON.stringify(cats))}`;
    const res = await fetchWithTimeout(
      opts.fetchFn ?? resolveExtractionFetch(), url, opts.timeoutMs ?? SPONSORBLOCK_TIMEOUT_MS);
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) return [];
    return data.flatMap((s) => {
      const seg = rec(s);
      const range = Array.isArray(seg.segment) ? seg.segment : [];
      const startSec = num(range[0]); const endSec = num(range[1]);
      if (startSec === undefined || endSec === undefined || endSec <= startSec) return [];
      return [{
        category: str(seg.category), startSec, endSec,
        uuid: str(seg.UUID) || undefined, actionType: str(seg.actionType) || undefined,
      }];
    }).sort((a, b) => a.startSec - b.startSec);
  } catch { return []; }
}

export interface DeArrowBranding { title: string | null; thumbnailTime: number | null }
export async function fetchDeArrow(
  videoId: string,
  opts: { fetchFn?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {},
): Promise<DeArrowBranding> {
  try {
    const url = `${opts.baseUrl ?? 'https://sponsor.ajay.app'}/api/branding`
      + `?videoID=${encodeURIComponent(videoId)}`;
    const res = await fetchWithTimeout(
      opts.fetchFn ?? resolveExtractionFetch(), url, opts.timeoutMs ?? DEARROW_TIMEOUT_MS);
    if (!res.ok) return { title: null, thumbnailTime: null };
    const data = rec(await res.json());
    const titles = Array.isArray(data.titles) ? data.titles : [];
    const thumbs = Array.isArray(data.thumbnails) ? data.thumbnails : [];
    const title = titles.find((t: AnyRec) => t && !t.locked)?.title
      ?? titles[0]?.title;
    return {
      title: typeof title === 'string' && title ? title : null,
      thumbnailTime: num(thumbs[0]?.timestamp) ?? null,
    };
  } catch { return { title: null, thumbnailTime: null }; }
}

/* --------------------------------------------------------- local node maps */

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  const r = rec(v);
  if (typeof r.text === 'string') return r.text;
  if (typeof r.toString === 'function' && r.toString !== Object.prototype.toString) {
    const s = r.toString();
    if (s && s !== '[object Object]') return s;
  }
  return '';
}
function thumbOf(node: AnyRec, id: string): string {
  // VideoWithContext (MWEB search) carries `thumbnail`, not `thumbnails`.
  const raw = Array.isArray(node.thumbnails) ? node.thumbnails
    : Array.isArray(node.thumbnail) ? node.thumbnail : [];
  const thumbs = raw
    .filter((t: AnyRec) => str(t?.url));
  // Card-sized: smallest thumbnail at least ~480px wide (hq), not the
  // 1280px maxres the old largest-first pick returned (~10x bytes).
  const sorted = [...thumbs].sort((a, b) => (a?.width ?? 0) - (b?.width ?? 0));
  const best = sorted.find((t: AnyRec) => (t?.width ?? 0) >= 480)
    ?? sorted.at(-1);
  return cardThumbnailUrl(str(best?.url))
    || (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '');
}
function mapLocalSummary(raw: unknown): VideoSummary | null {
  const n = rec(raw);
  const id = str(n.video_id) || str(n.content_id) || (typeof n.id === 'string' ? n.id : '');
  if (!id || (n.content_type && n.content_type !== 'VIDEO' && n.content_type !== 'SHORT')) {
    return null;
  }
  const meta = rec(n.metadata);
  // VideoWithContext (MWEB search results) uses `headline`, and its
  // author may only exist as short_byline_text.
  const title = textOf(n.title) || textOf(n.headline) || textOf(meta.title);
  if (!title) return null;
  const author = rec(n.author);
  const durationText = textOf(n.length_text)
    || (typeof n.duration === 'object' ? textOf(rec(n.duration).text) : textOf(n.duration));
  return {
    id, title,
    channelId: str(author.id),
    channelName: str(author.name) || textOf(n.byline_text)
      || textOf(n.short_byline_text),
    thumbnail: thumbOf(n, id),
    durationSec: typeof n.duration?.seconds === 'number'
      ? n.duration.seconds : parseDurationText(durationText),
    viewCount: parseCountText(textOf(n.view_count) || textOf(n.short_view_count)
      || textOf(n.short_view_count_text)),
    publishedText: textOf(n.published) || textOf(n.published_time_text)
      || undefined,
    isLive: Boolean(n.is_live) || undefined,
    isShort: n.content_type === 'SHORT' ? true : undefined,
  };
}
function summariesFrom(nodes: unknown): VideoSummary[] {
  if (!nodes || typeof (nodes as Iterable<unknown>)[Symbol.iterator] !== 'function') return [];
  const out: VideoSummary[] = []; const seen = new Set<string>();
  for (const node of nodes as Iterable<unknown>) {
    const s = mapLocalSummary(node);
    if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
  }
  return out;
}

/* ------------------------------------------------------------- the service */

export interface ExtractionOptions {
  getSettings: () => AppSettings;
  /** Injected fetch (tests/Electron/web). Wins over the native adapter. */
  fetchFn?: typeof fetch;
  /** CapacitorHttp seam for tests; only used on native platforms. */
  nativeHttp?: NativeHttpClient;
  /** Native-platform detection seam for tests. */
  isNativePlatform?: () => boolean;
  /** Electron bridge seam for tests; null disables bridge detection. */
  electronBridge?: ElectronHttpBridge | null;
  /**
   * Append built-in known-good instances after the user's (default true).
   * Exists as a test seam; turning it off re-exposes dead-instance rot.
   */
  includeBuiltinInstances?: boolean;
  /**
   * Top up Invidious candidates from api.invidious.io after the configured
   * + built-in instances fail (default true, cached, fail-soft).
   */
  discoverInvidious?: boolean;
  poTokenProvider?: PoTokenProvider;
  timeoutMs?: number;
  /**
   * After the ladder returns video details, top them up from the other
   * instance routes (proxied muxed formats, description, related) in
   * parallel, fail-soft. Default true; test seam to disable.
   */
  enrichVideo?: boolean;
  /** In-memory getVideo cache TTL. Default 10 minutes. */
  videoCacheTtlMs?: number;
  /** Short TTL for cached details lacking a pot-bearing HLS route
   *  (re-enriched in the background on hit past this). Default 60s. */
  videoCacheShortTtlMs?: number;
  /** How long getVideo waits for background enrichment before returning
   *  ladder details. Default 250ms; enrichment itself runs to
   *  enrichDeadlineMs per attempt (with one Invidious retry). */
  enrichGraceMs?: number;
  enrichDeadlineMs?: number;
  /** Overall deadline for search/trending/list ops. Default 15s. */
  listDeadlineMs?: number;
  /** Local head start before the Invidious hedge starts. Default 400ms. */
  hedgeDelayMs?: number;
  /** Long cooldown for endpoint-disabled/403/521 instances. Default 6h. */
  longCooldownMs?: number;
  /** Route-health persistence seam (tests); null disables. Default
   *  localStorage when available. */
  routeHealthStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  } | null;
  /** Consecutive failures before a route's circuit opens. Default 3. */
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  /** Test seam: build a fake Innertube-like client. */
  createInnertube?: (client: ClientType, poToken: string | null,
    fetchFn: typeof fetch) => Promise<Innertube>;
  /** @deprecated Backoff sleeps were removed from the ladder (v0.2.0);
   *  accepted for call-site compatibility, ignored. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type InfoClient = 'WEB' | 'ANDROID' | 'IOS' | 'TV' | 'WEB_EMBEDDED' | 'MWEB';
const CLIENT_ROTATION: { session: ClientType; info: InfoClient }[] = [
  { session: ClientType.WEB, info: 'WEB' },
  { session: ClientType.ANDROID, info: 'ANDROID' },
  { session: ClientType.IOS, info: 'IOS' },
  { session: ClientType.TV, info: 'TV' },
  { session: ClientType.WEB_EMBEDDED, info: 'WEB_EMBEDDED' },
];
/**
 * List ops (search/trending/channel) must NOT follow the getVideo client
 * rotation. Verified live 2026-12-13 (Shorts search, Oliver's report):
 * WEB search works; MWEB search works (VideoWithContext nodes); ANDROID
 * and WEB_EMBEDDED search answer HTTP 400 for every query; iOS search
 * dies in the youtubei.js parser (SearchMobileHeader cast); TVHTML5
 * search returns zero results. Rotation starting at ANDROID (wherever
 * the last getVideo left clientIndex) burned both local attempts on
 * ANDROID 400 + TVHTML5 empty/timeout and never reached WEB — Shorts
 * failed on all routes while normal search from a fresh start worked.
 */
const LIST_CLIENTS: { session: ClientType; info: InfoClient }[] = [
  { session: ClientType.WEB, info: 'WEB' },
  { session: ClientType.MWEB, info: 'MWEB' },
];

interface RouteState extends RouteHealthStats { openUntil: number }

export const VIDEO_CACHE_TTL_MS = 10 * 60_000;
/** Cached details without pot+HLS re-enrich after this long. */
export const VIDEO_CACHE_SHORT_TTL_MS = 60_000;
/** Background enrichment: per-attempt deadline (Invidious job retries
 *  once, so worst case ~2x this, all off the watch/playback path).
 *  20s because the working instance has answered 500 after ~22s /
 *  succeeded past the old 12s deadline; non-blocking makes it cheap. */
export const ENRICHMENT_DEADLINE_MS = 20_000;
export const ENRICHMENT_GRACE_MS = 250;
/** 15s: a cold Innertube.create alone measured ~5-6s and Shorts fires
 *  several searches at once; the old 8s deadline expired inside session
 *  creation / the second local client, before the Invidious hedge or
 *  Piped ever got an attempt (Oliver's Shorts diagnostics). */
export const LIST_OP_DEADLINE_MS = 15_000;
export const LIST_HEDGE_HEAD_START_MS = 400;
export const SEARCH_CACHE_TTL_MS = 2 * 60_000;
export const ROUTE_LONG_COOLDOWN_MS = 6 * 60 * 60_000;
export const ROUTE_HEALTH_STORAGE_KEY = 'tubora.routeHealth.v1';

/** True when details carry a pot-bearing HLS route (the seek-safe one:
 *  pot-less iOS URLs 403 on far seeks / large ranges). */
export function hasPotHls(details: VideoDetails): boolean {
  const potSources = new Set(details.formats
    .filter((f) => f.hasPotToken ?? urlHasPotToken(f.url))
    .map((f) => f.source));
  const manifests = [...(details.manifests ?? []),
    ...(details.hlsManifestUrl
      ? [{ url: details.hlsManifestUrl, kind: 'hls' as const }] : [])];
  return manifests.some((m) => m.kind === 'hls'
    && (((m as StreamManifest).hasPotToken ?? urlHasPotToken(m.url))
      || ((m as StreamManifest).source !== undefined
        && potSources.has((m as StreamManifest).source))));
}

/** Internal state behind an opaque comment cursor (see getCommentsPage). */
interface CommentCursor {
  kind: 'comments' | 'replies';
  route: 'local' | 'invidious' | 'piped';
  videoId: string;
  sort: CommentSort;
  at: number;
  /** Instance base for invidious/piped cursors. */
  base?: string;
  /** The instance's own continuation/nextpage/replies token. */
  rawToken?: string;
  /** youtubei.js Comments object for local next-page cursors. */
  localPage?: unknown;
  /** youtubei.js CommentThread for local replies cursors. */
  localThread?: unknown;
  parentId?: string;
}
const COMMENT_CURSOR_TTL_MS = 30 * 60_000;
const COMMENT_CURSOR_MAX = 1000;
const VIDEO_CACHE_MAX = 50;

export type VideoEnrichedListener = (details: VideoDetails) => void;

export class ExtractionService {
  private sessions = new Map<ClientType, Promise<Innertube>>();
  private videoCache = new Map<string, { at: number; details: VideoDetails }>();
  private videoInflight = new Map<string, Promise<VideoDetails>>();
  /** Background enrichment jobs by video id (joinable, never blocking). */
  private enrichmentInflight = new Map<string, Promise<VideoDetails>>();
  private enrichedListeners = new Set<VideoEnrichedListener>();
  /** Route kind that won the most recent ladder run (enrichment skips it). */
  private lastLadderRoute: RouteKind | null = null;
  private clientIndex = 0;
  private health = new Map<string, RouteState>();
  private discoveredInvidious: { at: number; instances: string[] } | null = null;
  private discoveryPromise: Promise<string[]> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly poTokens: PoTokenProvider;
  private readonly timeoutMs: number;

  constructor(private opts: ExtractionOptions) {
    this.fetchFn = resolveExtractionFetch(opts);
    this.poTokens = opts.poTokenProvider ?? defaultPoTokenProvider(this.fetchFn);
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.loadRouteHealth();
  }

  private healthStorage(): ExtractionOptions['routeHealthStorage'] {
    if (this.opts.routeHealthStorage !== undefined) {
      return this.opts.routeHealthStorage;
    }
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch { return null; }
  }
  /** Restore persisted route health so a dead instance stays cooled
   *  down across app restarts instead of being retried every launch. */
  private loadRouteHealth(): void {
    try {
      const raw = this.healthStorage()?.getItem(ROUTE_HEALTH_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, Partial<RouteState>>;
      for (const [key, v] of Object.entries(parsed ?? {})) {
        if (!v || typeof v !== 'object') continue;
        this.health.set(key, {
          successes: num(v.successes) ?? 0,
          failures: num(v.failures) ?? 0,
          consecutiveFailures: num(v.consecutiveFailures) ?? 0,
          avgLatencyMs: num(v.avgLatencyMs),
          lastFailureAt: num(v.lastFailureAt),
          openUntil: num(v.openUntil) ?? 0,
        });
      }
    } catch { /* corrupt/blocked storage: start neutral */ }
  }
  private persistRouteHealth(): void {
    try {
      const storage = this.healthStorage();
      if (!storage) return;
      // Cap persisted entries (most recently failed first) so the blob
      // cannot grow without bound as instances come and go.
      const entries = [...this.health.entries()]
        .sort((a, b) => (b[1].lastFailureAt ?? 0) - (a[1].lastFailureAt ?? 0))
        .slice(0, 64);
      storage.setItem(
        ROUTE_HEALTH_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch { /* storage full/blocked: health stays in-memory */ }
  }

  private settings(): AppSettings { return this.opts.getSettings(); }
  private now(): number { return this.opts.now?.() ?? Date.now(); }
  /** Snapshot of route health, for a diagnostics UI. */
  routeHealth(): Record<string, RouteHealthStats & { score: number }> {
    const out: Record<string, RouteHealthStats & { score: number }> = {};
    for (const [key, s] of this.health) out[key] = { ...s, score: healthScore(s) };
    return out;
  }
  /** Drop cached sessions + tokens (e.g. after a proxy change). */
  resetSessions(): void {
    this.sessions.clear();
    this.videoCache.clear();
    this.commentCursors.clear();
    this.poTokens.invalidate?.();
  }
  /** Drop cached video details (stream URLs expire; force a re-resolve). */
  clearVideoCache(): void { this.videoCache.clear(); }

  /**
   * Warm the WEB InnerTube session in the background (cold
   * Innertube.create measured ~5.6s; paying it at app start / first
   * extraction-module load keeps it off the first search/watch).
   * Never rejects; resolves when the session is ready (or failed).
   */
  prewarmSession(): Promise<void> {
    return this.session(ClientType.WEB).then(
      () => undefined, () => undefined);
  }

  /**
   * Subscribe to background-enrichment merges: fired with the merged
   * details when a video's pot/HLS (or DeArrow title) lands after
   * getVideo already returned ladder details. Returns unsubscribe.
   */
  onVideoEnriched(listener: VideoEnrichedListener): () => void {
    this.enrichedListeners.add(listener);
    return () => { this.enrichedListeners.delete(listener); };
  }
  private notifyEnriched(details: VideoDetails): void {
    for (const listener of [...this.enrichedListeners]) {
      try { listener(details); } catch { /* listener bugs stay theirs */ }
    }
  }

  private stateFor(key: string): RouteState {
    let s = this.health.get(key);
    if (!s) {
      s = { successes: 0, failures: 0, consecutiveFailures: 0, openUntil: 0 };
      this.health.set(key, s);
    }
    return s;
  }
  private record(
    key: string, ok: boolean, latencyMs: number, err?: unknown,
  ): void {
    const s = this.stateFor(key);
    s.avgLatencyMs = s.avgLatencyMs === undefined
      ? latencyMs : s.avgLatencyMs * 0.7 + latencyMs * 0.3;
    if (ok) { s.successes += 1; s.consecutiveFailures = 0; s.openUntil = 0; }
    else {
      s.failures += 1; s.consecutiveFailures += 1; s.lastFailureAt = this.now();
      // Endpoint-disabled / 403 / 521 from an instance is a property of
      // the instance, not the video: long cooldown immediately (and
      // persisted), instead of three strikes + 20s, forever. Local
      // clients are exempt — a 403 there is a network/bot-check state
      // that rotation + a fresh session may clear.
      const instanceGone = this.isInstanceGone(key, err);
      if (instanceGone) {
        s.openUntil = this.now()
          + (this.opts.longCooldownMs ?? ROUTE_LONG_COOLDOWN_MS);
      } else if (s.consecutiveFailures >= (this.opts.circuitThreshold ?? 3)) {
        // Short cooldown: routes recover quickly, and the half-open rule in
        // ladder() means an open circuit can never lock the user out anyway.
        s.openUntil = this.now() + (this.opts.circuitCooldownMs ?? 20_000);
      }
    }
    this.persistRouteHealth();
  }

  /**
   * fetch with timeout + the per-route proxy setting applied. Accepts a
   * Request object too (youtubei.js passes those) and preserves its
   * method/headers/body instead of silently downgrading to a bare GET.
   */
  private async routeFetch(
    input: string | URL | Request, init: RequestInit = {},
    timeoutMs: number = this.timeoutMs,
  ): Promise<Response> {
    const request = asRequest(input);
    const url = typeof input === 'string' ? input
      : input instanceof URL ? input.href : input.url;
    const proxied = applyProxy(url, this.settings().proxyUrl);
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = {
      ...headersToRecord(request?.headers),
      ...headersToRecord(init.headers),
    };
    let body: BodyInit | null | undefined = init.body;
    if ((body === null || body === undefined) && request
      && method !== 'GET' && method !== 'HEAD') {
      body = await request.clone().text().catch(() => undefined);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeoutMs));
    const callerSignal = init.signal ?? request?.signal;
    const onCallerAbort = () => ctrl.abort();
    if (callerSignal?.aborted) ctrl.abort();
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
      return await this.fetchFn(proxied, {
        ...init, method, headers,
        // Never hand fetch a body on GET/HEAD: it throws outright.
        ...(body !== undefined && body !== null
          && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
  private async routeJson(
    url: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const res = await this.routeFetch(url, {
      headers: { accept: 'application/json' },
      ...(opts.signal ? { signal: opts.signal } : {}),
    }, opts.timeoutMs);
    const body = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${new URL(url).host}: ${body.slice(0, 160)}`);
      (err as { status?: number }).status = res.status;
      throw err;
    }
    try { return JSON.parse(body) as unknown; }
    catch { throw new Error(`Non-JSON response from ${new URL(url).host}`); }
  }

  private session(client: ClientType, videoId?: string): Promise<Innertube> {
    let pending = this.sessions.get(client);
    if (!pending) {
      pending = (async () => {
        const token = await this.poTokens.getToken({ videoId }).catch(() => null);
        const fetchFn: typeof fetch = (input, init) =>
          this.routeFetch(input as string | URL | Request, init);
        if (this.opts.createInnertube) {
          return this.opts.createInnertube(client, token, fetchFn);
        }
        return Innertube.create({
          client_type: client,
          po_token: token ?? undefined,
          fetch: fetchFn,
          // Verified live 2026-12-11: generate_session_locally:true makes
          // search fail with HTTP 400 (WEB and ANDROID); a real session
          // fetched from YouTube works. Do not re-enable.
          generate_session_locally: false,
        });
      })();
      pending.catch(() => this.sessions.delete(client));
      this.sessions.set(client, pending);
    }
    return pending;
  }

  /**
   * Best-effort Invidious discovery from api.invidious.io. Cached (30 min
   * on success, 5 min on failure), short timeout, and every failure mode
   * resolves to [] — discovery must never break or noticeably delay the
   * ladder, so it only runs after configured + built-in instances fail.
   */
  private discoverInvidiousInstances(): Promise<string[]> {
    if (this.opts.discoverInvidious === false) return Promise.resolve([]);
    const cached = this.discoveredInvidious;
    if (cached) {
      const ttl = cached.instances.length ? 30 * 60_000 : 5 * 60_000;
      if (this.now() - cached.at < ttl) return Promise.resolve(cached.instances);
    }
    this.discoveryPromise ??= (async () => {
      let instances: string[] = [];
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3_000);
        try {
          const res = await this.fetchFn(
            applyProxy(INVIDIOUS_DISCOVERY_URL, this.settings().proxyUrl),
            { headers: { accept: 'application/json' }, signal: ctrl.signal });
          if (res.ok) instances = parseInvidiousInstances(await res.json());
        } finally { clearTimeout(timer); }
      } catch { instances = []; }
      this.discoveredInvidious = { at: this.now(), instances };
      this.discoveryPromise = null;
      return instances;
    })();
    return this.discoveryPromise;
  }

  /**
   * Run `local` with client rotation + session/token regeneration on block,
   * then each instance route (user instances first, built-in defaults and
   * discovered instances appended; healthier routes first within that
   * order). Throws BlockedError when everything failed and at least one
   * failure looked like a block.
   *
   * Circuit breaker: cooling-down routes are skipped, unless *every*
   * candidate is cooling down — then circuits are ignored (half-open) and
   * the routes are attempted anyway, best-first, so the ladder can never
   * lock itself out with a bare "no routes".
   *
   * `isEmpty`: an empty result (e.g. a client returning 0 videos) counts
   * as a miss and falls through to the next route instead of being
   * accepted. If every route that answered was empty and none hard-failed,
   * the empty result is returned (a genuinely empty search/channel).
   *
   * Perf (v0.2.0): no backoff sleeps between routes; an overall
   * `deadlineMs` caps the whole op (instance fetches are aborted at the
   * deadline, a hanging local call is abandoned); `hedge` (search /
   * trending) starts the Invidious phase after a short local head start
   * (or immediately if local settles without a result) and the first
   * non-empty answer wins, aborting the instance loser.
   */
  private async ladder<T>(
    op: string,
    local: (yt: Innertube, infoClient: InfoClient) => Promise<T>,
    invidious: ((base: string, signal: AbortSignal) => Promise<T>) | null,
    piped: ((base: string, signal: AbortSignal) => Promise<T>) | null,
    opts: {
      isEmpty?: (value: T) => boolean;
      deadlineMs?: number;
      hedge?: boolean;
      /** Explicit local client order (list ops); default is the
       *  getVideo rotation starting at clientIndex. */
      localClients?: { session: ClientType; info: InfoClient }[];
    } = {},
  ): Promise<T> {
    const attempts: RouteAttempt[] = [];
    let sawBlock = false;
    const emptyHolder: { current: { value: T } | null } = { current: null };
    const deadlineAt = opts.deadlineMs !== undefined
      ? Date.now() + opts.deadlineMs : Number.POSITIVE_INFINITY;
    const remainingMs = () => deadlineAt - Date.now();

    interface Candidate {
      kind: RouteKind; target: string;
      fn: (signal: AbortSignal) => Promise<T>;
      localClient?: { session: ClientType; info: InfoClient };
      rotationIndex?: number;
    }
    type Outcome = { found: true; value: T } | { found: false };
    type RouteResult =
      | { status: 'ok'; value: T }
      | { status: 'empty' | 'failed' | 'skipped' | 'deadline' | 'aborted' };

    const settings = this.settings();
    const includeBuiltins = this.opts.includeBuiltinInstances !== false;
    // Stable health sort: equal health keeps user -> built-in order, while
    // a repeatedly failing instance sinks below working fallbacks.
    const byHealth = (kind: RouteKind, instances: string[]) => [...instances]
      .sort((a, b) => healthScore(this.stateFor(`${kind}:${b}`))
        - healthScore(this.stateFor(`${kind}:${a}`)));

    const localCandidates: Candidate[] = opts.localClients
      ? opts.localClients.map((client) => ({
        kind: 'local' as const, target: client.session,
        localClient: client,
        fn: async () => local(await this.session(client.session), client.info),
      }))
      : CLIENT_ROTATION.map((client, i) => {
        const rotationIndex = (this.clientIndex + i) % CLIENT_ROTATION.length;
        const rotated = CLIENT_ROTATION[rotationIndex];
        return {
          kind: 'local' as const, target: rotated.session,
          localClient: rotated, rotationIndex,
          fn: async () => local(await this.session(rotated.session), rotated.info),
        };
      });
    const invidiousInstances = invidious
      ? byHealth('invidious', mergeInstances(
        settings.invidiousInstances,
        includeBuiltins ? BUILTIN_INVIDIOUS_INSTANCES : []))
      : [];
    const pipedInstances = piped
      ? byHealth('piped', mergeInstances(
        settings.pipedInstances,
        includeBuiltins ? BUILTIN_PIPED_INSTANCES : []))
      : [];
    const invidiousCandidates: Candidate[] = invidious
      ? invidiousInstances.map((base) => ({
        kind: 'invidious' as const, target: base,
        fn: (signal) => invidious(base, signal),
      }))
      : [];
    const pipedCandidates: Candidate[] = piped
      ? pipedInstances.map((base) => ({
        kind: 'piped' as const, target: base,
        fn: (signal) => piped(base, signal),
      }))
      : [];

    const allCandidates = [
      ...localCandidates, ...invidiousCandidates, ...pipedCandidates,
    ];
    const ignoreCircuits = allCandidates.length > 0 && allCandidates.every(
      (c) => this.stateFor(`${c.kind}:${c.target}`).openUntil > this.now());

    const tryRoute = async (
      candidate: Candidate, hedgeSignal?: AbortSignal,
    ): Promise<RouteResult> => {
      const key = `${candidate.kind}:${candidate.target}`;
      const state = this.stateFor(key);
      if (!ignoreCircuits && state.openUntil > this.now()) {
        attempts.push({
          route: candidate.kind, target: candidate.target,
          ok: false, skipped: true, error: 'circuit open',
        });
        return { status: 'skipped' };
      }
      if (hedgeSignal?.aborted) return { status: 'aborted' };
      if (remainingMs() <= 0) {
        // Record it: routes that never got an attempt because the
        // deadline expired used to vanish from diagnostics entirely,
        // making "failed on all routes" list only the local clients.
        attempts.push({
          route: candidate.kind, target: candidate.target, ok: false,
          skipped: true,
          error: `${op} deadline exceeded (${opts.deadlineMs}ms) before this route ran`,
        });
        return { status: 'deadline' };
      }
      const started = this.now();
      const ctrl = new AbortController();
      const onHedgeAbort = () => ctrl.abort();
      hedgeSignal?.addEventListener('abort', onHedgeAbort, { once: true });
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const value = await Promise.race([
          candidate.fn(ctrl.signal),
          new Promise<never>((_resolve, reject) => {
            if (!Number.isFinite(deadlineAt)) return;
            deadlineTimer = setTimeout(() => {
              timedOut = true;
              ctrl.abort();
              reject(new Error(
                `${op} deadline exceeded (${opts.deadlineMs}ms)`));
            }, Math.max(1, remainingMs()));
            (deadlineTimer as { unref?: () => void }).unref?.();
          }),
        ]);
        const latencyMs = this.now() - started;
        if (opts.isEmpty?.(value)) {
          // Answered but empty: a miss, not a success — and not a health
          // failure either, since a search can legitimately have no hits.
          attempts.push({
            route: candidate.kind, target: candidate.target, ok: false,
            empty: true, latencyMs, error: 'returned no results',
          });
          emptyHolder.current = { value };
          return { status: 'empty' };
        }
        this.lastLadderRoute = candidate.kind;
        this.record(key, true, latencyMs);
        attempts.push({
          route: candidate.kind, target: candidate.target, ok: true, latencyMs,
        });
        if (candidate.rotationIndex !== undefined) {
          this.clientIndex = candidate.rotationIndex;
        }
        return { status: 'ok', value };
      } catch (err) {
        // Hedge loser aborted because the other route already won:
        // not a failure, do not poison its health or the attempt list.
        if (hedgeSignal?.aborted && !timedOut) return { status: 'aborted' };
        const latencyMs = this.now() - started;
        const blocked = isBlockError(err);
        sawBlock = sawBlock || blocked;
        this.record(key, false, latencyMs, err);
        attempts.push({
          route: candidate.kind, target: candidate.target, ok: false,
          blocked, latencyMs,
          error: err instanceof Error ? err.message : String(err),
        });
        return { status: timedOut ? 'deadline' : 'failed' };
      } finally {
        clearTimeout(deadlineTimer);
        hedgeSignal?.removeEventListener('abort', onHedgeAbort);
      }
    };

    const runCandidates = async (
      candidates: Candidate[], localRules = false,
      hedgeSignal?: AbortSignal,
    ): Promise<Outcome> => {
      let localAttempts = 0;
      for (const candidate of candidates) {
        const result = await tryRoute(candidate, hedgeSignal);
        if (result.status === 'ok') return { found: true, value: result.value };
        if (result.status === 'skipped') continue;
        if (result.status === 'deadline' || result.status === 'aborted') break;
        if (localRules && candidate.localClient) {
          localAttempts += 1;
          const last = attempts[attempts.length - 1];
          if (last?.blocked) {
            // Blocked: regenerate session + token with the next client.
            this.sessions.delete(candidate.localClient.session);
            this.poTokens.invalidate?.();
            continue;
          }
          // Non-block local failure/empty: keep the session (deleting it
          // re-pays the ~5.6s Innertube.create on the next op for what
          // is often a transient/video-specific error); one retry with
          // the next client, then fail over.
          if (localAttempts >= 2) break;
        }
      }
      return { found: false };
    };

    if (opts.hedge && invidiousCandidates.length) {
      const hedgeCtrl = new AbortController();
      const localPromise = runCandidates(localCandidates, true);
      const invidiousPromise = (async (): Promise<Outcome> => {
        const headStartMs = this.opts.hedgeDelayMs
          ?? LIST_HEDGE_HEAD_START_MS;
        const early = await Promise.race([
          localPromise,
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), headStartMs);
            (t as { unref?: () => void }).unref?.();
          }),
        ]);
        if (early?.found) return { found: false };
        return runCandidates(invidiousCandidates, false, hedgeCtrl.signal);
      })();
      const first = await Promise.race([
        localPromise.then((o) => ({ who: 'local' as const, o })),
        invidiousPromise.then((o) => ({ who: 'invidious' as const, o })),
      ]);
      if (first.o.found) {
        if (first.who === 'local') hedgeCtrl.abort();
        return first.o.value;
      }
      const second = await (first.who === 'local'
        ? invidiousPromise : localPromise);
      if (second.found) return second.value;
    } else {
      const localOutcome = await runCandidates(localCandidates, true);
      if (localOutcome.found) return localOutcome.value;
      const invOutcome = await runCandidates(invidiousCandidates);
      if (invOutcome.found) return invOutcome.value;
    }
    if (invidious && remainingMs() > 1_200) {
      const discovered = (await this.discoverInvidiousInstances())
        .filter((base) => !invidiousInstances.includes(base));
      if (discovered.length) {
        const outcome = await runCandidates(
          byHealth('invidious', discovered).map((base) => ({
            kind: 'invidious' as const, target: base,
            fn: (signal: AbortSignal) => invidious(base, signal),
          })));
        if (outcome.found) return outcome.value;
      }
    }
    const pipedOutcome = await runCandidates(pipedCandidates);
    if (pipedOutcome.found) return pipedOutcome.value;

    const hardFailures = attempts.filter((a) => !a.ok && !a.skipped && !a.empty);
    if (emptyHolder.current && hardFailures.length === 0) return emptyHolder.current.value;
    if (sawBlock) throw new BlockedError(attempts);
    throw new ExtractionError(
      `${op} failed on all routes — ${summariseRouteAttempts(attempts)}`, attempts);
  }

  /* -------------------------------------------------------------- public */

  /** Short-TTL search cache + in-flight dedupe: Shorts fires one search
   *  per interest in parallel and re-runs rounds on load-more/retry;
   *  identical queries must not each burn a ladder (and route-health
   *  failures) — that is how a transient failure cooled down every
   *  local client mid-round. Only non-empty results are cached. */
  private searchCache = new Map<string, { at: number; videos: VideoSummary[] }>();
  private searchInflight = new Map<string, Promise<VideoSummary[]>>();

  async search(query: string, filter: SearchFilter = {}): Promise<VideoSummary[]> {
    const key = JSON.stringify([query.trim().toLowerCase(), filter]);
    const cached = this.searchCache.get(key);
    if (cached && this.now() - cached.at < SEARCH_CACHE_TTL_MS) {
      return cached.videos;
    }
    const inflight = this.searchInflight.get(key);
    if (inflight) return inflight;
    const job = this.searchUncached(query, filter).then((videos) => {
      if (videos.length) {
        this.searchCache.set(key, { at: this.now(), videos });
        if (this.searchCache.size > 64) {
          const oldest = this.searchCache.keys().next().value;
          if (oldest !== undefined) this.searchCache.delete(oldest);
        }
      }
      return videos;
    }).finally(() => { this.searchInflight.delete(key); });
    this.searchInflight.set(key, job);
    return job;
  }

  private async searchUncached(
    query: string, filter: SearchFilter = {},
  ): Promise<VideoSummary[]> {
    const q = encodeURIComponent(query);
    return this.ladder('search',
      async (yt) => {
        const res = await yt.search(query, {
          type: filter.type ?? 'video',
          sort_by: filter.sortBy, upload_date: filter.uploadDate,
          duration: filter.duration,
        });
        const videos = summariesFrom(res.videos);
        return videos.length ? videos : summariesFrom(res.results);
      },
      async (base, signal) => {
        const data = await this.routeJson(
          `${base}/api/v1/search?q=${q}&type=${filter.type === 'channel' ? 'channel' : 'video'}`,
          { signal });
        const items = Array.isArray(data) ? data : [];
        return items.map((i) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base, signal) => {
        const data = rec(await this.routeJson(
          `${base}/search?q=${q}&filter=videos`, { signal }));
        const items = Array.isArray(data.items) ? data.items : [];
        return items.map((i) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      // 0 videos from one route (e.g. the TV client) is a miss, not an answer.
      {
        isEmpty: (videos) => videos.length === 0,
        deadlineMs: this.opts.listDeadlineMs ?? LIST_OP_DEADLINE_MS,
        localClients: LIST_CLIENTS,
        hedge: true,
      });
  }

  /**
   * Video details with resolved stream formats included.
   *
   * Why merging matters (verified live 2026-12-11): the local WEB client
   * returns a ciphered muxed 360p whose deciphered googlevideo URL answers
   * 403 without a PO token, and adaptive formats with neither URL nor
   * cipher; the iOS client returns direct-URL adaptive formats plus an HLS
   * manifest that serve 206; Invidious returns adaptive direct URLs but an
   * empty `description` (text is in descriptionHtml) and a DASH manifest
   * that 403s via its companion; Piped (when not bot-blocked) returns a
   * proxied muxed 360p with CORS + range support. No single route is
   * reliably playable on mobile, so details are merged across routes and
   * the player falls through candidates in playability order.
   *
   * Results are cached in memory (TTL, default 10 min; 60s when the
   * cached details lack a pot-bearing HLS route, then re-enriched in
   * the background on hit) so repeat opens / music-queue revisits
   * don't re-run the whole ladder; concurrent calls for the same id
   * share one in-flight request. Enrichment runs in the background
   * past a 250ms grace window and merges into the cache with an
   * onVideoEnriched notification; refreshCandidates() is the
   * candidate-exhaustion re-resolve path.
   */
  async getVideo(
    id: string,
    opts: { force?: boolean; onEnriched?: VideoEnrichedListener } = {},
  ): Promise<VideoDetails> {
    if (opts.onEnriched) {
      const listener = opts.onEnriched;
      const off = this.onVideoEnriched((details) => {
        if (details.id === id) { off(); listener(details); }
      });
    }
    const ttl = this.opts.videoCacheTtlMs ?? VIDEO_CACHE_TTL_MS;
    const shortTtl = this.opts.videoCacheShortTtlMs
      ?? VIDEO_CACHE_SHORT_TTL_MS;
    if (!opts.force) {
      const cached = this.videoCache.get(id);
      if (cached) {
        const age = this.now() - cached.at;
        const lackingPotHls = !hasPotHls(cached.details);
        if (age < (lackingPotHls ? Math.min(ttl, shortTtl) : ttl)) {
          return cached.details;
        }
        if (age < ttl && lackingPotHls) {
          // Short-TTL hit: serve the cached (still-valid) URLs now and
          // re-enrich in the background instead of caching a pot-less
          // miss for the full 10 minutes. Brief grace so a fast
          // instance still lands before playback candidate building.
          if (this.enrichmentInflight.has(id)) return cached.details;
          cached.at = this.now(); // throttle re-enrich attempts
          const job = this.startBackgroundEnrichment(
            id, cached.details, { force: true });
          if (job) await this.enrichmentGrace(job);
          return this.videoCache.get(id)?.details ?? cached.details;
        }
      }
      const inflight = this.videoInflight.get(id);
      if (inflight) return inflight;
    }
    const pending = (async (): Promise<VideoDetails> => {
      const details = await this.ladderVideo(id);
      this.cacheVideo(id, details);
      // Enrichment (pot/HLS top-up + DeArrow) continues in the
      // background past a short grace window: watch render and
      // playback start get ladder details fast, and the merge lands
      // in cache + onVideoEnriched listeners when it arrives.
      const job = this.startBackgroundEnrichment(id, details);
      if (job) await this.enrichmentGrace(job);
      return this.videoCache.get(id)?.details ?? details;
    })();
    this.videoInflight.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.videoInflight.get(id) === pending) this.videoInflight.delete(id);
    }
  }

  private cacheVideo(id: string, details: VideoDetails): void {
    this.videoCache.set(id, { at: this.now(), details });
    while (this.videoCache.size > VIDEO_CACHE_MAX) {
      const oldest = this.videoCache.keys().next().value;
      if (oldest === undefined) break;
      this.videoCache.delete(oldest);
    }
  }

  /** Wait for enrichment only up to the grace window (never rejects). */
  private async enrichmentGrace(job: Promise<VideoDetails>): Promise<void> {
    const graceMs = this.opts.enrichGraceMs ?? ENRICHMENT_GRACE_MS;
    if (graceMs <= 0) return;
    await Promise.race([
      job.catch(() => undefined),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, graceMs);
        (t as { unref?: () => void }).unref?.();
      }),
    ]);
  }

  /** True while a background enrichment job for `id` is running. */
  enrichmentPending(id: string): boolean {
    return this.enrichmentInflight.has(id);
  }

  /**
   * Force re-resolve for playback candidate exhaustion: join the
   * in-flight background enrichment if there is one (it may be about
   * to deliver the pot/HLS route playback has not tried yet), else
   * force one enrichment pass over the cached details; only when
   * neither produced a new candidate URL, re-run the whole ladder
   * (force) and await its enrichment. Returns merged details.
   */
  async refreshCandidates(id: string): Promise<VideoDetails> {
    // Ranged-ness is part of the signature: the same URL gaining an
    // indexRange makes a generated DASH candidate newly playable.
    const urlSet = (d: VideoDetails | undefined) => new Set([
      ...(d?.formats ?? []).map((f) => f.url + (f.indexRange ? '#ranged' : '')),
      ...(d?.manifests ?? []).map((m) => m.url),
      ...(d?.hlsManifestUrl ? [d.hlsManifestUrl] : []),
      ...(d?.dashManifestUrl ? [d.dashManifestUrl] : []),
    ]);
    const before = urlSet(this.videoCache.get(id)?.details);
    const hasNew = (d: VideoDetails) =>
      [...urlSet(d)].some((url) => !before.has(url));
    const inflight = this.enrichmentInflight.get(id);
    if (inflight) {
      const joined = await inflight;
      if (hasNew(joined)) return joined;
    } else {
      const cached = this.videoCache.get(id);
      if (cached) {
        const job = this.startBackgroundEnrichment(
          id, cached.details, { force: true });
        if (job) {
          const enriched = await job;
          if (hasNew(enriched)) return enriched;
        }
      }
    }
    const fresh = await this.getVideo(id, { force: true });
    const job = this.enrichmentInflight.get(id);
    return job ? job : fresh;
  }

  /**
   * Start (or join) the background enrichment job for `id`: instance
   * top-up (Invidious job retries once) + DeArrow, merged into the
   * cache and broadcast to onVideoEnriched listeners on completion.
   * Returns null when nothing is missing and DeArrow is off.
   */
  private startBackgroundEnrichment(
    id: string, base: VideoDetails, opts: { force?: boolean } = {},
  ): Promise<VideoDetails> | null {
    const existing = this.enrichmentInflight.get(id);
    if (existing) return existing;
    const deArrow = this.settings().deArrow;
    const needs = this.opts.enrichVideo !== false
      && (opts.force === true || this.enrichmentNeeds(base));
    if (!needs && !deArrow) return null;
    const winner = this.lastLadderRoute;
    let job!: Promise<VideoDetails>;
    job = (async (): Promise<VideoDetails> => {
      try {
        const [enriched, branding] = await Promise.all([
          needs
            ? this.enrichVideo(id, base, winner, opts.force === true)
            : Promise.resolve(null),
          deArrow
            ? fetchDeArrow(id, { fetchFn: this.fetchFn })
            : Promise.resolve(null),
        ]);
        let merged = enriched;
        if (branding?.title && branding.title !== base.title) {
          merged = { ...(merged ?? base), title: branding.title };
        }
        if (!merged) return this.videoCache.get(id)?.details ?? base;
        return this.applyEnriched(id, base, merged);
      } catch {
        return this.videoCache.get(id)?.details ?? base;
      } finally {
        if (this.enrichmentInflight.get(id) === job) {
          this.enrichmentInflight.delete(id);
        }
      }
    })();
    this.enrichmentInflight.set(id, job);
    return job;
  }

  /** Merge an enrichment result into the cached details object (in
   *  place, so existing holders see it), refresh its TTL, notify. */
  private applyEnriched(
    id: string, base: VideoDetails, merged: VideoDetails,
  ): VideoDetails {
    const target = this.videoCache.get(id)?.details ?? base;
    const final = target === merged
      ? merged : mergeVideoDetails(target, merged);
    // DeArrow title rides on `merged`; mergeVideoDetails keeps the
    // target title, so re-apply an enrichment title change explicitly.
    if (merged.title && merged.title !== base.title) {
      final.title = merged.title;
    }
    Object.assign(target, final);
    if (base !== target) Object.assign(base, final);
    this.cacheVideo(id, target);
    this.notifyEnriched(target);
    return target;
  }

  private async ladderVideo(id: string): Promise<VideoDetails> {
    return this.ladder<VideoDetails>('getVideo',
      (yt, infoClient) => this.localVideo(yt, infoClient, id),
      async (base, signal) => {
        const parsed = parseInvidiousVideo(
          await this.routeJson(
            `${base}/api/v1/videos/${encodeURIComponent(id)}`, { signal }),
          base);
        if (!parsed.formats.length && !parsed.hlsManifestUrl) {
          throw new Error('Invidious returned no formats');
        }
        return parsed;
      },
      async (base, signal) => {
        const parsed = parsePipedVideo(
          await this.routeJson(
            `${base}/streams/${encodeURIComponent(id)}`, { signal }), id);
        if (!parsed.formats.length && !parsed.hlsManifestUrl) {
          throw new Error('Piped returned no formats');
        }
        return parsed;
      },
      { deadlineMs: 30_000 });
  }

  /**
   * Local route: WEB getInfo for metadata/related/description, topped up
   * with iOS-client getBasicInfo streams (direct URLs + HLS; WEB adaptive
   * formats currently carry no usable URL and its muxed URL 403s without a
   * PO token). If getInfo itself fails, iOS basic info alone still yields
   * a playable, described video.
   */
  private async localVideo(
    yt: Innertube,
    infoClient: InfoClient,
    id: string,
  ): Promise<VideoDetails> {
    const token = await this.poTokens.getToken({ videoId: id }).catch(() => null);
    // WEB metadata and iOS streams in parallel: sequential would add a
    // full round-trip to every watch-page open.
    const [infoResult, ios] = await Promise.all([
      yt.getInfo(id, { client: infoClient, po_token: token ?? undefined })
        .then((info) => ({ info: info as unknown, error: null as unknown }))
        .catch((error: unknown) => ({ info: null as unknown, error })),
      infoClient === 'IOS' ? Promise.resolve(null) : this.iosBasicInfo(yt, id),
    ]);
    const info = infoResult.info;
    const infoError = infoResult.error;
    if (!info && !ios) throw infoError ?? new Error('Local route returned no info');
    // Tag every format/manifest with the client that minted it: WEB
    // deciphered URLs and iOS direct URLs fail independently, and the
    // player interleaves routes only if it can tell them apart.
    const primarySource: StreamSource = infoClient === 'IOS' ? 'ios'
      : infoClient === 'WEB' ? 'web'
        : infoClient === 'ANDROID' ? 'android'
          : infoClient === 'TV' ? 'tv' : 'web-embedded';
    const primary = info
      ? this.detailsFromLocalInfo(info, yt, id, primarySource)
      : this.detailsFromLocalInfo(ios, yt, id, 'ios');
    let merged = info && ios
      ? mergeVideoDetails(primary, this.detailsFromLocalInfo(ios, yt, id, 'ios'))
      : primary;
    // Live streams (and adaptive-only VOD): WEB/iOS return NO HLS/DASH
    // manifest and no muxed format, and live adaptive formats carry no
    // init/index ranges — so the generated DASH manifest was the only
    // desktop candidate and Shaka rejected it (4002
    // DASH_NO_SEGMENT_INFO, Oliver's DxgDeW-gIcU report). The mobile-web
    // client DOES return a live HLS manifest; fetch it whenever we have
    // no HLS route and (live or nothing muxed to fall back on).
    const hasHls = (merged.manifests ?? []).some((m) => m.kind === 'hls')
      || Boolean(merged.hlsManifestUrl);
    const hasMuxedEarly = merged.formats.some((f) => f.hasAudio && f.hasVideo);
    if (!hasHls && (merged.isLive || !hasMuxedEarly)) {
      const mweb = await this.basicInfo(yt, id, 'MWEB');
      if (mweb) {
        merged = mergeVideoDetails(
          merged, this.detailsFromLocalInfo(mweb, yt, id, 'mweb'));
      }
    }
    if (!merged.formats.length && !merged.hlsManifestUrl && !merged.dashManifestUrl) {
      throw new Error('No playable formats returned (possible bot check)');
    }
    // Adaptive-only with both audio+video: a generated DASH manifest lets
    // Shaka/ExoPlayer pair them. Try the iOS info FIRST: WEB adaptive
    // formats often lack URLs, so WEB toDash throws, while the iOS info
    // carries direct-URL adaptive formats (the v0.1.6 hatch called
    // toDash on the WEB info and silently never produced a manifest).
    // (toDash throws when any format lacks a URL, hence the audio+video
    // URL check first. The native builder also generates its own DASH
    // candidate from the formats, so adaptive-only still yields one
    // even if both toDash calls fail.)
    const hasMuxed = merged.formats.some((f) => f.hasAudio && f.hasVideo);
    const hasAudio = merged.formats.some((f) => f.hasAudio && !f.hasVideo);
    const hasVideoOnly = merged.formats.some((f) => f.hasVideo && !f.hasAudio);
    if (!merged.dashManifestUrl && !merged.hlsManifestUrl && !hasMuxed
      && hasAudio && hasVideoOnly) {
      const dashSources: { info: unknown; source: StreamSource }[] = [];
      if (ios) dashSources.push({ info: ios, source: 'ios' });
      if (info && info !== ios) {
        dashSources.push({ info, source: primarySource });
      }
      for (const { info: dashInfo, source: dashSource } of dashSources) {
        if (typeof rec(dashInfo).toDash !== 'function') continue;
        try {
          const manifest = await (rec(dashInfo).toDash as () => Promise<string>)();
          if (!manifest) continue;
          merged.dashManifestUrl = dashManifestDataUrl(manifest);
          merged.manifests = [...(merged.manifests ?? []), {
            url: merged.dashManifestUrl, kind: 'dash' as const,
            source: dashSource,
            ...(headersForSource(dashSource)
              ? { headers: headersForSource(dashSource) } : {}),
            ...(/pot=/.test(manifest) ? { hasPotToken: true as const } : {}),
          }];
          break;
        } catch { /* try the next info; player has its own DASH hatch */ }
      }
    }
    return merged;
  }

  private async iosBasicInfo(yt: Innertube, id: string): Promise<unknown | null> {
    return this.basicInfo(yt, id, 'IOS');
  }

  private async basicInfo(
    yt: Innertube, id: string, client: string,
  ): Promise<unknown | null> {
    const getBasicInfo = rec(yt).getBasicInfo;
    if (typeof getBasicInfo !== 'function') return null;
    try {
      const info = await (getBasicInfo as (v: string, o: object) => Promise<unknown>)
        .call(yt, id, { client });
      const status = rec(rec(info).playability_status);
      if (status.status && status.status !== 'OK') return null;
      return info;
    } catch { return null; }
  }

  private detailsFromLocalInfo(
    info: unknown, yt: Innertube, id: string, source: StreamSource = 'web',
  ): VideoDetails {
    const root = rec(info);
    const status = rec(root.playability_status);
    if (status.status && status.status !== 'OK') {
      throw new Error(`Playability ${str(status.status)}: ${textOf(status.reason)}`);
    }
    const basic = rec(root.basic_info);
    const streaming = rec(root.streaming_data);
    const player = rec(yt.session).player;
    const rawFormats = [
      ...(Array.isArray(streaming.formats) ? streaming.formats : []),
      ...(Array.isArray(streaming.adaptive_formats) ? streaming.adaptive_formats : []),
    ];
    const formats: StreamFormat[] = [];
    for (const f of rawFormats) {
      const fmt = rec(f);
      let url = str(fmt.url);
      if (!url && typeof fmt.decipher === 'function') {
        try { url = str((fmt.decipher as (p: unknown) => unknown)(player)); }
        catch { url = ''; }
      }
      if (!url) continue;
      const headers = headersForSource(source);
      formats.push({
        url, mimeType: str(fmt.mime_type),
        qualityLabel: str(fmt.quality_label) || undefined,
        bitrate: num(fmt.bitrate),
        hasAudio: Boolean(fmt.has_audio), hasVideo: Boolean(fmt.has_video),
        audioOnly: Boolean(fmt.has_audio) && !fmt.has_video,
        source, itag: itagOf(fmt.itag, url), ...potTag(url),
        width: num(fmt.width), height: num(fmt.height),
        ...rangeFields(fmt),
        ...(headers ? { headers } : {}),
      });
    }
    const channel = rec(basic.channel);
    const captions: CaptionTrack[] = (Array.isArray(rec(root.captions).caption_tracks)
      ? rec(root.captions).caption_tracks as AnyRec[] : [])
      .map((c) => ({
        languageCode: str(c.language_code), name: textOf(c.name),
        baseUrl: str(c.base_url),
      }))
      .filter((c) => c.baseUrl);
    // Full description lives in secondary_info on WEB; short_description
    // can be truncated or empty depending on client.
    const secondaryDesc = textOf(rec(root.secondary_info).description);
    const shortDesc = str(basic.short_description);
    return {
      id: str(basic.id) || id,
      title: str(basic.title) || 'Untitled',
      channelId: str(basic.channel_id) || str(channel.id),
      channelName: str(basic.author) || str(channel.name),
      thumbnail: thumbOf({ thumbnails: basic.thumbnail }, id),
      durationSec: num(basic.duration), viewCount: num(basic.view_count),
      isLive: Boolean(basic.is_live) || undefined,
      description: secondaryDesc.length > shortDesc.length ? secondaryDesc : shortDesc,
      likeCount: num(basic.like_count),
      formats,
      dashManifestUrl: str(streaming.dash_manifest_url) || undefined,
      hlsManifestUrl: str(streaming.hls_manifest_url) || undefined,
      manifests: manifestList([
        { url: str(streaming.hls_manifest_url) || undefined, kind: 'hls', source, hasPotToken: formats.some((f) => f.hasPotToken) },
        { url: str(streaming.dash_manifest_url) || undefined, kind: 'dash', source, hasPotToken: formats.some((f) => f.hasPotToken) },
      ]),
      captions,
      related: summariesFrom(root.watch_next_feed ?? []),
    };
  }

  /**
   * Whether ladder details still need a background top-up: no
   * pot-bearing HLS route (pot-less iOS URLs 403 on far seeks), or a
   * descriptive/playable gap (empty description, no proxied muxed, no
   * audio, no related). Enriching for diversity even when everything
   * else looks complete is the v0.1.5 music-trap lesson: AAC present,
   * enrichment skipped, every candidate the same 403ing route.
   */
  private enrichmentNeeds(details: VideoDetails): boolean {
    const hasProxiedMuxed = details.formats.some(
      (f) => f.hasAudio && f.hasVideo && isProxiedStreamUrl(f.url));
    const hasAudio = details.formats.some((f) => f.hasAudio);
    const otherNeeds = !details.description.trim() || !hasProxiedMuxed
      || !hasAudio || !details.related.length;
    return otherNeeds || !hasPotHls(details);
  }

  /**
   * Top up ladder results from the instance routes that didn't win, in
   * parallel and fail-soft. Runs in the background (see getVideo):
   * per-attempt deadline ~20s and the Invidious job retries once,
   * because the working instance is flaky-slow (500 after ~22s, and
   * successes past the old 12s deadline were discarded, leaving a
   * single pot-less candidate). Returns merged details, or null when
   * no instance produced anything usable.
   */
  private async enrichVideo(
    id: string, details: VideoDetails,
    winner: RouteKind | null, force: boolean,
  ): Promise<VideoDetails | null> {
    const hasProxiedMuxed = details.formats.some(
      (f) => f.hasAudio && f.hasVideo && isProxiedStreamUrl(f.url));
    const hasAudio = details.formats.some((f) => f.hasAudio);
    const hasInvidiousHls = (details.manifests ?? []).some(
      (m) => m.kind === 'hls' && m.source === 'invidious');
    const hasProxiedCandidate = hasProxiedMuxed
      || details.formats.some((f) => isProxiedStreamUrl(f.url))
      || (details.manifests ?? []).some((m) => isProxiedStreamUrl(m.url));
    const otherNeeds = !details.description.trim() || !hasProxiedMuxed
      || !hasAudio || !details.related.length;
    if (!force && !otherNeeds && hasPotHls(details)) return null;
    const settings = this.settings();
    const includeBuiltins = this.opts.includeBuiltinInstances !== false;
    const deadlineMs = this.opts.enrichDeadlineMs ?? ENRICHMENT_DEADLINE_MS;
    const jobs: Promise<VideoDetails | null>[] = [];
    // Invidious job runs when it didn't win, or when it won without a
    // pot-bearing HLS manifest (another instance / a retry may serve
    // one). It is the pot/HLS job, so it retries once on failure.
    if (force || winner !== 'invidious' || !hasInvidiousHls
      || !hasPotHls(details)) {
      const bases = mergeInstances(settings.invidiousInstances,
        includeBuiltins ? BUILTIN_INVIDIOUS_INSTANCES : []).slice(0, 3);
      const attempt = () => this.firstInstanceVideo(
        'invidious', bases, deadlineMs,
        async (base, signal) => parseInvidiousVideo(
          await this.routeJson(
            `${base}/api/v1/videos/${encodeURIComponent(id)}`,
            { signal, timeoutMs: deadlineMs }), base));
      jobs.push((async () => (await attempt()) ?? attempt())());
    }
    // Piped only when something besides pot/HLS diversity is missing
    // (or no proxied candidate exists at all, or forced).
    if (force || (winner !== 'piped'
      && (otherNeeds || !hasProxiedCandidate))) {
      const bases = mergeInstances(settings.pipedInstances,
        includeBuiltins ? BUILTIN_PIPED_INSTANCES : []).slice(0, 2);
      jobs.push(this.firstInstanceVideo(
        'piped', bases, deadlineMs,
        async (base, signal) => parsePipedVideo(
          await this.routeJson(
            `${base}/streams/${encodeURIComponent(id)}`,
            { signal, timeoutMs: deadlineMs }), id)));
    }
    if (!jobs.length) return null;
    const extras = await Promise.all(jobs);
    let merged: VideoDetails | null = null;
    // Piped first (proxied muxed + description), then Invidious (its
    // HLS manifest is preserved by the merge either way; candidate
    // ordering stays pot-first in the player builders).
    for (const extra of [...extras].reverse()) {
      if (extra && (extra.formats.length || extra.manifests?.length
        || extra.description.trim())) {
        merged = mergeVideoDetails(merged ?? details, extra);
      }
    }
    return merged;
  }

  private isInstanceGone(key: string, err: unknown): boolean {
    if (key.startsWith('local:')) return false;
    const status = (err as { status?: number } | null)?.status ?? 0;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return status === 403 || status === 521
      || /endpoint disabled/i.test(msg) || /\bHTTP (403|521)\b/.test(msg);
  }

  private async firstInstanceVideo(
    kind: 'invidious' | 'piped',
    bases: string[],
    deadlineMs: number,
    fetchOne: (base: string, signal: AbortSignal) => Promise<VideoDetails>,
  ): Promise<VideoDetails | null> {
    // Respect circuit cooldowns (incl. persisted long cooldowns):
    // enrichment must not keep hammering a dead instance the ladder
    // has already given up on.
    const usable = bases.filter(
      (base) => this.stateFor(`${kind}:${base}`).openUntil <= this.now());
    if (!usable.length) return null;
    // Race instances in parallel: sequential tries meant one hanging
    // instance ate the whole enrichment deadline before the next base
    // was even attempted. Each attempt is aborted at the deadline.
    const failures: { key: string; err: unknown; latencyMs: number }[] = [];
    const attempts = usable.map(async (base) => {
      const key = `${kind}:${base}`;
      const started = this.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), deadlineMs);
      (timer as { unref?: () => void }).unref?.();
      try {
        const details = await fetchOne(base, ctrl.signal);
        if (!details.formats.length && !details.manifests?.length
          && !details.description.trim()) {
          throw new Error('empty instance response');
        }
        this.record(key, true, this.now() - started);
        return details;
      } catch (err) {
        const latencyMs = this.now() - started;
        // Endpoint-disabled/403/521 is recorded immediately (long
        // cooldown) even if another instance wins the race; ordinary
        // failures are only recorded if every instance failed, so a
        // slow loser cannot poison its own health.
        if (this.isInstanceGone(key, err)) {
          this.record(key, false, latencyMs, err);
        } else {
          failures.push({ key, err, latencyMs });
        }
        throw err;
      } finally { clearTimeout(timer); }
    });
    try {
      return await Promise.any(attempts);
    } catch {
      for (const f of failures) this.record(f.key, false, f.latencyMs, f.err);
      return null;
    }
  }
  /** Alias emphasising that formats are resolved, not just metadata. */
  resolveStreams(id: string): Promise<VideoDetails> { return this.getVideo(id); }

  async getChannel(id: string): Promise<ChannelSummary> {
    return this.ladder('getChannel',
      async (yt) => {
        const ch = await yt.getChannel(id);
        const meta = rec(ch.metadata);
        const header = rec(ch.header);
        const author = rec(header.author);
        const avatar = Array.isArray(meta.avatar) ? meta.avatar : author.thumbnails;
        return {
          id: str(meta.external_id) || id,
          name: str(meta.title) || str(author.name) || textOf(header.page_title),
          avatar: str((Array.isArray(avatar) ? avatar.at(-1) : undefined)?.url),
          subscriberText: textOf(header.subscribers) || undefined,
          description: str(meta.description) || undefined,
        };
      },
      async (base, signal) => {
        const c = rec(await this.routeJson(
          `${base}/api/v1/channels/${encodeURIComponent(id)}`, { signal }));
        const thumbs = Array.isArray(c.authorThumbnails) ? c.authorThumbnails : [];
        return {
          id: str(c.authorId) || id, name: str(c.author),
          avatar: absUrl(str(thumbs.at(-1)?.url), base),
          subscriberCount: num(c.subCount),
          subscriberText: num(c.subCount) !== undefined
            ? `${c.subCount} subscribers` : undefined,
          description: str(c.description) || undefined,
        };
      },
      async (base, signal) => {
        const c = rec(await this.routeJson(
          `${base}/channel/${encodeURIComponent(id)}`, { signal }));
        return {
          id, name: str(c.name), avatar: str(c.avatarUrl),
          subscriberCount: num(c.subscriberCount),
          subscriberText: num(c.subscriberCount) !== undefined
            ? `${c.subscriberCount} subscribers` : undefined,
          description: str(c.description) || undefined,
        };
      },
      { deadlineMs: this.opts.listDeadlineMs ?? LIST_OP_DEADLINE_MS,
        localClients: LIST_CLIENTS });
  }

  async getChannelVideos(id: string): Promise<VideoSummary[]> {
    return this.ladder('getChannelVideos',
      async (yt) => {
        const ch = await yt.getChannel(id);
        const videosTab = ch.has_videos ? await ch.getVideos() : ch;
        return summariesFrom(videosTab.videos);
      },
      async (base, signal) => {
        const data = rec(await this.routeJson(
          `${base}/api/v1/channels/${encodeURIComponent(id)}/videos`,
          { signal }));
        const items = Array.isArray(data.videos) ? data.videos
          : Array.isArray(data) ? data : [];
        return items.map((i: unknown) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base, signal) => {
        const c = rec(await this.routeJson(
          `${base}/channel/${encodeURIComponent(id)}`, { signal }));
        const items = Array.isArray(c.relatedStreams) ? c.relatedStreams : [];
        return items.map((i: unknown) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      {
        isEmpty: (videos) => videos.length === 0,
        deadlineMs: this.opts.listDeadlineMs ?? LIST_OP_DEADLINE_MS,
        localClients: LIST_CLIENTS,
      });
  }

  /* ------------------------------------------------------------ comments */

  /**
   * Opaque comment cursors. Continuation tokens are route-specific (a
   * youtubei.js Comments/CommentThread object locally, an instance-bound
   * token string for Invidious/Piped), so the UI only ever sees registry
   * ids and a continuation request sticks to the route + instance that
   * issued it — handing one route's token to another cannot work, and
   * silently restarting on a different route would duplicate/reorder the
   * list. First pages and sort changes still run the full ladder with
   * empty-result fallthrough. Cursors expire after 30 min / 1000 entries;
   * an expired cursor errors honestly and the UI offers a restart.
   */
  private commentCursors = new Map<string, CommentCursor>();
  private commentCursorSeq = 0;

  private registerCursor(cursor: CommentCursor): string {
    const now = this.now();
    for (const [id, c] of this.commentCursors) {
      if (now - c.at > COMMENT_CURSOR_TTL_MS) this.commentCursors.delete(id);
    }
    while (this.commentCursors.size >= COMMENT_CURSOR_MAX) {
      const oldest = this.commentCursors.keys().next().value;
      if (oldest === undefined) break;
      this.commentCursors.delete(oldest);
    }
    this.commentCursorSeq += 1;
    const id = `cmt_${this.commentCursorSeq.toString(36)}_${
      Math.random().toString(36).slice(2, 10)}`;
    this.commentCursors.set(id, cursor);
    return id;
  }

  private cursorsInFlight = new Set<string>();

  /**
   * Validate + claim a cursor for one fetch. The cursor is only consumed
   * on success (see consumeCursor), so a failed page load can be retried
   * with the same token; the in-flight claim stops a double-tap / double
   * sentinel fire fetching the same page twice concurrently.
   */
  private claimCursor(id: string, videoId: string, kind: CommentCursor['kind']): CommentCursor {
    const cursor = this.commentCursors.get(id);
    if (!cursor || cursor.kind !== kind || cursor.videoId !== videoId
      || this.now() - cursor.at > COMMENT_CURSOR_TTL_MS) {
      this.commentCursors.delete(id);
      throw new Error(
        'This comments page has expired — reopen comments to start again.');
    }
    if (this.cursorsInFlight.has(id)) {
      throw new Error('That comments page is already loading.');
    }
    this.cursorsInFlight.add(id);
    return cursor;
  }

  private releaseCursor(id: string, consume: boolean): void {
    this.cursorsInFlight.delete(id);
    if (consume) this.commentCursors.delete(id);
  }

  /** Wrap a raw route page: register next-page + per-comment reply cursors. */
  private wrapCommentPage(
    raw: RawCommentPage,
    ctx: {
      videoId: string; sort: CommentSort; requestedSort: CommentSort;
      route: NonNullable<CommentPage['route']>;
      nextCursor?: () => CommentCursor | undefined;
      replyCursor: (_comment: CommentItem) => CommentCursor | undefined;
      stripReplyCursors?: boolean;
    },
  ): CommentPage {
    const comments = raw.comments.map((c) => {
      if (ctx.stripReplyCursors) return { ...c, repliesContinuation: undefined };
      const cursor = ctx.replyCursor(c);
      return {
        ...c,
        repliesContinuation: cursor ? this.registerCursor(cursor) : undefined,
      };
    });
    const next = ctx.nextCursor?.();
    return {
      comments,
      continuation: next ? this.registerCursor(next) : undefined,
      hasMore: Boolean(next),
      totalCount: raw.totalCount,
      totalCountText: raw.totalCountText,
      sort: ctx.sort,
      sortFallback: ctx.sort !== ctx.requestedSort || undefined,
      disabled: raw.disabled,
      route: ctx.route,
    };
  }

  /** Map a youtubei.js Comments object to a page (threads kept for replies). */
  private localCommentPage(
    page: unknown, videoId: string, sort: CommentSort,
  ): CommentPage {
    const root = rec(page);
    const header = rec(root.header);
    const totalCountText = textOf(header.comments_count) || textOf(header.count)
      || undefined;
    const threads = Array.isArray(root.contents) ? root.contents : [];
    const byId = new Map<string, unknown>();
    const comments: CommentItem[] = [];
    for (const thread of threads) {
      const t = rec(thread);
      const item = parseLocalComment(t.comment ?? t.comment_view
        ?? (t.content ? t : null));
      if (!item) continue;
      comments.push(item);
      if (item.id) byId.set(item.id, thread);
    }
    const hasMore = root.has_continuation === true
      && typeof root.getContinuation === 'function';
    return this.wrapCommentPage(
      {
        comments: dedupeComments(comments),
        totalCount: totalCountText && /^\d[\d,]*\s*(comments?)?$/i.test(totalCountText.trim())
          ? parseCountText(totalCountText) : undefined,
        totalCountText,
      },
      {
        videoId, sort, requestedSort: sort, route: 'local',
        nextCursor: hasMore ? () => ({
          kind: 'comments', route: 'local', videoId, sort,
          localPage: page, at: this.now(),
        }) : undefined,
        replyCursor: (c) => {
          const thread = c.id ? byId.get(c.id) : undefined;
          const t = rec(thread);
          const canReply = Boolean(thread)
            && (t.has_replies === true || Boolean(t.comment_replies_data))
            && typeof t.getReplies === 'function';
          return canReply ? {
            kind: 'replies', route: 'local', videoId, sort,
            parentId: c.id, localThread: thread, at: this.now(),
          } : undefined;
        },
      });
  }

  private instanceCommentPage(
    raw: RawCommentPage, base: string, route: 'invidious' | 'piped',
    videoId: string, sort: CommentSort, requestedSort: CommentSort,
    stripReplyCursors = false,
  ): CommentPage {
    return this.wrapCommentPage(raw, {
      videoId, sort, requestedSort, route, stripReplyCursors,
      nextCursor: raw.continuation ? () => ({
        kind: 'comments', route, base, videoId, sort,
        rawToken: raw.continuation, at: this.now(),
      }) : undefined,
      replyCursor: (c) => (c.repliesContinuation ? {
        kind: 'replies', route, base, videoId, sort,
        parentId: c.id, rawToken: c.repliesContinuation, at: this.now(),
      } : undefined),
    });
  }

  private async fetchInstanceComments(
    route: 'invidious' | 'piped', base: string, videoId: string,
    opts: {
      sort: CommentSort; rawToken?: string; replies?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<RawCommentPage> {
    const id = encodeURIComponent(videoId);
    if (route === 'invidious') {
      const params = new URLSearchParams();
      if (opts.rawToken) params.set('continuation', opts.rawToken);
      else params.set('sort_by', opts.sort === 'newest' ? 'new' : 'top');
      // Reply continuations need the action flag Invidious' own web UI
      // sends; plain next-page continuations must not carry it.
      if (opts.replies) params.set('action', 'action_get_comment_replies');
      const data = await this.routeJson(
        `${base}/api/v1/comments/${id}?${params.toString()}`,
        { signal: opts.signal });
      return parseInvidiousComments(data, base);
    }
    const params = new URLSearchParams();
    if (opts.rawToken) params.set('nextpage', opts.rawToken);
    const query = params.toString();
    const data = await this.routeJson(
      `${base}/comments/${id}${query ? `?${query}` : ''}`,
      { signal: opts.signal });
    return parsePipedComments(data);
  }

  /**
   * One page of comments. Without `continuation`: full route ladder
   * (local -> Invidious -> Piped, empty answers fall through — the local
   * route can answer zero comments, or throw HTTP 403 from /next, for
   * videos that plainly have comments; verified live 2026-12-11).
   * With `continuation`: sticky to the issuing route/instance.
   *
   * Sort: local TOP_COMMENTS/NEWEST_FIRST and Invidious sort_by=top|new
   * honour `newest`; Piped has no sort parameter, so if Piped wins a
   * newest request the page is flagged sortFallback instead of silently
   * pretending — the UI tells the user it is showing top comments.
   */
  async getCommentsPage(
    videoId: string,
    opts: { sort?: CommentSort; continuation?: string } = {},
  ): Promise<CommentPage> {
    const requestedSort = opts.sort ?? 'top';
    if (opts.continuation) {
      const token = opts.continuation;
      const cursor = this.claimCursor(token, videoId, 'comments');
      try {
        let page: CommentPage;
        if (cursor.route === 'local') {
          const local = rec(cursor.localPage);
          if (typeof local.getContinuation !== 'function') {
            throw new Error('This comments page has expired — reopen comments to start again.');
          }
          const next = await (local.getContinuation as () => Promise<unknown>).call(local);
          page = this.localCommentPage(next, videoId, cursor.sort);
        } else {
          const raw = await this.fetchInstanceComments(
            cursor.route, cursor.base ?? '', videoId,
            { sort: cursor.sort, rawToken: cursor.rawToken });
          page = this.instanceCommentPage(
            raw, cursor.base ?? '', cursor.route, videoId, cursor.sort, cursor.sort);
        }
        this.releaseCursor(token, true);
        return page;
      } catch (err) {
        this.releaseCursor(token, false); // retryable with the same token
        throw err;
      }
    }
    return this.ladder<CommentPage>('getComments',
      async (yt) => {
        const page = await yt.getComments(
          videoId, requestedSort === 'newest' ? 'NEWEST_FIRST' : 'TOP_COMMENTS');
        return this.localCommentPage(page, videoId, requestedSort);
      },
      async (base, signal) => this.instanceCommentPage(
        await this.fetchInstanceComments('invidious', base, videoId,
          { sort: requestedSort, signal }),
        base, 'invidious', videoId, requestedSort, requestedSort),
      async (base, signal) => this.instanceCommentPage(
        await this.fetchInstanceComments('piped', base, videoId,
          { sort: requestedSort, signal }),
        base, 'piped', videoId, 'top', requestedSort),
      // Empty-but-has-continuation / explicitly-disabled pages are real
      // answers; a bare empty page is a miss and falls through. Only when
      // every route answers bare-empty is that page returned.
      {
        isEmpty: (page) => page.comments.length === 0
          && !page.hasMore && !page.disabled,
        deadlineMs: 15_000,
      });
  }

  /**
   * Replies for one comment, paginated with the same opaque cursors:
   * pass the comment's `repliesContinuation` first, then each returned
   * page's `continuation`. Sticky to the issuing route (local thread
   * getReplies/getContinuation, Invidious replies continuation, Piped
   * repliesPage via ?nextpage=). Nested reply cursors are stripped —
   * replies-to-replies are not a separate list on any route.
   */
  async getCommentReplies(
    videoId: string, continuation: string,
  ): Promise<CommentPage> {
    const cursor = this.claimCursor(continuation, videoId, 'replies');
    try {
      const page = await this.fetchCommentReplies(cursor, videoId);
      this.releaseCursor(continuation, true);
      return page;
    } catch (err) {
      this.releaseCursor(continuation, false);
      throw err;
    }
  }

  private async fetchCommentReplies(
    cursor: CommentCursor, videoId: string,
  ): Promise<CommentPage> {
    if (cursor.route === 'local') {
      const thread = rec(cursor.localThread);
      const started = Array.isArray(thread.replies);
      const fn = started ? thread.getContinuation : thread.getReplies;
      if (typeof fn !== 'function') {
        throw new Error('Replies are no longer available for this comment.');
      }
      await (fn as () => Promise<unknown>).call(thread);
      const replies = (Array.isArray(thread.replies) ? thread.replies : [])
        .map((r: unknown) => parseLocalComment(r))
        .filter((r): r is CommentItem => r !== null);
      let hasMore = false;
      try { hasMore = thread.has_continuation === true; } catch { hasMore = false; }
      return this.wrapCommentPage(
        { comments: dedupeComments(replies) },
        {
          videoId, sort: cursor.sort, requestedSort: cursor.sort,
          route: 'local', stripReplyCursors: true,
          nextCursor: hasMore ? () => ({
            kind: 'replies', route: 'local', videoId, sort: cursor.sort,
            parentId: cursor.parentId, localThread: cursor.localThread,
            at: this.now(),
          }) : undefined,
          replyCursor: () => undefined,
        });
    }
    const raw = await this.fetchInstanceComments(
      cursor.route, cursor.base ?? '', videoId,
      { sort: cursor.sort, rawToken: cursor.rawToken, replies: true });
    // The replies page's own continuation is the next *replies* page, so
    // re-wrap it as a replies cursor, not a top-level comments cursor.
    const page = this.wrapCommentPage(raw, {
      videoId, sort: cursor.sort, requestedSort: cursor.sort,
      route: cursor.route, stripReplyCursors: true,
      nextCursor: raw.continuation ? () => ({
        kind: 'replies', route: cursor.route, base: cursor.base,
        videoId, sort: cursor.sort, parentId: cursor.parentId,
        rawToken: raw.continuation, at: this.now(),
      }) : undefined,
      replyCursor: () => undefined,
    });
    return { ...page, totalCount: undefined, totalCountText: undefined };
  }

  /** Back-compat: first page's comments only. Prefer getCommentsPage. */
  async getComments(
    videoId: string, sort: CommentSort = 'top',
  ): Promise<CommentItem[]> {
    return (await this.getCommentsPage(videoId, { sort })).comments;
  }

  async getTrending(): Promise<VideoSummary[]> {
    return this.ladder('getTrending',
      async (yt) => summariesFrom((await yt.getTrending()).videos),
      async (base, signal) => {
        const data = await this.routeJson(
          `${base}/api/v1/trending`, { signal });
        return (Array.isArray(data) ? data : [])
          .map((i) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base, signal) => {
        const data = await this.routeJson(
          `${base}/trending?region=US`, { signal });
        return (Array.isArray(data) ? data : [])
          .map((i) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      {
        isEmpty: (videos) => videos.length === 0,
        deadlineMs: this.opts.listDeadlineMs ?? LIST_OP_DEADLINE_MS,
        localClients: LIST_CLIENTS,
        hedge: true,
      });
  }

  /**
   * Local-first subscription feed without an account: fan out to each
   * channel's latest videos (each call runs the full ladder), merge
   * round-robin so one prolific channel cannot flood the feed, dedupe.
   */
  async getSubscriptionFeed(channelIds: string[]): Promise<VideoSummary[]> {
    const ids = [...new Set(channelIds)].slice(0, 30);
    const perChannel: VideoSummary[][] = [];
    const batch = 5;
    for (let i = 0; i < ids.length; i += batch) {
      const settled = await Promise.allSettled(
        ids.slice(i, i + batch).map((id) => this.getChannelVideos(id)));
      for (const s of settled) perChannel.push(s.status === 'fulfilled' ? s.value : []);
    }
    const out: VideoSummary[] = []; const seen = new Set<string>();
    const longest = Math.max(0, ...perChannel.map((v) => v.length));
    for (let rank = 0; rank < longest; rank += 1) {
      for (const videos of perChannel) {
        const v = videos[rank];
        if (v && !seen.has(v.id)) { seen.add(v.id); out.push(v); }
      }
    }
    return out;
  }

  async getSponsorSegments(videoId: string): Promise<SponsorSegment[]> {
    if (!this.settings().sponsorBlock) return [];
    return fetchSponsorSegments(videoId, { fetchFn: this.fetchFn });
  }
  async getDeArrow(videoId: string): Promise<DeArrowBranding> {
    if (!this.settings().deArrow) return { title: null, thumbnailTime: null };
    return fetchDeArrow(videoId, { fetchFn: this.fetchFn });
  }
}
