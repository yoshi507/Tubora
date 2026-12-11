/**
 * Native-player bridge for Tubora (original MIT code).
 *
 * On Android the `TuboraNativePlayer` Capacitor plugin (plugins/native-player)
 * owns a Media3 ExoPlayer in a mediaPlayback foreground service, so playback
 * is not subject to WebView CORS / codec / PO-token failures on googlevideo
 * URLs. This module is the typed JS side: the plugin contract, feature
 * detection, and the pure candidate builder that orders stream routes for
 * the native fallthrough logic.
 *
 * On web/desktop/iOS there is no native player: `isNativePlayerAvailable()`
 * is false and callers must keep using the WebView player. The registered
 * web fallback exists only so importing/calling this module never throws —
 * its `load()` rejects as unavailable.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { StreamFormat, VideoDetails } from '@/core/types';

export type { PluginListenerHandle };

export const NATIVE_PLAYER_PLUGIN = 'TuboraNativePlayer';

/* ------------------------------------------------------------------ types */

export type NativeCandidateKind = 'hls' | 'dash' | 'progressive' | 'audio';

export interface NativePlaybackCandidate {
  url: string;
  kind: NativeCandidateKind;
  /** Human label for error/retry UI, e.g. "Proxied 360p", "HLS stream". */
  label: string;
  /** Where the URL is served from (diagnostics; native side ignores it). */
  origin: StreamOrigin;
}

export type StreamOrigin =
  | 'proxied' | 'googlevideo' | 'youtube' | 'lbry' | 'data' | 'other';

export interface NativeLoadOptions {
  candidates: NativePlaybackCandidate[];
  startPositionMs?: number;
  autoplay?: boolean;
  audioOnly?: boolean;
  title?: string;
  artist?: string;
  artworkUrl?: string;
  loop?: boolean;
}

export type NativePlayerState =
  | 'idle' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error';

export interface NativePlayerStateEvent {
  state: NativePlayerState;
  positionMs: number;
  /** 0 when unknown (live / not yet prepared). */
  durationMs: number;
  /** Index into the loaded candidate list, -1 when none is active. */
  candidateIndex: number;
  error?: string;
}

export interface NativePlayerSnapshot extends NativePlayerStateEvent {
  muted: boolean;
  volume: number;
  rate: number;
}

export interface CandidateFailedEvent {
  index: number;
  label: string;
  error: string;
}

export type NativeMediaAction =
  | 'play' | 'pause' | 'next' | 'previous' | 'stop' | 'seek';

export interface NativeMediaActionEvent {
  action: NativeMediaAction;
  /** Only meaningful for `seek`. */
  positionMs?: number;
}

