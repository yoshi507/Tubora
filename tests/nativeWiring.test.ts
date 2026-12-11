import { describe, expect, it, vi } from 'vitest';
import {
  PlayerController, claimNativePlaybackOwnership, clampSeekSec,
  invalidateNativePlaybackOwnership, isNativePlaybackOwner,
  nativeBoundsForRect, nativeStateIntent, nativeStatePlaying,
  shortsNativeBounds,
} from '../src/core/playback';
import type {
  NativeLoadOptions, NativePlayerPlugin, NativePlayerStateEvent,
} from '../src/core/playback/nativePlayer';
import type { VideoDetails } from '../src/core/types';
import { toChannel } from '../src/stores/services';

const viewport = { width: 400, height: 800 };

describe('nativeBoundsForRect', () => {
  it('passes an on-screen rect through', () => {
    expect(nativeBoundsForRect(
      { x: 10, y: 100, width: 380, height: 214 }, viewport))
      .toEqual({ x: 10, y: 100, width: 380, height: 214, visible: true });
  });
  it('hides audio-only and fully offscreen rects', () => {
    expect(nativeBoundsForRect(
      { x: 0, y: 100, width: 400, height: 225 }, viewport,
      { audioOnly: true }).visible).toBe(false);
    expect(nativeBoundsForRect(
      { x: 0, y: -300, width: 400, height: 225 }, viewport).visible)
      .toBe(false);
    expect(nativeBoundsForRect(
      { x: 0, y: 900, width: 400, height: 225 }, viewport).visible)
      .toBe(false);
    expect(nativeBoundsForRect(
      { x: 0, y: 100, width: 0, height: 0 }, viewport).visible).toBe(false);
  });
  it('clamps partial scroll under fixed chrome', () => {
    // Stage scrolled up under the top bar: overlay starts below it.
    expect(nativeBoundsForRect(
      { x: 0, y: -50, width: 400, height: 225 }, viewport,
      { occlusionTop: 76, occlusionBottom: 88 }))
      .toEqual({ x: 0, y: 76, width: 400, height: 99, visible: true });
    // Stage reaching into the bottom bar band is clamped above it.
    const low = nativeBoundsForRect(
      { x: 0, y: 650, width: 400, height: 225 }, viewport,
      { occlusionTop: 76, occlusionBottom: 88 });
    expect(low).toEqual({ x: 0, y: 650, width: 400, height: 62, visible: true });
  });
  it('applies insets and forwards resize/behind mode', () => {
    const bounds = nativeBoundsForRect(
      { x: 0, y: 0, width: 400, height: 800 }, viewport,
      { insets: { top: 10, right: 20, bottom: 30 },
        resizeMode: 'zoom', behindWebView: true });
    expect(bounds).toEqual({
      x: 0, y: 10, width: 380, height: 760, visible: true,
      resizeMode: 'zoom', behindWebView: true,
    });
    // Defaults stay above-WebView fit (Watch): no mode keys at all.
    expect(nativeBoundsForRect(
      { x: 0, y: 0, width: 400, height: 225 }, viewport))
      .not.toHaveProperty('behindWebView');
  });
  it('shorts bounds are full-viewport, zoom, behind the WebView', () => {
    // No occlusion insets: header/rail/meta are web UI over the video,
    // so the picture is neither offset nor narrower than the screen.
    expect(shortsNativeBounds({ width: 412, height: 915 })).toEqual({
      x: 0, y: 0, width: 412, height: 915, visible: true,
      resizeMode: 'zoom', behindWebView: true,
    });
    // Hidden keeps the mode so the plugin does not restore the opaque
    // WebView background under the transparent feed.
    expect(shortsNativeBounds({ width: 412, height: 915 }, false))
      .toEqual({
        x: 0, y: 0, width: 0, height: 0, visible: false,
        resizeMode: 'zoom', behindWebView: true,
      });
    expect(shortsNativeBounds({ width: 0, height: 915 }).visible)
      .toBe(false);
    expect(shortsNativeBounds(
      { width: Number.NaN, height: 915 }).visible).toBe(false);
  });
});

describe('native state intent', () => {
  it('buffering never flips intent', () => {
    expect(nativeStateIntent('buffering')).toBeNull();
    expect(nativeStatePlaying('buffering', true)).toBe(true);
    expect(nativeStatePlaying('buffering', false)).toBe(false);
    expect(nativeStateIntent('playing')).toBe(true);
    expect(nativeStateIntent('paused')).toBe(false);
    expect(nativeStateIntent('ended')).toBe(false);
    expect(nativeStateIntent('error')).toBe(false);
  });
  it('clampSeekSec bounds targets', () => {
    expect(clampSeekSec(-5, 100)).toBe(0);
    expect(clampSeekSec(150, 100)).toBe(100);
    expect(clampSeekSec(50, 0)).toBe(50);
    expect(clampSeekSec(Number.NaN, 100)).toBe(0);
  });
});

