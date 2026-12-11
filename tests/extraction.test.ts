import { describe, expect, it, vi } from 'vitest';
import {
  BlockedError, ExtractionService, applyProxy, backoffDelay, detectBlock,
  fetchDeArrow, fetchSponsorSegments, healthScore, parseCountText,
  parseDurationText, parseInvidiousVideo, parsePipedVideo,
} from '../src/core/extraction';
import { defaultSettings, type AppSettings } from '../src/core/types';

const settings = (patch: Partial<AppSettings> = {}): AppSettings =>
  ({ ...defaultSettings, deArrow: false, ...patch });
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe('detectBlock', () => {
  it('flags 403/429 and bot-check text', () => {
    expect(detectBlock(403)).toBe(true);
    expect(detectBlock(429)).toBe(true);
    expect(detectBlock(200, "Sign in to confirm you're not a bot")).toBe(true);
    expect(detectBlock(400, 'unusual traffic from your network')).toBe(true);
  });
  it('does not flag normal responses', () => {
    expect(detectBlock(200, '{"items":[]}')).toBe(false);
    expect(detectBlock(404, 'not found')).toBe(false);
    expect(detectBlock(500, 'internal error')).toBe(false);
  });
});

describe('healthScore / backoffDelay / applyProxy', () => {
  it('scores neutral, healthy and failing routes', () => {
    expect(healthScore({ successes: 0, failures: 0, consecutiveFailures: 0 })).toBe(50);
    expect(healthScore({ successes: 10, failures: 0, consecutiveFailures: 0, avgLatencyMs: 200 }))
      .toBeGreaterThan(90);
    expect(healthScore({ successes: 0, failures: 5, consecutiveFailures: 5, avgLatencyMs: 4000 }))
      .toBeLessThan(10);
  });
  it('backoff grows exponentially, caps, and jitters within bounds', () => {
    expect(backoffDelay(0, 400, 8000, () => 1)).toBe(400);
    expect(backoffDelay(2, 400, 8000, () => 1)).toBe(1600);
    expect(backoffDelay(20, 400, 8000, () => 1)).toBe(8000);
    expect(backoffDelay(0, 400, 8000, () => 0)).toBe(200);
  });
  it('applies proxy conventions', () => {
    expect(applyProxy('https://a.b/c', '')).toBe('https://a.b/c');
    expect(applyProxy('https://a.b/c', 'https://p.example/?url='))
      .toBe('https://p.example/?url=https%3A%2F%2Fa.b%2Fc');
    expect(applyProxy('https://a.b/c', 'https://p.example/{url}'))
      .toBe('https://p.example/https%3A%2F%2Fa.b%2Fc');
    expect(applyProxy('https://a.b/c', 'https://p.example'))
      .toBe('https://p.example/?url=https%3A%2F%2Fa.b%2Fc');
  });
  it('parses duration and count text', () => {
    expect(parseDurationText('1:02:03')).toBe(3723);
    expect(parseDurationText('4:20')).toBe(260);
    expect(parseDurationText('live')).toBeUndefined();
    expect(parseCountText('1.2M views')).toBe(1_200_000);
    expect(parseCountText('3,456 views')).toBe(3456);
  });
});

describe('instance parsers', () => {
  it('parses an Invidious video with muxed + adaptive formats', () => {
    const d = parseInvidiousVideo({
      videoId: 'abc', title: 'T', author: 'Chan', authorId: 'UC1',
      lengthSeconds: 61, viewCount: 10, likeCount: 2, description: 'd',
      formatStreams: [{ url: 'https://x/mux', type: 'video/mp4', qualityLabel: '360p', bitrate: '500000' }],
      adaptiveFormats: [
        { url: 'https://x/v', type: 'video/webm', qualityLabel: '720p', bitrate: '1000000' },
        { url: 'https://x/a', type: 'audio/mp4', bitrate: '128000' },
      ],
      captions: [{ label: 'English', language_code: 'en', url: '/api/v1/captions/abc?label=English' }],
      dashUrl: '/api/v1/manifest/dash/id/abc',
      recommendedVideos: [{ videoId: 'def', title: 'R', author: 'C2', authorId: 'UC2' }],
    }, 'https://inv.example');
    expect(d.formats).toHaveLength(3);
    expect(d.formats[0]).toMatchObject({ hasAudio: true, hasVideo: true });
    expect(d.formats[2]).toMatchObject({ hasAudio: true, hasVideo: false, audioOnly: true });
    expect(d.captions[0].baseUrl).toBe('https://inv.example/api/v1/captions/abc?label=English');
    expect(d.dashManifestUrl).toContain('inv.example');
    expect(d.related[0].id).toBe('def');
  });
  it('parses a Piped video, honouring videoOnly', () => {
    const d = parsePipedVideo({
      title: 'T', uploader: 'Chan', uploaderUrl: '/channel/UC1', duration: 30,
      videoStreams: [{ url: 'https://x/v', mimeType: 'video/mp4', quality: '720p', videoOnly: true }],
      audioStreams: [{ url: 'https://x/a', mimeType: 'audio/mp4', bitrate: 128000 }],
      subtitles: [{ url: 'https://x/s.vtt', name: 'English', code: 'en' }],
      relatedStreams: [{ url: '/watch?v=xyz', title: 'R', uploaderName: 'C2', type: 'stream' }],
    }, 'abc');
    expect(d.id).toBe('abc');
    expect(d.channelId).toBe('UC1');
    expect(d.formats[0]).toMatchObject({ hasVideo: true, hasAudio: false });
    expect(d.formats[1]).toMatchObject({ audioOnly: true });
    expect(d.related[0].id).toBe('xyz');
  });
});

