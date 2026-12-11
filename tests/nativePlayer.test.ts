import { describe, expect, it } from 'vitest';
import {
  buildNativePlaybackCandidates, buildPlaybackCandidates,
  isNativePlayerAvailable, kindForFormat, kindForUrl, toNativeLoadOptions,
} from '../src/core/playback/nativePlayer';
import type { StreamFormat, VideoDetails } from '../src/core/types';

const fmt = (patch: Partial<StreamFormat>): StreamFormat =>
  ({ url: 'https://x/s', mimeType: 'video/mp4', hasAudio: true, hasVideo: true, ...patch });

const details = (patch: Partial<VideoDetails> = {}): VideoDetails => ({
  id: 'abc', title: 'T', channelId: 'UC1', channelName: 'Chan',
  thumbnail: 'https://img.example/t.jpg', durationSec: 213,
  description: 'd', captions: [], related: [],
  hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls/playlist/index.m3u8',
  dashManifestUrl: 'https://yt.example/api/manifest/dash/id/abc',
  formats: [
    fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=18', qualityLabel: '360p' }),
    fmt({ url: 'https://piped-proxy.example/videoplayback?itag=18', qualityLabel: '360p' }),
    fmt({ url: 'https://player.odycdn.com/v6/streams/x/y.mp4', qualityLabel: '2160p' }),
    fmt({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140',
      hasVideo: false, audioOnly: true,
      mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000,
    }),
    fmt({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=251',
      hasVideo: false, audioOnly: true,
      mimeType: 'audio/webm; codecs="opus"', bitrate: 160_000,
    }),
    fmt({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=137',
      hasAudio: false, qualityLabel: '1080p',
      mimeType: 'video/mp4; codecs="avc1.640028"',
    }),
  ],
  ...patch,
});

describe('buildNativePlaybackCandidates (video)', () => {
  it('orders HLS -> proxied muxed -> direct muxed -> DASH -> LBRY', () => {
    const list = buildNativePlaybackCandidates(details());
    expect(list.map((c) => c.kind)).toEqual(
      ['hls', 'progressive', 'progressive', 'merged', 'dash', 'progressive']);
    expect(list.map((c) => c.origin)).toEqual(
      ['googlevideo', 'proxied', 'googlevideo', 'googlevideo', 'proxied', 'lbry']);
    expect(list[1].label).toBe('Proxied 360p');
    expect(list[2].label).toBe('Direct 360p');
  });

  it('never includes video-only (no-audio) progressive formats', () => {
    const list = buildNativePlaybackCandidates(details());
    // itag 137 (video-only) may appear only as a merged pair with audio.
    expect(list.filter((c) => c.url.includes('itag=137'))
      .every((c) => c.kind === 'merged' && Boolean(c.audioUrl))).toBe(true);
    // Even when video-only is all there is and there is no DASH manifest
    // to pair adaptive tracks, the result is empty rather than silent.
    const onlyVideoOnly = details({
      hlsManifestUrl: undefined, dashManifestUrl: undefined,
      formats: [fmt({ url: 'https://x/v1080', hasAudio: false, qualityLabel: '1080p' })],
    });
    expect(buildNativePlaybackCandidates(onlyVideoOnly)).toEqual([]);
  });

  it('adaptive streams pair as merged candidates, DASH stays a fallback', () => {
    const noManifests = details({ hlsManifestUrl: undefined });
    const kinds = buildNativePlaybackCandidates(noManifests).map((c) => c.kind);
    expect(kinds).toContain('dash');
    // No route DASH: merged adaptive pair, never a data: manifest.
    const noDash = details({ dashManifestUrl: undefined });
    const list = buildNativePlaybackCandidates(noDash);
    const merged = list.find((c) => c.kind === 'merged');
    expect(merged?.url).toContain('itag=137');
    expect(merged?.audioUrl).toContain('itag=140');
    expect(list.some((c) => c.url.startsWith('data:'))).toBe(false);
  });

  it('dedupes URLs and drops non-native-loadable ones', () => {
    const dup = details({
      formats: [
        fmt({ url: 'https://piped-proxy.example/v?itag=18', qualityLabel: '360p' }),
        fmt({ url: 'https://piped-proxy.example/v?itag=18', qualityLabel: '360p' }),
        fmt({ url: 'blob:https://app.example/123', qualityLabel: '720p' }),
        fmt({ url: '', qualityLabel: '144p' }),
      ],
    });
    const urls = buildNativePlaybackCandidates(dup).map((c) => c.url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.some((u) => u.startsWith('blob:'))).toBe(false);
    expect(urls.filter((u) => u.includes('itag=18'))).toHaveLength(1);
  });

  it('prefers within-cap muxed heights over higher ones', () => {
    const list = buildNativePlaybackCandidates(details({
      hlsManifestUrl: undefined, dashManifestUrl: undefined,
      formats: [
        fmt({ url: 'https://piped-proxy.example/v2160', qualityLabel: '2160p' }),
        fmt({ url: 'https://piped-proxy.example/v720', qualityLabel: '720p' }),
        fmt({ url: 'https://piped-proxy.example/v360', qualityLabel: '360p' }),
      ],
    }));
    expect(list.map((c) => c.label)).toEqual(
      ['Proxied 720p', 'Proxied 360p', 'Proxied 2160p']);
  });

  it('caps the candidate list', () => {
    const many = details({
      formats: Array.from({ length: 20 }, (_, i) =>
        fmt({ url: `https://piped-proxy.example/v${i}`, qualityLabel: '360p' })),
    });
    expect(buildNativePlaybackCandidates(many)).toHaveLength(10);
    expect(buildNativePlaybackCandidates(many, { maxCandidates: 3 }))
      .toHaveLength(3);
  });
});

