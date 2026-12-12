/**
 * Single concentration point for core-service usage (workstreams A/B/C/E).
 * Imports are dynamic + guarded: if a core module is absent or its export
 * names differ, callers get a typed ServiceUnavailableError / null instead
 * of a crashed shell, and integration fixes land in this file only.
 * Expected exports:
 *  - '@/core/extraction': ExtractionService, BlockedError
 *  - '@/core/playback':   PlayerController, Queue
 *  - '@/core/library':    LibraryService, createStore, import parsers, NotificationPoller
 *  - '@/core/sync':       SyncEngine, encodePairingPayload, decodePairingPayload
 *  - '@/core/downloads':  DownloadManager
 */
import { cardThumbnailUrl, defaultSettings, type AppSettings, type ChannelSummary, type CommentItem, type CommentPage, type CommentSort, type VideoDetails, type VideoSummary } from '@/core/types';
import { formatRouteAttempt, formatRouteAttempts } from '@/core/extraction/routeFormat';
import { getActivePinia } from 'pinia';
import { isNativePlayerAvailable } from '@/core/playback/nativePlayer';
import { usePlayerStore } from './player';

export { formatRouteAttempt, formatRouteAttempts };

/* main.ts registers the live settings getter (avoids a store import cycle). */
let settingsProvider: () => AppSettings = () => defaultSettings;
export function registerSettingsProvider(fn: () => AppSettings): void {
  settingsProvider = fn;
  // LAN sync: host on desktop / auto-sync on phone while the app is open.
  // Deferred so it never sits on the first-paint path.
  setTimeout(() => { void initSync().catch(() => undefined); }, 2500);
  // Prewarm the InnerTube session at startup: cold Innertube.create
  // measured ~5.6s, which otherwise lands on the first search/watch.
  // Fire-and-forget; extraction() is cached for later svc calls.
  void extraction().then((ex) => {
    try {
      const prewarm = ex?.prewarmSession;
      if (typeof prewarm === 'function') {
        void (prewarm as () => Promise<unknown>).call(ex).catch(() => undefined);
      }
    } catch { /* prewarm is best-effort */ }
  }).catch(() => undefined);
}
const kvStore = {
  async get(key: string) { try { return localStorage.getItem(key); } catch { return null; } },
  async set(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};

export class ServiceUnavailableError extends Error {
  readonly routesTried: string[];
  constructor(what: string, routesTried: string[] = []) {
    super(`${what} is unavailable right now.`);
    this.name = 'ServiceUnavailableError';
    this.routesTried = routesTried;
  }
}
/**
 * Human-readable route attempts for ErrorSurface chips and exported logs,
 * e.g. "Local (WEB) — HTTP 400", "Invidious yt.chocolatemoo53.com —
 * Endpoint disabled", "Piped pipedapi.ducks.party (cooling down, skipped)".
 * RouteAttempt objects must never be String()-ed ("[object Object]").
 */
export function routesTriedOf(err: unknown): string[] {
  if (err instanceof ServiceUnavailableError) return formatRouteAttempts(err.routesTried);
  const e = err as { routesTried?: unknown; attempts?: unknown } | null;
  if (Array.isArray(e?.routesTried)) return formatRouteAttempts(e.routesTried);
  if (Array.isArray(e?.attempts)) return formatRouteAttempts(e.attempts);
  return [];
}
export function isBlockedError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'BlockedError' || /blocked|sign in to confirm|bot/i.test(err.message));
}

/* Structural views of the expected core APIs (integration may widen these). */
export interface ExtractionLike {
  search(query: string, filters?: SearchFilters): Promise<unknown>;
  getVideo(id: string, opts?: { force?: boolean }): Promise<unknown>;
  getChannel(id: string): Promise<unknown>;
  getChannelVideos(id: string): Promise<unknown>;
  getComments(videoId: string): Promise<unknown>;
  getCommentsPage(videoId: string, opts?: { sort?: CommentSort; continuation?: string }): Promise<unknown>;
  getCommentReplies(videoId: string, continuation: string): Promise<unknown>;
  getTrending(): Promise<unknown>;
  getSubscriptionFeed(channelIds: string[]): Promise<unknown>;
  /** Background-enrichment merge notifications (pot/HLS landing late). */
  onVideoEnriched?(listener: (details: VideoDetails) => void): () => void;
  enrichmentPending?(id: string): boolean;
  /** Candidate-exhaustion re-resolve (join enrichment / force ladder). */
  refreshCandidates?(id: string): Promise<unknown>;
  prewarmSession?(): Promise<void>;
}
export interface SearchFilters { type?: 'all' | 'video' | 'channel' | 'playlist'; sort?: 'relevance' | 'date' | 'views'; duration?: 'any' | 'short' | 'medium' | 'long'; }
export interface SearchResult { videos: VideoSummary[]; channels: ChannelSummary[]; }
export interface ChannelPage { channel: ChannelSummary; videos: VideoSummary[]; live: VideoSummary[]; posts: { id: string; text: string; publishedText?: string }[]; }

type AnyRecord = Record<string, unknown>;
const asRecord = (v: unknown): AnyRecord => (v && typeof v === 'object' ? (v as AnyRecord) : {});

