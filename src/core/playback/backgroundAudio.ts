/**
 * Background-audio bridge for Tubora (original MIT code).
 *
 * On Android/iOS the native `TuboraBackgroundAudio` Capacitor plugin owns a
 * foreground service + media notification; the web player stays the single
 * source of truth for playback and the plugin only mirrors state out and
 * forwards lock-screen / notification / headset actions back in as
 * `mediaAction` events.
 *
 * On web/desktop there is no native service: the registered web fallback
 * mirrors state onto the Media Session API (`navigator.mediaSession`), and
 * action handling stays with PlayerController's own media-session handlers
 * (so the bridge deliberately does not subscribe the fallback to actions —
 * that would double-handle play/pause/next).
 *
 * Everything here is safe to import and call in tests / SSR / plain web:
 * feature detection is guarded and the `backgroundAudio` bridge swallows
 * plugin errors instead of throwing into playback code.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { VideoDetails } from '@/core/types';

export type { PluginListenerHandle };

export const BACKGROUND_AUDIO_PLUGIN = 'TuboraBackgroundAudio';

/** How often `timeupdate` may push a position sync to the native side. */
export const POSITION_SYNC_INTERVAL_MS = 5_000;

export interface NowPlayingInfo {
  title: string;
  artist?: string;
  artworkUrl?: string;
  durationSec?: number;
  positionSec?: number;
  playing: boolean;
}

export interface PlaybackStateInfo {
  playing: boolean;
  positionSec?: number;
  durationSec?: number;
}

export type MediaAction =
  | 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'stop';

export interface MediaActionEvent {
  action: MediaAction;
  /** Only meaningful for `seek`. */
  positionSec?: number;
}

/** Native plugin contract; implemented in `plugins/` (Android) and by
 *  {@link BackgroundAudioWeb} on web/desktop. */
export interface BackgroundAudioPlugin {
  /** Start/refresh the foreground service + notification. */
  setNowPlaying(info: NowPlayingInfo): Promise<void>;
  /** Update play state/position without rebuilding the notification. */
  setPlaybackState(state: PlaybackStateInfo): Promise<void>;
  /** Stop the service and remove the notification. */
  stop(): Promise<void>;
  /** Ask for POST_NOTIFICATIONS (Android 13+); resolves the grant state. */
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  addListener(
    event: 'mediaAction',
    cb: (event: MediaActionEvent) => void,
  ): Promise<PluginListenerHandle>;
}

/* ------------------------------------------------------------ pure helpers */

/** Finite, non-negative seconds; `undefined` for junk input. */
function cleanSec(value: number | undefined | null): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value : undefined;
}

/** Duration must be strictly positive to be worth sending. */
function cleanDuration(value: number | undefined | null): number | undefined {
  const sec = cleanSec(value);
  return sec !== undefined && sec > 0 ? sec : undefined;
}

function clampToDuration(
  positionSec: number | undefined, durationSec: number | undefined,
): number | undefined {
  if (positionSec === undefined) return undefined;
  return durationSec === undefined
    ? positionSec : Math.min(positionSec, durationSec);
}

/** Map video details (+ live state) onto the plugin's now-playing shape. */
export function toNowPlaying(
  details: Pick<VideoDetails, 'title' | 'channelName' | 'thumbnail' | 'durationSec'>,
  playing: boolean,
  positionSec?: number,
): NowPlayingInfo {
  const durationSec = cleanDuration(details.durationSec);
  const info: NowPlayingInfo = {
    title: details.title?.trim() ? details.title : 'Tubora',
    playing,
  };
  if (details.channelName?.trim()) info.artist = details.channelName;
  if (details.thumbnail?.trim()) info.artworkUrl = details.thumbnail;
  if (durationSec !== undefined) info.durationSec = durationSec;
  const position = clampToDuration(cleanSec(positionSec), durationSec);
  if (position !== undefined) info.positionSec = position;
  return info;
}

/** Map live player state onto the plugin's playback-state shape. */
export function toPlaybackState(
  playing: boolean, positionSec?: number, durationSec?: number,
): PlaybackStateInfo {
  const duration = cleanDuration(durationSec);
  const state: PlaybackStateInfo = { playing };
  const position = clampToDuration(cleanSec(positionSec), duration);
  if (position !== undefined) state.positionSec = position;
  if (duration !== undefined) state.durationSec = duration;
  return state;
}

export interface PositionSyncMark {
  positionSec: number;
  /** Wall-clock time (ms) when this mark was synced. */
  atMs: number;
  playing: boolean;
}

