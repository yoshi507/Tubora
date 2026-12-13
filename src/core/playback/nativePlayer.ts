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
import type {
  StreamFormat, StreamManifest, StreamSource, VideoDetails,
} from '@/core/types';
import { cardThumbnailUrl, urlHasPotToken } from '@/core/types';

export { urlHasPotToken };

export type { StreamManifest, StreamSource };

export type { PluginListenerHandle };

export const NATIVE_PLAYER_PLUGIN = 'TuboraNativePlayer';

/* ------------------------------------------------------------------ types */

export type NativeCandidateKind = 'hls' | 'dash' | 'progressive' | 'audio' | 'merged';

export interface NativePlaybackCandidate {
  url: string;
  kind: NativeCandidateKind;
  /** Human label for error/retry UI, route included when known,
   *  e.g. "AAC 131kbps (iOS)", "HLS (Invidious)", "Proxied 360p". */
  label: string;
  /** Where the URL is served from (diagnostics; native side ignores it). */
  origin: StreamOrigin;
  /** Route/client that minted the URL (diagnostics + diversity order). */
  source?: StreamSource;
  /** Stream/manifest is pot-bearing (diagnostics; ordering already
   *  applied it — pot routes lead, see buildNativePlaybackCandidates). */
  hasPotToken?: boolean;
  /** Per-candidate request headers, applied natively to the manifest /
   *  segment / media requests of this candidate only. */
  headers?: Record<string, string>;
  /** Audio track URL for kind 'merged' (adaptive video+audio paired
   *  natively via MergingMediaSource, no DASH manifest involved). */
  audioUrl?: string;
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
  /** Route/client of the failed candidate, when known. */
  source?: StreamSource;
}

export type NativeMediaAction =
  | 'play' | 'pause' | 'next' | 'previous' | 'stop' | 'seek';

export interface NativeMediaActionEvent {
  action: NativeMediaAction;
  /** Only meaningful for `seek`. */
  positionMs?: number;
}

export type NativeResizeMode = 'fit' | 'zoom';

