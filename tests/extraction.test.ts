import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_INVIDIOUS_INSTANCES, BUILTIN_PIPED_INSTANCES, BlockedError,
  DEARROW_TIMEOUT_MS, ExtractionError, ExtractionService, applyProxy,
  backoffDelay, cardThumbnailUrl, createNativeFetch, dashManifestDataUrl,
  detectBlock, fetchDeArrow, fetchSponsorSegments, formatRouteAttempt,
  hasPotHls, healthScore, mergeInstances, isProxiedStreamUrl,
  mergeVideoDetails, parseCountText, parseDurationText,
  parseByteRange, parseInvidiousInstances, parseInvidiousSummary, parseInvidiousVideo,
  parsePipedSummary, parsePipedVideo, resolveExtractionFetch,
  SPONSORBLOCK_TIMEOUT_MS, stripHtmlDescription,
  type NativeHttpClient,
} from '../src/core/extraction';
import { routesTriedOf } from '../src/stores/services';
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
      // Enrichment may also probe Piped for a proxied muxed format.
      if (!url.includes('inv.example')) return new Response('down', { status: 500 });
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
    // Ladder win + background-enrichment probe both recorded.
    expect(service.routeHealth()['invidious:https://inv.example'].successes).toBe(2);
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
      return jsonRes([{ videoId: 'abc', title: 'T', author: 'C', authorId: 'UC1' }]);
    }) as unknown as typeof fetch;
    const service = new ExtractionService({
      getSettings: () => settings({
        proxyUrl: 'https://proxy.example/?url=',
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: { name: 'null', getToken: async () => null },
      createInnertube: async () => { throw new Error('offline'); },
    });
    await service.getTrending();
    expect(seen[0]).toContain('https://proxy.example/?url=');
    expect(decodeURIComponent(seen[0].split('?url=')[1]))
      .toContain('inv.example/api/v1/trending');
  });
});

describe('instance defaults, discovery parsing, route formatting', () => {
  it('falls back to built-in defaults when stored lists are empty', () => {
    expect(mergeInstances([], BUILTIN_INVIDIOUS_INSTANCES))
      .toEqual([...BUILTIN_INVIDIOUS_INSTANCES]);
    expect(mergeInstances(undefined, BUILTIN_PIPED_INSTANCES))
      .toEqual([...BUILTIN_PIPED_INSTANCES]);
    expect(BUILTIN_INVIDIOUS_INSTANCES[0]).toBe('https://yt.chocolatemoo53.com');
    expect(BUILTIN_PIPED_INSTANCES[0]).toBe('https://pipedapi.ducks.party');
  });
  it('keeps user instances first and de-duplicates defaults', () => {
    expect(mergeInstances(
      ['https://inv.example/', 'https://yt.chocolatemoo53.com'],
      BUILTIN_INVIDIOUS_INSTANCES,
    )).toEqual([
      'https://inv.example',
      'https://yt.chocolatemoo53.com',
    ]);
    // Dead former defaults are filtered even from stored user lists.
    expect(mergeInstances(
      ['https://inv.nadeko.net', 'https://invidious.nerdvpn.de'],
      BUILTIN_INVIDIOUS_INSTANCES,
    )).toEqual(['https://yt.chocolatemoo53.com']);
    expect(mergeInstances(
      ['https://pipedapi.kavin.rocks'], BUILTIN_PIPED_INSTANCES,
    )).toEqual(['https://pipedapi.ducks.party']);
    expect(BUILTIN_INVIDIOUS_INSTANCES).toEqual(['https://yt.chocolatemoo53.com']);
    expect(BUILTIN_PIPED_INSTANCES).toEqual(['https://pipedapi.ducks.party']);
    expect(defaultSettings.invidiousInstances)
      .toEqual(['https://yt.chocolatemoo53.com']);
    expect(defaultSettings.pipedInstances)
      .toEqual(['https://pipedapi.ducks.party']);
    expect(mergeInstances(['not a url', ''], BUILTIN_PIPED_INSTANCES))
      .toEqual([...BUILTIN_PIPED_INSTANCES]);
  });
  it('parses api.invidious.io tuples, https + api only, CORS first', () => {
    const parsed = parseInvidiousInstances([
      ['a.example', { type: 'https', api: true, cors: false, uri: 'https://a.example' }],
      ['b.example', { type: 'https', api: true, cors: true, uri: 'https://b.example' }],
      ['c.example', { type: 'https', api: false, cors: true, uri: 'https://c.example' }],
      ['d.example', { type: 'onion', api: true, cors: true, uri: 'http://d.onion' }],
      'garbage',
    ]);
    expect(parsed).toEqual(['https://b.example', 'https://a.example']);
    expect(parseInvidiousInstances(null)).toEqual([]);
  });
  it('formats route attempts for humans, never [object Object]', () => {
    expect(formatRouteAttempt({
      route: 'local', target: 'WEB', ok: false, error: 'HTTP 400 from www.youtube.com: bad',
    })).toBe('Local (WEB) — HTTP 400 — bad');
    expect(formatRouteAttempt({
      route: 'invidious', target: 'https://yt.chocolatemoo53.com', ok: false,
      error: 'HTTP 403 from yt.chocolatemoo53.com: Endpoint disabled',
    })).toBe('Invidious yt.chocolatemoo53.com — Endpoint disabled');
    expect(formatRouteAttempt({
      route: 'piped', target: 'https://pipedapi.ducks.party', ok: false,
      skipped: true, error: 'circuit open',
    })).toBe('Piped pipedapi.ducks.party (cooling down, skipped)');
    expect(formatRouteAttempt({
      route: 'local', target: 'TVHTML5', ok: false, empty: true,
      error: 'returned no results',
    })).toBe('Local (TVHTML5) — returned no results');
    const lines = routesTriedOf({
      routesTried: [
        { route: 'local', target: 'WEB', ok: false, error: 'HTTP 400' },
        { route: 'local', target: 'WEB', ok: false, error: 'HTTP 400' },
      ],
    });
    expect(lines).toEqual(['Local (WEB) — HTTP 400']);
    expect(lines.join(' ')).not.toContain('[object Object]');
  });
  it('wraps a DASH manifest as a base64 data URL', () => {
    const url = dashManifestDataUrl('<MPD>café</MPD>');
    expect(url.startsWith('data:application/dash+xml;base64,')).toBe(true);
    const decoded = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
    expect(decoded).toBe('<MPD>café</MPD>');
  });
});