async function loadModule(spec: string): Promise<AnyRecord | null> {
  try {
    // Literal specifiers below keep Vite bundling working once core lands;
    // ts-ignore covers the parallel-build window where modules don't exist.
    switch (spec) {
      // @ts-ignore core workstream in progress
      case 'extraction': return asRecord(await import('@/core/extraction'));
      // @ts-ignore core workstream in progress
      case 'playback': return asRecord(await import('@/core/playback'));
      // @ts-ignore core workstream in progress
      case 'library': return asRecord(await import('@/core/library'));
      // @ts-ignore core workstream in progress
      case 'sync': return asRecord(await import('@/core/sync'));
      // @ts-ignore core workstream in progress
      case 'downloads': return asRecord(await import('@/core/downloads'));
      default: return null;
    }
  } catch { return null; }
}
function instantiate(mod: AnyRecord | null, names: string[], args: unknown[] = []): AnyRecord | null {
  if (!mod) return null;
  for (const name of names) {
    const exp = mod[name] ?? mod.default;
    if (typeof exp === 'function') {
      try { return asRecord(new (exp as new (...a: unknown[]) => unknown)(...args)); } catch { /* try factory */ }
      try { return asRecord((exp as (...a: unknown[]) => unknown)(...args)); } catch { /* next */ }
    } else if (exp && typeof exp === 'object') return asRecord(exp);
  }
  return null;
}
async function call(obj: AnyRecord | null, names: string[], args: unknown[]): Promise<unknown> {
  if (!obj) throw new ServiceUnavailableError('That service');
  for (const name of names) {
    const fn = obj[name];
    if (typeof fn === 'function') return await (fn as (...a: unknown[]) => Promise<unknown>).apply(obj, args);
  }
  throw new ServiceUnavailableError(`Service method (${names.join(' / ')})`);
}

