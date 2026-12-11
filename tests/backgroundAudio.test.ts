import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundAudioWeb, POSITION_SYNC_INTERVAL_MS, backgroundAudio,
  createBackgroundAudioBridge, mediaActionToCommand, shouldSyncPosition,
  toNowPlaying, toPlaybackState,
} from '../src/core/playback/backgroundAudio';
import type {
  BackgroundAudioBridge, BackgroundAudioPlugin, MediaActionEvent,
} from '../src/core/playback/backgroundAudio';
import { PlayerController } from '../src/core/playback';
import type { VideoDetails } from '../src/core/types';

// PlayerController.attach() lazily loads Shaka; stub it as unsupported so
// the wiring test exercises the plain-src path without DOM polyfill noise.
vi.mock('shaka-player', () => ({
  default: {
    polyfill: { installAll: () => undefined },
    Player: class { static isBrowserSupported(): boolean { return false; } },
  },
}));

const details = (patch: Partial<VideoDetails> = {}): VideoDetails => ({
  id: 'v1', title: 'A Video', channelId: 'c1', channelName: 'A Channel',
  thumbnail: 'https://x/thumb.jpg', durationSec: 120, description: '',
  formats: [{
    url: 'https://x/audio', mimeType: 'audio/mp4',
    hasAudio: true, hasVideo: false, audioOnly: true,
  }],
  captions: [], related: [], ...patch,
});

describe('toNowPlaying / toPlaybackState', () => {
  it('maps details, clamping position to duration', () => {
    expect(toNowPlaying(details(), true, 30)).toEqual({
      title: 'A Video', artist: 'A Channel',
      artworkUrl: 'https://x/thumb.jpg',
      durationSec: 120, positionSec: 30, playing: true,
    });
    expect(toNowPlaying(details(), false, 999).positionSec).toBe(120);
    expect(toPlaybackState(true, 999, 120))
      .toEqual({ playing: true, positionSec: 120, durationSec: 120 });
  });

  it('omits empty/junk fields instead of sending them natively', () => {
    const info = toNowPlaying(
      details({ title: '  ', channelName: '', thumbnail: '', durationSec: 0 }),
      false, Number.NaN);
    expect(info).toEqual({ title: 'Tubora', playing: false });
    expect(toPlaybackState(false, -5, Number.POSITIVE_INFINITY))
      .toEqual({ playing: false });
    expect(toPlaybackState(true)).toEqual({ playing: true });
  });
});

describe('shouldSyncPosition', () => {
  const mark = { positionSec: 10, atMs: 1_000, playing: true };

  it('syncs with no mark, after the interval, and on seeks/jumps', () => {
    expect(shouldSyncPosition(null, 0, true, 0)).toBe(true);
    expect(shouldSyncPosition(
      mark, 15, true, 1_000 + POSITION_SYNC_INTERVAL_MS)).toBe(true);
    // 1s later but 40s further on: a seek, sync now.
    expect(shouldSyncPosition(mark, 50, true, 2_000)).toBe(true);
    // Seek backwards likewise.
    expect(shouldSyncPosition(mark, 0, true, 2_000)).toBe(true);
  });

  it('throttles normal playback and ignores junk positions', () => {
    expect(shouldSyncPosition(mark, 11, true, 2_000)).toBe(false);
    expect(shouldSyncPosition(mark, 13.9, true, 4_900)).toBe(false);
    expect(shouldSyncPosition(mark, Number.NaN, true, 2_000)).toBe(false);
    expect(shouldSyncPosition(mark, -1, true, 2_000)).toBe(false);
    // Paused: position should not drift, so no sync until the interval.
    const paused = { positionSec: 10, atMs: 1_000, playing: false };
    expect(shouldSyncPosition(paused, 10, false, 3_000)).toBe(false);
    expect(shouldSyncPosition(paused, 30, false, 3_000)).toBe(true);
    // Playback rate is accounted for before calling it a jump.
    expect(shouldSyncPosition(mark, 14, true, 3_000, { playbackRate: 2 }))
      .toBe(false);
    // A missed play/pause flip syncs immediately.
    expect(shouldSyncPosition(mark, 11, false, 2_000)).toBe(true);
  });
});