describe('native fetch adapter (CapacitorHttp)', () => {
  it('maps Request method/headers/body and builds a real Response', async () => {
    const seen: Parameters<NativeHttpClient['request']>[0][] = [];
    const http: NativeHttpClient = {
      request: async (options) => {
        seen.push(options);
        return {
          data: { ok: true }, status: 201,
          headers: { 'x-reply': 'yes' }, url: 'https://www.youtube.com/final',
        };
      },
    };
    const nativeFetch = createNativeFetch(http);
    const res = await nativeFetch(new Request('https://www.youtube.com/youtubei/v1/search', {
      method: 'POST',
      headers: { 'x-client': 'WEB', 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'cats' }),
    }), { headers: { 'x-extra': '1' } });
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('https://www.youtube.com/youtubei/v1/search');
    expect(seen[0].data).toBe(JSON.stringify({ query: 'cats' }));
    expect(seen[0].headers).toMatchObject({
      'x-client': 'WEB', 'content-type': 'application/json', 'x-extra': '1',
    });
    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(res.headers.get('x-reply')).toBe('yes');
    expect(res.url).toBe('https://www.youtube.com/final');
    expect(await res.json()).toEqual({ ok: true });
  });
  it('passes string bodies/data through and preserves error status', async () => {
    const http: NativeHttpClient = {
      request: async () => ({
        data: 'Endpoint disabled', status: 403, headers: {},
        url: 'https://inv.example/api/v1/search',
      }),
    };
    const res = await createNativeFetch(http)('https://inv.example/api/v1/search?q=x');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Endpoint disabled');
  });
  it('rejects promptly on abort', async () => {
    const http: NativeHttpClient = {
      request: () => new Promise(() => undefined), // native call hangs
    };
    const ctrl = new AbortController();
    const pending = createNativeFetch(http)('https://inv.example/', { signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('resolveExtractionFetch prefers injected fetch, then native, then platform', async () => {
    const injected = (async () => new Response('x')) as typeof fetch;
    expect(resolveExtractionFetch({ fetchFn: injected, isNativePlatform: () => true }))
      .toBe(injected);
    const http: NativeHttpClient = {
      request: async () => ({ data: 'native', status: 200, headers: {}, url: 'https://a.b/' }),
    };
    const nativeFetch = resolveExtractionFetch({
      nativeHttp: http, isNativePlatform: () => true,
    });
    expect(await (await nativeFetch('https://a.b/')).text()).toBe('native');
    const platform = resolveExtractionFetch({ isNativePlatform: () => false, electronBridge: null });
    expect(platform).not.toBe(fetch); // bound wrapper, never bare fetch (Illegal invocation)
    expect(typeof platform).toBe('function');
  });
});

describe('ExtractionService ladder recovery', () => {
  const noToken = { name: 'null', getToken: async () => null };
  const invItem = [{ videoId: 'abc', title: 'T', author: 'C', authorId: 'UC1' }];

  it('empty local search falls through to Invidious', async () => {
    let localSearches = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => jsonRes(invItem)) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        search: async () => { localSearches += 1; return { videos: [], results: [] }; },
      })) as never,
    });
    const videos = await service.search('cats');
    expect(videos.map((v) => v.id)).toEqual(['abc']);
    expect(localSearches).toBe(2); // two local clients tried, both empty
  });

  it('returns [] when every route answers empty, errors when routes hard-fail', async () => {
    const emptyService = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async (url: string) => jsonRes(
        url.includes('piped') ? { items: [] } : [])) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        search: async () => ({ videos: [], results: [] }),
      })) as never,
    });
    expect(await emptyService.search('nothingmatches')).toEqual([]);

    const failingService = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => jsonRes([])) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: async () => { throw new Error('HTTP 400 from www.youtube.com'); },
    });
    const err = await failingService.search('cats').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    expect((err as Error).message).toContain('Local (WEB)');
    expect((err as Error).message).toContain('returned no results');
    expect((err as Error).message).not.toContain('no routes');
  });

  it('uses built-in defaults when stored instance lists are empty', async () => {
    const seen: string[] = [];
    const service = new ExtractionService({
      getSettings: () => settings({ invidiousInstances: [], pipedInstances: [] }),
      fetchFn: (async (url: string) => {
        seen.push(url);
        return url.includes('yt.chocolatemoo53.com')
          ? jsonRes(invItem) : new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: async () => { throw new Error('offline'); },
    });
    expect((await service.search('cats')).map((v) => v.id)).toEqual(['abc']);
    expect(seen[0]).toContain('yt.chocolatemoo53.com/api/v1/search');
  });

  it('discovers Invidious instances after configured ones fail', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://dead.example'], pipedInstances: [],
      }),
      fetchFn: (async (url: string) => {
        if (url.includes('api.invidious.io')) {
          return jsonRes([
            ['good.example', {
              type: 'https', api: true, cors: true, uri: 'https://good.example',
            }],
            ['noapi.example', {
              type: 'https', api: false, cors: true, uri: 'https://noapi.example',
            }],
          ]);
        }
        if (url.includes('good.example')) return jsonRes(invItem);
        return new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      poTokenProvider: noToken,
      createInnertube: async () => { throw new Error('offline'); },
    });
    expect((await service.search('cats')).map((v) => v.id)).toEqual(['abc']);
  });

  it('half-opens when every route circuit is open instead of "no routes"', async () => {
    let fetchCalls = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async () => {
        fetchCalls += 1;
        return new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      now: () => 1_000_000, // frozen clock: cooldowns never expire
      circuitThreshold: 1,
      circuitCooldownMs: 60_000,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: async () => { throw new Error('offline'); },
    });
    // Drive every local client + instance into circuit-open state.
    for (let i = 0; i < 3; i += 1) {
      await service.search('cats').catch(() => undefined);
    }
    const callsBefore = fetchCalls;
    const err = await service.search('cats').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    // Half-open: instance routes were actually attempted again, not skipped.
    expect(fetchCalls).toBeGreaterThan(callsBefore);
    const attempts = (err as ExtractionError).routesTried;
    expect(attempts.some((a) => a.route === 'invidious' && !a.skipped)).toBe(true);
    expect(attempts.some((a) => a.route === 'local' && !a.skipped)).toBe(true);
    expect((err as Error).message).not.toContain('no routes');
    expect((err as Error).message).toContain('Invidious inv.example');
  });

  it('generates a DASH manifest for adaptive-only local formats', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({ invidiousInstances: [], pipedInstances: [] }),
      fetchFn: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: { id: 'abc', title: 'T', channel_id: 'UC1', author: 'C' },
          streaming_data: {
            formats: [],
            adaptive_formats: [
              {
                url: 'https://x/v', mime_type: 'video/mp4', quality_label: '720p',
                bitrate: 1_000_000, has_audio: false, has_video: true,
              },
              {
                url: 'https://x/a', mime_type: 'audio/mp4',
                bitrate: 128_000, has_audio: true, has_video: false,
              },
            ],
          },
          captions: { caption_tracks: [] },
          watch_next_feed: [],
          toDash: async () => '<MPD>manifest</MPD>',
        }),
      })) as never,
    });
    const details = await service.getVideo('abc');
    expect(details.formats).toHaveLength(2);
    expect(details.dashManifestUrl).toBe(dashManifestDataUrl('<MPD>manifest</MPD>'));
  });
});

