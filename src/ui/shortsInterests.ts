/**
 * Shorts interests, preferences and pure feed-building helpers.
 *
 * Deliberately self-contained: Shorts preferences live in their own
 * localStorage record (`tubora.shorts.v1`) rather than AppSettings, so the
 * Shorts feed can evolve (reactions, mute preference, onboarding) without
 * touching core types or the homepage interest settings. Interest cleaning
 * is shared with the homepage picker via `sanitiseInterests`.
 *
 * No fetching here: ShortsPage turns `planShortsQueries` into svcSearch
 * calls and `buildShortsFeed` into the rendered feed, so filtering,
 * interleaving and onboarding logic stay unit-testable.
 */
import { sanitiseInterests } from '@/core/homeFeed';
import type { StreamFormat, StreamManifest, VideoSummary } from '@/core/types';
import { urlHasPotToken } from '@/core/types';

export { sanitiseInterests };

/** Shorts are up to 3 minutes now; anything longer is not a short. */
export const MAX_SHORT_DURATION_SEC = 180;
/** Classic shorts length — preferred when ordering a bucket. */
export const PREFERRED_SHORT_DURATION_SEC = 60;
/** Most interests searched per feed load (the rest rotate in on "load more"). */
export const MAX_SHORTS_QUERIES = 8;

export type ShortReaction = 'like' | 'dislike';

export interface ShortsPrefs {
  interests: string[];
  /** True once the user saved or skipped the first-open picker. */
  onboardingDone: boolean;
  /** Remembered mute preference; starts muted so autoplay is allowed. */
  muted: boolean;
  reactions: Record<string, ShortReaction>;
}

export const defaultShortsPrefs = (): ShortsPrefs => ({
  interests: [],
  onboardingDone: false,
  muted: true,
  reactions: {},
});

const STORAGE_KEY = 'tubora.shorts.v1';
const MAX_REACTIONS = 500;

export interface ShortsStorage {
  getItem(_key: string): string | null;
  setItem(_key: string, _value: string): void;
}

function defaultStorage(): ShortsStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Clean an unknown / persisted prefs value; never throws on corrupt saves. */
export function parseShortsPrefs(raw: unknown): ShortsPrefs {
  const prefs = defaultShortsPrefs();
  if (!raw || typeof raw !== 'object') return prefs;
  const r = raw as Record<string, unknown>;
  prefs.interests = sanitiseInterests(r.interests);
  prefs.onboardingDone = r.onboardingDone === true;
  prefs.muted = r.muted !== false;
  if (r.reactions && typeof r.reactions === 'object' && !Array.isArray(r.reactions)) {
    for (const [id, reaction] of Object.entries(r.reactions as Record<string, unknown>)) {
      if (id && (reaction === 'like' || reaction === 'dislike')) prefs.reactions[id] = reaction;
      if (Object.keys(prefs.reactions).length >= MAX_REACTIONS) break;
    }
  }
  return prefs;
}

export function loadShortsPrefs(storage: ShortsStorage | null = defaultStorage()): ShortsPrefs {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    return raw ? parseShortsPrefs(JSON.parse(raw)) : defaultShortsPrefs();
  } catch {
    return defaultShortsPrefs();
  }
}

export function saveShortsPrefs(
  prefs: ShortsPrefs,
  storage: ShortsStorage | null = defaultStorage(),
): ShortsPrefs {
  const clean = parseShortsPrefs(prefs);
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* storage full / unavailable: prefs still apply for this session */
  }
  return clean;
}

/** Show the first-open picker only until the user saves or skips it. */
export function needsShortsOnboarding(prefs: Pick<ShortsPrefs, 'interests' | 'onboardingDone'>): boolean {
  return prefs.onboardingDone !== true && sanitiseInterests(prefs.interests).length === 0;
}

/**
 * Search query for one interest's shorts. `round` varies the phrasing so
 * "load more" (svcSearch has no pagination) surfaces fresh results instead
 * of the same first page again.
 */