describe('buildNativePlaybackCandidates (audio)', () => {
  it('interleaves routes: AAC -> HLS -> proxied muxed -> more audio', () => {
    const list = buildNativePlaybackCandidates(details(), { audioOnly: true });
    expect(list.map((c) => c.kind)).toEqual(
      ['audio', 'hls', 'progressive', 'audio', 'progressive', 'dash', 'progressive']);
    expect(list[0].url).toContain('itag=140'); // AAC beats higher-bitrate Opus
    expect(list[0].label).toContain('AAC');
    expect(list[2].origin).toBe('proxied');
    expect(list[3].url).toContain('itag=251');
    expect(list.at(-1)?.origin).toBe('lbry');
    // itag 137 (video-only) may appear only as a merged pair with audio.
    expect(list.filter((c) => c.url.includes('itag=137'))
      .every((c) => c.kind === 'merged' && Boolean(c.audioUrl))).toBe(true);
  });

  it('falls back to HLS then muxed when there are no audio formats', () => {
    const list = buildNativePlaybackCandidates(
      details({ formats: details().formats.filter((f) => f.hasVideo) }),
      { audioOnly: true });
    expect(list[0].kind).toBe('hls');
    expect(list.map((c) => c.label)).toContain('Proxied 360p');
  });
});

describe('kindForUrl / kindForFormat', () => {
  it('classifies manifest and file URLs', () => {
    expect(kindForUrl('https://x/index.m3u8?token=1')).toBe('hls');
    expect(kindForUrl('https://manifest.googlevideo.com/api/manifest/hls/pl/x'))
      .toBe('hls');
    expect(kindForUrl('https://x/manifest.mpd')).toBe('dash');
    expect(kindForUrl('https://yt.example/api/manifest/dash/id/abc')).toBe('dash');
    expect(kindForUrl('data:application/dash+xml;base64,PD94')).toBe('dash');
    expect(kindForUrl('https://x/song.m4a')).toBe('audio');
    expect(kindForUrl('https://rr1.googlevideo.com/videoplayback?itag=18'))
      .toBe('progressive');
  });

  it('classifies formats by mime and track flags', () => {
    expect(kindForFormat(fmt({ mimeType: 'application/x-mpegURL' }))).toBe('hls');
    expect(kindForFormat(fmt({ mimeType: 'application/dash+xml' }))).toBe('dash');
    expect(kindForFormat(fmt({ hasVideo: false, audioOnly: true }))).toBe('audio');
    expect(kindForFormat(fmt({}))).toBe('progressive');
  });
});