describe('description merge / enrichment / cache / comments fallthrough', () => {
  const noToken = { name: 'null', getToken: async () => null };

  it('strips descriptionHtml and uses it when description is empty', () => {
    expect(stripHtmlDescription('Line one<br>Line <a href="https://x.example">link</a> &amp; more'))
      .toContain('Line one\nLine link (https://x.example) & more');
    const d = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: '',
      descriptionHtml: 'Real description<br>second line',
      adaptiveFormats: [{ url: 'https://x/a', type: 'audio/mp4' }],
    }, 'https://inv.example');
    expect(d.description).toBe('Real description\nsecond line');
  });

  it('mergeVideoDetails keeps longest description and unions formats', () => {
    const base = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: '',
      adaptiveFormats: [{ url: 'https://rr.googlevideo.com/a', type: 'audio/mp4' }],
    }, 'https://inv.example');
    const extra = parsePipedVideo({
      title: 'T', description: 'Full description', duration: 61,
      videoStreams: [{ url: 'https://piped-proxy.example/mux', mimeType: 'video/mp4', quality: '360p', videoOnly: false }],
      relatedStreams: [{ url: '/watch?v=xyz', title: 'R', type: 'stream' }],
    }, 'abc');
    const merged = mergeVideoDetails(base, extra);
    expect(merged.description).toBe('Full description');
    expect(merged.formats).toHaveLength(2);
    expect(merged.durationSec).toBe(61);
    expect(merged.related).toHaveLength(1);
    expect(isProxiedStreamUrl('https://piped-proxy.example/mux')).toBe(true);
    expect(isProxiedStreamUrl('https://rr1---sn.googlevideo.com/v')).toBe(false);
    expect(isProxiedStreamUrl('https://player.odycdn.com/v.mp4')).toBe(false);
  });

  it('local WEB details are enriched with Piped proxied muxed + description, then cached', async () => {
    let pipedCalls = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async (url: string) => {
        if (url.includes('piped.example/streams/abc')) {
          pipedCalls += 1;
          return jsonRes({
            title: 'T', description: 'Piped description', duration: 61,
            videoStreams: [{
              url: 'https://piped-proxy.example/mux', mimeType: 'video/mp4',
              quality: '360p', videoOnly: false,
            }],
            audioStreams: [], relatedStreams: [],
          });
        }
        return new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: {
            id: 'abc', title: 'T', channel_id: 'UC1', author: 'C',
            duration: 61, short_description: '',
          },
          secondary_info: { description: { text: 'Local secondary description' } },
          streaming_data: {
            formats: [{
              url: 'https://rr.googlevideo.com/mux18', mime_type: 'video/mp4',
              quality_label: '360p', has_audio: true, has_video: true,
            }],
            adaptive_formats: [],
          },
          captions: { caption_tracks: [] },
          watch_next_feed: [],
        }),
        getBasicInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: { id: 'abc', title: 'T', duration: 61, short_description: '' },
          streaming_data: {
            formats: [],
            adaptive_formats: [{
              url: 'https://rr.googlevideo.com/a140', mime_type: 'audio/mp4',
              has_audio: true, has_video: false, bitrate: 128_000,
            }],
            hls_manifest_url: 'https://manifest.googlevideo.com/hls/index.m3u8',
          },
          captions: { caption_tracks: [] },
        }),
      })) as never,
    });
    const details = await service.getVideo('abc');
    // iOS streams + HLS merged into the local route.
    expect(details.hlsManifestUrl).toContain('manifest.googlevideo.com');
    expect(details.formats.some((f) => f.url.includes('a140'))).toBe(true);
    // Secondary-info description beats empty short_description; Piped
    // proxied muxed merged by enrichment.
    expect(details.description).toBe('Local secondary description');
    expect(details.formats.some((f) => f.url.includes('piped-proxy'))).toBe(true);
    expect(pipedCalls).toBe(1);
    // Cache: second open does not re-run enrichment/ladder.
    const again = await service.getVideo('abc');
    expect(again).toBe(details);
    expect(pipedCalls).toBe(1);
    service.clearVideoCache();
    await service.getVideo('abc');
    expect(pipedCalls).toBe(2);
  });

  it('empty local comments fall through to Invidious; all-empty returns []', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async (url: string) => {
        expect(url).toContain('inv.example/api/v1/comments/abc');
        return jsonRes({
          comments: [{
            commentId: 'c1', author: '@someone', content: 'Great video',
            likeCount: 42, publishedText: '2 days ago', authorThumbnails: [],
          }],
        });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });
    const comments = await service.getComments('abc');
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ author: '@someone', text: 'Great video' });

    const emptyService = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async () => jsonRes({ comments: [] })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });
    expect(await emptyService.getComments('abc')).toEqual([]);
  });
});

