/**
 * Extraction core for Tubora (original MIT code).
 *
 * Route ladder: local InnerTube (youtubei.js, rotating clients) ->
 * Invidious instances -> Piped instances, with health scoring, per-route
 * timeouts, backoff+jitter between routes and a circuit breaker per route.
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
  AppSettings, CaptionTrack, ChannelSummary, CommentItem,
  StreamFormat, VideoDetails, VideoSummary,
} from '@/core/types';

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
 * search/trending; pipedapi.ducks.party answers search, while the previous
 * defaults inv.nadeko.net / invidious.nerdvpn.de have their APIs disabled
 * and pipedapi.kavin.rocks was down). The older instances stay in the list
 * after the working ones in case they recover. These live here, not in
 * settings defaults, so already-stored settings benefit too.
 */
export const BUILTIN_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
] as const;
export const BUILTIN_PIPED_INSTANCES = [
  'https://pipedapi.ducks.party',
  'https://pipedapi.kavin.rocks',
] as const;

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
    if (!instance || seen.has(key)) continue;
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
    const request = typeof Request !== 'undefined' && input instanceof Request
      ? input : null;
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
 * Pick the fetch implementation for extraction: an explicitly injected
 * fetch always wins (tests, Electron, web); otherwise native platforms get
 * the CORS-bypassing CapacitorHttp adapter and everywhere else the
 * platform fetch.
 */