describe('candidate diversity / tagging / headers', () => {
  const tagged = (): VideoDetails => details({
    hlsManifestUrl: undefined, dashManifestUrl: undefined,
    manifests: [
      {
        url: 'https://manifest.googlevideo.com/api/manifest/hls/x/index.m3u8',
        kind: 'hls', source: 'ios',
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      },
      {
        url: 'https://yt.chocolatemoo53.com/api/manifest/hls_variant/id/abc/index.m3u8',
        kind: 'hls', source: 'invidious',
      },
      {
        url: 'https://yt.chocolatemoo53.com/api/manifest/dash/id/abc',
        kind: 'dash', source: 'invidious',
      },
    ],
    formats: [
      fmt({
        url: 'https://rr.googlevideo.com/v?itag=140', hasVideo: false,
        audioOnly: true, mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 131_000, source: 'ios', itag: 140,
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      }),
      fmt({
        url: 'https://rr.googlevideo.com/v?itag=139', hasVideo: false,
        audioOnly: true, mimeType: 'audio/mp4; codecs="mp4a.40.5"',
        bitrate: 50_000, source: 'ios', itag: 139,
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      }),
      fmt({
        url: 'https://rr.googlevideo.com/v?itag=251', hasVideo: false,
        audioOnly: true, mimeType: 'audio/webm; codecs="opus"',
        bitrate: 160_000, source: 'invidious', itag: 251,
      }),
      fmt({
        url: 'https://piped-proxy.example/v?itag=18', qualityLabel: '360p',
        source: 'piped', itag: 18,
      }),
      fmt({
        url: 'https://rr.googlevideo.com/v?itag=18', qualityLabel: '360p',
        source: 'web', itag: 18,
      }),
    ],
  });

  it('video: iOS HLS, Invidious HLS, proxied muxed, direct muxed, DASH', () => {
    const list = buildNativePlaybackCandidates(tagged());
    expect(list.slice(0, 5).map((c) => c.label)).toEqual([
      'HLS (iOS)', 'HLS (Invidious)', 'Proxied 360p (Piped)',
      'Direct 360p (Web)', 'DASH (Invidious)',
    ]);
    expect(list[0].source).toBe('ios');
    expect(list[0].headers?.['User-Agent']).toContain('com.google.ios.youtube');
    expect(list[1].headers).toBeUndefined();
  });

  it('audio: iOS AAC, Invidious audio, HLS routes, proxied muxed, more', () => {
    const list = buildNativePlaybackCandidates(tagged(), { audioOnly: true });
    expect(list.slice(0, 5).map((c) => c.label)).toEqual([
      'AAC 131kbps (iOS)', 'Opus 160kbps (Invidious)', 'HLS (iOS)',
      'HLS (Invidious)', 'Proxied 360p (Piped)',
    ]);
    // The second iOS AAC (the v0.1.5 50kbps retry) is no longer second.
    expect(list.findIndex((c) => c.label.includes('50kbps'))).toBeGreaterThan(4);
    expect(list[0].headers?.['User-Agent']).toContain('com.google.ios.youtube');
  });

  it('adaptive-only Short gets a generated DASH candidate, not []', () => {
    const short = details({
      hlsManifestUrl: undefined, dashManifestUrl: undefined, manifests: [],
      durationSec: 31,
      formats: [
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=136&a=1&b=2',
          hasAudio: false, qualityLabel: '720p', source: 'ios', itag: 136,
          mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 720, height: 1280,
          headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
        }),
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=140', hasVideo: false,
          audioOnly: true, source: 'ios', itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 131_000,
          headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
        }),
      ],
    });
    const list = buildNativePlaybackCandidates(short);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'merged', source: 'ios' });
    expect(list[0].label).toBe('Adaptive 720p (iOS)');
    expect(list[0].url).toContain('itag=136');
    expect(list[0].audioUrl).toContain('itag=140');
    expect(list[0].headers?.['User-Agent']).toContain('com.google.ios.youtube');
  });
});