describe('native ownership tokens', () => {
  it('last claim wins; invalidate only affects the current token', () => {
    const a = claimNativePlaybackOwnership();
    expect(isNativePlaybackOwner(a)).toBe(true);
    const b = claimNativePlaybackOwnership();
    expect(isNativePlaybackOwner(a)).toBe(false);
    expect(isNativePlaybackOwner(b)).toBe(true);
    invalidateNativePlaybackOwnership(a);
    expect(isNativePlaybackOwner(b)).toBe(true);
    invalidateNativePlaybackOwnership(b);
    expect(isNativePlaybackOwner(b)).toBe(false);
    expect(isNativePlaybackOwner(0)).toBe(false);
  });
});

/* ------------------------------------------------ fake native plugin */

type Listener = (event: never) => void;
class FakeNativePlugin implements NativePlayerPlugin {
  listeners = new Map<string, Set<Listener>>();
  loadCalls: NativeLoadOptions[] = [];
  boundsCalls: unknown[] = [];
  overlayCalls: boolean[] = [];
  playCalls = 0;
  pauseCalls = 0;
  stopCalls = 0;
  seekCalls: number[] = [];
  mutedCalls: boolean[] = [];
  loadError: Error | null = null;

  async load(options: NativeLoadOptions): Promise<NativePlayerStateEvent> {
    this.loadCalls.push(options);
    if (this.loadError) throw this.loadError;
    return {
      state: options.autoplay === false ? 'paused' : 'playing',
      positionMs: options.startPositionMs ?? 0,
      durationMs: 213_000,
      candidateIndex: 0,
    };
  }
  async play(): Promise<void> { this.playCalls += 1; }
  async pause(): Promise<void> { this.pauseCalls += 1; }
  async seekTo(o: { positionMs: number }): Promise<void> {
    this.seekCalls.push(o.positionMs);
  }
  async setRate(): Promise<void> { /* noop */ }
  async setVolume(): Promise<void> { /* noop */ }
  async setMuted(o: { muted: boolean }): Promise<void> {
    this.mutedCalls.push(o.muted);
  }
  async setLoop(): Promise<void> { /* noop */ }
  async setBounds(bounds: never): Promise<void> {
    this.boundsCalls.push(bounds);
  }
  async setOverlayVisible(o: { visible: boolean }): Promise<void> {
    this.overlayCalls.push(o.visible);
  }
  async stop(): Promise<void> { this.stopCalls += 1; }
  async getState() {
    return {
      state: 'idle' as const, positionMs: 0, durationMs: 0,
      candidateIndex: -1, muted: false, volume: 1, rate: 1,
    };
  }
  async requestNotificationPermission(): Promise<{ granted: boolean }> {
    return { granted: true };
  }
  async addListener(event: string, cb: Listener) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(cb);
    this.listeners.set(event, set);
    return { remove: async () => { set.delete(cb); } };
  }
  emit(event: string, payload: unknown): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) {
      (cb as (e: unknown) => void)(payload);
    }
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

function fakeElement() {
  return {
    paused: true,
    currentTime: 0,
    duration: Number.NaN,
    pause: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
    canPlayType: () => '',
    getBoundingClientRect: () => ({
      x: 0, y: 100, width: 400, height: 225,
      top: 100, left: 0, right: 400, bottom: 325,
    }),
  } as unknown as HTMLVideoElement;
}

const details: VideoDetails = {
  id: 'abc', title: 'T', channelId: 'UC1', channelName: 'Chan',
  thumbnail: 'https://img.example/t.jpg', durationSec: 213,
  description: 'd', captions: [], related: [],
  hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls/x/index.m3u8',
  formats: [{
    url: 'https://piped-proxy.example/v?itag=18', mimeType: 'video/mp4',
    qualityLabel: '360p', hasAudio: true, hasVideo: true,
  }, {
    url: 'https://rr1.googlevideo.com/v?itag=137', mimeType: 'video/mp4',
    qualityLabel: '1080p', hasAudio: false, hasVideo: true,
  }],
};