describe('stream source tagging / diversity (v0.1.6 playback)', () => {
  const noToken = { name: 'null', getToken: async () => null };

  it('tags Invidious formats + HLS/DASH manifests with their route', () => {
    const d = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: 'd',
      formatStreams: [],
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/v?itag=251', type: 'audio/webm; codecs="opus"',
        bitrate: '160000', itag: '251',
      }],
      hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
      dashUrl: '/api/manifest/dash/id/abc',
    }, 'https://yt.chocolatemoo53.com');
    expect(d.formats[0]).toMatchObject({ source: 'invidious', itag: 251 });
    expect(d.manifests).toEqual([
      {
        url: 'https://yt.chocolatemoo53.com/api/manifest/hls_variant/id/abc/index.m3u8',
        kind: 'hls', source: 'invidious',
      },
      {
        url: 'https://yt.chocolatemoo53.com/api/manifest/dash/id/abc',
        kind: 'dash', source: 'invidious',
      },
    ]);
  });

  it('tags Piped proxied formats + manifests with their route', () => {
    const d = parsePipedVideo({
      title: 'T', description: 'd', duration: 61,
      videoStreams: [{
        url: 'https://piped-proxy.example/v?itag=18', mimeType: 'video/mp4',
        quality: '360p', videoOnly: false,
      }],
      audioStreams: [],
      hls: 'https://piped-proxy.example/hls.m3u8',
    }, 'abc');
    expect(d.formats[0]).toMatchObject({ source: 'piped', itag: 18 });
    expect(d.manifests?.[0]).toMatchObject({ kind: 'hls', source: 'piped' });
  });

  it('merge dedupes itag+source but keeps same itag from other routes', () => {
    const base = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: 'd',
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/a?itag=140&route=inv',
        type: 'audio/mp4', itag: 140,
      }],
      hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
    }, 'https://inv.example');
    const extra = {
      ...base,
      formats: [
        { // same itag, iOS route: a diversifying URL, must survive
          url: 'https://rr.googlevideo.com/a?itag=140&route=ios',
          mimeType: 'audio/mp4', hasAudio: true, hasVideo: false,
          source: 'ios' as const, itag: 140,
          headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
        },
        { // same itag + same route as base: duplicate, dropped
          url: 'https://rr.googlevideo.com/a?itag=140&route=inv2',
          mimeType: 'audio/mp4', hasAudio: true, hasVideo: false,
          source: 'invidious' as const, itag: 140,
        },
      ],
      manifests: [{
        url: 'https://manifest.googlevideo.com/hls/index.m3u8',
        kind: 'hls' as const, source: 'ios' as const,
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      }],
      hlsManifestUrl: 'https://manifest.googlevideo.com/hls/index.m3u8',
    };
    const merged = mergeVideoDetails(base, extra);
    expect(merged.formats.map((f) => f.source)).toEqual(['invidious', 'ios']);
    // Both HLS routes survive; legacy field points at iOS HLS.
    expect(merged.manifests?.filter((m) => m.kind === 'hls')
      .map((m) => m.source).sort()).toEqual(['invidious', 'ios']);
    expect(merged.hlsManifestUrl).toContain('manifest.googlevideo.com');
  });

  it('local iOS formats/HLS are tagged ios with the iOS UA header', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: [], pipedInstances: [],
      }),
      fetchFn: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichVideo: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: {
            id: 'abc', title: 'T', channel_id: 'UC1', author: 'C',
            duration: 61, short_description: 'd',
          },
          secondary_info: { description: { text: 'd' } },
          streaming_data: {
            formats: [{
              url: 'https://rr.googlevideo.com/mux?itag=18',
              mime_type: 'video/mp4', quality_label: '360p', itag: 18,
              has_audio: true, has_video: true,
            }],
            adaptive_formats: [],
          },
          captions: { caption_tracks: [] },
          watch_next_feed: [{ id: 'xyz' }],
        }),
        getBasicInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: { id: 'abc', title: 'T', duration: 61 },
          streaming_data: {
            formats: [],
            adaptive_formats: [{
              url: 'https://rr.googlevideo.com/a?itag=140',
              mime_type: 'audio/mp4', itag: 140,
              has_audio: true, has_video: false, bitrate: 131_000,
            }],
            hls_manifest_url: 'https://manifest.googlevideo.com/hls/index.m3u8',
          },
          captions: { caption_tracks: [] },
        }),
      })) as never,
    });
    const details = await service.getVideo('abc');
    const iosAudio = details.formats.find((f) => f.itag === 140);
    expect(iosAudio?.source).toBe('ios');
    expect(iosAudio?.headers?.['User-Agent'])
      .toContain('com.google.ios.youtube');
    expect(details.formats.find((f) => f.itag === 18)?.source).toBe('web');
    expect(details.manifests?.find((m) => m.kind === 'hls'))
      .toMatchObject({ source: 'ios' });
    expect(details.manifests?.find((m) => m.kind === 'hls')
      ?.headers?.['User-Agent']).toContain('com.google.ios.youtube');
  });

  it('enriches for Invidious HLS even when everything else exists', async () => {
    // Piped wins the ladder with description + proxied muxed + audio +
    // related all present — the old needs-check skipped enrichment.
    // Invidious failed during the ladder but answers on enrichment;
    // its HLS route must still be fetched for playback diversity.
    let invidiousCalls = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async (url: string) => {
        if (url.includes('inv.example/api/v1/videos/abc')) {
          invidiousCalls += 1;
          if (invidiousCalls === 1) return new Response('down', { status: 500 });
          return jsonRes({
            videoId: 'abc', title: 'T', description: 'd',
            adaptiveFormats: [{
              url: 'https://rr.googlevideo.com/a?itag=251',
              type: 'audio/webm; codecs="opus"', itag: 251,
            }],
            hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
            recommendedVideos: [],
          });
        }
        if (url.includes('piped.example/streams/abc')) {
          return jsonRes({
            title: 'T', description: 'Full description', duration: 61,
            videoStreams: [{
              url: 'https://piped-proxy.example/mux?itag=18',
              mimeType: 'video/mp4', quality: '360p', videoOnly: false,
            }],
            audioStreams: [{
              url: 'https://piped-proxy.example/a?itag=140',
              mimeType: 'audio/mp4', bitrate: 131_000,
            }],
            relatedStreams: [{
              url: '/watch?v=xyz', title: 'R', type: 'stream',
            }],
          });
        }
        return new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => { throw new Error('local down'); },
        getBasicInfo: async () => { throw new Error('local down'); },
      })) as never,
    });
    const details = await service.getVideo('abc');
    expect(invidiousCalls).toBe(2); // ladder attempt + enrichment
    expect(details.manifests?.some(
      (m) => m.kind === 'hls' && m.source === 'invidious')).toBe(true);
    expect(details.formats.some((f) => f.source === 'piped')).toBe(true);
  });

  it('getVideo force bypasses the cache and remints URLs', async () => {
    let mints = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: [], pipedInstances: [],
      }),
      fetchFn: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichVideo: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => {
          mints += 1;
          return {
            playability_status: { status: 'OK' },
            basic_info: {
              id: 'abc', title: 'T', channel_id: 'UC1', author: 'C',
              duration: 61, short_description: 'd',
            },
            secondary_info: { description: { text: 'd' } },
            streaming_data: {
              formats: [{
                url: `https://rr.googlevideo.com/mux?itag=18&mint=${mints}`,
                mime_type: 'video/mp4', quality_label: '360p', itag: 18,
                has_audio: true, has_video: true,
              }],
              adaptive_formats: [],
            },
            captions: { caption_tracks: [] },
            watch_next_feed: [],
          };
        },
        getBasicInfo: async () => null,
      })) as never,
    });
    const first = await service.getVideo('abc');
    const cached = await service.getVideo('abc');
    expect(cached).toBe(first);
    expect(mints).toBe(1);
    const fresh = await service.getVideo('abc', { force: true });
    expect(mints).toBe(2);
    expect(fresh.formats[0].url).toContain('mint=2');
  });
});