/* ---- normalisers: tolerate arrays or {items|results|videos|channels} ---- */
function listOf(v: unknown, keys: string[]): unknown[] {
  if (Array.isArray(v)) return v;
  const r = asRecord(v);
  for (const k of keys) if (Array.isArray(r[k])) return r[k] as unknown[];
  return [];
}
export function toVideo(v: unknown): VideoSummary | null {
  const r = asRecord(v);
  const id = String(r.id ?? r.videoId ?? '');
  if (!id) return null;
  return {
    id, title: String(r.title ?? 'Untitled'),
    channelId: String(r.channelId ?? asRecord(r.channel).id ?? ''),
    channelName: String(r.channelName ?? asRecord(r.channel).name ?? ''),
    // hq over maxres/sd on any host (proxied ytimg paths included):
    // cards never need 1280px, and maxres is ~10x the bytes.
    thumbnail: cardThumbnailUrl(
      String(r.thumbnail ?? r.thumbnailUrl ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`)),
    durationSec: typeof r.durationSec === 'number' ? r.durationSec : undefined,
    viewCount: typeof r.viewCount === 'number' ? r.viewCount : undefined,
    publishedText: typeof r.publishedText === 'string' && !/1970/.test(r.publishedText) ? r.publishedText : undefined,
    isLive: r.isLive === true,
    isShort: r.isShort === true ? true : undefined,
    width: typeof r.width === 'number' && r.width > 0 ? r.width : undefined,
    height: typeof r.height === 'number' && r.height > 0 ? r.height : undefined,
  };
}
export const toVideos = (v: unknown): VideoSummary[] =>
  listOf(v, ['videos', 'items', 'results']).map(toVideo).filter((x): x is VideoSummary => x !== null);
export function toChannel(v: unknown): ChannelSummary | null {
  const r = asRecord(v);
  const id = String(r.id ?? r.channelId ?? '');
  if (!id) return null;
  return { id, name: String(r.name ?? r.title ?? 'Channel'), avatar: String(r.avatar ?? r.avatarUrl ?? ''),
    subscriberText: typeof r.subscriberText === 'string' ? r.subscriberText : undefined,
    subscriberCount: typeof r.subscriberCount === 'number' ? r.subscriberCount : undefined,
    description: typeof r.description === 'string' ? r.description : undefined };
}
export const toChannels = (v: unknown): ChannelSummary[] =>
  listOf(v, ['channels', 'items', 'results']).map(toChannel).filter((x): x is ChannelSummary => x !== null);

/* ---- extraction ---- */
let extractionPromise: Promise<AnyRecord | null> | null = null;
export function extraction(): Promise<AnyRecord | null> {
  extractionPromise ??= loadModule('extraction').then((m) =>
    instantiate(m, ['ExtractionService', 'createExtractionService'], [{ getSettings: () => settingsProvider() }]));
  return extractionPromise;
}
export function resetExtraction(): void { extractionPromise = null; }

export async function svcSearch(query: string, filters?: SearchFilters): Promise<SearchResult> {
  const coreFilter = filters ? { type: filters.type,
    sortBy: filters.sort === 'date' ? 'upload_date' : filters.sort === 'views' ? 'view_count' : 'relevance',
    duration: filters.duration === 'any' ? 'all' : filters.duration } : {};
  const raw = await call(await extraction(), ['search'], [query, coreFilter]);
  const r = asRecord(raw);
  const videos = toVideos(raw);
  const channels = Array.isArray(r.channels) ? toChannels(r.channels) : [];
  return { videos, channels };
}
export interface SvcVideoOptions {
  /** Bypass the extraction cache and remint stream URLs. Playback
   *  retries must use this: cached URLs may be expired or bound to a
   *  network/client that is now answering 403. */
  force?: boolean;
  /** Fired when background enrichment (pot/HLS, DeArrow title) lands
   *  after svcVideo already returned ladder details. The returned
   *  details object is also mutated in place with the merge. */
  onEnriched?: (details: VideoDetails) => void;
}
function toDetails(raw: AnyRecord): VideoDetails | null {
  const base = toVideo(raw);
  if (!base) return null;
  return { ...base, description: String(raw.description ?? ''),
    likeCount: typeof raw.likeCount === 'number' ? raw.likeCount : undefined,
    formats: Array.isArray(raw.formats) ? (raw.formats as VideoDetails['formats']) : [],
    dashManifestUrl: typeof raw.dashManifestUrl === 'string' ? raw.dashManifestUrl : undefined,
    hlsManifestUrl: typeof raw.hlsManifestUrl === 'string' ? raw.hlsManifestUrl : undefined,
    manifests: Array.isArray(raw.manifests)
      ? (raw.manifests as VideoDetails['manifests']) : undefined,
    captions: Array.isArray(raw.captions) ? (raw.captions as VideoDetails['captions']) : [],
    related: toVideos(raw.related ?? raw.relatedVideos ?? []) };
}
export async function svcVideo(
  id: string, opts: SvcVideoOptions = {},
): Promise<VideoDetails> {
  const ex = await extraction();
  // Subscribe before resolving so a fast enrichment merge cannot slip
  // between getVideo returning and the listener registering.
  let buffered: VideoDetails | null = null;
  let live: VideoDetails | null = null;
  let off: (() => void) | null = null;
  const onEnriched = ex?.onVideoEnriched;
  if (typeof onEnriched === 'function') {
    try {
      off = (onEnriched as (
        fn: (d: VideoDetails) => void,
      ) => () => void).call(ex, (enriched) => {
        if (enriched.id !== id) return;
        const normalised = toDetails(enriched as unknown as AnyRecord);
        if (!normalised) return;
        if (live) {
          Object.assign(live, normalised);
          opts.onEnriched?.(live);
          off?.();
        } else {
          buffered = normalised;
        }
      });
    } catch { off = null; }
  }
  try {
    const raw = asRecord(await call(ex, ['getVideo', 'video'],
      opts.force ? [id, { force: true }] : [id]));
    const details = toDetails(raw);
    if (!details) throw new ServiceUnavailableError('Video details');
    live = details;
    if (buffered) {
      Object.assign(details, buffered);
      opts.onEnriched?.(details);
      off?.();
    } else if (typeof ex?.enrichmentPending === 'function'
      && !(ex.enrichmentPending as (v: string) => boolean).call(ex, id)) {
      off?.(); // nothing in flight: enrichment already landed / not needed
    }
    return details;
  } catch (err) {
    off?.();
    throw err;
  }
}
/**
 * Playback candidate-exhaustion re-resolve: joins in-flight background
 * enrichment (the pot/HLS route may be about to land) or forces a
 * fresh ladder resolve. Used by attachPlayer's one retry; also
 * available to pages for a manual retry button.
 */
export async function svcRefreshCandidates(id: string): Promise<VideoDetails> {
  const ex = await extraction();
  if (ex && typeof ex.refreshCandidates === 'function') {
    const details = toDetails(asRecord(
      await call(ex, ['refreshCandidates'], [id])));
    if (details) return details;
  }
  return svcVideo(id, { force: true });
}
/** Subscribe to background-enrichment merges for any video. */
export function svcOnVideoEnriched(
  listener: (details: VideoDetails) => void,
): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void extraction().then((ex) => {
    if (cancelled || typeof ex?.onVideoEnriched !== 'function') return;
    try {
      off = (ex.onVideoEnriched as (
        fn: (d: VideoDetails) => void,
      ) => () => void).call(ex, (enriched) => {
        const normalised = toDetails(enriched as unknown as AnyRecord);
        if (normalised) listener(normalised);
      });
    } catch { /* extraction unavailable */ }
  }).catch(() => undefined);
  return () => { cancelled = true; off?.(); };
}
export async function svcChannel(id: string): Promise<ChannelPage> {
  const svc = await extraction();
  const raw = asRecord(await call(svc, ['getChannel', 'channel'], [id]));
  const channel = toChannel(raw.channel ?? raw) ?? { id, name: 'Channel', avatar: '' };
  let videos = toVideos(raw.videos ?? []);
  if (!videos.length) {
    try { videos = toVideos(await call(svc, ['getChannelVideos'], [id])); } catch { /* keep empty */ }
  }
  const posts = listOf(raw.posts, ['posts', 'items']).map((p) => { const r = asRecord(p);
    return { id: String(r.id ?? Math.random()), text: String(r.text ?? ''), publishedText: typeof r.publishedText === 'string' ? r.publishedText : undefined }; });
  return { channel, videos: videos.filter((v) => !v.isLive), live: videos.filter((v) => v.isLive), posts };
}
/** Normalise one comment from any core shape; exported for tests. */
export function toComment(raw: unknown): CommentItem {
  const r = asRecord(raw);
  const replyCount = typeof r.replyCount === 'number' ? r.replyCount : undefined;
  return {
    id: String(r.id ?? ''), author: String(r.author ?? 'Someone'),
    avatar: String(r.avatar ?? ''), text: String(r.text ?? ''),
    likeText: typeof r.likeText === 'string' ? r.likeText : undefined,
    likeCount: typeof r.likeCount === 'number' ? r.likeCount : undefined,
    publishedText: typeof r.publishedText === 'string' && !/1970/.test(r.publishedText)
      ? r.publishedText : undefined,
    replyCount,
    replyCountText: typeof r.replyCountText === 'string' ? r.replyCountText
      : replyCount !== undefined ? String(replyCount) : undefined,
    isPinned: r.isPinned === true || undefined,
    isHearted: r.isHearted === true || undefined,
    authorIsChannelOwner: r.authorIsChannelOwner === true || undefined,
    repliesContinuation: typeof r.repliesContinuation === 'string' && r.repliesContinuation
      ? r.repliesContinuation : undefined,
  };
}

/** Normalise a CommentPage (or a bare comment array from older cores). */
export function toCommentPage(raw: unknown, requestedSort: CommentSort = 'top'): CommentPage {
  const r = asRecord(raw);
  const comments = listOf(raw, ['comments', 'items']).map(toComment);
  const continuation = typeof r.continuation === 'string' && r.continuation
    ? r.continuation : undefined;
  const sort: CommentSort = r.sort === 'newest' ? 'newest'
    : r.sort === 'top' ? 'top' : requestedSort;
  return {
    comments,
    continuation,
    hasMore: typeof r.hasMore === 'boolean' ? r.hasMore && Boolean(continuation)
      : Boolean(continuation),
    totalCount: typeof r.totalCount === 'number' ? r.totalCount : undefined,
    totalCountText: typeof r.totalCountText === 'string' ? r.totalCountText : undefined,
    sort,
    sortFallback: r.sortFallback === true || sort !== requestedSort || undefined,
    disabled: r.disabled === true || undefined,
    route: r.route === 'local' || r.route === 'invidious' || r.route === 'piped'
      ? r.route : undefined,
  };
}

export interface CommentsPageOptions { sort?: CommentSort; continuation?: string }

/** One page of comments; pass page.continuation back for the next page. */
export async function svcCommentsPage(
  videoId: string, opts: CommentsPageOptions = {},
): Promise<CommentPage> {
  const raw = await call(await extraction(), ['getCommentsPage'], [videoId, opts]);
  return toCommentPage(raw, opts.sort ?? 'top');
}

/** Replies page for a comment's repliesContinuation (then page.continuation). */
export async function svcCommentReplies(
  videoId: string, continuation: string,
): Promise<CommentPage> {
  const raw = await call(await extraction(), ['getCommentReplies'], [videoId, continuation]);
  return toCommentPage(raw);
}

export async function svcComments(videoId: string): Promise<CommentItem[]> {
  return (await svcCommentsPage(videoId)).comments;
}
export async function svcTrending(): Promise<VideoSummary[]> {
  return toVideos(await call(await extraction(), ['getTrending', 'trending'], []));
}
export async function svcSubscriptionFeed(channelIds: string[]): Promise<VideoSummary[]> {
  if (!channelIds.length) return [];
  return toVideos(await call(await extraction(), ['getSubscriptionFeed', 'subscriptionFeed'], [channelIds]));
}

/* ---- playback: hand the <video> element + details to PlayerController ---- */

/** True on Android with the native ExoPlayer plugin: Watch/Music playback
 *  goes through it and pages must not fall back to plain-src on failure
 *  (that would fight the native overlay). Web/Electron/iOS: false. */
export function isNativePlayback(): boolean {
  try { return isNativePlayerAvailable(); } catch { return false; }
}

export type PlayerKind = 'watch' | 'music';
export interface AttachPlayerOptions {
  audioOnly?: boolean;
  startAtSec?: number;
  autoplay?: boolean;
  loop?: boolean;
  /** Which surface owns playback; drives ended/next/previous handling. */
  kind?: PlayerKind;
}

/** Structural view of PlayerController (core/playback). */
interface ControllerLike {
  attach(el: HTMLVideoElement): Promise<void>;
  load(details: VideoDetails, opts: Record<string, unknown>): Promise<void>;
  setSkipCategories(categories: string[], enabled: boolean): void;
  /** Apply SponsorBlock segments fetched after load() started. */
  setSponsorSegments?(segments: unknown): void;
  play(): Promise<void>;
  pause(): void;
  seek(sec: number): void;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  stop(): Promise<void>;
  detach(): void;
  hideNativeOverlay(): void;
  setOverlayVisible(visible: boolean): void;
  readonly playing: boolean;
  readonly isNativeOwner: boolean;
}

interface ActivePlayer {
  controller: ControllerLike;
  el: HTMLVideoElement;
  kind: PlayerKind;
  audioOnly: boolean;
  detailsId: string;
  /** Load resolved: callbacks may drive the store / queue. A failed load
   *  leaves this false so a page's plain-src fallback owns ended/errors. */
  loaded: boolean;
}

/*
 * Exactly one active controller: the last attachPlayer() wins. Watch and
 * PersistentAudio (music) each create their own controller, but only the
 * registered one receives store/queue callbacks and exported controls —
 * the superseded one is detached (listeners removed, overlay hidden; on
 * native its playback is superseded by the new load, never double-played).
 */
let activePlayer: ActivePlayer | null = null;
let lastEndedKey = '';
let lastEndedAt = 0;

export function activePlayerKind(): PlayerKind | null {
  return activePlayer?.kind ?? null;
}
/** True when exported native controls reach the current native owner
 *  (false on web, and after Shorts claimed the native player). */
export function nativeControlsActive(): boolean {
  return isNativePlayback() && Boolean(activePlayer?.controller.isNativeOwner);
}
export function nativeIsPlaying(): boolean {
  return nativeControlsActive() ? Boolean(activePlayer?.controller.playing) : false;
}

function playerStore() {
  try { return getActivePinia() ? usePlayerStore() : null; } catch { return null; }
}

/** Record watch history at end-of-video before navigating on (native
 *  ended arrives here, not via the Watch page's element listener). */
function recordEndedHistory(entry: ActivePlayer): void {
  const player = playerStore();
  const current = player?.current;
  if (!player || !current || current.id !== entry.detailsId) return;
  void import('./library').then(({ useLibraryStore }) => {
    useLibraryStore().recordHistory({
      videoId: current.id, title: current.title,
      channelName: current.channelName, thumbnail: current.thumbnail,
      positionSec: player.positionSec,
      durationSec: player.durationSec || current.durationSec,
      watchedAt: Date.now(),
    });
  }).catch(() => undefined);
}

function handleQueueEnded(entry: ActivePlayer): void {
  const player = playerStore();
  if (!player || activePlayer !== entry || !entry.loaded) return;
  // Element 'ended' + controller callback can both fire on web; advance once.
  const key = `${entry.kind}:${entry.detailsId}`;
  const now = Date.now();
  if (key === lastEndedKey && now - lastEndedAt < 3000) return;
  lastEndedKey = key;
  lastEndedAt = now;
  const previousId = player.current?.id;
  if (entry.kind === 'watch') recordEndedHistory(entry);
  const next = player.next(true); // auto-advance (repeat-one replays)
  if (!next) {
    player.playing = false;
    // Music queue exhausted: remove the notification. Watch keeps the
    // ended frame up so replay is one tap.
    if (entry.kind === 'music') void nativeStop();
    return;
  }
  if (next.id === previousId) {
    // Repeat-one / single-item repeat-all: same id, so no watcher or
    // route change will reload it — restart in place.
    entry.controller.seek(0);
    void entry.controller.play().catch(() => undefined);
    player.playing = true;
    return;
  }
  if (entry.kind === 'watch') {
    // Hash history router: navigating the hash reloads WatchPage, whose
    // attach supersedes this controller. Music advances via the
    // PersistentAudio watcher on player.current instead.
    try { location.hash = `#/watch/${next.id}`; } catch { /* tests */ }
  }
}

function handleQueueNext(entry: ActivePlayer): void {
  const player = playerStore();
  if (!player || activePlayer !== entry || !entry.loaded) return;
  const previousId = player.current?.id;
  const next = player.next(false); // manual: repeat-one still moves on
  if (!next) { player.playing = false; return; }
  if (next.id === previousId) {
    entry.controller.seek(0);
    void entry.controller.play().catch(() => undefined);
    return;
  }
  if (entry.kind === 'watch') {
    try { location.hash = `#/watch/${next.id}`; } catch { /* tests */ }
  }
}

function handleQueuePrevious(entry: ActivePlayer): void {
  const player = playerStore();
  if (!player || activePlayer !== entry || !entry.loaded) return;
  if (player.positionSec > 4) {
    entry.controller.seek(0);
    player.positionSec = 0;
    return;
  }
  const previousId = player.current?.id;
  const prev = player.prev();
  if (!prev || prev.id === previousId) {
    entry.controller.seek(0);
    player.positionSec = 0;
    return;
  }
  if (entry.kind === 'watch') {
    try { location.hash = `#/watch/${prev.id}`; } catch { /* tests */ }
  }
}

/**
 * Attach + load `details` on `el`. Returns false only on failure (core
 * unavailable or every stream failed); pages check isNativePlayback() to
 * decide whether a plain-src fallback is allowed after a false.
 */
export async function attachPlayer(el: HTMLVideoElement, details: VideoDetails, opts: AttachPlayerOptions = {}): Promise<boolean> {
  const mod = await loadModule('playback');
  const settings = settingsProvider();
  const audioOnly = opts.audioOnly ?? settings.audioOnlyDefault;
  const kind: PlayerKind = opts.kind ?? 'watch';
  // Callbacks close over `entry`, assigned below before load() can fire.
  let entry: ActivePlayer | null = null;
  const isCurrent = () => entry !== null && activePlayer === entry;
  const callbacks = {
    onPosition: (positionSec: number, durationSec: number) => {
      if (!isCurrent()) return;
      const player = playerStore();
      if (!player) return;
      player.positionSec = positionSec;
      if (durationSec > 0) player.durationSec = durationSec;
    },
    onStateChange: (playing: boolean) => {
      if (!isCurrent()) return;
      const player = playerStore();
      if (player) player.playing = playing;
    },
    onEnded: () => { if (entry) handleQueueEnded(entry); },
    onNext: () => { if (entry) handleQueueNext(entry); },
    onPrevious: () => { if (entry) handleQueuePrevious(entry); },
    onError: (error: Error) => {
      if (!isCurrent() || !entry?.loaded) return;
      playerStore()?.setPlaybackStatus(error.message);
    },
  };
  const controller = instantiate(
    mod, ['PlayerController', 'createPlayerController'], [callbacks],
  ) as unknown as ControllerLike | null;
  if (!controller) return false;
  entry = {
    controller, el, kind, audioOnly, detailsId: details.id, loaded: false,
  };
  const superseded = activePlayer;
  activePlayer = entry;
  if (superseded && superseded.controller !== controller) {
    // Last load wins: detach the old controller (web pauses its element;
    // native hides its overlay and the new load supersedes playback).
    try { superseded.controller.detach(); } catch { /* ignore */ }
  }
  // SponsorBlock fetches in parallel with attach/load and applies
  // late via setSponsorSegments: it must never block playback start
  // (fetch itself is capped at 1.5s in extraction).
  let sponsorSegments: unknown;
  let sponsorDone = false;
  let sponsorApplied = false;
  let loadStarted = false;
  if (settings.sponsorBlock) {
    void (async () => {
      try {
        const ex = await extraction();
        if (!ex || typeof ex.getSponsorSegments !== 'function') return;
        sponsorSegments = await call(ex, ['getSponsorSegments'], [details.id]);
        sponsorDone = true;
        if (loadStarted && !sponsorApplied && isCurrent()
          && typeof controller.setSponsorSegments === 'function') {
          controller.setSponsorSegments(sponsorSegments);
          sponsorApplied = true;
        }
      } catch { /* segments are best-effort */ }
    })();
  }
  const loadWith = async (d: VideoDetails): Promise<void> => {
    loadStarted = true;
    sponsorApplied = sponsorDone;
    await controller.load(d, {
      audioOnly,
      sponsorSegments: sponsorDone ? sponsorSegments : undefined,
      startAtSec: opts.startAtSec,
      autoplay: opts.autoplay,
      loop: opts.loop,
    });
  };
  try {
    await controller.attach(el);
    controller.setSkipCategories(
      ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'preview', 'music_offtopic'],
      settings.sponsorBlock);
    try {
      await loadWith(details);
    } catch (loadErr) {
      // Candidate exhaustion: re-resolve once (joining background
      // enrichment first — the pot/HLS route may land there — else a
      // forced ladder remint) and retry only if it produced candidate
      // URLs playback has not already tried.
      if (!isCurrent()) throw loadErr;
      const signature = (d: VideoDetails) => [
        // Ranged-ness counts: same URL + indexRange = newly playable
        // generated DASH candidate.
        ...d.formats.map((f) => f.url + (f.indexRange ? '#ranged' : '')),
        ...(d.manifests ?? []).map((m) => m.url),
        ...(d.hlsManifestUrl ? [d.hlsManifestUrl] : []),
        ...(d.dashManifestUrl ? [d.dashManifestUrl] : []),
      ];
      const tried = new Set(signature(details));
      const refreshed = await svcRefreshCandidates(details.id)
        .catch(() => null);
      const hasNew = refreshed
        && signature(refreshed).some((url) => !tried.has(url));
      if (!refreshed || !hasNew || !isCurrent()) throw loadErr;
      Object.assign(details, refreshed);
      await loadWith(refreshed);
    }
    entry.loaded = true;
    return true;
  } catch {
    entry.loaded = false;
    return false;
  }
}

/* Exported controls for the active controller. Native-only by contract:
 * on web they return false and pages drive their element instead. */
export async function nativePlay(): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  await activePlayer.controller.play();
  return true;
}
export async function nativePause(): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  activePlayer.controller.pause();
  return true;
}
export async function nativeSeek(sec: number): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  activePlayer.controller.seek(sec);
  return true;
}
export async function nativeSetVolume(volume: number): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  activePlayer.controller.setVolume(volume);
  return true;
}
export async function nativeSetMuted(muted: boolean): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  activePlayer.controller.setMuted(muted);
  return true;
}
export async function nativeStop(): Promise<boolean> {
  if (!nativeControlsActive() || !activePlayer) return false;
  const entry = activePlayer;
  entry.loaded = false;
  await entry.controller.stop();
  const player = playerStore();
  if (player) player.playing = false;
  return true;
}