export interface NativeBounds {
  /** CSS pixels (= dp) relative to the WebView viewport, as from
   *  `getBoundingClientRect()`. Native multiplies by display density. */
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** Native plugin contract; implemented in `plugins/native-player`. */
export interface NativePlayerPlugin {
  /**
   * Load candidates, trying each in order on error/stall. Resolves when the
   * first candidate reaches ready/playing; rejects after all fail (or when
   * superseded by a newer load/stop) with a per-candidate summary.
   */
  load(options: NativeLoadOptions): Promise<NativePlayerStateEvent>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seekTo(options: { positionMs: number }): Promise<void>;
  setRate(options: { rate: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  setMuted(options: { muted: boolean }): Promise<void>;
  setLoop(options: { loop: boolean }): Promise<void>;
  /** Position/hide the video overlay. `visible:false` keeps audio playing. */
  setBounds(bounds: NativeBounds): Promise<void>;
  /** Stop playback, remove the overlay and the foreground service. */
  stop(): Promise<void>;
  getState(): Promise<NativePlayerSnapshot>;
  /** Ask for POST_NOTIFICATIONS (Android 13+); resolves the grant state. */
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  addListener(
    event: 'stateChanged',
    cb: (event: NativePlayerStateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'candidateFailed',
    cb: (event: CandidateFailedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'mediaAction',
    cb: (event: NativeMediaActionEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'tap',
    cb: () => void,
  ): Promise<PluginListenerHandle>;
  /** Vertical swipe over the native overlay (Shorts feed navigation). */
  addListener(
    event: 'swipe',
    cb: (event: { direction: 'next' | 'previous' }) => void,
  ): Promise<PluginListenerHandle>;
}

/* --------------------------------------------------------- feature detect */

export interface NativePlayerAvailabilityOptions {
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

/** True only on Android with the native plugin actually present. */
export function isNativePlayerAvailable(
  opts: NativePlayerAvailabilityOptions = {},
): boolean {
  try {
    const platform = (opts.getPlatform ?? (() => Capacitor.getPlatform()))();
    if (platform !== 'android') return false;
    return (opts.isPluginAvailable
      ?? ((name: string) => Capacitor.isPluginAvailable(name)))(
      NATIVE_PLAYER_PLUGIN);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ pure helpers */

/** Classify where a stream URL is served from (mirrors playback/index.ts;
 *  duplicated here so this module never imports the player controller). */
export function classifyNativeStreamUrl(url: string): StreamOrigin {
  if (url.startsWith('data:')) return 'data';
  try {
    const host = new URL(url).host.toLowerCase();
    if (host.endsWith('googlevideo.com')) return 'googlevideo';
    if (host.endsWith('youtube.com')) return 'youtube';
    if (host.endsWith('odycdn.com')) return 'lbry';
    return 'proxied';
  } catch { return 'other'; }
}

/** Infer the native candidate kind from a URL alone. */
export function kindForUrl(url: string): NativeCandidateKind {
  const lower = url.toLowerCase();
  // Manifest URLs often carry the marker in the path/query, not as a suffix
  // (e.g. manifest.googlevideo.com/api/manifest/hls/.../index.m3u8,
  //  /api/manifest/dash/id/... with no .mpd at all).
  if (lower.includes('.m3u8') || lower.includes('/manifest/hls')
    || lower.includes('mime=application%2fx-mpegurl')
    || lower.includes('mime=application/x-mpegurl')) return 'hls';
  if (lower.includes('.mpd') || lower.includes('/manifest/dash')
    || lower.includes('mime=application%2fdash+xml')
    || lower.includes('mime=application/dash+xml')
    || lower.startsWith('data:application/dash+xml')) return 'dash';
  if (/\.(m4a|mp3|aac|opus|ogg|oga|flac|wav)(\?|#|$)/.test(lower)) return 'audio';
  return 'progressive';
}

/** Infer the native candidate kind from an extracted format. */
export function kindForFormat(format: StreamFormat): NativeCandidateKind {
  const mime = format.mimeType.toLowerCase();
  if (mime.includes('mpegurl') || mime.includes('x-mpegurl')) return 'hls';
  if (mime.includes('dash+xml')) return 'dash';
  const fromUrl = kindForUrl(format.url);
  if (fromUrl === 'hls' || fromUrl === 'dash') return fromUrl;
  if (format.audioOnly || (format.hasAudio && !format.hasVideo)) return 'audio';
  return 'progressive';
}

function heightOf(format: StreamFormat): number {
  const m = format.qualityLabel?.match(/(\d{3,4})p/);
  return m ? Number(m[1]) : 0;
}

/** Lower is better. AAC/m4a decodes everywhere; Opus is fine on Android;
 *  AVC beats VP9/AV1 for hardware decode on older devices. */
function codecRank(format: StreamFormat): number {
  const mime = format.mimeType.toLowerCase();
  if (mime.includes('mp4a') || mime.includes('aac') || mime.includes('avc1')) return 0;
  if (mime.includes('opus') || mime.includes('vp9') || mime.includes('vp09')) return 1;
  if (mime.includes('av01')) return 3;
  return 2;
}

function originRank(url: string): number {
  const origin = classifyNativeStreamUrl(url);
  return origin === 'proxied' ? 0 : origin === 'lbry' ? 3 : 1;
}

/** Native ExoPlayer cannot load blob: URLs; data: only makes sense for a
 *  DASH manifest. Everything else must be http(s). */
function isNativeLoadable(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://')
    || url.startsWith('data:application/dash+xml');
}

export interface BuildNativeCandidatesOptions {
  audioOnly?: boolean;
  /** Cap muxed height preference (default 1080). Higher formats are not
   *  excluded, just deprioritised below within-cap ones. */
  maxHeight?: number;
  /** Maximum candidates returned (default 8). */
  maxCandidates?: number;
}

/**
 * Ordered native candidates for `details`, most-likely-to-work first. The
 * native side walks this list on error/stall, preserving position.
 *
 * Video: HLS manifest -> proxied muxed -> direct muxed -> DASH manifest ->
 * LBRY muxed. Adaptive (separate audio+video) streams are only ever reached
 * through the DASH manifest, which pairs the tracks — a video-only
 * progressive format (no audio track) is NEVER a candidate.
 *
 * Audio: audio formats (AAC/m4a first) -> proxied muxed -> direct muxed ->
 * HLS -> DASH (video track disabled natively) -> LBRY muxed.
 */
export function buildNativePlaybackCandidates(
  details: Pick<VideoDetails, 'formats' | 'hlsManifestUrl' | 'dashManifestUrl'>,
  opts: BuildNativeCandidatesOptions = {},
): NativePlaybackCandidate[] {
  const maxHeight = opts.maxHeight ?? 1080;
  const formats = (details.formats ?? []).filter(
    (f) => f.url && isNativeLoadable(f.url));
  const out: NativePlaybackCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: NativePlaybackCandidate) => {
    if (!c.url || seen.has(c.url)) return;
    seen.add(c.url);
    out.push(c);
  };
  const pushFormat = (f: StreamFormat, label: string) => push({
    url: f.url, kind: kindForFormat(f), label,
    origin: classifyNativeStreamUrl(f.url),
  });
  const pushManifest = (kind: 'hls' | 'dash', url: string | undefined) => {
    if (!url || !isNativeLoadable(url)) return;
    push({
      url, kind, origin: classifyNativeStreamUrl(url),
      label: kind === 'hls' ? 'HLS stream' : 'DASH stream',
    });
  };

  const byBitrate = (a: StreamFormat, b: StreamFormat) =>
    (b.bitrate ?? 0) - (a.bitrate ?? 0);
  // Muxed: within-cap heights first (best first), then codec, then bitrate.
  // Origin grouping is applied by the caller (proxied before direct).
  const muxedSort = (a: StreamFormat, b: StreamFormat) => {
    const ha = heightOf(a);
    const hb = heightOf(b);
    const capA = ha === 0 || ha <= maxHeight ? 0 : 1;
    const capB = hb === 0 || hb <= maxHeight ? 0 : 1;
    return capA - capB
      || Math.min(hb || 360, maxHeight) - Math.min(ha || 360, maxHeight)
      || codecRank(a) - codecRank(b)
      || byBitrate(a, b);
  };
  const muxed = formats.filter((f) => f.hasAudio && f.hasVideo);
  const proxiedMuxed = muxed
    .filter((f) => classifyNativeStreamUrl(f.url) === 'proxied').sort(muxedSort);
  const directMuxed = muxed
    .filter((f) => ['googlevideo', 'youtube', 'other']
      .includes(classifyNativeStreamUrl(f.url))).sort(muxedSort);
  const lbryMuxed = muxed
    .filter((f) => classifyNativeStreamUrl(f.url) === 'lbry').sort(muxedSort);
  const pushMuxed = () => {
    for (const f of proxiedMuxed) {
      pushFormat(f, `Proxied ${f.qualityLabel ?? 'video'}`);
    }
    for (const f of directMuxed) {
      pushFormat(f, `Direct ${f.qualityLabel ?? 'video'}`);
    }
  };

  if (opts.audioOnly) {
    const audio = formats
      .filter((f) => f.hasAudio && !f.hasVideo)
      .sort((a, b) => codecRank(a) - codecRank(b)
        || originRank(a.url) - originRank(b.url) || byBitrate(a, b));
    for (const f of audio) {
      const kbps = f.bitrate ? ` ${Math.round(f.bitrate / 1000)}kbps` : '';
      const codec = codecRank(f) === 0 ? 'AAC' : codecRank(f) === 1 ? 'Opus' : 'Audio';
      pushFormat(f, `${codec}${kbps}`.trim());
    }
    pushMuxed();
    pushManifest('hls', details.hlsManifestUrl);
    pushManifest('dash', details.dashManifestUrl);
    for (const f of lbryMuxed) pushFormat(f, 'LBRY stream');
  } else {
    pushManifest('hls', details.hlsManifestUrl);
    pushMuxed();
    pushManifest('dash', details.dashManifestUrl);
    for (const f of lbryMuxed) pushFormat(f, 'LBRY stream');
    // Deliberately no video-only formats: silent video is not a fallback.
  }
  return out.slice(0, opts.maxCandidates ?? 8);
}

/** Alias matching the WebView builder's name; prefer the explicit name when
 *  both builders are imported in one module. */
export const buildPlaybackCandidates = buildNativePlaybackCandidates;

/** Build the full native `load()` payload from extracted details. */
export function toNativeLoadOptions(
  details: VideoDetails,
  opts: BuildNativeCandidatesOptions & {
    startPositionMs?: number;
    autoplay?: boolean;
    loop?: boolean;
  } = {},
): NativeLoadOptions {
  const options: NativeLoadOptions = {
    candidates: buildNativePlaybackCandidates(details, opts),
    audioOnly: opts.audioOnly ?? false,
    autoplay: opts.autoplay ?? true,
    loop: opts.loop ?? false,
    title: details.title?.trim() ? details.title : 'Tubora',
  };
  if (opts.startPositionMs !== undefined
    && Number.isFinite(opts.startPositionMs) && opts.startPositionMs > 0) {
    options.startPositionMs = Math.round(opts.startPositionMs);
  }
  if (details.channelName?.trim()) options.artist = details.channelName;
  if (details.thumbnail?.trim()) options.artworkUrl = details.thumbnail;
  return options;
}

/* ----------------------------------------------------------- web fallback */

/**
 * Web/desktop/iOS stand-in: every control is a harmless no-op and `load()`
 * rejects, so a caller that forgot the availability check falls back to the
 * WebView player instead of hanging.
 */
export class NativePlayerWeb implements NativePlayerPlugin {
  async load(): Promise<NativePlayerStateEvent> {
    throw new Error('TuboraNativePlayer is only available on Android');
  }
  async play(): Promise<void> { /* no native player */ }
  async pause(): Promise<void> { /* no native player */ }
  async seekTo(): Promise<void> { /* no native player */ }
  async setRate(): Promise<void> { /* no native player */ }
  async setVolume(): Promise<void> { /* no native player */ }
  async setMuted(): Promise<void> { /* no native player */ }
  async setLoop(): Promise<void> { /* no native player */ }
  async setBounds(): Promise<void> { /* no native player */ }
  async stop(): Promise<void> { /* no native player */ }
  async getState(): Promise<NativePlayerSnapshot> {
    return {
      state: 'idle', positionMs: 0, durationMs: 0, candidateIndex: -1,
      muted: false, volume: 1, rate: 1,
    };
  }
  async requestNotificationPermission(): Promise<{ granted: boolean }> {
    return { granted: false };
  }
  async addListener(): Promise<PluginListenerHandle> {
    return { remove: async () => { /* nothing subscribed */ } };
  }
}

/** The Capacitor-registered plugin (native on Android, web fallback else). */
export const TuboraNativePlayer = registerPlugin<NativePlayerPlugin>(
  NATIVE_PLAYER_PLUGIN,
  { web: () => new NativePlayerWeb() },
);