describe('pot provenance at extraction (v0.1.7)', () => {
  const noToken = { name: 'null', getToken: async () => null };

  it('tags pot-bearing Invidious formats and propagates pot to its HLS', () => {
    const d = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: 'd',
      formatStreams: [{
        url: 'https://rr.googlevideo.com/v?itag=18&c=VISIONOS&pot=TOKEN',
        type: 'video/mp4', qualityLabel: '360p', itag: '18',
      }],
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/v?itag=251&c=VISIONOS&pot=TOKEN',
        type: 'audio/webm; codecs="opus"', bitrate: '160000', itag: '251',
      }, {
        url: 'https://rr.googlevideo.com/v?itag=140&c=IOS',
        type: 'audio/mp4', bitrate: '131000', itag: '140',
      }],
      hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
    }, 'https://yt.chocolatemoo53.com');
    expect(d.formats.map((f) => f.hasPotToken)).toEqual([true, true, undefined]);
    expect(d.manifests?.[0]).toMatchObject({
      kind: 'hls', source: 'invidious', hasPotToken: true,
    });
  });

  it('tags pot-bearing Piped formats; pot-less routes stay untagged', () => {
    const d = parsePipedVideo({
      title: 'T', description: 'd', duration: 61,
      videoStreams: [{
        url: 'https://piped-proxy.example/v?itag=18&pot=TOKEN',
        mimeType: 'video/mp4', quality: '360p', videoOnly: false,
      }],
      audioStreams: [{
        url: 'https://piped-proxy.example/a?itag=140',
        mimeType: 'audio/mp4', quality: '128kbps',
      }],
      hls: 'https://piped-proxy.example/hls.m3u8',
    }, 'abc');
    expect(d.formats[0].hasPotToken).toBe(true);
    expect(d.formats[1].hasPotToken).toBeUndefined();
    expect(d.manifests?.[0].hasPotToken).toBe(true);
  });

  it('merge upgrades a duplicate itag+route to the pot-bearing copy', () => {
    const base = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: 'd',
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/a?itag=140&c=IOS',
        type: 'audio/mp4', itag: 140,
      }],
      hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
    }, 'https://inv.example');
    const extra = parseInvidiousVideo({
      videoId: 'abc', title: 'T', description: 'd',
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/a?itag=140&c=VISIONOS&pot=TOKEN',
        type: 'audio/mp4', itag: 140,
      }],
      hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
    }, 'https://yt.chocolatemoo53.com');
    const merged = mergeVideoDetails(base, extra);
    expect(merged.formats).toHaveLength(1);
    expect(merged.formats[0].hasPotToken).toBe(true);
    expect(merged.formats[0].url).toContain('pot=TOKEN');
    // Legacy HLS field points at the pot-bearing Invidious HLS.
    expect(merged.hlsManifestUrl).toContain('yt.chocolatemoo53.com');
    expect(merged.manifests?.find(
      (m) => m.kind === 'hls' && m.url.includes('chocolatemoo'))?.hasPotToken)
      .toBe(true);
  });

  it('generated DASH uses iOS info toDash when WEB toDash throws', async () => {
    let webToDashCalls = 0;
    const service = new ExtractionService({
      getSettings: () => settings({ invidiousInstances: [], pipedInstances: [] }),
      fetchFn: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichVideo: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: {
            id: 'abc', title: 'T', channel_id: 'UC1', author: 'C',
            duration: 61, short_description: 'd',
          },
          streaming_data: {
            // WEB adaptive formats carry no usable URL (the live case):
            // no muxed, no HLS, and its toDash throws.
            formats: [],
            adaptive_formats: [{
              mime_type: 'video/mp4', quality_label: '720p',
              has_audio: false, has_video: true,
            }],
          },
          captions: { caption_tracks: [] },
          watch_next_feed: [],
          toDash: async () => {
            webToDashCalls += 1;
            throw new Error('format has no URL');
          },
        }),
        getBasicInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: { id: 'abc', title: 'T', duration: 61 },
          streaming_data: {
            formats: [],
            adaptive_formats: [
              {
                url: 'https://rr.googlevideo.com/v?itag=136',
                mime_type: 'video/mp4', quality_label: '720p',
                bitrate: 1_000_000, has_audio: false, has_video: true,
              },
              {
                url: 'https://rr.googlevideo.com/a?itag=140',
                mime_type: 'audio/mp4', bitrate: 131_000,
                has_audio: true, has_video: false,
              },
            ],
            // No iOS HLS/muxed: adaptive-only, generated DASH is the hatch.
          },
          captions: { caption_tracks: [] },
          toDash: async () => '<MPD>ios-manifest</MPD>',
        }),
      })) as never,
    });
    const details = await service.getVideo('abc');
    expect(details.dashManifestUrl)
      .toBe(dashManifestDataUrl('<MPD>ios-manifest</MPD>'));
    expect(details.manifests?.find((m) => m.kind === 'dash'))
      .toMatchObject({ source: 'ios' });
    // iOS was tried first and succeeded; WEB toDash never ran.
    expect(webToDashCalls).toBe(0);
  });
});

