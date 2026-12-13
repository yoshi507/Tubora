import { describe, expect, it } from 'vitest';
import {
  Queue, SleepTimer, chooseFormat, formatTime, nextSleepAction, segmentAt,
} from '../src/core/playback';
import type { StreamFormat, VideoSummary } from '../src/core/types';

const fmt = (patch: Partial<StreamFormat>): StreamFormat =>
  ({ url: 'https://x/s', mimeType: 'video/mp4', hasAudio: true, hasVideo: true, ...patch });
const vid = (id: string): VideoSummary =>
  ({ id, title: id, channelId: 'c', channelName: 'C', thumbnail: '' });

describe('chooseFormat', () => {
  const formats = [
    fmt({ url: 'mux360', qualityLabel: '360p', bitrate: 500_000 }),
    fmt({ url: 'mux720', qualityLabel: '720p', bitrate: 2_000_000 }),
    fmt({ url: 'mux2160', qualityLabel: '2160p', bitrate: 20_000_000 }),
    fmt({ url: 'vid1080', qualityLabel: '1080p', hasAudio: false, bitrate: 8_000_000 }),
    fmt({ url: 'aud128', hasVideo: false, audioOnly: true, bitrate: 128_000 }),
    fmt({ url: 'aud256', hasVideo: false, audioOnly: true, bitrate: 256_000 }),
  ];
  it('prefers best muxed within the height cap', () => {
    expect(chooseFormat(formats)?.url).toBe('mux720');
    expect(chooseFormat(formats, false, 2160)?.url).toBe('mux2160');
  });
  it('audio-only picks the best audio stream, falling back to muxed', () => {
    expect(chooseFormat(formats, true)?.url).toBe('aud256');
    expect(chooseFormat(formats.filter((f) => f.hasVideo), true)?.url).toBe('mux2160');
  });
  it('falls back to video-only, then anything; empty gives undefined', () => {
    expect(chooseFormat([formats[3], formats[4]])?.url).toBe('vid1080');
    expect(chooseFormat([])).toBeUndefined();
    expect(chooseFormat([fmt({ url: '' })])).toBeUndefined();
  });
});

describe('formatTime', () => {
  it('formats m:ss and h:mm:ss, clamps junk', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(65)).toBe('1:05');
    expect(formatTime(3723)).toBe('1:02:03');
    expect(formatTime(Number.NaN)).toBe('0:00');
    expect(formatTime(-5)).toBe('0:00');
  });
});

describe('segmentAt', () => {
  const segs = [
    { category: 'sponsor', startSec: 10, endSec: 20 },
    { category: 'intro', startSec: 0, endSec: 5 },
    { category: 'selfpromo', startSec: 30, endSec: 40, actionType: 'mute' },
  ];
  it('only matches enabled skip categories inside the range', () => {
    expect(segmentAt(segs, 15, ['sponsor'])?.category).toBe('sponsor');
    expect(segmentAt(segs, 15, ['intro'])).toBeNull();
    expect(segmentAt(segs, 35, ['selfpromo'])).toBeNull(); // mute, not skip
    expect(segmentAt(segs, 19.9, ['sponsor'])).toBeNull(); // near end, avoid loop
  });
});

describe('Queue', () => {
  it('navigates, repeats and removes', () => {
    const q = new Queue();
    q.setItems([vid('a'), vid('b'), vid('c')]);
    expect(q.current?.id).toBe('a');
    expect(q.next()?.id).toBe('b');
    expect(q.prev()?.id).toBe('a');
    expect(q.next()?.id).toBe('b');
    expect(q.next()?.id).toBe('c');
    expect(q.next()).toBeNull();
    q.repeat = 'all';
    expect(q.next()?.id).toBe('a');
    expect(q.prev()?.id).toBe('c');
    expect(q.remove('c')).toBe(true);
    expect(q.length).toBe(2);
    expect(q.remove('nope')).toBe(false);
  });
  it('repeat-one replays on auto-advance but manual next moves on', () => {
    const q = new Queue();
    q.setItems([vid('a'), vid('b')]);
    q.repeat = 'one';
    expect(q.next(false)?.id).toBe('a');
    expect(q.peekNext()?.id).toBe('a');
    expect(q.next(true)?.id).toBe('b');
  });
  it('add playNext, jumpTo, shuffle keeps current first and restores order', () => {
    const q = new Queue(() => 0); // deterministic rng
    q.setItems([vid('a'), vid('b'), vid('c'), vid('d')]);
    q.add(vid('x'), { playNext: true });
    expect(q.next()?.id).toBe('x');
    expect(q.jumpTo('c')?.id).toBe('c');
    q.setShuffle(true);
    expect(q.current?.id).toBe('c');
    expect(q.list.map((v) => v.id).sort()).toEqual(['a', 'b', 'c', 'd', 'x']);
    q.setShuffle(false);
    expect(q.current?.id).toBe('c');
    expect(q.list.map((v) => v.id)).toEqual(['a', 'b', 'c', 'd', 'x']);
    expect(q.cycleRepeat()).toBe('all');
    expect(q.cycleRepeat()).toBe('one');
    expect(q.cycleRepeat()).toBe('off');
  });
});