/**
 * Hide the native overlay without stopping playback (Watch unmount:
 * audio continues behind the mini-player). No-op on web / when `el` is
 * not the active placeholder.
 */
export function hideNativeOverlay(el?: HTMLVideoElement): void {
  if (!activePlayer || (el && activePlayer.el !== el)) return;
  try { activePlayer.controller.hideNativeOverlay(); } catch { /* ignore */ }
}

/**
 * Show/hide the native overlay for a sheet (comments) without stopping
 * playback or bounds sync. No-op on web / when `el` is not active.
 */
export function setNativeOverlayVisible(
  visible: boolean, el?: HTMLVideoElement,
): void {
  if (!activePlayer || (el && activePlayer.el !== el)) return;
  try { activePlayer.controller.setOverlayVisible(visible); } catch { /* ignore */ }
}

/** Fully detach the active controller (listeners removed, overlay hidden,
 *  native playback left running). Used when a surface is torn down. */
export function detachPlayer(el?: HTMLVideoElement): void {
  if (!activePlayer || (el && activePlayer.el !== el)) return;
  const entry = activePlayer;
  activePlayer = null;
  try { entry.controller.detach(); } catch { /* ignore */ }
}

/* ---- downloads ---- */
let downloadMgr: Promise<AnyRecord | null> | null = null;
export function downloads(): Promise<AnyRecord | null> {
  downloadMgr ??= loadModule('downloads').then(async (m) => {
    if (!m) return null;
    let storage: unknown;
    if (typeof m.createDefaultDownloadStorage === 'function') {
      try { storage = await (m.createDefaultDownloadStorage as () => Promise<unknown>)(); } catch { storage = undefined; }
    }
    if (!storage) {
      const Storage = (m.MemoryDownloadStorage) as (new () => unknown) | undefined;
      storage = Storage ? new Storage() : undefined;
    }
    const mgr = instantiate(m, ['DownloadManager', 'createDownloadManager'],
      [{ storage, store: kvStore }]);
    if (mgr && typeof mgr.init === 'function') void (mgr.init as () => Promise<unknown>)().catch(() => undefined);
    return mgr;
  });
  return downloadMgr;
}
export interface DownloadRequest { videoId: string; title: string; audioOnly: boolean;
  onProgress: (fraction: number, state: string) => void; }