describe('bridge helpers', () => {
  it('buildPlaybackCandidates is the same builder', () => {
    expect(buildPlaybackCandidates).toBe(buildNativePlaybackCandidates);
  });

  it('isNativePlayerAvailable requires Android + plugin present', () => {
    expect(isNativePlayerAvailable({
      getPlatform: () => 'android', isPluginAvailable: () => true,
    })).toBe(true);
    expect(isNativePlayerAvailable({
      getPlatform: () => 'android', isPluginAvailable: () => false,
    })).toBe(false);
    expect(isNativePlayerAvailable({
      getPlatform: () => 'ios', isPluginAvailable: () => true,
    })).toBe(false);
    expect(isNativePlayerAvailable({
      getPlatform: () => { throw new Error('no capacitor'); },
    })).toBe(false);
  });

  it('toNativeLoadOptions carries metadata and candidates', () => {
    const options = toNativeLoadOptions(details(), {
      audioOnly: true, startPositionMs: 12_345.6,
    });
    expect(options.title).toBe('T');
    expect(options.artist).toBe('Chan');
    expect(options.artworkUrl).toBe('https://img.example/t.jpg');
    // Artwork is notification-sized: maxres rewrites to hq on any host.
    expect(toNativeLoadOptions(details({
      thumbnail: 'https://proxy.example/vi/abc/maxresdefault.jpg',
    })).artworkUrl).toBe('https://proxy.example/vi/abc/hqdefault.jpg');
    expect(options.audioOnly).toBe(true);
    expect(options.startPositionMs).toBe(12_346);
    expect(options.candidates.length).toBeGreaterThan(0);
  });
});