describe('sleep timer', () => {
  it('nextSleepAction covers minutes and end-of-video', () => {
    expect(nextSleepAction({ mode: 'off', endsAt: null }, 999)).toBe('none');
    expect(nextSleepAction({ mode: 'minutes', endsAt: 1000 }, 999)).toBe('none');
    expect(nextSleepAction({ mode: 'minutes', endsAt: 1000 }, 1000)).toBe('pause-now');
    expect(nextSleepAction({ mode: 'end-of-video', endsAt: null }, 0)).toBe('none');
    expect(nextSleepAction({ mode: 'end-of-video', endsAt: null }, 0, { ended: true }))
      .toBe('pause-now');
  });
  it('SleepTimer fires once and disarms', () => {
    let now = 0;
    const timer = new SleepTimer(() => now);
    timer.setMinutes(1);
    expect(timer.remainingSec).toBe(60);
    now = 59_000;
    expect(timer.check()).toBe(false);
    now = 60_000;
    expect(timer.check()).toBe(true);
    expect(timer.check()).toBe(false);
    timer.setEndOfVideo();
    expect(timer.check({ ended: true })).toBe(true);
  });
});

describe('buildPlaybackCandidates / candidateVerdict', () => {
  const details = {
    id: 'abc', title: 'T', channelId: 'UC1', channelName: 'C', thumbnail: '',
    durationSec: 213, description: 'd', captions: [], related: [],
    hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls/playlist/index.m3u8',
    dashManifestUrl: 'https://yt.example/api/manifest/dash/id/abc',
    formats: [
      fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=18', qualityLabel: '360p' }),
      fmt({ url: 'https://piped-proxy.example/videoplayback?itag=18', qualityLabel: '360p' }),
      fmt({ url: 'https://player.odycdn.com/v6/streams/x/y.mp4', qualityLabel: '2160p' }),
      fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140', hasVideo: false, audioOnly: true, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000 }),
      fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=251', hasVideo: false, audioOnly: true, mimeType: 'audio/webm; codecs="opus"', bitrate: 160_000 }),
      fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=137', hasAudio: false, qualityLabel: '1080p', mimeType: 'video/mp4; codecs="avc1.640028"' }),
      fmt({ url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=401', hasAudio: false, qualityLabel: '2160p', mimeType: 'video/mp4; codecs="av01.0.12M"' }),
    ],
  };
  it('classifies stream origins', async () => {
    const { classifyStreamUrl } = await import('../src/core/playback');
    expect(classifyStreamUrl('https://rr1---sn-x.googlevideo.com/v')).toBe('googlevideo');
    expect(classifyStreamUrl('https://piped-proxy.example/v')).toBe('proxied');
    expect(classifyStreamUrl('https://player.odycdn.com/v.mp4')).toBe('lbry');
    expect(classifyStreamUrl('data:application/dash+xml;base64,x')).toBe('data');
  });
  it('video order: native HLS, proxied muxed, direct muxed, Shaka, LBRY', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const list = buildPlaybackCandidates(details, { nativeHls: true });
    expect(list.map((c) => c.kind)).toEqual(
      ['hls', 'muxed', 'muxed', 'dash', 'muxed']);
    expect(list[0].viaShaka).toBe(false);
    expect(list[1].origin).toBe('proxied');
    expect(list[2].origin).toBe('googlevideo');
    expect(list[3].viaShaka).toBe(true);
    expect(list[4].origin).toBe('lbry');
    // No silent video-only while candidates with audio exist: accepting
    // it would mask failure and block the enrichment re-resolve.
    expect(list.some((c) => c.kind === 'video-only')).toBe(false);
  });
  it('video-only only when nothing with audio exists', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const silent = {
      ...details, hlsManifestUrl: undefined, dashManifestUrl: undefined,
      formats: details.formats.filter((f) => !f.hasAudio),
    };
    const list = buildPlaybackCandidates(silent, { nativeHls: false });
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((c) => c.kind === 'video-only')).toBe(true);
    // AV1 2160p excluded by height cap; AVC 1080p leads.
    expect(list[0].format?.qualityLabel).toBe('1080p');
  });
  it('without native HLS, HLS goes through Shaka after muxed candidates', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const list = buildPlaybackCandidates(details, { nativeHls: false });
    expect(list[0].origin).toBe('proxied');
    const shaka = list.filter((c) => c.viaShaka);
    expect(shaka.map((c) => c.kind)).toContain('hls');
    expect(shaka.map((c) => c.kind)).toContain('dash');
  });
  it('audio order: direct mp4 audio before opus, then muxed fallbacks', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const list = buildPlaybackCandidates(details, { audioOnly: true, nativeHls: true });
    expect(list[0].kind).toBe('audio');
    expect(list[0].url).toContain('itag=140'); // AAC mp4 beats higher-bitrate opus
    expect(list[1].url).toContain('itag=251');
    expect(list[2].origin).toBe('proxied');
    expect(list.at(-1)?.origin).toBe('lbry');
  });
  it('verdict: error/stall fail, current-data/progress ready', async () => {
    const { candidateVerdict, candidateTimeoutMs } = await import('../src/core/playback');
    const base = { elapsedMs: 0, timeoutMs: 9000, readyState: 0, currentTime: 0, startAtSec: 0, hasError: false };
    expect(candidateVerdict(base)).toBe('wait');
    expect(candidateVerdict({ ...base, hasError: true })).toBe('failed');
    expect(candidateVerdict({ ...base, readyState: 1, elapsedMs: 9000 })).toBe('failed');
    expect(candidateVerdict({ ...base, readyState: 2 })).toBe('ready');
    expect(candidateVerdict({ ...base, currentTime: 1 })).toBe('ready');
    expect(candidateTimeoutMs(0)).toBeGreaterThan(candidateTimeoutMs(1));
    // Shaka candidates stall out faster than plain-src ones.
    expect(candidateTimeoutMs(0, true)).toBeLessThan(candidateTimeoutMs(0));
  });
  it('verdict: autoplay needs real progress, not a frozen first frame', async () => {
    const { candidateVerdict } = await import('../src/core/playback');
    const base = {
      elapsedMs: 1000, timeoutMs: 7000, readyState: 2, currentTime: 0,
      startAtSec: 0, hasError: false, autoplay: true, paused: true,
    };
    // readyState 2 + paused at 0:00 is the thumbnail-viewer state.
    expect(candidateVerdict(base)).toBe('wait');
    expect(candidateVerdict({ ...base, elapsedMs: 7000 })).toBe('failed');
    expect(candidateVerdict({ ...base, currentTime: 0.5, paused: false }))
      .toBe('ready');
    // Autoplay policy rejected play(): canplay is the ready signal.
    expect(candidateVerdict({ ...base, playRejected: true })).toBe('wait');
    expect(candidateVerdict({ ...base, playRejected: true, readyState: 3 }))
      .toBe('ready');
  });
  it('desktop order: muxed safety net before pot-less googlevideo Shaka', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const list = buildPlaybackCandidates(details, {
      nativeHls: false, preferShakaManifests: true,
    });
    const kinds = list.map((c) => `${c.kind}:${c.origin}`);
    // Proxied (instance) DASH is trusted and may lead; the pot-less
    // googlevideo HLS must come after a muxed candidate.
    const muxedAt = list.findIndex((c) => c.kind === 'muxed');
    const potlessHlsAt = list.findIndex(
      (c) => c.kind === 'hls' && c.origin === 'googlevideo');
    expect(muxedAt).toBeGreaterThanOrEqual(0);
    if (potlessHlsAt >= 0) expect(potlessHlsAt).toBeGreaterThan(muxedAt);
    expect(kinds).toContain('muxed:proxied');
  });
  it('chooseFormat prefers proxied muxed over direct googlevideo', () => {
    const picked = chooseFormat(details.formats);
    expect(picked?.url).toContain('piped-proxy');
  });
});