/** Returns the manager's record id, or null when unavailable/failed. */
export async function svcDownloadEnqueue(req: DownloadRequest): Promise<string | null> {
  const mgr = await downloads();
  if (!mgr) return null;
  try {
    const details = await svcVideo(req.videoId);
    const fmt = req.audioOnly
      ? details.formats.find((f) => f.audioOnly || (f.hasAudio && !f.hasVideo)) ?? details.formats.find((f) => f.hasAudio)
      : details.formats.find((f) => f.hasAudio && f.hasVideo) ?? details.formats[0];
    if (!fmt) return null;
    if (typeof mgr.on === 'function')
      (mgr.on as (fn: (e: AnyRecord) => void) => void)((e) => {
        const rec = asRecord(e.record);
        if (rec.videoId === req.videoId)
          req.onProgress(typeof e.fraction === 'number' ? e.fraction : 0, String(rec.state ?? ''));
      });
    const rec = asRecord(await call(mgr, ['enqueue', 'download', 'add'],
      [{ videoId: req.videoId, title: req.title, url: fmt.url, format: fmt.qualityLabel ?? (req.audioOnly ? 'audio' : 'video'), mimeType: fmt.mimeType }]));
    return typeof rec.id === 'string' ? rec.id : req.videoId;
  } catch { return null; }
}
export async function svcDownloadAction(action: 'pause' | 'resume' | 'cancel', managerId: string): Promise<boolean> {
  const mgr = await downloads();
  if (!mgr) return false;
  try { await call(mgr, [action], [managerId]); return true; } catch { return false; }
}
/** Best-effort import parsing via core/library parsers; null if unavailable. */
export async function svcParseImport(text: string, filename: string): Promise<unknown> {
  const mod = await loadModule('library');
  if (!mod) return null;
  const detect = mod.detectAndParseSubscriptions;
  if (typeof detect === 'function') {
    try {
      const r = asRecord((detect as (t: string) => unknown)(text));
      const subs = listOf(r.subscriptions, []).map((x) => { const s = asRecord(x);
        return { id: String(s.channelId ?? s.id ?? ''), name: String(s.name ?? 'Channel'), avatar: String(s.avatar ?? '') }; })
        .filter((c) => c.id);
      if (subs.length) return { subscriptions: subs };
    } catch { /* fall through to own JSON */ }
  }
  void filename;
  return null;
}