describe('pot provenance ordering (v0.1.7 smoking-gun fix)', () => {
  const potTagged = (): VideoDetails => details({
    hlsManifestUrl: undefined, dashManifestUrl: undefined,
    manifests: [
      {
        url: 'https://manifest.googlevideo.com/api/manifest/hls/x/index.m3u8',
        kind: 'hls', source: 'ios',
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      },
      {
        url: 'https://yt.chocolatemoo53.com/api/manifest/hls_variant/id/abc/index.m3u8',
        kind: 'hls', source: 'invidious',
      },
    ],
    formats: [
      fmt({
        url: 'https://rr.googlevideo.com/v?itag=140&c=IOS', hasVideo: false,
        audioOnly: true, mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 131_000, source: 'ios', itag: 140,
        headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
      }),
      fmt({
        // Pot-bearing Invidious (VISIONOS) audio: serves open-ended
        // ranges, so it must lead despite Opus/lower route priority.
        url: 'https://rr.googlevideo.com/v?itag=251&c=VISIONOS&pot=TOKEN',
        hasVideo: false, audioOnly: true,
        mimeType: 'audio/webm; codecs="opus"',
        bitrate: 160_000, source: 'invidious', itag: 251,
        hasPotToken: true,
      }),
      fmt({
        url: 'https://piped-proxy.example/v?itag=18', qualityLabel: '360p',
        source: 'piped', itag: 18,
      }),
    ],
  });

  it('audio: pot Invidious audio + pot HLS before pot-less iOS AAC', () => {
    const list = buildNativePlaybackCandidates(potTagged(), { audioOnly: true });
    expect(list.slice(0, 3).map((c) => c.label)).toEqual([
      'Opus 160kbps (Invidious, pot)',
      'HLS (Invidious, pot)', // pot inferred from same-source formats
      'AAC 131kbps (iOS)',
    ]);
    expect(list[0].hasPotToken).toBe(true);
    expect(list[1].hasPotToken).toBe(true);
    expect(list[2].hasPotToken).toBeUndefined();
  });

  it('video: pot Invidious HLS before pot-less iOS HLS', () => {
    const list = buildNativePlaybackCandidates(potTagged());
    expect(list.slice(0, 2).map((c) => c.label)).toEqual([
      'HLS (Invidious, pot)', 'HLS (iOS)',
    ]);
  });

  it('pot is detected from the URL even without the extraction tag', () => {
    const untagged = potTagged();
    untagged.formats = untagged.formats.map(
      ({ hasPotToken: _drop, ...f }) => f);
    const list = buildNativePlaybackCandidates(untagged, { audioOnly: true });
    expect(list[0].label).toBe('Opus 160kbps (Invidious, pot)');
    expect(list[1].label).toBe('HLS (Invidious, pot)');
  });

  it('merged pair prefers pot-bearing adaptive tracks', () => {
    const adaptive = details({
      hlsManifestUrl: undefined, dashManifestUrl: undefined, manifests: [],
      formats: [
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=137', hasAudio: false,
          qualityLabel: '1080p', source: 'ios', itag: 137,
          mimeType: 'video/mp4; codecs="avc1.640028"',
        }),
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=136&pot=TOKEN',
          hasAudio: false, qualityLabel: '720p', source: 'invidious',
          itag: 136, mimeType: 'video/mp4; codecs="avc1.4d401f"',
          hasPotToken: true,
        }),
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=140&pot=TOKEN',
          hasVideo: false, audioOnly: true, source: 'invidious',
          itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 131_000, hasPotToken: true,
        }),
      ],
    });
    const list = buildNativePlaybackCandidates(adaptive);
    expect(list[0]).toMatchObject({ kind: 'merged', source: 'invidious' });
    expect(list[0].label).toBe('Adaptive 720p (Invidious, pot)');
    expect(list[0].url).toContain('itag=136');
    expect(list[0].audioUrl).toContain('itag=140');
  });
});

describe('urlHasPotToken / chunked-range mirror', () => {
  it('detects query and path pot, rejects empty/absent/lookalikes', async () => {
    const { urlHasPotToken } = await import('../src/core/types');
    expect(urlHasPotToken('https://rr.googlevideo.com/v?itag=140&pot=abc')).toBe(true);
    expect(urlHasPotToken('https://rr.googlevideo.com/v?pot=abc&itag=140')).toBe(true);
    expect(urlHasPotToken('https://manifest.googlevideo.com/api/manifest/hls/pot/abc/index.m3u8')).toBe(true);
    expect(urlHasPotToken('https://rr.googlevideo.com/v?itag=140&pot=')).toBe(false);
    expect(urlHasPotToken('https://rr.googlevideo.com/v?itag=140')).toBe(false);
    expect(urlHasPotToken('https://x.example/potato?x=1')).toBe(false);
    expect(urlHasPotToken('https://x.example/v?spot=abc')).toBe(false);
    expect(urlHasPotToken('')).toBe(false);
  });

  it('chunk length bounds open-ended and large reads to 512KiB', async () => {
    const { NATIVE_CHUNK_SIZE_BYTES, chunkedRangeLength } =
      await import('../src/core/playback/nativePlayer');
    expect(NATIVE_CHUNK_SIZE_BYTES).toBe(512 * 1024);
    expect(chunkedRangeLength(-1)).toBe(512 * 1024); // open-ended
    expect(chunkedRangeLength(10 * 1024 * 1024)).toBe(512 * 1024);
    expect(chunkedRangeLength(1024)).toBe(1024); // sniff-sized read
    expect(chunkedRangeLength(0)).toBe(0);
  });

  it('content-range total parsing', async () => {
    const { contentRangeTotal } =
      await import('../src/core/playback/nativePlayer');
    expect(contentRangeTotal('bytes 0-524287/7340032')).toBe(7_340_032);
    expect(contentRangeTotal('bytes 524288-1048575/7340032')).toBe(7_340_032);
    expect(contentRangeTotal('bytes 0-524287/*')).toBeNull();
    expect(contentRangeTotal(undefined)).toBeNull();
    expect(contentRangeTotal('nonsense')).toBeNull();
  });

  it('logical length: requested/inferred/unknown, short chunk is not EOF', async () => {
    const { chunkedLogicalLength } =
      await import('../src/core/playback/nativePlayer');
    const chunk = 512 * 1024;
    // Open-ended, total inferred from Content-Range.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: chunk, inferredRemaining: 7_340_032,
    })).toBe(7_340_032);
    // Open-ended, nothing inferred: unknown.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: chunk, inferredRemaining: null,
    })).toBe(-1);
    // Short chunk, no inferred total: server may cap range size, so
    // the logical length must not shrink to the chunk.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: 262_144, inferredRemaining: null,
    })).toBe(-1);
    // Short chunk with inferred total ending inside it: exact EOF.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: 262_144, inferredRemaining: 262_144,
    })).toBe(262_144);
    // Bounded request capped by a smaller inferred total.
    expect(chunkedLogicalLength({
      requestedLength: 1_000_000, chunkLength: chunk,
      upstreamReturned: chunk, inferredRemaining: 600_000,
    })).toBe(600_000);
    // Stale inference smaller than the chunk served is ignored.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: chunk, inferredRemaining: 100,
    })).toBe(-1);
    // Empty chunk: zero length.
    expect(chunkedLogicalLength({
      requestedLength: -1, chunkLength: chunk,
      upstreamReturned: 0, inferredRemaining: null,
    })).toBe(0);
  });
});