describe('SponsorBlock / DeArrow helpers', () => {
  it('fetches and sorts segments, fails gracefully', async () => {
    const fetchFn = vi.fn(async () => jsonRes([
      { category: 'sponsor', segment: [30, 45], UUID: 'u1', actionType: 'skip' },
      { category: 'intro', segment: [0, 5] },
      { category: 'bad', segment: [9, 9] },
    ])) as unknown as typeof fetch;
    const segs = await fetchSponsorSegments('abc', { fetchFn });
    expect(segs.map((s) => s.category)).toEqual(['intro', 'sponsor']);
    const failing = vi.fn(async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await fetchSponsorSegments('abc', { fetchFn: failing })).toEqual([]);
    expect(await fetchDeArrow('abc', { fetchFn: failing }))
      .toEqual({ title: null, thumbnailTime: null });
  });
  it('reads DeArrow branding', async () => {
    const fetchFn = vi.fn(async () => jsonRes({
      titles: [{ title: 'Calm title', locked: false }],
      thumbnails: [{ timestamp: 12 }],
    })) as unknown as typeof fetch;
    expect(await fetchDeArrow('abc', { fetchFn }))
      .toEqual({ title: 'Calm title', thumbnailTime: 12 });
  });
});

describe('ExtractionService ladder', () => {
  it('falls over local block -> Invidious and records health', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      expect(url).toContain('inv.example/api/v1/videos/abc');
      return jsonRes({
        videoId: 'abc', title: 'Via Invidious', author: 'C', authorId: 'UC1',
        formatStreams: [{ url: 'https://x/mux', type: 'video/mp4' }],
      });
    }) as unknown as typeof fetch;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn,
      sleep: async () => undefined,
      poTokenProvider: { name: 'null', getToken: async () => null },
      createInnertube: async () => {
        throw new Error("Sign in to confirm you're not a bot (403)");
      },
    });
    const details = await service.getVideo('abc');
    expect(details.title).toBe('Via Invidious');
    expect(details.formats).toHaveLength(1);
    expect(service.routeHealth()['invidious:https://inv.example'].successes).toBe(1);
  });

  it('throws BlockedError with routesTried + guidance when everything is blocked', async () => {
    const fetchFn = vi.fn(async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn,
      sleep: async () => undefined,
      poTokenProvider: { name: 'null', getToken: async () => null },
      createInnertube: async () => { throw new Error('403 bot check'); },
    });
    const err = await service.search('cats').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BlockedError);
    const blocked = err as BlockedError;
    expect(blocked.routesTried.some((r) => r.route === 'invidious')).toBe(true);
    expect(blocked.routesTried.some((r) => r.route === 'piped')).toBe(true);
    expect(blocked.guidance).toMatch(/proxy|instances/i);
  });

  it('applies the proxy setting to instance routes', async () => {
    const seen: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      seen.push(url);
      return jsonRes([]);
    }) as unknown as typeof fetch;
    const service = new ExtractionService({
      getSettings: () => settings({
        proxyUrl: 'https://proxy.example/?url=',
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn,
      sleep: async () => undefined,
      poTokenProvider: { name: 'null', getToken: async () => null },
      createInnertube: async () => { throw new Error('offline'); },
    });
    await service.getTrending();
    expect(seen[0]).toContain('https://proxy.example/?url=');
    expect(decodeURIComponent(seen[0].split('?url=')[1]))
      .toContain('inv.example/api/v1/trending');
  });
});