/* ---- LAN sync (serverless phone <-> laptop exchange) ---- */
type SyncEngineT = import('@/core/sync').SyncEngine;
type SyncFetchT = import('@/core/sync').SyncFetch;
type SyncRecordT = import('@/core/sync').SyncRecord;

const LIBRARY_KEY = 'tubora.library.v1';
const SETTINGS_KEY = 'tubora.settings.v1';

/** Interests sync by default (explicit opt-out in Sync settings wins). */
export function syncCategories(): Record<string, boolean> {
  return { interests: true, ...(settingsProvider().syncCategories ?? {}) };
}
function syncSettings(): AppSettings {
  return { ...settingsProvider(), syncCategories: syncCategories() };
}
function defaultDeviceName(): string {
  try {
    const ua = navigator.userAgent ?? '';
    if (/android/i.test(ua)) return 'Phone';
    if (/iphone|ipad/i.test(ua)) return 'iPhone';
    return 'Computer';
  } catch { return 'This device'; }
}

/**
 * Phone HTTP must go through CapacitorHttp: WebView fetch is CORS/mixed-
 * content blocked from a plain-http LAN address. Desktop/web use fetch
 * (the Electron sync server sends CORS headers for the renderer origin).
 */
let nativeHttpPromise: Promise<SyncFetchT | null> | null = null;
function nativeSyncFetch(): Promise<SyncFetchT | null> {
  nativeHttpPromise ??= (async () => {
    try {
      const { Capacitor, CapacitorHttp } = await import('@capacitor/core');
      if (!Capacitor.isNativePlatform()) return null;
      return async (url, init) => {
        const res = await CapacitorHttp.request({
          url, method: init.method, headers: init.headers, data: init.body,
          connectTimeout: 8000, readTimeout: 15000,
        });
        const text = typeof res.data === 'string' ? res.data
          : res.data == null ? '' : JSON.stringify(res.data);
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          text: async () => text,
        };
      };
    } catch { return null; }
  })();
  return nativeHttpPromise;
}
const syncFetch: SyncFetchT = async (url, init) => {
  const native = await nativeSyncFetch();
  if (native) return native(url, init);
  // Desktop: route through the Electron main-process bridge so a
  // desktop<->desktop exchange from a file:// origin isn't CORS /
  // Private-Network-Access blocked. Web: bound global fetch.
  const { resolvePlatformFetch } = await import('@/core/httpFetch');
  const res = await resolvePlatformFetch()(url, {
    method: init.method, headers: init.headers, body: init.body,
    signal: init.signal,
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text: async () => text };
};

let syncEnginePromise: Promise<SyncEngineT | null> | null = null;
export function syncEngine(): Promise<SyncEngineT | null> {
  syncEnginePromise ??= (async () => {
    try {
      const { SyncEngine } = await import('@/core/sync');
      let engine: SyncEngineT;
      engine = new SyncEngine({
        store: kvStore,
        getSettings: syncSettings,
        deviceName: defaultDeviceName(),
        fetchFn: syncFetch,
        seedLocal: () => seedSyncRecords(engine),
        applyRecords: (records) => projectSyncRecords(records),
        onSyncEvent: (event) => {
          try {
            window.dispatchEvent(new CustomEvent('tubora:sync-event', { detail: event }));
          } catch { /* no window (tests) */ }
          // Toast for exchanges the user didn't just press a button for:
          // a phone syncing into this laptop, or a background auto-sync.
          if (event.direction === 'received' || event.initiatedBy === 'auto') {
            void import('./session').then(({ useSessionStore }) => {
              if (!getActivePinia()) return;
              const changes = event.changeCount;
              useSessionStore().toast(
                event.autoPaired
                  ? `Paired and synced with ${event.peerName}`
                  : `Synced with ${event.peerName}${changes ? ` — ${changes} change${changes === 1 ? '' : 's'}` : ''}`,
                'ok');
            }).catch(() => undefined);
          }
        },
      });
      return engine;
    } catch { return null; }
  })();
  return syncEnginePromise;
}

/** Seed local records from current library/settings before an exchange. */
export async function seedSyncRecords(engine: SyncEngineT): Promise<void> {
  const { seedRecords } = await import('@/core/sync');
  let library: Record<string, unknown> = {};
  try { library = JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? '{}') as Record<string, unknown>; }
  catch { library = {}; }
  const [existing, identity] = await Promise.all([
    engine.localRecords(), engine.identity(),
  ]);
  await engine.setLocalRecords(seedRecords({
    library, settings: syncSettings(), existing,
    deviceId: identity.deviceId, categories: syncCategories(),
  }));
}