export function shortsQuery(interest: string, round = 0): string {
  const clean = sanitiseInterests([interest])[0] ?? interest.trim();
  if (/\bshorts?\b|#shorts/i.test(clean)) return clean;
  switch (((round % 3) + 3) % 3) {
    case 1: return `${clean} shorts`;
    case 2: return `${clean} #shorts viral`;
    default: return `${clean} #shorts`;
  }
}

/** General / trending shorts queries used when the user skips the picker. */
export const GENERAL_SHORTS_INTERESTS: readonly string[] = [
  'trending', 'viral', 'funny', 'satisfying',
];

/**
 * Queries for one feed load. With interests: one query per interest,
 * rotating which interests are included when there are more than
 * MAX_SHORTS_QUERIES (round advances the window). Without: general shorts.
 */
export function planShortsQueries(interests: unknown, round = 0): string[] {
  const clean = sanitiseInterests(interests);
  const source = clean.length ? clean : [...GENERAL_SHORTS_INTERESTS];
  const start = source.length > MAX_SHORTS_QUERIES
    ? (Math.max(0, round) * MAX_SHORTS_QUERIES) % source.length
    : 0;
  const window = Array.from(
    { length: Math.min(MAX_SHORTS_QUERIES, source.length) },
    (_, i) => source[(start + i) % source.length],
  );
  return window.map((interest) => shortsQuery(interest, round));
}

const SHORTS_HEURISTIC = /#shorts?\b|\bshorts\b/i;

function knownDuration(video: Pick<VideoSummary, 'durationSec'>): number | null {
  const d = video.durationSec;
  return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null;
}

export type ShortAspect = 'vertical' | 'square' | 'landscape' | 'unknown';

/**
 * Aspect from route-reported dimensions, when available. A small dead
 * zone around 1:1 counts as square (near-square crops fine either way);
 * absent/invalid dimensions are `unknown`, never guessed from the
 * thumbnail (routes serve 16:9 thumbnails for vertical shorts too).
 */
export function shortAspect(
  video: Pick<VideoSummary, 'width' | 'height'>,
): ShortAspect {
  const { width, height } = video;
  if (typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(width) || !Number.isFinite(height)
    || width <= 0 || height <= 0) return 'unknown';
  if (height >= width * 1.05) return 'vertical';
  if (width >= height * 1.05) return 'landscape';
  return 'square';
}

/** Route-flagged or genuinely vertical — the real Shorts shape. */
export function isVerticalShort(video: VideoSummary): boolean {
  return video.isShort === true || shortAspect(video) === 'vertical';
}

/**
 * Likely a short: not live, never known-long, and either route-flagged /
 * vertical, a known duration within the shorts limit, or an unknown
 * duration with a shorts hint in the title.
 */
export function isLikelyShort(video: VideoSummary): boolean {
  if (!video.id || video.isLive) return false;
  const duration = knownDuration(video);
  if (duration !== null && duration > MAX_SHORT_DURATION_SEC) return false;
  if (isVerticalShort(video)) return true;
  if (duration !== null) return true;
  return SHORTS_HEURISTIC.test(video.title);
}

/**
 * Ordering tier inside a bucket, best first: real vertical/flagged
 * shorts, then classic-length, then longer/unknown, with known
 * landscape last (it only ever fills a feed that has nothing better —
 * aspect-fill cropping makes it watchable, not preferable).
 */
export function shortTier(video: VideoSummary): number {
  if (shortAspect(video) === 'landscape' && video.isShort !== true) return 3;
  if (isVerticalShort(video)) return 0;
  const duration = knownDuration(video);
  if (duration !== null && duration <= PREFERRED_SHORT_DURATION_SEC) return 1;
  return 2;
}

/**
 * Filter one interest's search results down to shorts, best first.
 * Known-landscape results are dropped whenever the bucket has anything
 * else (a 16:9 clip is not a short, whatever its duration); if they are
 * all a route returned they are kept, so the feed never empties over
 * aspect alone. Likewise, if strict filtering would empty the bucket,
 * unknown-duration results (never known-long ones) are kept so a route
 * that omits durations does not blank the feed.
 */
export function filterShorts(videos: readonly VideoSummary[]): VideoSummary[] {
  const strict = videos.filter(isLikelyShort);
  const kept = strict.length
    ? strict
    : videos.filter((v) => v.id && !v.isLive && knownDuration(v) === null);
  const nonLandscape = kept.filter((v) => shortTier(v) < 3);
  const pool = nonLandscape.length ? nonLandscape : kept;
  return pool
    .map((video, index) => ({ video, index }))
    .sort((a, b) => shortTier(a.video) - shortTier(b.video) || a.index - b.index)
    .map(({ video }) => video);
}

export interface BuildShortsFeedOptions {
  /** Ids already in the feed (load-more appends without repeats). */
  excludeIds?: Iterable<string>;
  /** Shuffle within each bucket before interleaving (injectable for tests). */
  rng?: () => number;
  limit?: number;
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Build the feed from per-interest result buckets: filter each bucket to
 * shorts, then round-robin interleave so no single interest dominates the
 * top of the feed, de-duplicating by video id throughout.
 */
export function buildShortsFeed(
  buckets: readonly (readonly VideoSummary[])[],
  options: BuildShortsFeedOptions = {},
): VideoSummary[] {
  const seen = new Set(options.excludeIds ?? []);
  const prepared = buckets.map((bucket) => {
    const filtered = filterShorts(bucket);
    if (!options.rng) return filtered;
    // Shuffle within each tier only: a plain shuffle would undo the
    // vertical-first ordering filterShorts just applied.
    const tiers = new Map<number, VideoSummary[]>();
    for (const video of filtered) {
      const tier = shortTier(video);
      tiers.set(tier, [...(tiers.get(tier) ?? []), video]);
    }
    return [...tiers.keys()].sort((a, b) => a - b)
      .flatMap((tier) => shuffled(tiers.get(tier) ?? [], options.rng!));
  });
  const out: VideoSummary[] = [];
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  let progressed = true;
  for (let depth = 0; progressed && out.length < limit; depth++) {
    progressed = false;
    for (const bucket of prepared) {
      if (depth >= bucket.length) continue;
      progressed = true;
      const video = bucket[depth];
      if (seen.has(video.id)) continue;
      seen.add(video.id);
      out.push(video);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Toggle a like/dislike: same reaction again clears it. Returns a new record. */
export function toggleReaction(
  reactions: Record<string, ShortReaction>,
  videoId: string,
  reaction: ShortReaction,
): Record<string, ShortReaction> {
  const next = { ...reactions };
  if (next[videoId] === reaction) delete next[videoId];
  else next[videoId] = reaction;
  return next;
}

/**
 * Best plain-`<video src>` stream for a short: highest-bitrate muxed
 * (audio+video) format, preferring MP4 for compatibility, else the HLS
 * manifest. Adaptive-only details return null — the page then offers
 * retry / open-in-watch-page (where the DASH player lives) instead of
 * playing a silent video-only stream.
 */
export function pickShortStream(details: {
  formats?: readonly StreamFormat[];
  hlsManifestUrl?: string;
  manifests?: readonly StreamManifest[];
}): string | null {
  const muxed = (details.formats ?? []).filter((f) => f.url && f.hasAudio && f.hasVideo);
  if (muxed.length) {
    // Pot-bearing first (pot-less googlevideo 403s on the open-ended
    // range a plain <video> sends), then proxied routes (a plain
    // <video> cannot send per-stream headers), MP4, then bitrate.
    const rank = (f: StreamFormat) =>
      ((f.hasPotToken ?? urlHasPotToken(f.url)) ? 4_000_000_000 : 0)
      + (f.source === 'piped' || f.source === 'invidious' ? 2_000_000_000 : 0)
      + (/mp4/i.test(f.mimeType) ? 1_000_000_000 : 0) + (f.bitrate ?? 0);
    return [...muxed].sort((a, b) => rank(b) - rank(a))[0].url;
  }
  // Pot-bearing HLS first, then Invidious HLS (instance-hosted
  // segments) before other HLS routes.
  const hls = (details.manifests ?? []).filter((m) => m.kind === 'hls');
  const potHls = hls.find(
    (m) => m.hasPotToken ?? urlHasPotToken(m.url));
  return potHls?.url
    ?? hls.find((m) => m.source === 'invidious')?.url
    ?? details.hlsManifestUrl ?? hls[0]?.url ?? null;
}

/* ---- last-good feed cache: a failed search round must not blank
 * Shorts when a previous feed exists on this device ---- */

const FEED_CACHE_KEY = 'tubora.shorts.feed.v1';
const FEED_CACHE_MAX = 60;

export function parseShortsFeedCache(raw: unknown): VideoSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: VideoSummary[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    const id = typeof v.id === 'string' ? v.id : '';
    const title = typeof v.title === 'string' ? v.title : '';
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id, title,
      channelId: typeof v.channelId === 'string' ? v.channelId : '',
      channelName: typeof v.channelName === 'string' ? v.channelName : '',
      thumbnail: typeof v.thumbnail === 'string' && v.thumbnail
        ? v.thumbnail : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      ...(typeof v.durationSec === 'number' ? { durationSec: v.durationSec } : {}),
      ...(typeof v.viewCount === 'number' ? { viewCount: v.viewCount } : {}),
      ...(typeof v.publishedText === 'string'
        ? { publishedText: v.publishedText } : {}),
      isLive: false,
      ...(v.isShort === true ? { isShort: true } : {}),
      ...(typeof v.width === 'number' ? { width: v.width } : {}),
      ...(typeof v.height === 'number' ? { height: v.height } : {}),
    });
    if (out.length >= FEED_CACHE_MAX) break;
  }
  return out;
}

export function loadShortsFeedCache(
  storage: ShortsStorage | null = defaultStorage(),
): VideoSummary[] {
  try {
    const raw = storage?.getItem(FEED_CACHE_KEY);
    return raw ? parseShortsFeedCache(JSON.parse(raw)) : [];
  } catch { return []; }
}

export function saveShortsFeedCache(
  feed: readonly VideoSummary[],
  storage: ShortsStorage | null = defaultStorage(),
): void {
  if (!feed.length) return;
  try {
    storage?.setItem(
      FEED_CACHE_KEY, JSON.stringify(feed.slice(0, FEED_CACHE_MAX)));
  } catch { /* storage full/blocked: cache is best-effort */ }
}

export function shortShareUrl(videoId: string): string {
  return `https://www.youtube.com/shorts/${encodeURIComponent(videoId)}`;
}