describe('QGIY1frbVik regression (v0.1.7 single data: DASH candidate)', () => {
  it('adaptive-only iOS + generated data DASH yields multiple merged pairs, no data:', () => {
    // Shape verified live 2026-12-11: WEB formats URL-less, iOS
    // adaptive-only (no HLS/muxed), enrichment missed its deadline,
    // extraction attached a generated data: DASH (iOS) manifest.
    const video = (itag: number, q: string) => fmt({
      url: `https://rr.googlevideo.com/v?itag=${itag}&c=IOS`,
      hasAudio: false, qualityLabel: q, source: 'ios', itag,
      mimeType: 'video/mp4; codecs="avc1.4d401f"',
      headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
    });
    const audio = (itag: number, kbps: number) => fmt({
      url: `https://rr.googlevideo.com/v?itag=${itag}&c=IOS`,
      hasVideo: false, audioOnly: true, source: 'ios', itag,
      mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: kbps * 1000,
      headers: { 'User-Agent': 'com.google.ios.youtube/19.45.4' },
    });
    const d = details({
      id: 'QGIY1frbVik', hlsManifestUrl: undefined,
      dashManifestUrl: 'data:application/dash+xml;base64,PE1QRC8+',
      manifests: [{
        url: 'data:application/dash+xml;base64,PE1QRC8+',
        kind: 'dash', source: 'ios',
      }],
      formats: [video(137, '1080p'), video(136, '720p'), video(135, '480p'),
        audio(140, 131), audio(139, 50)],
    });
    const list = buildNativePlaybackCandidates(d);
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list.every((c) => c.kind === 'merged')).toBe(true);
    expect(list.some((c) => c.url.startsWith('data:'))).toBe(false);
    expect(list[0].audioUrl).toContain('itag=140');
    // Fallthrough diversity: a lower-height pair exists.
    expect(list.map((c) => c.label)).toContain('Adaptive 480p (iOS)');
  });

  it('viewport locks pinch zoom', async () => {
    const { readFileSync } = await import('node:fs');
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(html).toContain('maximum-scale=1.0');
    expect(html).toContain('user-scalable=no');
    const cap = readFileSync(
      new URL('../capacitor.config.ts', import.meta.url), 'utf8');
    expect(cap).toContain('zoomEnabled: false');
  });
});