describe('pot ordering (web builder)', () => {
  it('pot audio/HLS lead over pot-less iOS routes', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const details = {
      id: 'abc', title: 'T', channelId: 'UC1', channelName: 'C',
      thumbnail: '', durationSec: 213, description: 'd',
      captions: [], related: [],
      manifests: [
        {
          url: 'https://manifest.googlevideo.com/hls/index.m3u8',
          kind: 'hls' as const, source: 'ios' as const,
        },
        {
          url: 'https://yt.chocolatemoo53.com/api/manifest/hls_variant/id/abc/index.m3u8',
          kind: 'hls' as const, source: 'invidious' as const,
        },
      ],
      formats: [
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=140&c=IOS',
          hasVideo: false, audioOnly: true, source: 'ios', itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 131_000,
        }),
        fmt({
          url: 'https://rr.googlevideo.com/v?itag=251&c=VISIONOS&pot=TOKEN',
          hasVideo: false, audioOnly: true, source: 'invidious', itag: 251,
          mimeType: 'audio/webm; codecs="opus"', bitrate: 160_000,
          hasPotToken: true,
        }),
      ],
    };
    const audio = buildPlaybackCandidates(details, { audioOnly: true });
    expect(audio[0].url).toContain('itag=251');
    expect(audio[0].hasPotToken).toBe(true);
    expect(audio[0].label).toContain('(Invidious, pot)');
    const video = buildPlaybackCandidates(details, { nativeHls: true });
    expect(video[0].label).toBe('HLS (Invidious, pot)');
    expect(video[1].label).toBe('HLS (iOS)');
    // chooseFormat agrees.
    expect(chooseFormat(details.formats, true)?.url).toContain('itag=251');
  });
});