describe('v0.2.0 extraction perf', () => {
  const noToken = { name: 'null', getToken: async () => null };
  const localClient = () => ({
    session: {},
    getInfo: async () => ({
      playability_status: { status: 'OK' },
      basic_info: {
        id: 'abc', title: 'T', channel_id: 'UC1', author: 'C',
        duration: 61, short_description: 'd',
      },
      secondary_info: { description: { text: 'd' } },
      streaming_data: {
        formats: [{
          url: 'https://rr.googlevideo.com/mux?itag=18&c=IOS',
          mime_type: 'video/mp4', quality_label: '360p', itag: 18,
          has_audio: true, has_video: true,
        }],
        adaptive_formats: [{
          url: 'https://rr.googlevideo.com/a?itag=140&c=IOS',
          mime_type: 'audio/mp4', itag: 140,
          has_audio: true, has_video: false, bitrate: 131_000,
        }],
        hls_manifest_url: 'https://manifest.googlevideo.com/hls/index.m3u8',
      },
      captions: { caption_tracks: [] },
      watch_next_feed: [{
        video_id: 'xyz', title: 'Related',
        author: { id: 'UC2', name: 'C2' },
      }],
    }),
    getBasicInfo: async () => null,
  });
  const potInvidious = () => jsonRes({
    videoId: 'abc', title: 'T', description: 'd',
    adaptiveFormats: [{
      url: 'https://rr.googlevideo.com/a?itag=251&c=VISIONOS&pot=TOKEN',
      type: 'audio/webm; codecs="opus"', itag: 251,
    }],
    hlsUrl: '/api/manifest/hls_variant/id/abc/index.m3u8',
    recommendedVideos: [],
  });

  it('thumbnails prefer hq and rewrite maxres/sd on any host', () => {
    expect(cardThumbnailUrl('https://proxy.example/vi/abc/maxresdefault.jpg'))
      .toBe('https://proxy.example/vi/abc/hqdefault.jpg');
    expect(cardThumbnailUrl('https://i.ytimg.com/vi/abc/sddefault.jpg?x=1'))
      .toBe('https://i.ytimg.com/vi/abc/hqdefault.jpg?x=1');
    expect(cardThumbnailUrl('https://example.com/thumb.jpg'))
      .toBe('https://example.com/thumb.jpg');
    const inv = parseInvidiousSummary({
      videoId: 'abc', title: 'T',
      videoThumbnails: [
        { quality: 'maxresdefault', url: 'https://inv.example/vi/abc/maxresdefault.jpg' },
        { quality: 'high', url: 'https://inv.example/vi/abc/hqdefault.jpg' },
      ],
    }, 'https://inv.example');
    expect(inv?.thumbnail).toBe('https://inv.example/vi/abc/hqdefault.jpg');
    const piped = parsePipedSummary({
      url: '/watch?v=abc', title: 'T', type: 'stream',
      thumbnail: 'https://piped-proxy.example/vi/abc/maxresdefault.jpg',
    });
    expect(piped?.thumbnail)
      .toBe('https://piped-proxy.example/vi/abc/hqdefault.jpg');
  });

  it('SponsorBlock/DeArrow fetches have hard timeouts', async () => {
    expect(DEARROW_TIMEOUT_MS).toBe(800);
    expect(SPONSORBLOCK_TIMEOUT_MS).toBe(1_500);
    const hanging = vi.fn(
      () => new Promise<Response>(() => undefined),
    ) as unknown as typeof fetch;
    const started = Date.now();
    expect(await fetchDeArrow('abc', { fetchFn: hanging, timeoutMs: 30 }))
      .toEqual({ title: null, thumbnailTime: null });
    expect(await fetchSponsorSegments('abc', { fetchFn: hanging, timeoutMs: 30 }))
      .toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
    // The request carries an abort signal for well-behaved fetches.
    const seen: RequestInit[] = [];
    const ok = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return jsonRes([]);
    }) as unknown as typeof fetch;
    await fetchSponsorSegments('abc', { fetchFn: ok });
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('getVideo returns ladder details fast; enrichment retries once, merges into cache and notifies', async () => {
    let invCalls = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async (url: string) => {
        if (!url.includes('inv.example')) return new Response('down', { status: 500 });
        invCalls += 1;
        if (invCalls === 1) return new Response('flaky', { status: 500 });
        await new Promise((r) => { setTimeout(r, 60); });
        return potInvidious();
      }) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichGraceMs: 10,
      poTokenProvider: noToken,
      createInnertube: (async () => localClient()) as never,
    });
    const notified = new Promise<boolean>((resolve) => {
      service.onVideoEnriched((d) => resolve(hasPotHls(d)));
    });
    const started = Date.now();
    const details = await service.getVideo('abc');
    // Non-blocking: returned on ladder details, pot/HLS not yet landed.
    expect(Date.now() - started).toBeLessThan(55);
    expect(hasPotHls(details)).toBe(false);
    expect(service.enrichmentPending('abc')).toBe(true);
    await expect(notified).resolves.toBe(true);
    expect(invCalls).toBe(2); // one failure + one retry
    // Merge landed in cache (same object) for the next open.
    expect(hasPotHls(details)).toBe(true);
    expect(await service.getVideo('abc')).toBe(details);
    expect(invCalls).toBe(2);
  });

  it('refreshCandidates joins in-flight enrichment instead of re-running the ladder', async () => {
    let invCalls = 0;
    let localMints = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => {
        invCalls += 1;
        await new Promise((r) => { setTimeout(r, 50); });
        return potInvidious();
      }) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichGraceMs: 5,
      poTokenProvider: noToken,
      createInnertube: (async () => {
        const client = localClient();
        const getInfo = client.getInfo;
        client.getInfo = async () => { localMints += 1; return getInfo(); };
        return client;
      }) as never,
    });
    const details = await service.getVideo('abc');
    expect(hasPotHls(details)).toBe(false);
    const refreshed = await service.refreshCandidates('abc');
    expect(hasPotHls(refreshed)).toBe(true);
    expect(invCalls).toBe(1);
    expect(localMints).toBe(1); // joined, no forced ladder
  });

  it('cached details lacking pot+HLS re-enrich after the short TTL', async () => {
    let nowVal = 1_000_000;
    let invCalls = 0;
    let invWorks = false;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => {
        invCalls += 1;
        return invWorks ? potInvidious()
          : new Response('down', { status: 500 });
      }) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      enrichGraceMs: 0,
      now: () => nowVal,
      poTokenProvider: noToken,
      createInnertube: (async () => localClient()) as never,
    });
    const details = await service.getVideo('abc');
    // Let the first (failing, retried) enrichment settle.
    await vi.waitFor(() => expect(service.enrichmentPending('abc')).toBe(false));
    expect(invCalls).toBe(2);
    expect(hasPotHls(details)).toBe(false);
    // Within the short TTL: cached, no new attempt.
    nowVal += 30_000;
    expect(await service.getVideo('abc')).toBe(details);
    expect(invCalls).toBe(2);
    // Past 60s: background re-enrich on hit, merged + notified.
    invWorks = true;
    nowVal += 31_000;
    const notified = new Promise<boolean>((resolve) => {
      service.onVideoEnriched((d) => resolve(hasPotHls(d)));
    });
    expect(await service.getVideo('abc')).toBe(details);
    await expect(notified).resolves.toBe(true);
    expect(invCalls).toBe(3);
    expect(hasPotHls(details)).toBe(true);
  });

  it('persists route health; endpoint-disabled gets a long cooldown across restarts', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const make = (fetchFn: typeof fetch) => new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      routeHealthStorage: storage,
      poTokenProvider: noToken,
      createInnertube: async () => { throw new Error('offline'); },
    });
    const first = make((async () => new Response(
      'Endpoint disabled', { status: 403 })) as unknown as typeof fetch);
    await first.search('cats').catch(() => undefined);
    const persisted = JSON.parse(
      [...store.values()][0]) as Record<string, { openUntil: number }>;
    const openUntil = persisted['invidious:https://inv.example'].openUntil;
    expect(openUntil - Date.now()).toBeGreaterThan(5 * 60 * 60_000);
    // "Restart": a fresh service with the same storage skips the instance.
    let invCalls = 0;
    const second = make((async () => {
      invCalls += 1;
      return jsonRes([{ videoId: 'abc', title: 'T' }]);
    }) as unknown as typeof fetch);
    const err = await second.search('cats').catch((e: unknown) => e);
    expect(invCalls).toBe(0);
    expect((err as ExtractionError).routesTried.some(
      (a) => a.route === 'invidious' && a.skipped)).toBe(true);
  });

  it('search hedges Invidious after a head start; first non-empty wins', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => jsonRes([
        { videoId: 'inv1', title: 'Via Invidious', author: 'C', authorId: 'UC1' },
      ])) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      hedgeDelayMs: 20,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        search: async () => {
          await new Promise((r) => { setTimeout(r, 250); });
          return { videos: [], results: [] };
        },
      })) as never,
    });
    const started = Date.now();
    const videos = await service.search('cats');
    expect(videos.map((v) => v.id)).toEqual(['inv1']);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('fast local search never starts the hedge; no backoff sleeps', async () => {
    let invCalls = 0;
    const sleep = vi.fn(async () => undefined);
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => {
        invCalls += 1;
        return jsonRes([{ videoId: 'inv1', title: 'T' }]);
      }) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      hedgeDelayMs: 30,
      sleep,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        search: async () => ({
          videos: [{
            video_id: 'local1', title: 'Local',
            author: { id: 'UC1', name: 'C' },
          }],
          results: [],
        }),
      })) as never,
    });
    expect((await service.search('cats')).map((v) => v.id)).toEqual(['local1']);
    await new Promise((r) => { setTimeout(r, 60); });
    expect(invCalls).toBe(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('search overall deadline caps hanging routes', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (() => new Promise<Response>(
        () => undefined)) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      hedgeDelayMs: 10,
      listDeadlineMs: 70,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        search: () => new Promise(() => undefined),
      })) as never,
    });
    const started = Date.now();
    const err = await service.search('cats').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    expect((err as Error).message).toContain('deadline exceeded');
    expect(Date.now() - started).toBeLessThan(600);
  });

  it('non-block local failure keeps the session; prewarm creates it once', async () => {
    let creates = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => jsonRes([
        { videoId: 'abc', title: 'T', author: 'C', authorId: 'UC1' },
      ])) as unknown as typeof fetch,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => {
        creates += 1;
        return {
          search: async () => { throw new Error('HTTP 400 from www.youtube.com'); },
        };
      }) as never,
    });
    await service.prewarmSession();
    expect(creates).toBe(1);
    await service.search('cats');
    const afterFirst = creates;
    await service.search('cats');
    // Sessions retained across non-block failures: no re-create storm.
    expect(creates).toBe(afterFirst);
  });
});