export interface ShouldSyncOptions {
  intervalMs?: number;
  /** Deviation from the expected position that counts as a seek/jump. */
  jumpThresholdSec?: number;
  playbackRate?: number;
}

/**
 * Throttle decision for `timeupdate` position syncs: sync when there is no
 * previous mark, when the interval has elapsed, or when the position has
 * jumped away from where continuous playback would have put it (a seek,
 * sponsor skip, repeat-one restart, …) so the notification scrubber never
 * lags a seek by up to a whole interval.
 */
export function shouldSyncPosition(
  last: PositionSyncMark | null,
  positionSec: number,
  playing: boolean,
  nowMs: number,
  opts: ShouldSyncOptions = {},
): boolean {
  if (cleanSec(positionSec) === undefined || !Number.isFinite(nowMs)) return false;
  if (!last) return true;
  const intervalMs = opts.intervalMs ?? POSITION_SYNC_INTERVAL_MS;
  const elapsedMs = nowMs - last.atMs;
  if (elapsedMs < 0 || elapsedMs >= intervalMs) return true;
  const rate = opts.playbackRate !== undefined
    && Number.isFinite(opts.playbackRate) && opts.playbackRate > 0
    ? opts.playbackRate : 1;
  // A play/pause flip is normally synced by its own event (which also
  // re-marks); if one was missed, don't let the notification lag it.
  if (playing !== last.playing) return true;
  const expected = last.positionSec
    + (last.playing ? (elapsedMs / 1000) * rate : 0);
  return Math.abs(positionSec - expected) > (opts.jumpThresholdSec ?? 2);
}

/** A validated command for PlayerController, derived from a media action. */
export type PlayerCommand =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'seek'; positionSec: number }
  | { type: 'stop' };

/**
 * Validate/map an untrusted `mediaAction` payload (it crosses the native
 * bridge, so don't trust its shape) to a player command, or `null` to ignore.
 */
export function mediaActionToCommand(event: unknown): PlayerCommand | null {
  if (!event || typeof event !== 'object') return null;
  const { action, positionSec } = event as Partial<MediaActionEvent>;
  switch (action) {
    case 'play': return { type: 'play' };
    case 'pause': return { type: 'pause' };
    case 'next': return { type: 'next' };
    case 'previous': return { type: 'previous' };
    case 'stop': return { type: 'stop' };
    case 'seek': {
      const position = cleanSec(positionSec);
      return position === undefined ? null : { type: 'seek', positionSec: position };
    }
    default: return null;
  }
}

/* ---------------------------------------------------------- web fallback */

function mediaSession(): MediaSession | undefined {
  try {
    return (globalThis.navigator as Navigator & { mediaSession?: MediaSession })
      ?.mediaSession;
  } catch { return undefined; }
}

function setWebPositionState(
  session: MediaSession, positionSec?: number, durationSec?: number,
): void {
  const duration = cleanDuration(durationSec);
  const position = clampToDuration(cleanSec(positionSec), duration);
  if (duration === undefined || position === undefined) return;
  try {
    session.setPositionState?.({ duration, position, playbackRate: 1 });
  } catch { /* unsupported / inconsistent state */ }
}

/**
 * Web/desktop implementation: mirrors state onto the Media Session API.
 * No-ops where that API is missing (tests, older browsers). Action
 * listeners are accepted (interface completeness) but never fire — on web,
 * PlayerController's own media-session handlers receive those actions.
 */
export class BackgroundAudioWeb implements BackgroundAudioPlugin {
  private listeners = new Set<(event: MediaActionEvent) => void>();

  async setNowPlaying(info: NowPlayingInfo): Promise<void> {
    const session = mediaSession();
    if (!session) return;
    try {
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = new MediaMetadata({
          title: info.title,
          artist: info.artist ?? '',
          artwork: info.artworkUrl
            ? [{ src: info.artworkUrl, sizes: '480x360', type: 'image/jpeg' }]
            : [],
        });
      }
      session.playbackState = info.playing ? 'playing' : 'paused';
      setWebPositionState(session, info.positionSec, info.durationSec);
    } catch { /* Media Session is progressive enhancement */ }
  }

  async setPlaybackState(state: PlaybackStateInfo): Promise<void> {
    const session = mediaSession();
    if (!session) return;
    try {
      session.playbackState = state.playing ? 'playing' : 'paused';
      setWebPositionState(session, state.positionSec, state.durationSec);
    } catch { /* ignore */ }
  }

  async stop(): Promise<void> {
    const session = mediaSession();
    if (!session) return;
    try {
      session.metadata = null;
      session.playbackState = 'none';
    } catch { /* ignore */ }
  }

  async requestNotificationPermission(): Promise<{ granted: boolean }> {
    // Never prompt from the web fallback; just report the existing state.
    try {
      return {
        granted: typeof Notification !== 'undefined'
          && Notification.permission === 'granted',
      };
    } catch { return { granted: false }; }
  }

  async addListener(
    _event: 'mediaAction',
    cb: (event: MediaActionEvent) => void,
  ): Promise<PluginListenerHandle> {
    this.listeners.add(cb);
    return { remove: async () => { this.listeners.delete(cb); } };
  }
}