function nativeController(
  plugin: FakeNativePlugin,
  callbacks: ConstructorParameters<typeof PlayerController>[0] = {},
) {
  return new PlayerController(callbacks, undefined, {
    plugin, isAvailable: () => true,
  });
}

describe('PlayerController native mode', () => {
  it('loads candidates (never video-only), tracks state, tap toggles', async () => {
    const plugin = new FakeNativePlugin();
    const positions: [number, number][] = [];
    const states: boolean[] = [];
    const controller = nativeController(plugin, {
      onPosition: (p, d) => positions.push([p, d]),
      onStateChange: (s) => states.push(s),
    });
    await controller.attach(fakeElement());
    expect(controller.isNativeMode).toBe(true);
    await controller.load(details, { startAtSec: 5 });
    expect(plugin.loadCalls).toHaveLength(1);
    expect(plugin.loadCalls[0].candidates.map((c) => c.kind))
      .toEqual(['hls', 'progressive']);
    expect(plugin.loadCalls[0].startPositionMs).toBe(5000);
    expect(plugin.loadCalls[0].title).toBe('T');
    expect(controller.playing).toBe(true);
    expect(controller.positionSec).toBe(5);
    expect(controller.durationSec).toBe(213);

    plugin.emit('stateChanged', {
      state: 'playing', positionMs: 10_000, durationMs: 213_000,
      candidateIndex: 0,
    });
    expect(positions.at(-1)).toEqual([10, 213]);
    // Buffering must not report paused.
    plugin.emit('stateChanged', {
      state: 'buffering', positionMs: 10_000, durationMs: 213_000,
      candidateIndex: 0,
    });
    expect(controller.playing).toBe(true);
    expect(states.at(-1)).toBe(true);

    plugin.emit('tap', {});
    expect(plugin.pauseCalls).toBe(1);
    expect(controller.playing).toBe(false);
    plugin.emit('tap', {});
    expect(plugin.playCalls).toBe(1);
    expect(controller.playing).toBe(true);

    controller.seek(9999);
    expect(plugin.seekCalls.at(-1)).toBe(213_000);
    controller.setMuted(true);
    expect(plugin.mutedCalls).toEqual([true]);
    await controller.destroy();
    expect(plugin.stopCalls).toBe(1);
    expect(plugin.listenerCount('stateChanged')).toBe(0);
  });

  it('mediaAction next/previous go to callbacks; ended fires once', async () => {
    const plugin = new FakeNativePlugin();
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const onEnded = vi.fn();
    const controller = nativeController(plugin, { onNext, onPrevious, onEnded });
    await controller.attach(fakeElement());
    await controller.load(details);
    plugin.emit('mediaAction', { action: 'next' });
    plugin.emit('mediaAction', { action: 'previous' });
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrevious).toHaveBeenCalledTimes(1);
    const ended = {
      state: 'ended', positionMs: 213_000, durationMs: 213_000,
      candidateIndex: 0,
    };
    plugin.emit('stateChanged', ended);
    plugin.emit('stateChanged', ended);
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalledTimes(1));
    await controller.destroy();
  });

  it('sponsor segment is skipped on position updates', async () => {
    const plugin = new FakeNativePlugin();
    const onSkip = vi.fn();
    const controller = nativeController(plugin, { onSkip });
    await controller.attach(fakeElement());
    await controller.load(details, {
      sponsorSegments: [{ category: 'sponsor', startSec: 10, endSec: 20 }],
    });
    plugin.emit('stateChanged', {
      state: 'playing', positionMs: 12_000, durationMs: 213_000,
      candidateIndex: 0,
    });
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(plugin.seekCalls.at(-1)).toBe(20_000);
    await controller.destroy();
  });

  it('load failure throws with candidate summary and hides overlay', async () => {
    const plugin = new FakeNativePlugin();
    plugin.loadError = new Error('Every stream failed');
    const onError = vi.fn();
    const controller = nativeController(plugin, { onError });
    await controller.attach(fakeElement());
    await expect(controller.load(details)).rejects.toThrow(/HLS stream/);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(controller.playing).toBe(false);
    await controller.destroy();
    // Nothing loaded: destroy must not stop the (shared) native player.
    expect(plugin.stopCalls).toBe(0);
  });

  it('no candidates is an honest error, plugin never called', async () => {
    const plugin = new FakeNativePlugin();
    const controller = nativeController(plugin);
    await controller.attach(fakeElement());
    await expect(controller.load({
      ...details, hlsManifestUrl: undefined,
      formats: details.formats.filter((f) => !f.hasAudio),
    })).rejects.toThrow(/No playable stream/);
    expect(plugin.loadCalls).toHaveLength(0);
    await controller.destroy();
  });

  it('superseded controller ignores events and destroy does not stop', async () => {
    const plugin = new FakeNativePlugin();
    const firstEnded = vi.fn();
    const first = nativeController(plugin, { onEnded: firstEnded });
    const second = nativeController(plugin);
    await first.attach(fakeElement());
    await first.load(details);
    await second.attach(fakeElement());
    await second.load({ ...details, id: 'def' });
    expect(first.isNativeOwner).toBe(false);
    expect(second.isNativeOwner).toBe(true);
    plugin.emit('stateChanged', {
      state: 'ended', positionMs: 213_000, durationMs: 213_000,
      candidateIndex: 0,
    });
    await new Promise((r) => { setTimeout(r, 10); });
    expect(firstEnded).not.toHaveBeenCalled();
    // Superseded controller cleaned its listeners up on the event.
    expect(plugin.listenerCount('stateChanged')).toBe(1);
    await first.destroy();
    expect(plugin.stopCalls).toBe(0);
    await second.destroy();
    expect(plugin.stopCalls).toBe(1);
  });

  it('total failure is concise, de-duplicated, with diagnostics', async () => {
    const plugin = new FakeNativePlugin();
    plugin.loadError = new Error(
      'Every stream failed. HLS stream: ERROR_CODE_IO_BAD_HTTP_STATUS: '
      + 'Response code: 403; Proxied 360p: ERROR_CODE_IO_BAD_HTTP_STATUS: '
      + 'Response code: 403');
    const controller = nativeController(plugin);
    await controller.attach(fakeElement());
    const realLoad = plugin.load.bind(plugin);
    plugin.load = async (options) => {
      plugin.emit('candidateFailed', {
        index: 0, label: 'HLS stream', source: 'ios',
        error: 'ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403',
      });
      return realLoad(options);
    };
    const err = await controller.load(details)
      .catch((e: Error) => e) as Error;
    expect(err.message).toContain("Couldn't play this video");
    expect(err.message).toContain('Tried: HLS stream; Proxied 360p');
    // The failure wall appears once in diagnostics, never twice in UI.
    expect(err.message.match(/ERROR_CODE/g) ?? []).toHaveLength(0);
    expect(controller.playbackDiagnostics).toContain('route=');
    expect(controller.playbackDiagnostics).toContain('status=HTTP 403');
    expect(controller.playbackDiagnostics).not.toContain('itag=18');
    await controller.destroy();
  });

  it('setOverlayVisible hides for a sheet and restores in place', async () => {
    const plugin = new FakeNativePlugin();
    const controller = nativeController(plugin);
    await controller.attach(fakeElement());
    await controller.load(details);
    controller.setOverlayVisible(false);
    expect(plugin.overlayCalls.at(-1)).toBe(false);
    expect(plugin.boundsCalls.at(-1)).toMatchObject({ visible: false });
    // Bounds re-sync needs a window (absent in the node test env).
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 400, innerHeight: 800,
    };
    try {
      controller.setOverlayVisible(true);
    } finally {
      delete (globalThis as Record<string, unknown>).window;
    }
    expect(plugin.overlayCalls.at(-1)).toBe(true);
    expect(plugin.boundsCalls.at(-1)).toMatchObject({ visible: true });
    expect(plugin.stopCalls).toBe(0);
    await controller.destroy();
  });

  it('detach hides overlay but keeps playback; play reloads after stop', async () => {
    const plugin = new FakeNativePlugin();
    const controller = nativeController(plugin);
    await controller.attach(fakeElement());
    await controller.load(details);
    controller.hideNativeOverlay();
    expect(plugin.boundsCalls.at(-1)).toMatchObject({ visible: false });
    expect(plugin.stopCalls).toBe(0);
    plugin.emit('mediaAction', { action: 'stop' });
    expect(controller.playing).toBe(false);
    await controller.play();
    // Reloaded the same item rather than poking the stopped service.
    expect(plugin.loadCalls).toHaveLength(2);
    expect(controller.playing).toBe(true);
    await controller.destroy();
  });
});

describe('services count pass-through', () => {
  it('toChannel carries subscriberCount', () => {
    const channel = toChannel({
      id: 'UC1', name: 'Chan', avatar: '', subscriberCount: 123_456,
      subscriberText: '123456 subscribers',
    });
    expect(channel?.subscriberCount).toBe(123_456);
    expect(toChannel({ id: 'UC2', name: 'X' })?.subscriberCount)
      .toBeUndefined();
  });
});