/**
 * Project merged sync records into library + settings storage, then tell
 * the stores to reload (`tubora:sync-applied`). Only enabled categories
 * are rebuilt (see core/sync/records).
 */
export async function projectSyncRecords(records: unknown): Promise<void> {
  if (!Array.isArray(records)) return;
  try {
    const { projectRecords } = await import('@/core/sync');
    const categories = syncCategories();
    let library: Record<string, unknown> = {};
    try { library = JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? '{}') as Record<string, unknown>; }
    catch { library = {}; }
    const projected = projectRecords(records as SyncRecordT[], library, categories);
    localStorage.setItem(LIBRARY_KEY, JSON.stringify(projected.library));

    const patch: Partial<AppSettings> = {
      ...(projected.settingsPatch ?? {}),
      ...(projected.interests ? { interests: projected.interests } : {}),
    };
    if (Object.keys(patch).length) {
      // Write storage first (covers a not-yet-created settings store),
      // then update the live store so its next persist can't clobber this.
      try {
        const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Record<string, unknown>;
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...stored, ...patch }));
      } catch { /* storage blocked */ }
      try {
        if (getActivePinia()) {
          const { useSettingsStore } = await import('./settings');
          useSettingsStore().update(patch);
        }
      } catch { /* storage write above still stands */ }
    }
    window.dispatchEvent(new CustomEvent('tubora:sync-applied', {
      detail: { settingsChanged: Object.keys(patch).length > 0 },
    }));
  } catch { /* projection is best-effort; sync records are retained */ }
}