/** The Capacitor-registered plugin (native on Android/iOS, web fallback else). */
export const TuboraBackgroundAudio = registerPlugin<BackgroundAudioPlugin>(
  BACKGROUND_AUDIO_PLUGIN,
  { web: () => new BackgroundAudioWeb() },
);

/* ------------------------------------------------------------- safe bridge */

/**
 * What PlayerController talks to. Every method resolves (never rejects):
 * background audio is an enhancement and must not break playback when the
 * native plugin is absent or errors.
 */
export interface BackgroundAudioBridge {
  /** True only on a native platform with the plugin actually present. */
  isNativeAvailable(): boolean;
  setNowPlaying(info: NowPlayingInfo): Promise<void>;
  setPlaybackState(state: PlaybackStateInfo): Promise<void>;
  stop(): Promise<void>;
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  /**
   * Subscribe to lock-screen/notification actions. Only the most recent
   * subscriber receives events (a fresh PlayerController supersedes a
   * leaked older one instead of both reacting), and on web this is a no-op
   * because media-session handlers already cover those actions.
   */
  addMediaActionListener(
    cb: (event: MediaActionEvent) => void,
  ): Promise<PluginListenerHandle>;
}

export interface BackgroundAudioBridgeOptions {
  isNativePlatform?: () => boolean;
  isPluginAvailable?: (name: string) => boolean;
}

function guarded(fn: () => boolean): boolean {
  try { return fn(); } catch { return false; }
}

export function createBackgroundAudioBridge(
  plugin: BackgroundAudioPlugin,
  opts: BackgroundAudioBridgeOptions = {},
): BackgroundAudioBridge {
  const isNative = () => guarded(opts.isNativePlatform
    ?? (() => Capacitor.isNativePlatform()));
  const isAvailable = () => guarded(() => (opts.isPluginAvailable
    ?? ((name: string) => Capacitor.isPluginAvailable(name)))(
    BACKGROUND_AUDIO_PLUGIN));
  const isNativeAvailable = () => isNative() && isAvailable();
  // On web, delegate to the Media Session fallback. On a native platform
  // without the plugin, calling through would just reject as unimplemented.
  const shouldDelegate = () => !isNative() || isAvailable();

  let handler: ((event: MediaActionEvent) => void) | null = null;
  let nativeHandle: PluginListenerHandle | null = null;
  let subscribed = false;

  const call = async (fn: () => Promise<void>): Promise<void> => {
    if (!shouldDelegate()) return;
    try { await fn(); } catch { /* background audio must not break playback */ }
  };

  return {
    isNativeAvailable,
    setNowPlaying: (info) => call(() => plugin.setNowPlaying(info)),
    setPlaybackState: (state) => call(() => plugin.setPlaybackState(state)),
    stop: () => call(() => plugin.stop()),
    async requestNotificationPermission(): Promise<{ granted: boolean }> {
      if (!shouldDelegate()) return { granted: false };
      try {
        const result = await plugin.requestNotificationPermission();
        return { granted: result?.granted === true };
      } catch { return { granted: false }; }
    },
    async addMediaActionListener(cb) {
      handler = cb;
      if (isNativeAvailable() && !subscribed) {
        subscribed = true;
        try {
          nativeHandle = await plugin.addListener(
            'mediaAction', (event) => handler?.(event));
        } catch {
          subscribed = false;
          nativeHandle = null;
        }
      }
      return {
        remove: async () => {
          // A superseded subscriber removing itself must not unsubscribe
          // the controller that replaced it.
          if (handler !== cb) return;
          handler = null;
          subscribed = false;
          const handle = nativeHandle;
          nativeHandle = null;
          try { await handle?.remove(); } catch { /* ignore */ }
        },
      };
    },
  };
}

/** Shared bridge used by PlayerController. */
export const backgroundAudio: BackgroundAudioBridge =
  createBackgroundAudioBridge(TuboraBackgroundAudio);