describe('desktop VOD candidates (nQdXp6HKKik regression)', () => {
  it('ranged DASH pairs lead pot-less muxed; lower-height DASH fallback exists', async () => {
    const { buildPlaybackCandidates } = await import('../src/core/playback');
    const ranged = (patch: Record<string, unknown>) => fmt({
      indexRange: { start: 100, end: 200 },
      initRange: { start: 0, end: 99 },
      source: 'ios' as const,
      ...patch,
    });
    const details = {
      id: 'nQdXp6HKKik', title: 'T', channelId: 'UC1', channelName: 'C',
      thumbnail: '', durationSec: 600, description: 'd',
      captions: [], related: [], manifests: [],
      formats: [
        fmt({
          url: 'https://rr3---sn.googlevideo.com/videoplayback?itag=18',
          qualityLabel: '360p', source: 'mweb' as const, itag: 18,
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        }),
        ranged({
          url: 'https://rr.googlevideo.com/v?itag=136', hasAudio: false,
          qualityLabel: '720p', itag: 136,
          mimeType: 'video/mp4; codecs="avc1.64001F"', bitrate: 2_000_000,
        }),
        ranged({
          url: 'https://rr.googlevideo.com/v?itag=135', hasAudio: false,
          qualityLabel: '480p', itag: 135,
          mimeType: 'video/mp4; codecs="avc1.4d401f"', bitrate: 1_000_000,
        }),
        ranged({
          url: 'https://rr.googlevideo.com/v?itag=140', hasVideo: false,
          audioOnly: true, itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000,
        }),
      ],
    };
    const list = buildPlaybackCandidates(details, {
      nativeHls: false, preferShakaManifests: true,
    });
    const labels = list.map((c) => c.label);
    // DASH first (segments serve), pot-less muxed (403s) after both DASH.
    expect(list[0].kind).toBe('dash');
    expect(labels.some((l) => l.includes('480p'))).toBe(true);
    const muxedAt = list.findIndex((c) => c.kind === 'muxed');
    const dashAts = list.map((c, i) => (c.kind === 'dash' ? i : -1))
      .filter((i) => i >= 0);
    expect(dashAts).toHaveLength(2);
    expect(muxedAt).toBeGreaterThan(Math.max(...dashAts));
    expect(list.length).toBeGreaterThan(2);
  });
});
