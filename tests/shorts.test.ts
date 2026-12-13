import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { VideoSummary } from '../src/core/types';
import {
  GENERAL_SHORTS_INTERESTS,
  MAX_SHORTS_QUERIES,
  buildShortsFeed,
  defaultShortsPrefs,
  filterShorts,
  isLikelyShort,
  isVerticalShort,
  shortAspect,
  shortTier,
  loadShortsPrefs,
  needsShortsOnboarding,
  parseShortsPrefs,
  pickShortStream,
  planShortsQueries,
  sanitiseInterests,
  saveShortsPrefs,
  shortShareUrl,
  shortsQuery,
  toggleReaction,
  type ShortsStorage,
} from '../src/ui/shortsInterests';

const video = (id: string, extra: Partial<VideoSummary> = {}): VideoSummary => ({
  id,
  title: `Video ${id}`,
  channelId: 'chan',
  channelName: 'Channel',
  thumbnail: '',
  ...extra,
});

describe('shorts interest sanitising', () => {
  it('trims, collapses whitespace, drops # and de-dupes case-insensitively', () => {
    expect(sanitiseInterests(['  Tech ', 'Flight   Sim', '#Minecraft', 'tech', '', 42, null]))
      .toEqual(['Tech', 'Flight Sim', 'Minecraft']);
    expect(sanitiseInterests(undefined)).toEqual([]);
  });
});

describe('shorts prefs persistence', () => {
  const memoryStorage = (): ShortsStorage & { value: string | null } => ({
    value: null,
    getItem() { return this.value; },
    setItem(_key, value) { this.value = value; },
  });

  it('round-trips interests, onboarding, mute and reactions', () => {
    const storage = memoryStorage();
    saveShortsPrefs({
      interests: ['Tech', 'tech', ' Minecraft '],
      onboardingDone: true,
      muted: false,
      reactions: { a: 'like', b: 'dislike' },
    }, storage);
    expect(loadShortsPrefs(storage)).toEqual({
      interests: ['Tech', 'Minecraft'],
      onboardingDone: true,
      muted: false,
      reactions: { a: 'like', b: 'dislike' },
    });
  });

  it('defaults (muted, onboarding pending) for missing or corrupt saves', () => {
    expect(loadShortsPrefs(memoryStorage())).toEqual(defaultShortsPrefs());
    const corrupt = memoryStorage();
    corrupt.value = '{not json';
    expect(loadShortsPrefs(corrupt)).toEqual(defaultShortsPrefs());
    expect(parseShortsPrefs({ interests: 'Tech', reactions: { a: 'meh', b: 'like' } }))
      .toEqual({ interests: [], onboardingDone: false, muted: true, reactions: { b: 'like' } });
    expect(parseShortsPrefs(null)).toEqual(defaultShortsPrefs());
  });
});

describe('needsShortsOnboarding', () => {
  it('is true only before save/skip with no interests', () => {
    expect(needsShortsOnboarding({ interests: [], onboardingDone: false })).toBe(true);
    expect(needsShortsOnboarding(defaultShortsPrefs())).toBe(true);
    expect(needsShortsOnboarding({ interests: [], onboardingDone: true })).toBe(false); // skipped
    expect(needsShortsOnboarding({ interests: ['Tech'], onboardingDone: false })).toBe(false);
    expect(needsShortsOnboarding({ interests: ['Tech'], onboardingDone: true })).toBe(false);
  });
});