export function resolveExtractionFetch(opts: {
  fetchFn?: typeof fetch;
  nativeHttp?: NativeHttpClient;
  isNativePlatform?: () => boolean;
} = {}): typeof fetch {
  if (opts.fetchFn) return opts.fetchFn;
  const native = opts.isNativePlatform
    ? (() => { try { return opts.isNativePlatform(); } catch { return false; } })()
    : isNativePlatform();
  if (native) {
    return createNativeFetch(opts.nativeHttp ?? (CapacitorHttp as NativeHttpClient));
  }
  return fetch;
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

/* ------------------------------------------------------- PO token providers */

export interface PoTokenContext { videoId?: string; visitorData?: string }
export interface PoTokenProvider {
  readonly name: string;
  getToken(ctx: PoTokenContext): Promise<string | null>;
  invalidate?(): void;
}

interface TuboraBridge { generatePoToken?: (videoId?: string) => Promise<string | null> }
function bridge(): TuboraBridge | undefined {
  return (globalThis as { tuboraBridge?: TuboraBridge }).tuboraBridge
    ?? (globalThis as { window?: { tuboraBridge?: TuboraBridge } }).window?.tuboraBridge;
}

/** Electron: main process mints in a hidden window, renderer just asks. */
export class ElectronPoTokenProvider implements PoTokenProvider {
  readonly name = 'electron-bridge';
  private cached: { token: string; at: number } | null = null;
  async getToken(ctx: PoTokenContext): Promise<string | null> {
    try {
      const fn = bridge()?.generatePoToken;
      if (!fn) return null;
      if (!ctx.videoId && this.cached && Date.now() - this.cached.at < 10 * 60_000) {
        return this.cached.token;
      }
      const token = await fn(ctx.videoId);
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
            fetch: this.opts.fetchFn ?? fetch,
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
  const best = thumbs.find((t: AnyRec) => t.quality === 'maxresdefault')
    ?? thumbs.find((t: AnyRec) => t.quality === 'high') ?? thumbs[0];
  return absUrl(str(best?.url), base)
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
export function parseInvidiousVideo(raw: unknown, base?: string): VideoDetails {
  const v = rec(raw);
  const summary = parseInvidiousSummary(v, base) ?? {
    id: str(v.videoId), title: str(v.title), channelId: '', channelName: '', thumbnail: '',
  };
  const formats: StreamFormat[] = [];
  for (const f of Array.isArray(v.formatStreams) ? v.formatStreams : []) {
    if (f?.url) formats.push({
      url: absUrl(str(f.url), base), mimeType: str(f.type),
      qualityLabel: str(f.qualityLabel) || undefined,
      bitrate: num(Number(f.bitrate)) || undefined, hasAudio: true, hasVideo: true,
    });
  }
  for (const f of Array.isArray(v.adaptiveFormats) ? v.adaptiveFormats : []) {
    if (!f?.url) continue;
    const mime = str(f.type);
    formats.push({
      url: absUrl(str(f.url), base), mimeType: mime,
      qualityLabel: str(f.qualityLabel) || undefined,
      bitrate: num(Number(f.bitrate)) || undefined,
      hasAudio: mime.startsWith('audio'), hasVideo: mime.startsWith('video'),
      audioOnly: mime.startsWith('audio'),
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
    description: str(v.description),
    likeCount: num(v.likeCount),
    formats,
    dashManifestUrl: str(v.dashUrl) ? absUrl(str(v.dashUrl), base) : undefined,
    hlsManifestUrl: str(v.hlsUrl) ? absUrl(str(v.hlsUrl), base) : undefined,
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
    thumbnail: str(v.thumbnail),
    durationSec: num(v.duration) !== undefined && (v.duration as number) >= 0
      ? num(v.duration) : undefined,
    viewCount: num(v.views),
    publishedText: str(v.uploadedDate) || undefined,
    isLive: v.isShort ? false : undefined,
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
    });
  }
  for (const f of Array.isArray(v.audioStreams) ? v.audioStreams : []) {
    if (!f?.url) continue;
    formats.push({
      url: str(f.url), mimeType: str(f.mimeType) || str(f.format),
      qualityLabel: str(f.quality) || undefined, bitrate: num(f.bitrate),
      hasVideo: false, hasAudio: true, audioOnly: true,
    });
  }
  return {
    id: videoId, title: str(v.title) || 'Untitled',
    channelId: pipedIdFromUrl(str(v.uploaderUrl)),
    channelName: str(v.uploader),
    thumbnail: str(v.thumbnailUrl)
      || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
    durationSec: num(v.duration), viewCount: num(v.views),
    publishedText: str(v.uploadDate) || undefined,
    description: str(v.description), likeCount: num(v.likes),
    formats,
    dashManifestUrl: str(v.dash) || undefined,
    hlsManifestUrl: str(v.hls) || undefined,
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

/* ------------------------------------------------ SponsorBlock / DeArrow */

export async function fetchSponsorSegments(
  videoId: string,
  opts: { fetchFn?: typeof fetch; categories?: readonly string[]; baseUrl?: string } = {},
): Promise<SponsorSegment[]> {
  try {
    const cats = opts.categories ?? SPONSOR_CATEGORIES;
    const url = `${opts.baseUrl ?? 'https://sponsor.ajay.app'}/api/skipSegments`
      + `?videoID=${encodeURIComponent(videoId)}`
      + `&categories=${encodeURIComponent(JSON.stringify(cats))}`;
    const res = await (opts.fetchFn ?? fetch)(url);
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
  opts: { fetchFn?: typeof fetch; baseUrl?: string } = {},
): Promise<DeArrowBranding> {
  try {
    const url = `${opts.baseUrl ?? 'https://sponsor.ajay.app'}/api/branding`
      + `?videoID=${encodeURIComponent(videoId)}`;
    const res = await (opts.fetchFn ?? fetch)(url);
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
  const thumbs = Array.isArray(node.thumbnails) ? node.thumbnails : [];
  const best = [...thumbs].sort((a, b) => (b?.width ?? 0) - (a?.width ?? 0))[0];
  return str(best?.url) || (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '');
}
function mapLocalSummary(raw: unknown): VideoSummary | null {
  const n = rec(raw);
  const id = str(n.video_id) || str(n.content_id) || (typeof n.id === 'string' ? n.id : '');
  if (!id || (n.content_type && n.content_type !== 'VIDEO' && n.content_type !== 'SHORT')) {
    return null;
  }
  const meta = rec(n.metadata);
  const title = textOf(n.title) || textOf(meta.title);
  if (!title) return null;
  const author = rec(n.author);
  const durationText = textOf(n.length_text)
    || (typeof n.duration === 'object' ? textOf(rec(n.duration).text) : textOf(n.duration));
  return {
    id, title,
    channelId: str(author.id), channelName: str(author.name) || textOf(n.byline_text),
    thumbnail: thumbOf(n, id),
    durationSec: typeof n.duration?.seconds === 'number'
      ? n.duration.seconds : parseDurationText(durationText),
    viewCount: parseCountText(textOf(n.view_count) || textOf(n.short_view_count)),
    publishedText: textOf(n.published) || undefined,
    isLive: Boolean(n.is_live) || undefined,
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
  /** Consecutive failures before a route's circuit opens. Default 3. */
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  /** Test seam: build a fake Innertube-like client. */
  createInnertube?: (client: ClientType, poToken: string | null,
    fetchFn: typeof fetch) => Promise<Innertube>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const CLIENT_ROTATION: { session: ClientType; info: 'WEB' | 'ANDROID' | 'IOS' | 'TV' | 'WEB_EMBEDDED' }[] = [
  { session: ClientType.WEB, info: 'WEB' },
  { session: ClientType.ANDROID, info: 'ANDROID' },
  { session: ClientType.IOS, info: 'IOS' },
  { session: ClientType.TV, info: 'TV' },
  { session: ClientType.WEB_EMBEDDED, info: 'WEB_EMBEDDED' },
];

interface RouteState extends RouteHealthStats { openUntil: number }

export class ExtractionService {
  private sessions = new Map<ClientType, Promise<Innertube>>();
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
  }

  private settings(): AppSettings { return this.opts.getSettings(); }
  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private sleep(ms: number): Promise<void> {
    return this.opts.sleep?.(ms) ?? new Promise((r) => setTimeout(r, ms));
  }

  /** Snapshot of route health, for a diagnostics UI. */
  routeHealth(): Record<string, RouteHealthStats & { score: number }> {
    const out: Record<string, RouteHealthStats & { score: number }> = {};
    for (const [key, s] of this.health) out[key] = { ...s, score: healthScore(s) };
    return out;
  }
  /** Drop cached sessions + tokens (e.g. after a proxy change). */
  resetSessions(): void { this.sessions.clear(); this.poTokens.invalidate?.(); }

  private stateFor(key: string): RouteState {
    let s = this.health.get(key);
    if (!s) {
      s = { successes: 0, failures: 0, consecutiveFailures: 0, openUntil: 0 };
      this.health.set(key, s);
    }
    return s;
  }
  private record(key: string, ok: boolean, latencyMs: number): void {
    const s = this.stateFor(key);
    s.avgLatencyMs = s.avgLatencyMs === undefined
      ? latencyMs : s.avgLatencyMs * 0.7 + latencyMs * 0.3;
    if (ok) { s.successes += 1; s.consecutiveFailures = 0; s.openUntil = 0; }
    else {
      s.failures += 1; s.consecutiveFailures += 1; s.lastFailureAt = this.now();
      if (s.consecutiveFailures >= (this.opts.circuitThreshold ?? 3)) {
        // Short cooldown: routes recover quickly, and the half-open rule in
        // ladder() means an open circuit can never lock the user out anyway.
        s.openUntil = this.now() + (this.opts.circuitCooldownMs ?? 20_000);
      }
    }
  }

  /**
   * fetch with timeout + the per-route proxy setting applied. Accepts a
   * Request object too (youtubei.js passes those) and preserves its
   * method/headers/body instead of silently downgrading to a bare GET.
   */
  private async routeFetch(
    input: string | URL | Request, init: RequestInit = {},
  ): Promise<Response> {
    const request = typeof Request !== 'undefined' && input instanceof Request
      ? input : null;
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
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const callerSignal = init.signal ?? request?.signal;
    const onCallerAbort = () => ctrl.abort();
    if (callerSignal?.aborted) ctrl.abort();
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
      return await this.fetchFn(proxied, {
        ...init, method, headers,
        ...(body !== undefined && body !== null ? { body } : {}),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
  private async routeJson(url: string): Promise<unknown> {
    const res = await this.routeFetch(url, { headers: { accept: 'application/json' } });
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
   */
  private async ladder<T>(
    op: string,
    local: (yt: Innertube, infoClient: typeof CLIENT_ROTATION[number]['info']) => Promise<T>,
    invidious: ((base: string) => Promise<T>) | null,
    piped: ((base: string) => Promise<T>) | null,
    opts: { isEmpty?: (value: T) => boolean } = {},
  ): Promise<T> {
    const attempts: RouteAttempt[] = [];
    let sawBlock = false;
    let routeNumber = 0;
    const emptyHolder: { current: { value: T } | null } = { current: null };

    interface Candidate {
      kind: RouteKind; target: string; fn: () => Promise<T>;
      localClient?: typeof CLIENT_ROTATION[number];
      rotationIndex?: number;
    }
    type Outcome = { found: true; value: T } | { found: false };

    const settings = this.settings();
    const includeBuiltins = this.opts.includeBuiltinInstances !== false;
    // Stable health sort: equal health keeps user -> built-in order, while
    // a repeatedly failing instance sinks below working fallbacks.
    const byHealth = (kind: RouteKind, instances: string[]) => [...instances]
      .sort((a, b) => healthScore(this.stateFor(`${kind}:${b}`))
        - healthScore(this.stateFor(`${kind}:${a}`)));

    const localCandidates: Candidate[] = CLIENT_ROTATION.map((client, i) => {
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
        kind: 'invidious' as const, target: base, fn: () => invidious(base),
      }))
      : [];
    const pipedCandidates: Candidate[] = piped
      ? pipedInstances.map((base) => ({
        kind: 'piped' as const, target: base, fn: () => piped(base),
      }))
      : [];

    const allCandidates = [
      ...localCandidates, ...invidiousCandidates, ...pipedCandidates,
    ];
    const ignoreCircuits = allCandidates.length > 0 && allCandidates.every(
      (c) => this.stateFor(`${c.kind}:${c.target}`).openUntil > this.now());

    // Holder so tryRoute can hand its value back through runCandidates.
    let lastValue: T | undefined;
    const tryRoute = async (
      candidate: Candidate,
    ): Promise<'ok' | 'empty' | 'failed' | 'skipped'> => {
      const key = `${candidate.kind}:${candidate.target}`;
      const state = this.stateFor(key);
      if (!ignoreCircuits && state.openUntil > this.now()) {
        attempts.push({
          route: candidate.kind, target: candidate.target,
          ok: false, skipped: true, error: 'circuit open',
        });
        return 'skipped';
      }
      if (routeNumber > 0) await this.sleep(backoffDelay(routeNumber - 1));
      routeNumber += 1;
      const started = this.now();
      try {
        const value = await candidate.fn();
        const latencyMs = this.now() - started;
        if (opts.isEmpty?.(value)) {
          // Answered but empty: a miss, not a success — and not a health
          // failure either, since a search can legitimately have no hits.
          attempts.push({
            route: candidate.kind, target: candidate.target, ok: false,
            empty: true, latencyMs, error: 'returned no results',
          });
          emptyHolder.current = { value };
          return 'empty';
        }
        lastValue = value;
        this.record(key, true, latencyMs);
        attempts.push({
          route: candidate.kind, target: candidate.target, ok: true, latencyMs,
        });
        if (candidate.rotationIndex !== undefined) {
          this.clientIndex = candidate.rotationIndex;
        }
        return 'ok';
      } catch (err) {
        const latencyMs = this.now() - started;
        const blocked = isBlockError(err);
        sawBlock = sawBlock || blocked;
        this.record(key, false, latencyMs);
        attempts.push({
          route: candidate.kind, target: candidate.target, ok: false,
          blocked, latencyMs,
          error: err instanceof Error ? err.message : String(err),
        });
        return 'failed';
      }
    };

    const runCandidates = async (
      candidates: Candidate[], localRules = false,
    ): Promise<Outcome> => {
      let localAttempts = 0;
      for (const candidate of candidates) {
        const status = await tryRoute(candidate);
        if (status === 'ok') return { found: true, value: lastValue as T };
        if (status === 'skipped') continue;
        if (localRules && candidate.localClient) {
          localAttempts += 1;
          this.sessions.delete(candidate.localClient.session);
          const last = attempts[attempts.length - 1];
          if (last?.blocked) {
            this.poTokens.invalidate?.();
            continue; // regenerate session + token with the next client
          }
          // Non-block local failure/empty: one retry, then fail over.
          if (localAttempts >= 2) break;
        }
      }
      return { found: false };
    };

    const phases: { candidates: Candidate[]; localRules?: boolean }[] = [
      { candidates: localCandidates, localRules: true },
      { candidates: invidiousCandidates },
    ];
    for (const phase of phases) {
      const outcome = await runCandidates(phase.candidates, phase.localRules);
      if (outcome.found) return outcome.value;
    }
    if (invidious) {
      const discovered = (await this.discoverInvidiousInstances())
        .filter((base) => !invidiousInstances.includes(base));
      if (discovered.length) {
        const outcome = await runCandidates(
          byHealth('invidious', discovered).map((base) => ({
            kind: 'invidious' as const, target: base, fn: () => invidious(base),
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

  async search(query: string, filter: SearchFilter = {}): Promise<VideoSummary[]> {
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
      async (base) => {
        const data = await this.routeJson(
          `${base}/api/v1/search?q=${q}&type=${filter.type === 'channel' ? 'channel' : 'video'}`);
        const items = Array.isArray(data) ? data : [];
        return items.map((i) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base) => {
        const data = rec(await this.routeJson(`${base}/search?q=${q}&filter=videos`));
        const items = Array.isArray(data.items) ? data.items : [];
        return items.map((i) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      // 0 videos from one route (e.g. the TV client) is a miss, not an answer.
      { isEmpty: (videos) => videos.length === 0 });
  }

  /** Video details with resolved stream formats included. */
  async getVideo(id: string): Promise<VideoDetails> {
    const details = await this.ladder<VideoDetails>('getVideo',
      async (yt, infoClient) => {
        const token = await this.poTokens.getToken({ videoId: id }).catch(() => null);
        const info = await yt.getInfo(id, {
          client: infoClient, po_token: token ?? undefined,
        });
        const status = rec(info.playability_status);
        if (status.status && status.status !== 'OK') {
          throw new Error(`Playability ${str(status.status)}: ${textOf(status.reason)}`);
        }
        const basic = rec(info.basic_info);
        const streaming = rec(info.streaming_data);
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
            try { url = str(fmt.decipher(player)); } catch { url = ''; }
          }
          if (!url) continue;
          formats.push({
            url, mimeType: str(fmt.mime_type),
            qualityLabel: str(fmt.quality_label) || undefined,
            bitrate: num(fmt.bitrate),
            hasAudio: Boolean(fmt.has_audio), hasVideo: Boolean(fmt.has_video),
            audioOnly: Boolean(fmt.has_audio) && !fmt.has_video,
          });
        }
        if (!formats.length && !streaming.hls_manifest_url) {
          throw new Error('No playable formats returned (possible bot check)');
        }
        // Adaptive-only results (no muxed format, no manifest) would leave
        // the player with a silent video-only stream: generate a DASH
        // manifest from the adaptive formats so Shaka can pair audio+video.
        let dashManifestUrl = str(streaming.dash_manifest_url) || undefined;
        const hasMuxed = formats.some((f) => f.hasAudio && f.hasVideo);
        if (!dashManifestUrl && !streaming.hls_manifest_url && !hasMuxed
          && formats.length && typeof rec(info).toDash === 'function') {
          try {
            const manifest = await (rec(info).toDash as () => Promise<string>)();
            if (manifest) dashManifestUrl = dashManifestDataUrl(manifest);
          } catch { /* player falls back to the best single format */ }
        }
        const channel = rec(basic.channel);
        const captions: CaptionTrack[] = (info.captions?.caption_tracks ?? [])
          .map((c) => ({
            languageCode: c.language_code, name: textOf(c.name), baseUrl: c.base_url,
          }));
        return {
          id: str(basic.id) || id,
          title: str(basic.title) || 'Untitled',
          channelId: str(basic.channel_id) || str(channel.id),
          channelName: str(basic.author) || str(channel.name),
          thumbnail: thumbOf({ thumbnails: basic.thumbnail }, id),
          durationSec: num(basic.duration), viewCount: num(basic.view_count),
          isLive: Boolean(basic.is_live) || undefined,
          description: str(basic.short_description),
          likeCount: num(basic.like_count),
          formats,
          dashManifestUrl,
          hlsManifestUrl: str(streaming.hls_manifest_url) || undefined,
          captions,
          related: summariesFrom(info.watch_next_feed ?? []),
        } satisfies VideoDetails;
      },
      async (base) => {
        const details = parseInvidiousVideo(
          await this.routeJson(`${base}/api/v1/videos/${encodeURIComponent(id)}`), base);
        if (!details.formats.length && !details.hlsManifestUrl) {
          throw new Error('Invidious returned no formats');
        }
        return details;
      },
      async (base) => {
        const details = parsePipedVideo(
          await this.routeJson(`${base}/streams/${encodeURIComponent(id)}`), id);
        if (!details.formats.length && !details.hlsManifestUrl) {
          throw new Error('Piped returned no formats');
        }
        return details;
      });
    if (this.settings().deArrow) {
      const branding = await fetchDeArrow(id, { fetchFn: this.fetchFn });
      if (branding.title) details.title = branding.title;
    }
    return details;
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
      async (base) => {
        const c = rec(await this.routeJson(`${base}/api/v1/channels/${encodeURIComponent(id)}`));
        const thumbs = Array.isArray(c.authorThumbnails) ? c.authorThumbnails : [];
        return {
          id: str(c.authorId) || id, name: str(c.author),
          avatar: absUrl(str(thumbs.at(-1)?.url), base),
          subscriberText: num(c.subCount) !== undefined
            ? `${c.subCount} subscribers` : undefined,
          description: str(c.description) || undefined,
        };
      },
      async (base) => {
        const c = rec(await this.routeJson(`${base}/channel/${encodeURIComponent(id)}`));
        return {
          id, name: str(c.name), avatar: str(c.avatarUrl),
          subscriberText: num(c.subscriberCount) !== undefined
            ? `${c.subscriberCount} subscribers` : undefined,
          description: str(c.description) || undefined,
        };
      });
  }

  async getChannelVideos(id: string): Promise<VideoSummary[]> {
    return this.ladder('getChannelVideos',
      async (yt) => {
        const ch = await yt.getChannel(id);
        const videosTab = ch.has_videos ? await ch.getVideos() : ch;
        return summariesFrom(videosTab.videos);
      },
      async (base) => {
        const data = rec(await this.routeJson(
          `${base}/api/v1/channels/${encodeURIComponent(id)}/videos`));
        const items = Array.isArray(data.videos) ? data.videos
          : Array.isArray(data) ? data : [];
        return items.map((i: unknown) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base) => {
        const c = rec(await this.routeJson(`${base}/channel/${encodeURIComponent(id)}`));
        const items = Array.isArray(c.relatedStreams) ? c.relatedStreams : [];
        return items.map((i: unknown) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      { isEmpty: (videos) => videos.length === 0 });
  }

  async getComments(videoId: string): Promise<CommentItem[]> {
    return this.ladder('getComments',
      async (yt) => {
        const comments = await yt.getComments(videoId, 'TOP_COMMENTS');
        const out: CommentItem[] = [];
        for (const thread of comments.contents) {
          const c = rec(thread).comment;
          if (!c) continue;
          const author = rec(c.author);
          out.push({
            id: str(c.comment_id), author: str(author.name),
            avatar: str(rec(author.best_thumbnail).url)
              || str((Array.isArray(author.thumbnails) ? author.thumbnails[0] : undefined)?.url),
            text: textOf(c.content),
            likeText: str(c.like_count) || undefined,
            publishedText: str(c.published_time) || undefined,
          });
        }
        return out;
      },
      async (base) => {
        const data = rec(await this.routeJson(
          `${base}/api/v1/comments/${encodeURIComponent(videoId)}`));
        const items = Array.isArray(data.comments) ? data.comments : [];
        return items.map((raw: unknown) => {
          const c = rec(raw);
          const thumbs = Array.isArray(c.authorThumbnails) ? c.authorThumbnails : [];
          return {
            id: str(c.commentId), author: str(c.author),
            avatar: absUrl(str(thumbs.at(-1)?.url), base),
            text: str(c.content),
            likeText: num(c.likeCount) !== undefined ? String(c.likeCount) : undefined,
            publishedText: str(c.publishedText) || undefined,
          };
        });
      },
      async (base) => {
        const data = rec(await this.routeJson(
          `${base}/comments/${encodeURIComponent(videoId)}`));
        const items = Array.isArray(data.comments) ? data.comments : [];
        return items.map((raw: unknown) => {
          const c = rec(raw);
          return {
            id: str(c.commentId), author: str(c.author),
            avatar: str(c.thumbnail), text: str(c.commentText),
            likeText: num(c.likeCount) !== undefined ? String(c.likeCount) : undefined,
            publishedText: str(c.commentedTime) || undefined,
          };
        });
      });
  }

  async getTrending(): Promise<VideoSummary[]> {
    return this.ladder('getTrending',
      async (yt) => summariesFrom((await yt.getTrending()).videos),
      async (base) => {
        const data = await this.routeJson(`${base}/api/v1/trending`);
        return (Array.isArray(data) ? data : [])
          .map((i) => parseInvidiousSummary(i, base))
          .filter((i): i is VideoSummary => i !== null);
      },
      async (base) => {
        const data = await this.routeJson(`${base}/trending?region=US`);
        return (Array.isArray(data) ? data : [])
          .map((i) => parsePipedSummary(i))
          .filter((i): i is VideoSummary => i !== null);
      },
      { isEmpty: (videos) => videos.length === 0 });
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