describe('mediaActionToCommand', () => {
  it('maps every action, validating the seek position', () => {
    expect(mediaActionToCommand({ action: 'play' })).toEqual({ type: 'play' });
    expect(mediaActionToCommand({ action: 'pause' })).toEqual({ type: 'pause' });
    expect(mediaActionToCommand({ action: 'next' })).toEqual({ type: 'next' });
    expect(mediaActionToCommand({ action: 'previous' }))
      .toEqual({ type: 'previous' });
    expect(mediaActionToCommand({ action: 'stop' })).toEqual({ type: 'stop' });
    expect(mediaActionToCommand({ action: 'seek', positionSec: 42 }))
      .toEqual({ type: 'seek', positionSec: 42 });
    expect(mediaActionToCommand({ action: 'seek', positionSec: 0 }))
      .toEqual({ type: 'seek', positionSec: 0 });
  });

  it('ignores malformed native payloads', () => {
    expect(mediaActionToCommand(null)).toBeNull();
    expect(mediaActionToCommand(undefined)).toBeNull();
    expect(mediaActionToCommand('play')).toBeNull();
    expect(mediaActionToCommand({})).toBeNull();
    expect(mediaActionToCommand({ action: 'explode' })).toBeNull();
    expect(mediaActionToCommand({ action: 'seek' })).toBeNull();
    expect(mediaActionToCommand({ action: 'seek', positionSec: -1 })).toBeNull();
    expect(mediaActionToCommand({ action: 'seek', positionSec: Number.NaN }))
      .toBeNull();
  });
});

describe('BackgroundAudioWeb fallback', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is a safe no-op without a Media Session (tests/SSR)', async () => {
    const web = new BackgroundAudioWeb();
    await expect(web.setNowPlaying({ title: 'T', playing: true }))
      .resolves.toBeUndefined();
    await expect(web.setPlaybackState({ playing: false }))
      .resolves.toBeUndefined();
    await expect(web.stop()).resolves.toBeUndefined();
    await expect(web.requestNotificationPermission())
      .resolves.toEqual({ granted: false });
    const handle = await web.addListener('mediaAction', () => undefined);
    await expect(handle.remove()).resolves.toBeUndefined();
  });

  it('mirrors state onto navigator.mediaSession when present', async () => {
    const session = {
      metadata: null as unknown,
      playbackState: 'none',
      setPositionState: vi.fn(),
    };
    class FakeMediaMetadata {
      constructor(public init: Record<string, unknown>) {}
    }
    vi.stubGlobal('navigator', { mediaSession: session });
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata);

    const web = new BackgroundAudioWeb();
    await web.setNowPlaying({
      title: 'T', artist: 'A', artworkUrl: 'https://x/t.jpg',
      durationSec: 120, positionSec: 30, playing: true,
    });
    expect(session.metadata).toBeInstanceOf(FakeMediaMetadata);
    expect((session.metadata as FakeMediaMetadata).init).toMatchObject({
      title: 'T', artist: 'A',
    });
    expect(session.playbackState).toBe('playing');
    expect(session.setPositionState).toHaveBeenCalledWith(
      { duration: 120, position: 30, playbackRate: 1 });

    await web.setPlaybackState({ playing: false, positionSec: 31, durationSec: 120 });
    expect(session.playbackState).toBe('paused');

    await web.stop();
    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('none');
  });
});

