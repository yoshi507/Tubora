import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  boundGlobalFetch, createElectronFetch, getElectronHttpBridge,
  resolvePlatformFetch,
} from '../src/core/httpFetch';
import type {
  ElectronHttpBridge, ElectronHttpFetchRequest,
} from '../src/core/httpFetch';
import {
  ElectronPoTokenProvider, fetchSponsorSegments, resolveExtractionFetch,
} from '../src/core/extraction';
import {
  buildPlaybackCandidates, createShakaSchemePlugin, shakaResponseFromBridge,
  splitFmp4Segment,
} from '../src/core/playback';
import { suggestionEndpoints } from '../src/core/searchSuggestions';

/**
 * Simulates Chromium's Window.fetch: throws "Illegal invocation" when
 * called with any `this` other than the global object — exactly what
 * storing/passing the bare `fetch` reference caused on desktop.
 */
function illegalInvocationFetch(): typeof fetch {
  // eslint-disable-next-line no-unused-vars
  return function (this: unknown) {
    if (this !== globalThis) {
      throw new TypeError(
        "Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    return Promise.resolve(new Response('bound-ok'));
  } as typeof fetch;
}

function fakeBridge(
  handler: (_req: ElectronHttpFetchRequest) => Promise<unknown> =
    async () => ({
      status: 200, statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      bodyText: '{"via":"bridge"}', url: 'https://example.com/final',
    }),
): ElectronHttpBridge & { calls: ElectronHttpFetchRequest[] } {
  const calls: ElectronHttpFetchRequest[] = [];
  return {
    isElectron: true,
    calls,
    httpFetch: async (req) => {
      calls.push(req);
      return handler(req) as never;
    },
  };
}

describe('unbound fetch (Illegal invocation regression)', () => {
  it('bare stored reference throws, boundGlobalFetch does not', async () => {
    const raw = illegalInvocationFetch();
    const stored = raw; // what `return fetch` / `?? fetch` used to do
    expect(() => (stored as () => unknown)()).toThrow(/Illegal invocation/);
    const bound = boundGlobalFetch(raw);
    // Even extracted and called unbound, the wrapper rebinds.
    const extracted = bound;
    expect(await (await extracted('https://example.com/')).text())
      .toBe('bound-ok');
  });

  it('resolveExtractionFetch platform fallback is bound, never bare', async () => {
    const resolved = resolveExtractionFetch({
      isNativePlatform: () => false,
      electronBridge: null,
      globalFetch: illegalInvocationFetch(),
    });
    expect(await (await resolved('https://example.com/')).text())
      .toBe('bound-ok');
  });

  it('resolvePlatformFetch fallback is bound', async () => {
    const resolved = resolvePlatformFetch({
      electronBridge: null,
      globalFetch: illegalInvocationFetch(),
    });
    expect(await (await resolved('https://example.com/')).text())
      .toBe('bound-ok');
  });
});

describe('resolveExtractionFetch precedence', () => {
  it('injected > Capacitor native > Electron bridge > bound global', async () => {
    const injected = (async () => new Response('injected')) as typeof fetch;
    const bridge = fakeBridge();
    const nativeHttp = {
      request: async () => ({
        data: 'native', status: 200, headers: {}, url: 'https://a.b/',
      }),
    };
    expect(resolveExtractionFetch({
      fetchFn: injected, isNativePlatform: () => true, electronBridge: bridge,
    })).toBe(injected);

    const nativeFetch = resolveExtractionFetch({
      nativeHttp, isNativePlatform: () => true, electronBridge: bridge,
    });
    expect(await (await nativeFetch('https://a.b/')).text()).toBe('native');
    expect(bridge.calls).toHaveLength(0);

    const electronFetch = resolveExtractionFetch({
      isNativePlatform: () => false, electronBridge: bridge,
      globalFetch: illegalInvocationFetch(),
    });
    expect(await (await electronFetch('https://example.com/')).json())
      .toEqual({ via: 'bridge' });
    expect(bridge.calls).toHaveLength(1);
  });

  it('detects the bridge on globalThis (preload shape)', async () => {
    const bridge = fakeBridge();
    const g = globalThis as { tuboraBridge?: unknown };
    g.tuboraBridge = bridge;
    try {
      expect(getElectronHttpBridge()).toBe(bridge);
      const resolved = resolveExtractionFetch({ isNativePlatform: () => false });
      expect(await (await resolved('https://example.com/')).json())
        .toEqual({ via: 'bridge' });
    } finally {
      delete g.tuboraBridge;
    }
    expect(getElectronHttpBridge()).toBeUndefined();
  });

  it('SponsorBlock default routes through the Electron bridge', async () => {
    const bridge = fakeBridge(async () => ({
      status: 200, headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify([{
        category: 'sponsor', segment: [1, 5], UUID: 'u1',
      }]),
      url: 'https://sponsor.ajay.app/',
    }));
    const g = globalThis as { tuboraBridge?: unknown };
    g.tuboraBridge = bridge;
    try {
      const segments = await fetchSponsorSegments('abc123');
      expect(segments).toEqual([{
        category: 'sponsor', startSec: 1, endSec: 5,
        uuid: 'u1', actionType: undefined,
      }]);
      expect(bridge.calls[0].url).toContain('sponsor.ajay.app');
    } finally {
      delete g.tuboraBridge;
    }
  });
});

describe('createElectronFetch Response behaviour', () => {
  it('forwards method/headers/body from a Request and builds a Response', async () => {
    const bridge = fakeBridge(async () => ({
      status: 201, statusText: 'Created',
      headers: { 'x-reply': 'yes', 'content-type': 'application/json' },
      bodyText: '{"ok":true}', url: 'https://www.youtube.com/final',
    }));
    const res = await createElectronFetch(bridge)(
      new Request('https://www.youtube.com/youtubei/v1/search', {
        method: 'POST',
        headers: { 'x-client': 'WEB', 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'cats' }),
      }),
      { headers: { 'x-extra': '1' } },
    );
    expect(bridge.calls[0]).toMatchObject({
      url: 'https://www.youtube.com/youtubei/v1/search',
      method: 'POST',
      body: JSON.stringify({ query: 'cats' }),
    });
    expect(bridge.calls[0].headers).toMatchObject({
      'x-client': 'WEB', 'x-extra': '1',
    });
    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(res.headers.get('x-reply')).toBe('yes');
    expect(res.url).toBe('https://www.youtube.com/final');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('decodes base64 binary bodies and preserves error status', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const bridge = fakeBridge(async () => ({
      status: 403, headers: { 'content-type': 'application/octet-stream' },
      bodyBase64: Buffer.from(bytes).toString('base64'),
      url: 'https://example.com/bin',
    }));
    const res = await createElectronFetch(bridge)('https://example.com/bin');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it('encodes binary request bodies as base64', async () => {
    const bridge = fakeBridge();
    await createElectronFetch(bridge)('https://example.com/up', {
      method: 'POST', body: new Uint8Array([9, 8, 7]),
    });
    expect(bridge.calls[0].body).toBeUndefined();
    expect(Buffer.from(bridge.calls[0].bodyBase64 ?? '', 'base64'))
      .toEqual(Buffer.from([9, 8, 7]));
  });

  it('rejects promptly on abort and on a status-0 bridge result', async () => {
    const hanging = fakeBridge(() => new Promise(() => undefined));
    const ctrl = new AbortController();
    const pending = createElectronFetch(hanging)('https://example.com/', {
      signal: ctrl.signal,
    });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    const broken = fakeBridge(async () => ({ status: 0, headers: {} }));
    await expect(createElectronFetch(broken)('https://example.com/'))
      .rejects.toThrow(/failed/);
  });
});

describe('Electron PO token provider bridge shape', () => {
  it('unwraps { poToken } objects (main-process shape), not just strings', async () => {
    const seen: string[] = [];
    const g = globalThis as { tuboraBridge?: unknown };
    g.tuboraBridge = {
      isElectron: true,
      generatePoToken: async (identifier: string) => {
        seen.push(identifier);
        return { poToken: 'tok-123', expiresAt: Date.now() + 60_000, kind: 'session' };
      },
    };
    try {
      const provider = new ElectronPoTokenProvider();
      expect(await provider.getToken({ videoId: 'vid1' })).toBe('tok-123');
      expect(seen).toEqual(['vid1']);
      // No identifier at all: main would reject, so don't even call.
      expect(await provider.getToken({})).toBeNull();
      expect(seen).toHaveLength(1);
    } finally {
      delete g.tuboraBridge;
    }
  });
});

describe('desktop playback candidate ordering', () => {
  const details = {
    id: 'abc', title: 'T', channelId: 'UC1', channelName: 'C', thumbnail: '',
    durationSec: 213, description: 'd', captions: [], related: [],
    hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls/x.m3u8?pot=abc',
    formats: [
      {
        url: 'https://piped-proxy.example/videoplayback?itag=18',
        qualityLabel: '360p', mimeType: 'video/mp4', hasAudio: true,
        hasVideo: true, source: 'piped' as const,
      },
      {
        url: 'https://rr1.googlevideo.com/videoplayback?itag=137&pot=abc',
        qualityLabel: '1080p', mimeType: 'video/mp4; codecs="avc1.640028"',
        hasAudio: false, hasVideo: true, bitrate: 4_000_000,
        width: 1920, height: 1080,
        initRange: { start: 0, end: 740 }, indexRange: { start: 741, end: 2000 },
      },
      {
        url: 'https://rr1.googlevideo.com/videoplayback?itag=140&pot=abc',
        qualityLabel: 'audio', mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        hasAudio: true, hasVideo: false, bitrate: 128_000,
        initRange: { start: 0, end: 600 }, indexRange: { start: 601, end: 1200 },
      },
    ],
  };

  it('preferShakaManifests leads with pot HLS via Shaka, muxed still present', () => {
    const list = buildPlaybackCandidates(details as never, {
      nativeHls: false, preferShakaManifests: true,
    });
    expect(list[0].kind).toBe('hls');
    expect(list[0].viaShaka).toBe(true);
    expect(list.some((c) => c.kind === 'muxed')).toBe(true);
    // Generated adaptive DASH pairing is included on desktop.
    expect(list.some((c) => c.label.includes('DASH adaptive'))).toBe(true);
  });

  it('plain web keeps muxed first (segment CORS is suspect there)', () => {
    const list = buildPlaybackCandidates(details as never, { nativeHls: false });
    expect(list[0].kind).toBe('muxed');
  });

  it('generated DASH carries SegmentBase index/init ranges for Shaka', () => {
    const list = buildPlaybackCandidates(details as never, {
      nativeHls: false, preferShakaManifests: true,
    });
    const dash = list.find((c) => c.label.includes('DASH adaptive'));
    const xml = atob(dash!.url.split(',')[1]);
    expect(xml).toContain('<SegmentBase indexRange="741-2000">'
      + '<Initialization range="0-740"/></SegmentBase>');
    expect(xml).toContain('indexRange="601-1200"');
  });

  it('live adaptive-only: range-less generated DASH is skipped, MWEB HLS leads', () => {
    // Oliver's DxgDeW-gIcU shape: live, WEB/iOS adaptive-only with no
    // ranges/muxed/manifest, mobile-web HLS manifest present.
    const live = {
      id: 'DxgDeW-gIcU', title: 'Live', channelId: 'UC1', channelName: 'C',
      thumbnail: '', durationSec: 0, isLive: true, description: 'd',
      captions: [], related: [],
      manifests: [{
        url: 'https://manifest.googlevideo.com/api/manifest/hls_variant/id/x',
        kind: 'hls' as const, source: 'mweb' as const,
      }],
      formats: [
        {
          url: 'https://rr2.googlevideo.com/videoplayback?itag=136',
          qualityLabel: '720p', mimeType: 'video/mp4; codecs="avc1.4D401F"',
          hasAudio: false, hasVideo: true, source: 'ios' as const,
        },
        {
          url: 'https://rr2.googlevideo.com/videoplayback?itag=140',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          hasAudio: true, hasVideo: false, source: 'ios' as const,
        },
      ],
    };
    const list = buildPlaybackCandidates(live as never, {
      nativeHls: false, preferShakaManifests: true,
    });
    expect(list[0].kind).toBe('hls');
    expect(list[0].label).toContain('Mobile web');
    expect(list[0].viaShaka).toBe(true);
    // No guaranteed-4002 candidate in the walk.
    expect(list.some((c) => c.label.includes('DASH adaptive'))).toBe(false);
    // Merged-MSE live pair is the fallback if HLS segments 403.
    const merged = list.find((c) => c.mergedMse);
    expect(merged?.kind).toBe('merged');
    expect(merged?.audioUrl).toContain('itag=140');
    expect(merged?.label).toContain('Live adaptive');
  });

  it('splitFmp4Segment separates init/media and reads tfdt', () => {
    const box = (type: string, payload: number[]) => {
      const size = 8 + payload.length;
      return [
        (size >>> 24) & 255, (size >>> 16) & 255,
        (size >>> 8) & 255, size & 255,
        ...[...type].map((c) => c.charCodeAt(0)), ...payload,
      ];
    };
    // tfdt v1: version/flags + 64-bit decode time 0x0000000114ea1f95
    const tfdt = box('tfdt', [1, 0, 0, 0, 0, 0, 0, 1, 0x14, 0xea, 0x1f, 0x95]);
    const traf = box('traf', tfdt);
    const segment = new Uint8Array([
      ...box('ftyp', [1, 2, 3, 4]),
      ...box('moov', [5, 6, 7, 8]),
      ...box('emsg', [9, 9]),
      ...box('moof', traf),
      ...box('mdat', [1, 2, 3]),
    ]);
    const { init, media, tfdt: decodeTime } = splitFmp4Segment(
      segment.buffer as ArrayBuffer);
    expect(init?.length).toBe(24);
    expect(media?.length).toBe(19 + traf.length);
    expect(decodeTime).toBe(0x114ea1f95n);
  });

  it('range-less adaptive-only VOD yields no generated DASH candidate', () => {
    const vod = {
      ...details, hlsManifestUrl: undefined,
      formats: details.formats.filter((f) => !(f.hasAudio && f.hasVideo))
        .map((f) => ({ ...f, initRange: undefined, indexRange: undefined })),
    };
    const list = buildPlaybackCandidates(vod as never, {
      nativeHls: false, preferShakaManifests: true,
    });
    expect(list.some((c) => c.label.includes('DASH adaptive'))).toBe(false);
  });
});

describe('Shaka scheme plugin over the Electron bridge', () => {
  it('forwards Range headers and returns binary segment data', async () => {
    const bridge = fakeBridge(async () => ({
      status: 206, statusText: 'Partial Content',
      headers: { 'content-range': 'bytes 0-3/100' },
      bodyBase64: btoa('data'),
      url: 'https://rr.googlevideo.com/videoplayback',
    }));
    const plugin = createShakaSchemePlugin(bridge, (p) => p);
    const res = await plugin('https://rr.googlevideo.com/videoplayback', {
      method: 'GET', headers: { Range: 'bytes=0-3' },
    });
    expect(bridge.calls[0].headers).toEqual({ Range: 'bytes=0-3' });
    expect(res.status).toBe(206);
    expect(new TextDecoder().decode(res.data)).toBe('data');
    expect(res.headers['content-range']).toBe('bytes 0-3/100');
  });

  it('throws on HTTP error status so Shaka fallthrough sees it', async () => {
    const bridge = fakeBridge(async () => ({
      status: 403, headers: {}, bodyText: 'nope',
    }));
    const plugin = createShakaSchemePlugin(bridge, (p) => p);
    await expect(plugin('https://rr.googlevideo.com/v', {}))
      .rejects.toThrow(/403/);
    expect(() => shakaResponseFromBridge('https://x.example/v', {
      status: 0, headers: {},
    })).toThrow(/failed/);
  });

  it('text manifests round-trip as bytes', () => {
    const res = shakaResponseFromBridge('https://m.example/x.m3u8', {
      status: 200, headers: {}, bodyText: '#EXTM3U',
    });
    expect(new TextDecoder().decode(res.data)).toBe('#EXTM3U');
  });
});

describe('search suggestions on desktop', () => {
  it('CORS-free transport puts Google first', () => {
    const endpoints = suggestionEndpoints('minecraft', { native: true });
    expect(endpoints[0].source).toBe('google');
  });
});

describe('electron bridge contract (source)', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  const bridgeTypes = readFileSync(new URL('../electron/bridge.d.ts', import.meta.url), 'utf8');

  it('main registers http-fetch + sync relay IPC with net.fetch', () => {
    expect(main).toContain("ipcMain.handle('tubora:http-fetch'");
    expect(main).toContain('net.fetch(');
    expect(main).toContain("ipcMain.handle('tubora:sync-server-start'");
    expect(main).toContain("ipcMain.handle('tubora:sync-respond'");
    expect(main).toContain("'tubora:sync-request'");
    expect(main).toContain('/tubora-sync/info');
    expect(main).toContain('/tubora-sync/exchange');
    expect(main).toContain('47821');
    // CORS injection for Shaka segments / captions / downloads.
    expect(main).toContain('onHeadersReceived');
    expect(main).toContain('googlevideo.com');
  });

  it('preload + bridge.d.ts expose the exact sync relay API', () => {
    for (const name of ['httpFetch', 'syncServerStart', 'onSyncRequest', 'syncRespond']) {
      expect(preload).toContain(name);
      expect(bridgeTypes).toContain(name);
    }
    expect(bridgeTypes).toContain(
      'syncServerStart(): Promise<{ port: number; endpoints: string[] }>');
    expect(bridgeTypes).toContain(
      'onSyncRequest(callback: (req: { id: string; body: string }) => void): () => void');
    expect(bridgeTypes).toContain(
      'syncRespond(id: string, status: number, body: string): Promise<void>');
  });

  it('no bare fetch references remain in renderer core', () => {
    for (const path of [
      '../src/core/extraction/index.ts',
      '../src/core/searchSuggestions.ts',
      '../src/core/downloads/manager.ts',
      '../src/core/httpFetch.ts',
    ]) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8');
      expect(source, path).not.toMatch(/\?\?\s*fetch\s*[,)]/);
      expect(source, path).not.toMatch(/return fetch;/);
      expect(source, path).not.toMatch(/await fetch\(/);
    }
  });
});