export interface NativeBounds {
  /** CSS pixels (= dp) relative to the WebView viewport, as from
   *  `getBoundingClientRect()`. Native multiplies by display density. */
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /**
   * How the video fills the bounds rect. `fit` (default, Watch) letterboxes
   * inside the rect; `zoom` (Shorts) aspect-fills and centre-crops, so a
   * landscape clip in a vertical rect has no black bars.
   */
  resizeMode?: NativeResizeMode;
  /**
   * Render behind a transparent WebView instead of above it (Shorts
   * full-bleed): web chrome — header, action rail, channel/title,
   * progress — then draws and receives touches over the video, so the
   * bounds can cover the whole viewport with no occlusion insets
   * shrinking/offsetting the picture. The page must make its own
   * background transparent over the bounds. Default false (above).
   */
  behindWebView?: boolean;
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
  /**
   * Show/hide the overlay independently of bounds (comments sheet open):
   * hiding keeps playback + the last bounds, so showing restores the
   * overlay in place without the page scrolling the stage offscreen.
   * Bounds updates do not override a hidden overlay until this is
   * called with `visible:true`.
   */
  setOverlayVisible(options: { visible: boolean }): Promise<void>;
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

/** Effective pot provenance: extraction tag, else re-check the URL so
 *  cached/untagged details still order pot routes first. */
export function formatHasPotToken(format: StreamFormat): boolean {
  return format.hasPotToken ?? urlHasPotToken(format.url);
}
export function manifestHasPotToken(manifest: StreamManifest): boolean {
  return manifest.hasPotToken ?? urlHasPotToken(manifest.url);
}
/** Sort key: pot-bearing first. */
function potRank(hasPot: boolean): number { return hasPot ? 0 : 1; }

/* ------------------------------------- chunked-range mirror (Java twin) */

/**
 * Bounded-range size the native ChunkedHttpDataSource uses for
 * progressive/audio candidates. Pot-less googlevideo URLs 403 on
 * open-ended/large ranges but serve bounded ones (verified live
 * 2026-12-11: 1MiB ok, 10MiB/open-ended 403); 512KiB stays safely
 * under the threshold. These pure helpers mirror the Java arithmetic
 * (plugins/native-player/.../ChunkedHttpDataSource.java) so the chunk
 * logic is unit-testable here; keep the two in sync.
 */
export const NATIVE_CHUNK_SIZE_BYTES = 512 * 1024;

/** Length of one bounded request for a logical read of
 *  `requestedLength` bytes (-1 = unset/open-ended). */
export function chunkedRangeLength(
  requestedLength: number, chunkSize = NATIVE_CHUNK_SIZE_BYTES,
): number {
  return requestedLength < 0 ? chunkSize : Math.min(chunkSize, requestedLength);
}

/** Total resource length from a Content-Range header
 *  (`bytes start-end/total`), or null when absent/`*`. */
export function contentRangeTotal(header: string | undefined): number | null {
  const m = header?.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  return m ? Number(m[1]) : null;
}

/**
 * Logical length to report from open(): the requested length when set
 * (capped by any inferred total), else the inferred remaining length
 * (Content-Range total / full-body Content-Length / clen), else -1
 * (unknown). A short chunk alone does not prove EOF — a server may
 * cap range size below the request — so it never shrinks the logical
 * length by itself; only an inferred total ending inside the chunk
 * (inferredRemaining === upstreamReturned), an empty chunk, or a 416
 * on reopen proves EOF. Stale inferences smaller than the chunk just
 * served are ignored.
 */
export function chunkedLogicalLength(args: {
  requestedLength: number;
  chunkLength: number;
  upstreamReturned: number;
  inferredRemaining: number | null;
}): number {
  const { requestedLength, upstreamReturned, inferredRemaining } = args;
  if (upstreamReturned === 0) return 0;
  const inferred = inferredRemaining !== null && inferredRemaining >= 0
    && !(upstreamReturned > 0 && inferredRemaining < upstreamReturned)
    ? inferredRemaining : null;
  if (requestedLength >= 0) {
    return inferred !== null
      ? Math.min(requestedLength, inferred) : requestedLength;
  }
  return inferred ?? -1;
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
  /** Maximum candidates returned (default 10). */
  maxCandidates?: number;
}

/** Display name for a stream source, for candidate labels. */
export function streamSourceLabel(source: StreamSource | undefined): string {
  switch (source) {
    case 'ios': return 'iOS';
    case 'web': return 'Web';
    case 'android': return 'Android';
    case 'tv': return 'TV';
    case 'web-embedded': return 'Web embedded';
    case 'mweb': return 'Mobile web';
    case 'invidious': return 'Invidious';
    case 'piped': return 'Piped';
    case 'local': return 'Local';
    default: return '';
  }
}

function withSource(
  label: string, source: StreamSource | undefined, hasPot = false,
): string {
  const name = streamSourceLabel(source);
  const tag = [name, hasPot ? 'pot' : ''].filter(Boolean).join(', ');
  return tag && !label.includes(`(${tag})`) ? `${label} (${tag})` : label;
}

/**
 * Every manifest a details object carries: the tagged `manifests` list
 * plus the legacy single fields (untagged) when not already present.
 * De-duplicated by URL; route diversity is preserved (iOS HLS and
 * Invidious HLS are different routes, never collapsed into one).
 */
export function collectManifests(
  details: Pick<VideoDetails, 'manifests' | 'hlsManifestUrl' | 'dashManifestUrl'>,
): StreamManifest[] {
  const out: StreamManifest[] = [];
  const seen = new Set<string>();
  const push = (m: StreamManifest) => {
    if (!m.url || seen.has(m.url)) return;
    seen.add(m.url);
    out.push(m);
  };
  for (const m of details.manifests ?? []) push(m);
  if (details.hlsManifestUrl) push({ url: details.hlsManifestUrl, kind: 'hls' });
  if (details.dashManifestUrl) push({ url: details.dashManifestUrl, kind: 'dash' });
  return out;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function mimeAndCodecs(mimeType: string): { mime: string; codecs?: string } {
  const [mime, ...params] = mimeType.split(';').map((x) => x.trim());
  const codecParam = params.find((x) => x.toLowerCase().startsWith('codecs='));
  const codecs = codecParam
    ?.slice('codecs='.length).replace(/^"|"$/g, '') || undefined;
  return { mime: mime || 'application/octet-stream', codecs };
}

function dashDataUrl(xml: string): string {
  const bytes = new TextEncoder().encode(xml);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:application/dash+xml;base64,${btoa(binary)}`;
}

/**
 * Generate a DASH manifest (data URL) pairing the best adaptive
 * video-only + audio-only formats, preferring a same-source pair so the
 * per-candidate headers fit both segment URLs. This is what saves a
 * Short whose routes returned only adaptive formats with no HLS/muxed:
 * ExoPlayer plays the paired tracks instead of "no playable stream".
 * SegmentBase carries each track's indexRange + Initialization range
 * when extraction captured them; without an indexRange Shaka rejects
 * the manifest outright (4002 DASH_NO_SEGMENT_INFO), so callers that
 * feed Shaka must check `hasSegmentInfo` and skip the candidate
 * instead of burning an attempt on a guaranteed failure. (ExoPlayer
 * tolerates the range-less form, hence still returning it.)
 * Returns null when no audio+video pair exists.
 */
export function buildAdaptiveDashManifest(
  formats: StreamFormat[],
  opts: { durationSec?: number; maxHeight?: number } = {},
): {
  url: string; source?: StreamSource;
  headers?: Record<string, string>; hasPotToken?: boolean;
  /** Both tracks carry an indexRange: Shaka can parse this manifest. */
  hasSegmentInfo: boolean;
  /** Height of the paired video track (0 when unknown). */
  height: number;
} | null {
  const maxHeight = opts.maxHeight ?? 1080;
  const usable = formats.filter((f) => f.url && isNativeLoadable(f.url));
  const rangeRank = (f: StreamFormat) => (f.indexRange ? 0 : 1);
  const videos = usable.filter((f) => f.hasVideo && !f.hasAudio)
    .sort((a, b) => {
      const capA = (heightOf(a) || 720) <= maxHeight ? 0 : 1;
      const capB = (heightOf(b) || 720) <= maxHeight ? 0 : 1;
      // Pot-bearing tracks first: a playable 720p beats a 403ing 1080p.
      // Then ranged tracks: only they make a Shaka-parseable manifest.
      return potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
        || rangeRank(a) - rangeRank(b)
        || capA - capB || codecRank(a) - codecRank(b)
        || Math.min(heightOf(b) || 720, maxHeight)
          - Math.min(heightOf(a) || 720, maxHeight)
        || (b.bitrate ?? 0) - (a.bitrate ?? 0);
    });
  const audios = usable.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((a, b) => potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || rangeRank(a) - rangeRank(b)
      || codecRank(a) - codecRank(b)
      || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (!videos.length || !audios.length) return null;
  // Same-source pair first (headers/route binding fit both tracks),
  // then the best of each regardless of source.
  let video = videos[0];
  let audio = audios[0];
  outer: for (const v of videos) {
    for (const a of audios) {
      if (v.source && v.source === a.source) { video = v; audio = a; break outer; }
    }
  }
  const representation = (f: StreamFormat, id: string) => {
    const { mime, codecs } = mimeAndCodecs(f.mimeType);
    const attrs = [
      `id="${id}"`,
      `mimeType="${escapeXml(mime)}"`,
      codecs ? `codecs="${escapeXml(codecs)}"` : '',
      `bandwidth="${Math.max(1, Math.round(f.bitrate ?? 800_000))}"`,
      f.width ? `width="${f.width}"` : '',
      f.height ? `height="${f.height}"` : '',
    ].filter(Boolean).join(' ');
    const segmentBase = '<SegmentBase'
      + (f.indexRange
        ? ` indexRange="${f.indexRange.start}-${f.indexRange.end}"` : '')
      + '>'
      + (f.initRange
        ? `<Initialization range="${f.initRange.start}-${f.initRange.end}"/>`
        : '')
      + '</SegmentBase>';
    return `<AdaptationSet mimeType="${escapeXml(mime)}" `
      + `contentType="${f.hasVideo ? 'video' : 'audio'}" `
      + `segmentAlignment="true"><Representation ${attrs}>`
      + `<BaseURL>${escapeXml(f.url)}</BaseURL>${segmentBase}`
      + `</Representation></AdaptationSet>`;
  };
  const duration = opts.durationSec && opts.durationSec > 0
    ? ` mediaPresentationDuration="PT${Math.round(opts.durationSec)}S"` : '';
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
    + `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"${duration} `
    + 'minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">'
    + `<Period>${representation(video, 'v')}${representation(audio, 'a')}</Period></MPD>`;
  const source = video.source ?? audio.source;
  const headers = video.headers ?? audio.headers;
  return {
    url: dashDataUrl(xml),
    height: heightOf(video),
    hasSegmentInfo: Boolean(video.indexRange && audio.indexRange),
    ...(source ? { source } : {}),
    ...(headers ? { headers } : {}),
    ...(formatHasPotToken(video) && formatHasPotToken(audio)
      ? { hasPotToken: true } : {}),
  };
}


/**
 * Adaptive video+audio pairs for native MergingMediaSource playback.
 * This replaces the generated data: DASH manifest as the adaptive-only
 * path: on device (v0.1.7, QGIY1frbVik) the data: manifest was the
 * ONLY candidate and died ERROR_CODE_IO_UNSPECIFIED, while the same
 * iOS adaptive URLs serve bounded ranges fine — pairing the tracks
 * directly removes manifest parsing/segment-template failure modes.
 * Returns up to three pairs: best same-source, best other-source
 * (route diversity), and a lower-height fallback, so fallthrough has
 * somewhere to go even when only one route answered.
 */
export function buildAdaptiveMergedCandidates(
  formats: StreamFormat[],
  opts: { maxHeight?: number } = {},
): NativePlaybackCandidate[] {
  const maxHeight = opts.maxHeight ?? 1080;
  const usable = formats.filter((f) => f.url && isNativeLoadable(f.url)
    && !f.url.startsWith('data:'));
  const videoSort = (a: StreamFormat, b: StreamFormat) => {
    const capA = (heightOf(a) || 720) <= maxHeight ? 0 : 1;
    const capB = (heightOf(b) || 720) <= maxHeight ? 0 : 1;
    return potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || capA - capB || codecRank(a) - codecRank(b)
      || Math.min(heightOf(b) || 720, maxHeight)
        - Math.min(heightOf(a) || 720, maxHeight)
      || (b.bitrate ?? 0) - (a.bitrate ?? 0);
  };
  const videos = usable.filter((f) => f.hasVideo && !f.hasAudio).sort(videoSort);
  const audios = usable.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((a, b) => potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || codecRank(a) - codecRank(b) || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (!videos.length || !audios.length) return [];
  const pairs: { video: StreamFormat; audio: StreamFormat }[] = [];
  const seenPair = new Set<string>();
  const addPair = (video?: StreamFormat, audio?: StreamFormat) => {
    if (!video || !audio) return;
    const key = `${video.url}|${audio.url}`;
    if (seenPair.has(key)) return;
    seenPair.add(key);
    pairs.push({ video, audio });
  };
  // Best same-source pair first (headers/route binding fit both).
  outer: for (const v of videos) {
    for (const a of audios) {
      if (v.source && v.source === a.source) { addPair(v, a); break outer; }
    }
  }
  addPair(videos[0], audios[0]);
  // Route-diverse pair: best video from a different source than pair 1.
  const firstSource = pairs[0]?.video.source;
  const diverseVideo = videos.find((v) => v.source !== firstSource);
  if (diverseVideo) {
    addPair(diverseVideo,
      audios.find((a) => a.source === diverseVideo.source) ?? audios[0]);
  }
  // Lower-height fallback (<=480p) from the lead source: survives
  // bandwidth/segment failures the 720/1080p pair hits.
  const leadHeight = pairs[0] ? heightOf(pairs[0].video) : 0;
  const lowVideo = videos.find((v) => heightOf(v) > 0 && heightOf(v) <= 480
    && heightOf(v) < leadHeight);
  if (lowVideo) {
    addPair(lowVideo,
      audios.find((a) => a.source === lowVideo.source) ?? audios[0]);
  }
  return pairs.slice(0, 3).map(({ video, audio }) => {
    const source = video.source ?? audio.source;
    const pot = formatHasPotToken(video) && formatHasPotToken(audio);
    const height = heightOf(video);
    return {
      url: video.url, audioUrl: audio.url, kind: 'merged' as const,
      label: withSource(
        `Adaptive${height ? ` ${height}p` : ''}`, source, pot),
      origin: classifyNativeStreamUrl(video.url),
      ...(source ? { source } : {}),
      ...(pot ? { hasPotToken: true } : {}),
      ...((video.headers ?? audio.headers)
        ? { headers: video.headers ?? audio.headers } : {}),
    };
  });
}

/**
 * Ordered native candidates for `details`, most-likely-to-work first. The
 * native side walks this list on error/stall, preserving position.
 *
 * Diversity first: stream URLs can be bound to the client/network that
 * minted them (a 403 on every iOS-minted AAC says nothing about the
 * Invidious HLS route), so the head of the list interleaves routes
 * instead of stacking near-identical formats from one route:
 *
 * Pot provenance leads (verified live 2026-12-11): pot-bearing
 * Invidious (VISIONOS) formats/HLS serve open-ended ranges, pot-less
 * iOS adaptive URLs 403 on them (the native player now also bounds
 * every progressive/audio request to <=512KiB ranges, so iOS remains a
 * strong second route rather than a dead one).
 *
 * Video: pot HLS (Invidious before iOS when both pot; Invidious pot
 * before iOS when iOS lacks pot) -> other HLS head routes -> muxed
 * (pot first, then proxied before direct) -> DASH (incl. a generated
 * adaptive-pair manifest when that is all a Short returned) -> other
 * manifests -> remaining muxed -> LBRY.
 * A video-only progressive format is NEVER a candidate on its own.
 *
 * Audio: pot audio (Invidious first) -> pot HLS -> iOS AAC ->
 * Invidious/Piped audio -> HLS (video track disabled natively) ->
 * proxied muxed -> remaining audio interleaved by route -> direct
 * muxed -> DASH -> LBRY. With no pot anywhere this is the previous
 * iOS-first diversity order, unchanged.
 */
export function buildNativePlaybackCandidates(
  details: Pick<VideoDetails,
    'formats' | 'manifests' | 'hlsManifestUrl' | 'dashManifestUrl' | 'durationSec'>,
  opts: BuildNativeCandidatesOptions = {},
): NativePlaybackCandidate[] {
  const maxHeight = opts.maxHeight ?? 1080;
  const formats = (details.formats ?? []).filter(
    (f) => f.url && isNativeLoadable(f.url));
  const manifests = collectManifests(details)
    .filter((m) => isNativeLoadable(m.url));
  const out: NativePlaybackCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: NativePlaybackCandidate) => {
    if (!c.url || seen.has(c.url)) return;
    seen.add(c.url);
    out.push(c);
  };
  // A route whose formats are pot-bearing serves pot-bearing manifest
  // segments too, even when the manifest URL itself carries no pot
  // (Invidious HLS). Infer it here as well as at extraction, so details
  // built by older code still order correctly.
  const potSources = new Set(
    formats.filter(formatHasPotToken).map((f) => f.source));
  const manifestPot = (m: StreamManifest): boolean =>
    manifestHasPotToken(m)
    || (m.source !== undefined && potSources.has(m.source));
  const pushFormat = (f: StreamFormat, label: string) => push({
    url: f.url, kind: kindForFormat(f),
    label: withSource(label, f.source, formatHasPotToken(f)),
    origin: classifyNativeStreamUrl(f.url),
    ...(f.source ? { source: f.source } : {}),
    ...(formatHasPotToken(f) ? { hasPotToken: true } : {}),
    ...(f.headers ? { headers: f.headers } : {}),
  });
  const pushManifest = (m: StreamManifest) => push({
    url: m.url, kind: m.kind, origin: classifyNativeStreamUrl(m.url),
    label: withSource(
      m.kind === 'hls' ? 'HLS stream' : 'DASH stream', m.source, manifestPot(m))
      .replace('HLS stream (', 'HLS (').replace('DASH stream (', 'DASH ('),
    ...(m.source ? { source: m.source } : {}),
    ...(manifestPot(m) ? { hasPotToken: true } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
  });
  const manifestsOf = (kind: 'hls' | 'dash', source?: StreamSource) =>
    manifests.filter((m) => m.kind === kind
      && (source === undefined || m.source === source));
  // Head HLS routes: iOS and Invidious both (different routes), or —
  // when neither is present — the single best other HLS (untagged
  // legacy manifests still lead, as before tagging existed). Pot leads:
  // pot-bearing Invidious HLS before pot-less iOS HLS; with no pot
  // anywhere the previous iOS-then-Invidious order is kept.
  const hlsHead = (): StreamManifest[] => {
    const head = [...manifestsOf('hls', 'ios'),
      ...manifestsOf('hls', 'invidious'),
      // Mobile-web HLS is the live-stream route (WEB/iOS return no
      // manifest for live at all); it must head the list, not trail it.
      ...manifestsOf('hls', 'mweb')];
    if (head.length) {
      const sourceRank = (m: StreamManifest) =>
        manifestPot(m)
          ? (m.source === 'invidious' ? 0 : 1)
          : (m.source === 'ios' ? 0 : m.source === 'mweb' ? 1 : 2);
      return head.sort((a, b) =>
        potRank(manifestPot(a)) - potRank(manifestPot(b))
        || sourceRank(a) - sourceRank(b));
    }
    const rest = manifestsOf('hls');
    return rest.length ? [rest[0]] : [];
  };

  const byBitrate = (a: StreamFormat, b: StreamFormat) =>
    (b.bitrate ?? 0) - (a.bitrate ?? 0);
  const muxedSort = (a: StreamFormat, b: StreamFormat) => {
    const ha = heightOf(a);
    const hb = heightOf(b);
    const capA = ha === 0 || ha <= maxHeight ? 0 : 1;
    const capB = hb === 0 || hb <= maxHeight ? 0 : 1;
    return potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || capA - capB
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
  const audioSort = (a: StreamFormat, b: StreamFormat) =>
    potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
    || codecRank(a) - codecRank(b)
    || originRank(a.url) - originRank(b.url) || byBitrate(a, b);
  const audio = formats.filter((f) => f.hasAudio && !f.hasVideo).sort(audioSort);
  const audioLabel = (f: StreamFormat) => {
    const kbps = f.bitrate ? ` ${Math.round(f.bitrate / 1000)}kbps` : '';
    const codec = codecRank(f) === 0 ? 'AAC' : codecRank(f) === 1 ? 'Opus' : 'Audio';
    return `${codec}${kbps}`.trim();
  };
  /** Best remaining audio from each route, in route order (diversity). */
  const pushAudioRoundRobin = (pool: StreamFormat[]) => {
    const routes: (StreamSource | undefined)[] = [
      'ios', 'invidious', 'piped', 'web', 'android', 'tv', 'local', undefined,
    ];
    const queues = routes.map((route) =>
      pool.filter((f) => (f.source ?? undefined) === route))
      // Routes whose best remaining audio is pot-bearing go first in
      // each round (stable sort keeps route order within pot/non-pot).
      .sort((a, b) => potRank(Boolean(a[0] && formatHasPotToken(a[0])))
        - potRank(Boolean(b[0] && formatHasPotToken(b[0]))));
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const queue of queues) {
        const next = queue.find((f) => !seen.has(f.url));
        if (next) { pushFormat(next, audioLabel(next)); progressed = true; }
      }
    }
  };
  const pushGeneratedDash = () => {
    if (opts.audioOnly) return;
    const generated = buildAdaptiveDashManifest(formats, {
      durationSec: details.durationSec, maxHeight,
    });
    if (!generated) return;
    // An existing DASH from the same route already pairs these tracks;
    // a generated one only adds diversity when its route differs (or
    // there is no DASH at all — the adaptive-only Short case).
    const dashSources = new Set(manifestsOf('dash').map((m) => m.source));
    if (dashSources.size && dashSources.has(generated.source)) return;
    push({
      url: generated.url, kind: 'dash', origin: 'data',
      label: withSource('DASH adaptive', generated.source, generated.hasPotToken),
      ...(generated.source ? { source: generated.source } : {}),
      ...(generated.hasPotToken ? { hasPotToken: true } : {}),
      ...(generated.headers ? { headers: generated.headers } : {}),
    });
  };

  if (opts.audioOnly) {
    // Head: pot-bearing audio/HLS before pot-less iOS adaptive (the
    // music-403 order), then best audio per diverse route, then the
    // remaining HLS head, then proxied muxed. No pot anywhere = the
    // previous iOS -> Invidious -> Piped -> HLS order.
    const headRoutes: StreamSource[] = ['ios', 'invidious', 'piped'];
    const headAudio = headRoutes
      .map((route) => audio.find((f) => f.source === route))
      .filter((f): f is StreamFormat => Boolean(f));
    const headRouteRank = (f: StreamFormat) => formatHasPotToken(f)
      ? (f.source === 'invidious' ? 0 : f.source === 'ios' ? 1 : 2)
      : headRoutes.indexOf(f.source as StreamSource);
    const sortedHeadAudio = [...headAudio].sort((a, b) =>
      potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || headRouteRank(a) - headRouteRank(b));
    let headPushed = 0;
    for (const best of sortedHeadAudio.filter(formatHasPotToken)) {
      pushFormat(best, audioLabel(best)); headPushed += 1;
    }
    for (const m of hlsHead().filter(manifestPot)) pushManifest(m);
    for (const best of sortedHeadAudio.filter((f) => !formatHasPotToken(f))) {
      pushFormat(best, audioLabel(best)); headPushed += 1;
    }
    if (!headPushed && audio.length) pushFormat(audio[0], audioLabel(audio[0]));
    for (const m of hlsHead()) pushManifest(m);
    if (proxiedMuxed.length) {
      pushFormat(proxiedMuxed[0], `Proxied ${proxiedMuxed[0].qualityLabel ?? 'video'}`);
    }
    // Then everything else, still interleaved by route.
    pushAudioRoundRobin(audio);
    for (const f of proxiedMuxed) {
      pushFormat(f, `Proxied ${f.qualityLabel ?? 'video'}`);
    }
    for (const f of directMuxed) {
      pushFormat(f, `Direct ${f.qualityLabel ?? 'video'}`);
    }
    for (const m of manifestsOf('hls')) pushManifest(m);
    for (const m of manifestsOf('dash')) pushManifest(m);
    for (const f of lbryMuxed) pushFormat(f, 'LBRY stream');
  } else {
    for (const m of hlsHead()) pushManifest(m);
    // Muxed head: pot-bearing first (a pot direct muxed beats a
    // pot-less proxied one), otherwise proxied before direct as before.
    const muxedHead: { f: StreamFormat; label: string; proxied: boolean }[] = [];
    if (proxiedMuxed.length) {
      muxedHead.push({
        f: proxiedMuxed[0], proxied: true,
        label: `Proxied ${proxiedMuxed[0].qualityLabel ?? 'video'}`,
      });
    }
    if (directMuxed.length) {
      muxedHead.push({
        f: directMuxed[0], proxied: false,
        label: `Direct ${directMuxed[0].qualityLabel ?? 'video'}`,
      });
    }
    muxedHead.sort((a, b) =>
      potRank(formatHasPotToken(a.f)) - potRank(formatHasPotToken(b.f))
      || Number(b.proxied) - Number(a.proxied));
    for (const { f, label } of muxedHead) pushFormat(f, label);
    // Merged adaptive pairs before any DASH: they need no manifest
    // and each track is a plain bounded-range progressive fetch.
    const merged = buildAdaptiveMergedCandidates(formats, { maxHeight });
    for (const c of merged) push(c);
    for (const m of manifestsOf('dash')) {
      // A generated data: manifest pairs the same tracks the merged
      // candidates already cover, with strictly more failure modes
      // (v0.1.7 device failure); only keep it when no pair exists.
      if (merged.length && m.url.startsWith('data:')) continue;
      pushManifest(m);
    }
    if (!merged.length) pushGeneratedDash();
    for (const m of manifestsOf('hls')) pushManifest(m);
    for (const f of proxiedMuxed) {
      pushFormat(f, `Proxied ${f.qualityLabel ?? 'video'}`);
    }
    for (const f of directMuxed) {
      pushFormat(f, `Direct ${f.qualityLabel ?? 'video'}`);
    }
    for (const f of lbryMuxed) pushFormat(f, 'LBRY stream');
    // Deliberately no video-only formats on their own: silent video is
    // not a fallback (adaptive pairs go through the DASH candidate).
  }
  return out.slice(0, opts.maxCandidates ?? 10);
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
  // Notification artwork is small: hq, never maxres (~10x bytes).
  if (details.thumbnail?.trim()) {
    options.artworkUrl = cardThumbnailUrl(details.thumbnail);
  }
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
  async setOverlayVisible(): Promise<void> { /* no native player */ }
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