function fakePlugin() {
  const plugin: BackgroundAudioPlugin = {
    setNowPlaying: vi.fn(async () => undefined),
    setPlaybackState: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestNotificationPermission: vi.fn(async () => ({ granted: true })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  };
  return plugin;
}

describe('createBackgroundAudioBridge', () => {
  it('on web delegates state to the fallback but not action subscription', async () => {
    const plugin = fakePlugin();
    const bridge = createBackgroundAudioBridge(plugin, {
      isNativePlatform: () => false, isPluginAvailable: () => false,
    });
    expect(bridge.isNativeAvailable()).toBe(false);
    await bridge.setNowPlaying({ title: 'T', playing: true });
    await bridge.setPlaybackState({ playing: true });
    await bridge.stop();
    await expect(bridge.requestNotificationPermission())
      .resolves.toEqual({ granted: true });
    expect(plugin.setNowPlaying).toHaveBeenCalledOnce();
    // Web actions are handled by media-session handlers, not the plugin.
    const handle = await bridge.addMediaActionListener(() => undefined);
    expect(plugin.addListener).not.toHaveBeenCalled();
    await handle.remove();
  });

  it('on native without the plugin, everything is a quiet no-op', async () => {
    const plugin = fakePlugin();
    const bridge = createBackgroundAudioBridge(plugin, {
      isNativePlatform: () => true, isPluginAvailable: () => false,
    });
    expect(bridge.isNativeAvailable()).toBe(false);
    await bridge.setNowPlaying({ title: 'T', playing: true });
    await bridge.stop();
    await expect(bridge.requestNotificationPermission())
      .resolves.toEqual({ granted: false });
    await bridge.addMediaActionListener(() => undefined);
    expect(plugin.setNowPlaying).not.toHaveBeenCalled();
    expect(plugin.addListener).not.toHaveBeenCalled();
  });

  it('on native, only the latest subscriber receives actions', async () => {
    let nativeCb: ((e: MediaActionEvent) => void) | undefined;
    const removeNative = vi.fn(async () => undefined);
    const plugin = fakePlugin();
    plugin.addListener = vi.fn(async (_event, cb) => {
      nativeCb = cb;
      return { remove: removeNative };
    });
    const bridge = createBackgroundAudioBridge(plugin, {
      isNativePlatform: () => true, isPluginAvailable: () => true,
    });
    expect(bridge.isNativeAvailable()).toBe(true);

    const first = vi.fn();
    const second = vi.fn();
    const firstHandle = await bridge.addMediaActionListener(first);
    const secondHandle = await bridge.addMediaActionListener(second);
    expect(plugin.addListener).toHaveBeenCalledOnce(); // one native listener

    nativeCb?.({ action: 'pause' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ action: 'pause' });

    // Superseded subscriber removing itself must not unsubscribe `second`.
    await firstHandle.remove();
    expect(removeNative).not.toHaveBeenCalled();
    nativeCb?.({ action: 'play' });
    expect(second).toHaveBeenCalledTimes(2);

    await secondHandle.remove();
    expect(removeNative).toHaveBeenCalledOnce();
  });

  it('never rejects when the plugin throws', async () => {
    const boom = async (): Promise<never> => { throw new Error('native boom'); };
    const plugin: BackgroundAudioPlugin = {
      setNowPlaying: boom, setPlaybackState: boom, stop: boom,
      requestNotificationPermission: boom, addListener: boom,
    };
    const bridge = createBackgroundAudioBridge(plugin, {
      isNativePlatform: () => true, isPluginAvailable: () => true,
    });
    await expect(bridge.setNowPlaying({ title: 'T', playing: true }))
      .resolves.toBeUndefined();
    await expect(bridge.stop()).resolves.toBeUndefined();
    await expect(bridge.requestNotificationPermission())
      .resolves.toEqual({ granted: false });
    const handle = await bridge.addMediaActionListener(() => undefined);
    await expect(handle.remove()).resolves.toBeUndefined();
  });

  it('shared bridge is inert in the test environment', async () => {
    expect(backgroundAudio.isNativeAvailable()).toBe(false);
    await expect(backgroundAudio.setNowPlaying({ title: 'T', playing: true }))
      .resolves.toBeUndefined();
    await expect(backgroundAudio.stop()).resolves.toBeUndefined();
    const handle = await backgroundAudio.addMediaActionListener(() => undefined);
    await handle.remove();
  });
});

/* ------------------------------------------------- PlayerController wiring */

class FakeVideo {
  paused = true;
  currentTime = 0;
  duration = 120;
  playbackRate = 1;
  volume = 1;
  muted = false;
  src = '';
  error = null;
  readyState = 4;
  preload = '';
  textTracks: unknown[] = [];
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, fn: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  play(): Promise<void> {
    if (this.paused) { this.paused = false; this.dispatch('play'); }
    return Promise.resolve();
  }
  pause(): void {
    if (!this.paused) { this.paused = true; this.dispatch('pause'); }
  }
  canPlayType(): string { return ''; }
  load(): void { this.dispatch('loadeddata'); }
  dispatchEvent(): boolean { return true; }
  querySelectorAll(): unknown[] { return []; }
  appendChild(): void { /* captions not under test */ }
  removeAttribute(): void { this.src = ''; }
}

function fakeBridge() {
  let handler: ((e: MediaActionEvent) => void) | undefined;
  const remove = vi.fn(async () => undefined);
  const bridge: BackgroundAudioBridge = {
    isNativeAvailable: () => true,
    setNowPlaying: vi.fn(async () => undefined),
    setPlaybackState: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestNotificationPermission: vi.fn(async () => ({ granted: true })),
    addMediaActionListener: vi.fn(async (cb) => {
      handler = cb;
      return { remove };
    }),
  };
  return { bridge, remove, emit: (e: MediaActionEvent) => handler?.(e) };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('PlayerController background-audio wiring', () => {
  it('mirrors load/play/pause/seek, throttles timeupdate, handles actions', async () => {
    const { bridge, remove, emit } = fakeBridge();
    const states: boolean[] = [];
    const controller = new PlayerController(
      { onStateChange: (playing) => states.push(playing) }, bridge);
    const video = new FakeVideo();
    await controller.attach(video as unknown as HTMLVideoElement);
    expect(bridge.addMediaActionListener).toHaveBeenCalledOnce();

    await controller.load(details(), { audioOnly: true });
    await flush();
    // load() starts the service; candidate attempt already pressed play,
    // so now-playing is playing and notification permission was requested.
    expect(bridge.setNowPlaying).toHaveBeenCalledWith(expect.objectContaining({
      title: 'A Video', artist: 'A Channel', playing: true, durationSec: 120,
    }));
    expect(bridge.requestNotificationPermission).toHaveBeenCalledOnce();
    expect(bridge.setNowPlaying).toHaveBeenLastCalledWith(
      expect.objectContaining({ playing: true }));
    expect(states).toEqual([true]);

    // timeupdate within the interval is throttled…
    const stateCalls = vi.mocked(bridge.setPlaybackState).mock.calls.length;
    video.currentTime = 1;
    video.dispatch('timeupdate');
    expect(bridge.setPlaybackState).toHaveBeenCalledTimes(stateCalls);
    // …but a position jump (sponsor skip) syncs immediately.
    video.currentTime = 40;
    video.dispatch('timeupdate');
    expect(bridge.setPlaybackState).toHaveBeenLastCalledWith(
      { playing: true, positionSec: 40, durationSec: 120 });

    // Explicit seek syncs at once; the following `seeked` is deduped.
    controller.seek(60);
    expect(bridge.setPlaybackState).toHaveBeenLastCalledWith(
      expect.objectContaining({ positionSec: 60 }));
    const afterSeek = vi.mocked(bridge.setPlaybackState).mock.calls.length;
    video.dispatch('seeked');
    expect(bridge.setPlaybackState).toHaveBeenCalledTimes(afterSeek);

    // Lock-screen actions drive the player.
    emit({ action: 'seek', positionSec: 90 });
    expect(video.currentTime).toBe(90);
    emit({ action: 'pause' });
    expect(video.paused).toBe(true);
    expect(bridge.setPlaybackState).toHaveBeenLastCalledWith(
      expect.objectContaining({ playing: false, positionSec: 90 }));
    emit({ action: 'play' });
    await flush();
    expect(video.paused).toBe(false);
    // Permission is still only requested once.
    expect(bridge.requestNotificationPermission).toHaveBeenCalledOnce();

    // Stop action pauses and tears the service down; a later play
    // re-creates it with setNowPlaying rather than a bare state update.
    emit({ action: 'stop' });
    await flush();
    expect(video.paused).toBe(true);
    expect(bridge.stop).toHaveBeenCalledOnce();
    emit({ action: 'play' });
    await flush();
    expect(video.paused).toBe(false);
    expect(bridge.setNowPlaying).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'A Video', playing: true }));

    // Queue exhausted on ended -> service stops.
    video.paused = true;
    video.dispatch('ended');
    await flush();
    expect(bridge.stop).toHaveBeenCalledTimes(2);

    await controller.destroy();
    expect(remove).toHaveBeenCalledOnce();
    expect(bridge.stop).toHaveBeenCalledTimes(3);
  });
});