describe('shorts queries', () => {
  it('builds #shorts queries and varies phrasing per round without doubling', () => {
    expect(shortsQuery('Minecraft')).toBe('Minecraft #shorts');
    expect(shortsQuery('Minecraft', 1)).toBe('Minecraft shorts');
    expect(shortsQuery('Minecraft', 2)).toBe('Minecraft #shorts viral');
    expect(shortsQuery('Minecraft', 3)).toBe('Minecraft #shorts');
    expect(shortsQuery('funny shorts')).toBe('funny shorts');
    expect(shortsQuery('#shorts')).toBe('shorts');
  });

  it('plans one query per interest, general shorts when skipped', () => {
    expect(planShortsQueries(['Tech', 'Cars'])).toEqual(['Tech #shorts', 'Cars #shorts']);
    expect(planShortsQueries([])).toEqual(GENERAL_SHORTS_INTERESTS.map((i) => `${i} #shorts`));
    expect(planShortsQueries(undefined)).toHaveLength(GENERAL_SHORTS_INTERESTS.length);
  });

  it('caps queries per load and rotates the interest window on later rounds', () => {
    const many = Array.from({ length: 12 }, (_, i) => `Topic ${i}`);
    const first = planShortsQueries(many, 0);
    const second = planShortsQueries(many, 1);
    expect(first).toHaveLength(MAX_SHORTS_QUERIES);
    expect(first[0]).toBe('Topic 0 #shorts');
    expect(second).toHaveLength(MAX_SHORTS_QUERIES);
    expect(second[0]).toBe(`Topic ${MAX_SHORTS_QUERIES} shorts`);
  });
});

describe('isLikelyShort / filterShorts', () => {
  it('accepts known durations up to 180s, rejects longer and live', () => {
    expect(isLikelyShort(video('a', { durationSec: 30 }))).toBe(true);
    expect(isLikelyShort(video('b', { durationSec: 180 }))).toBe(true);
    expect(isLikelyShort(video('c', { durationSec: 181 }))).toBe(false);
    expect(isLikelyShort(video('d', { durationSec: 600, title: 'Long #shorts' }))).toBe(false);
    expect(isLikelyShort(video('e', { durationSec: 30, isLive: true }))).toBe(false);
  });

  it('uses the title heuristic only when duration is unknown', () => {
    expect(isLikelyShort(video('a', { title: 'Wow #shorts' }))).toBe(true);
    expect(isLikelyShort(video('b', { title: 'Funny shorts compilation' }))).toBe(true);
    expect(isLikelyShort(video('c', { title: 'Regular video' }))).toBe(false);
    expect(isLikelyShort(video('d', { durationSec: 0, title: 'Zero #shorts' }))).toBe(true);
  });

  it('orders classic shorts first and falls back to unknown durations, never known-long', () => {
    const bucket = [
      video('long-short', { durationSec: 150 }),
      video('classic', { durationSec: 45 }),
      video('unknown', { title: 'Mystery #shorts' }),
      video('too-long', { durationSec: 900 }),
    ];
    expect(filterShorts(bucket).map((v) => v.id)).toEqual(['classic', 'long-short', 'unknown']);
    // A route that omits durations must not blank the feed…
    expect(filterShorts([video('x'), video('y')]).map((v) => v.id)).toEqual(['x', 'y']);
    // …but known-long videos are still excluded from that fallback.
    expect(filterShorts([video('x', { durationSec: 900 }), video('y')]).map((v) => v.id)).toEqual(['y']);
    expect(filterShorts([])).toEqual([]);
  });
});

describe('short aspect / vertical preference', () => {
  it('classifies aspect from dimensions, unknown when absent', () => {
    expect(shortAspect(video('a', { width: 1080, height: 1920 }))).toBe('vertical');
    expect(shortAspect(video('b', { width: 1920, height: 1080 }))).toBe('landscape');
    expect(shortAspect(video('c', { width: 1080, height: 1080 }))).toBe('square');
    expect(shortAspect(video('d'))).toBe('unknown');
    expect(shortAspect(video('e', { width: 0, height: 1920 }))).toBe('unknown');
    expect(isVerticalShort(video('f', { isShort: true }))).toBe(true);
    expect(isVerticalShort(video('g', { width: 1920, height: 1080 }))).toBe(false);
  });

  it('flagged/vertical counts as a short; known-long never does', () => {
    expect(isLikelyShort(video('a', { isShort: true }))).toBe(true);
    expect(isLikelyShort(video('b', { width: 720, height: 1280 }))).toBe(true);
    expect(isLikelyShort(video('c', {
      isShort: true, durationSec: 900,
    }))).toBe(false);
    expect(isLikelyShort(video('d', {
      width: 720, height: 1280, isLive: true,
    }))).toBe(false);
  });

  it('drops known-landscape when anything else exists, never empties', () => {
    const landscape = video('land', {
      durationSec: 30, width: 1920, height: 1080,
    });
    const vertical = video('vert', {
      durationSec: 45, width: 1080, height: 1920,
    });
    const unknown = video('unk', { durationSec: 20 });
    expect(filterShorts([landscape, unknown, vertical]).map((v) => v.id))
      .toEqual(['vert', 'unk']);
    // All a route returned is landscape: keep it (aspect-fill crops).
    expect(filterShorts([landscape]).map((v) => v.id)).toEqual(['land']);
    expect(shortTier(vertical)).toBeLessThan(shortTier(unknown));
    expect(shortTier(landscape)).toBe(3);
  });

  it('shuffle keeps vertical shorts ahead of landscape/unknown tiers', () => {
    const bucket = [
      video('land', { durationSec: 30, width: 1920, height: 1080 }),
      video('unk1', { durationSec: 30 }),
      video('vert1', { durationSec: 30, width: 1080, height: 1920 }),
      video('unk2', { durationSec: 30 }),
      video('vert2', { durationSec: 30, isShort: true }),
    ];
    const feed = buildShortsFeed([bucket], { rng: () => 0 });
    // Landscape dropped (alternatives exist); verticals lead despite rng.
    expect(feed.map((v) => v.id).sort())
      .toEqual(['unk1', 'unk2', 'vert1', 'vert2']);
    expect(feed.slice(0, 2).map((v) => v.id).sort())
      .toEqual(['vert1', 'vert2']);
  });
});