describe('segment ranges + live mobile-web HLS (v0.2.4)', () => {
  it('parseByteRange handles youtubei objects and Invidious strings', () => {
    expect(parseByteRange({ start: '0', end: '740' }))
      .toEqual({ start: 0, end: 740 });
    expect(parseByteRange('741-2000')).toEqual({ start: 741, end: 2000 });
    expect(parseByteRange(undefined)).toBeUndefined();
    expect(parseByteRange('nope')).toBeUndefined();
  });

  it('Invidious/Piped parsers keep init/index ranges', () => {
    const inv = parseInvidiousVideo({
      videoId: 'abc', title: 'T', formatStreams: [],
      adaptiveFormats: [{
        url: 'https://rr.googlevideo.com/v136', type: 'video/mp4',
        qualityLabel: '720p', itag: '136', init: '0-740',
        index: '741-2000', clen: '123456',
      }],
    });
    expect(inv.formats[0].initRange).toEqual({ start: 0, end: 740 });
    expect(inv.formats[0].indexRange).toEqual({ start: 741, end: 2000 });
    expect(inv.formats[0].contentLength).toBe(123456);
    const piped = parsePipedVideo({
      title: 'T', duration: 61, audioStreams: [], relatedStreams: [],
      videoStreams: [{
        url: 'https://piped-proxy.example/v136', mimeType: 'video/mp4',
        quality: '720p', videoOnly: true, itag: 136,
        initStart: 0, initEnd: 740, indexStart: 741, indexEnd: 2000,
      }],
    }, 'abc');
    expect(piped.formats[0].indexRange).toEqual({ start: 741, end: 2000 });
  });

  it('live video: WEB/iOS adaptive-only gains mobile-web HLS manifest', async () => {
    const clients: string[] = [];
    const adaptive = [
      {
        url: 'https://rr2.googlevideo.com/v136', mime_type: 'video/mp4',
        quality_label: '720p', has_audio: false, has_video: true, itag: 136,
      },
      {
        url: 'https://rr2.googlevideo.com/a140', mime_type: 'audio/mp4',
        has_audio: true, has_video: false, itag: 140,
      },
    ];
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: [], pipedInstances: [],
      }),
      fetchFn: (async () => new Response('down', { status: 500 })) as never,
      sleep: async () => undefined,
      includeBuiltinInstances: false,
      discoverInvidious: false,
      poTokenProvider: { name: 'null', getToken: async () => null },
      createInnertube: (async () => ({
        session: {},
        getInfo: async () => ({
          playability_status: { status: 'OK' },
          basic_info: {
            id: 'live1', title: 'Live', channel_id: 'UC1', author: 'C',
            duration: 0, is_live: true, short_description: 'd',
          },
          streaming_data: { formats: [], adaptive_formats: adaptive },
          captions: { caption_tracks: [] }, watch_next_feed: [],
        }),
        getBasicInfo: async (_id: string, opts: { client: string }) => {
          clients.push(opts.client);
          return {
            playability_status: { status: 'OK' },
            basic_info: {
              id: 'live1', title: 'Live', duration: 0, is_live: true,
              short_description: 'd',
            },
            streaming_data: {
              formats: [], adaptive_formats: adaptive,
              ...(opts.client === 'MWEB' ? {
                hls_manifest_url:
                  'https://manifest.googlevideo.com/api/manifest/hls_variant/id/live1',
              } : {}),
            },
            captions: { caption_tracks: [] },
          };
        },
      })) as never,
    });
    const details = await service.getVideo('live1');
    expect(clients).toContain('MWEB');
    expect(details.isLive).toBe(true);
    expect(details.hlsManifestUrl).toContain('manifest.googlevideo.com');
    expect(details.manifests?.some(
      (m) => m.kind === 'hls' && m.source === 'mweb')).toBe(true);
  });
});

