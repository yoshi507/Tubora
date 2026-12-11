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
      ['hls', 'progressive', 'progressive', 'dash', 'progressive']);
    expect(list.map((c) => c.origin)).toEqual(
      ['googlevideo', 'proxied', 'googlevideo', 'proxied', 'lbry']);
    expect(list[1].label).toBe('Proxied 360p');
    expect(list[2].label).toBe('Direct 360p');
  });

  it('never includes video-only (no-audio) progressive formats', () => {
    const list = buildNativePlaybackCandidates(details());
    expect(list.some((c) => c.url.includes('itag=137'))).toBe(false);
    // Even when video-only is all there is and there is no DASH manifest
    // to pair adaptive tracks, the result is empty rather than silent.
    const onlyVideoOnly = details({
      hlsManifestUrl: undefined, dashManifestUrl: undefined,
      formats: [fmt({ url: 'https://x/v1080', hasAudio: false, qualityLabel: '1080p' })],
    });
    expect(buildNativePlaybackCandidates(onlyVideoOnly)).toEqual([]);
  });

  it('adaptive streams are reached only via the DASH manifest', () => {
    const noManifests = details({ hlsManifestUrl: undefined });
    const kinds = buildNativePlaybackCandidates(noManifests).map((c) => c.kind);
    expect(kinds).toContain('dash');
    // No route DASH: a generated adaptive-pair DASH takes its place.
    const noDash = details({ dashManifestUrl: undefined });
    const generated = buildNativePlaybackCandidates(noDash)
      .find((c) => c.kind === 'dash');
    expect(generated?.url).toMatch(/^data:application\/dash\+xml;base64,/);
    expect(generated?.label).toContain('DASH adaptive');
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
    expect(list.some((c) => c.url.includes('itag=137'))).toBe(false);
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
    expect(list[0]).toMatchObject({ kind: 'dash', source: 'ios' });
    expect(list[0].label).toBe('DASH adaptive (iOS)');
    expect(list[0].headers?.['User-Agent']).toContain('com.google.ios.youtube');
    const xml = atob(list[0].url.split(',')[1]);
    expect(xml).toContain('<MPD');
    expect(xml).toContain('itag=136&amp;a=1&amp;b=2'); // XML-escaped
    expect(xml).toContain('itag=140');
    expect(xml).toContain('codecs="avc1.4d401f"');
    expect(xml).toContain('mediaPresentationDuration="PT31S"');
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
    expect(options.audioOnly).toBe(true);
    expect(options.startPositionMs).toBe(12_346);
    expect(options.candidates.length).toBeGreaterThan(0);
  });
});