describe('buildShortsFeed', () => {
  const short = (id: string) => video(id, { durationSec: 30 });

  it('interleaves buckets round-robin and de-dupes across them', () => {
    const feed = buildShortsFeed([
      [short('a1'), short('a2'), short('shared')],
      [short('b1'), short('shared'), short('b2')],
      [short('c1')],
    ]);
    expect(feed.map((v) => v.id)).toEqual(['a1', 'b1', 'c1', 'a2', 'shared', 'b2']);
  });

  it('honours excludeIds (load-more) and limit', () => {
    const buckets = [[short('a1'), short('a2')], [short('b1'), short('b2')]];
    expect(buildShortsFeed(buckets, { excludeIds: ['a1', 'b1'] }).map((v) => v.id))
      .toEqual(['a2', 'b2']);
    expect(buildShortsFeed(buckets, { limit: 3 }).map((v) => v.id)).toEqual(['a1', 'b1', 'a2']);
  });

  it('filters non-shorts out of every bucket and tolerates empty buckets', () => {
    expect(buildShortsFeed([[], [video('long', { durationSec: 900 })], [short('ok')]])
      .map((v) => v.id)).toEqual(['ok']);
    expect(buildShortsFeed([])).toEqual([]);
  });

  it('shuffles within buckets when an rng is supplied, keeping every video once', () => {
    const bucket = [short('a'), short('b'), short('c'), short('d')];
    const feed = buildShortsFeed([bucket], { rng: () => 0 });
    expect(feed.map((v) => v.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(feed.map((v) => v.id)).not.toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('reactions and stream picking', () => {
  it('toggles like/dislike, clearing on a repeat tap', () => {
    expect(toggleReaction({}, 'a', 'like')).toEqual({ a: 'like' });
    expect(toggleReaction({ a: 'like' }, 'a', 'like')).toEqual({});
    expect(toggleReaction({ a: 'like' }, 'a', 'dislike')).toEqual({ a: 'dislike' });
  });

  it('prefers the best muxed MP4, then HLS, else null (no silent video-only)', () => {
    const fmt = (url: string, extra: object) => ({
      url, mimeType: 'video/mp4', hasAudio: true, hasVideo: true, ...extra,
    });
    expect(pickShortStream({
      formats: [
        fmt('webm-muxed', { mimeType: 'video/webm', bitrate: 900_000 }),
        fmt('mp4-low', { bitrate: 300_000 }),
        fmt('mp4-high', { bitrate: 800_000 }),
        fmt('video-only', { hasAudio: false, bitrate: 5_000_000 }),
      ],
      hlsManifestUrl: 'hls',
    })).toBe('mp4-high');
    expect(pickShortStream({ formats: [fmt('v', { hasAudio: false })], hlsManifestUrl: 'hls' })).toBe('hls');
    // Proxied-route muxed beats a higher-bitrate WEB direct URL, and
    // Invidious HLS beats the legacy (iOS) HLS field.
    expect(pickShortStream({
      formats: [
        fmt('https://rr.googlevideo.com/v', { bitrate: 900_000, source: 'web' }),
        fmt('https://piped-proxy.example/v', { bitrate: 300_000, source: 'piped' }),
      ],
    })).toBe('https://piped-proxy.example/v');
    expect(pickShortStream({
      formats: [],
      hlsManifestUrl: 'https://manifest.googlevideo.com/hls.m3u8',
      manifests: [
        { url: 'https://manifest.googlevideo.com/hls.m3u8', kind: 'hls', source: 'ios' },
        { url: 'https://inv.example/hls.m3u8', kind: 'hls', source: 'invidious' },
      ],
    })).toBe('https://inv.example/hls.m3u8');
    expect(pickShortStream({ formats: [fmt('v', { hasAudio: false })] })).toBeNull();
    expect(pickShortStream({})).toBeNull();
  });

  it('builds share URLs', () => {
    expect(shortShareUrl('abc123')).toBe('https://www.youtube.com/shorts/abc123');
  });
});

describe('ShortsPage overlay contract', () => {
  // No DOM harness: assert the shipped CSS/template contract directly.
  const page = readFileSync(
    new URL('../src/ui/pages/ShortsPage.vue', import.meta.url), 'utf8');

  it('native video is full-bleed behind the WebView, not inset-shrunk', () => {
    expect(page).toContain('shortsNativeBounds');
    expect(page).not.toContain('shortsOverlayInsets');
    expect(page).toContain('.shorts-feed.is-native-behind { background: transparent; }');
  });

  it('clears html (not just body) so the boot background cannot cover it', () => {
    // index.html paints html,body opaque (--boot-bg); clearing only
    // body left html covering the behind-WebView video entirely.
    expect(page).toContain(
      ':global(html.tubora-shorts-native) { background: transparent; }');
    expect(page).toContain('html.tubora-shorts-native body');
    expect(page).toContain('html.tubora-shorts-native #app');
    expect(page).toContain('html.tubora-shorts-native .content');
  });

  it('sends visible bounds before load, not gated on first frame', () => {
    // Poster covers until the first frame; gating bounds on
    // nativeFrameReady left the overlay hidden when it arrived.
    expect(page).toContain('const show = Boolean(current && !customising.value');
    expect(page).not.toContain('!customising.value && nativeFrameReady.value');
  });

  it('claims/pauses the prior native owner on mount', () => {
    expect(page).toContain('nativeToken = claimNativePlaybackOwnership();');
    expect(page).toContain('void TuboraNativePlayer.pause()');
  });

  it('meta/progress/rail sit above the bottom nav, section = viewport', () => {
    expect(page).toContain(
      'bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 40px)');
    expect(page).toContain(
      'bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 22px)');
    expect(page).toContain(
      'bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 44px)');
    expect(page).toContain('height: 100%; scroll-snap-align: start');
    expect(page).not.toContain('height: 100dvh; scroll-snap-align');
  });

  it('channel is backfilled from details when search omitted it', () => {
    expect(page).toContain('backfillFromDetails(video, details)');
    expect(page).toContain('item.channelName = details.channelName');
  });
});

describe('last-good Shorts feed cache', () => {
  it('round-trips, dedupes and drops corrupt entries', async () => {
    const {
      loadShortsFeedCache, parseShortsFeedCache, saveShortsFeedCache,
    } = await import('../src/ui/shortsInterests');
    const store = new Map<string, string>();
    const storage: ShortsStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v); },
    };
    saveShortsFeedCache([video('a'), video('b')], storage);
    expect(loadShortsFeedCache(storage).map((v) => v.id)).toEqual(['a', 'b']);
    expect(parseShortsFeedCache([
      { id: 'x', title: 'X' }, { id: 'x', title: 'dupe' },
      { id: '', title: 'no id' }, 'junk', null,
    ]).map((v) => v.id)).toEqual(['x']);
    expect(parseShortsFeedCache('nope')).toEqual([]);
    saveShortsFeedCache([], storage); // empty never clobbers last good
    expect(loadShortsFeedCache(storage)).toHaveLength(2);
  });
});