describe('search client order (Shorts regression 2026-12-13)', () => {
  const noToken = { name: 'null', getToken: async () => null };
  const baseOpts = {
    getSettings: () => settings({ invidiousInstances: [], pipedInstances: [] }),
    fetchFn: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch,
    includeBuiltinInstances: false,
    discoverInvidious: false,
    poTokenProvider: noToken,
  };

  it('search only uses WEB then MWEB locally, never ANDROID/TV/iOS', async () => {
    const clients: string[] = [];
    const service = new ExtractionService({
      ...baseOpts,
      createInnertube: (async (client: string) => {
        clients.push(client);
        return {
          search: async () => ({
            videos: [{
              video_id: 's1', title: { text: 'Short one' },
              author: { id: 'UC1', name: 'Chan' },
              length_text: { text: '0:42' },
            }],
            results: [],
          }),
        };
      }) as never,
    });
    const videos = await service.search('trending #shorts', { type: 'video', duration: 'short' });
    expect(videos.map((v) => v.id)).toEqual(['s1']);
    expect(clients).toEqual(['WEB']);
  });

  it('falls to MWEB and parses VideoWithContext nodes when WEB fails', async () => {
    const clients: string[] = [];
    const service = new ExtractionService({
      ...baseOpts,
      createInnertube: (async (client: string) => {
        clients.push(client);
        if (client === 'WEB') throw new Error('HTTP 400 from www.youtube.com');
        return {
          search: async () => ({
            videos: [],
            results: [{
              type: 'VideoWithContext', video_id: 's2',
              headline: { text: '#shorts funny' },
              thumbnail: [{ url: 'https://i.ytimg.com/vi/s2/hqdefault.jpg', width: 480, height: 360 }],
              length_text: { text: '0:31' },
              short_view_count_text: { text: '1.2M views' },
              published_time_text: { text: '2 days ago' },
              short_byline_text: { text: '@chan' },
            }],
          }),
        };
      }) as never,
    });
    const videos = await service.search('funny #shorts', { type: 'video', duration: 'short' });
    expect(clients).toEqual(['WEB', 'MWEB']);
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({
      id: 's2', title: '#shorts funny', channelName: '@chan',
      durationSec: 31, viewCount: 1_200_000, publishedText: '2 days ago',
    });
  });

  it('dedupes parallel identical searches and caches the result', async () => {
    let searches = 0;
    const service = new ExtractionService({
      ...baseOpts,
      createInnertube: (async () => ({
        search: async () => {
          searches += 1;
          return {
            videos: [{
              video_id: 's3', title: { text: 'T' },
              author: { id: 'UC1', name: 'C' },
            }],
            results: [],
          };
        },
      })) as never,
    });
    const [a, b] = await Promise.all([
      service.search('cats #shorts', { duration: 'short' }),
      service.search('cats #shorts', { duration: 'short' }),
    ]);
    expect(a.map((v) => v.id)).toEqual(['s3']);
    expect(b.map((v) => v.id)).toEqual(['s3']);
    await service.search('cats #shorts', { duration: 'short' });
    expect(searches).toBe(1);
  });
});