/**
 * Start sync for this app session: migrate stub devices, host the LAN
 * server on desktop (auto-accept while open), and on the client side
 * auto-sync when the app comes to the foreground and after library
 * changes (debounced). Safe to call repeatedly.
 */
let syncInitPromise: Promise<void> | null = null;
export function initSync(): Promise<void> {
  syncInitPromise ??= (async () => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const engine = await syncEngine();
    if (!engine) return;
    await engine.migrateStubDevices().catch(() => []);
    if (engine.canHost()) {
      await engine.startLanServer().catch(() => null);
    }
    let lastAutoAt = 0;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const localSnapshot = (): string => {
      try {
        return `${localStorage.getItem(LIBRARY_KEY) ?? ''}|${localStorage.getItem(SETTINGS_KEY) ?? ''}`;
      } catch { return ''; }
    };
    let lastSnapshot = localSnapshot();
    const autoSync = async (force = false): Promise<void> => {
      const now = Date.now();
      if (!force && now - lastAutoAt < 30_000) return;
      const devices = await engine.devices.list().catch(() => []);
      if (!devices.some((d) => d.endpoints?.length)) return;
      lastAutoAt = now;
      await engine.syncNow({ auto: true }).catch(() => undefined);
      // Projection writes look like local changes; don't re-trigger on them.
      lastSnapshot = localSnapshot();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void autoSync();
    });
    window.addEventListener('focus', () => void autoSync());
    // Library/settings writes have no same-tab event; poll cheaply and
    // debounce a sync after they settle.
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const snapshot = localSnapshot();
      if (snapshot === lastSnapshot) return;
      lastSnapshot = snapshot;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => void autoSync(true), 4000);
    }, 15_000);
    void autoSync();
  })();
  return syncInitPromise;
}
