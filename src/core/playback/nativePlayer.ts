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

export type { StreamManifest, StreamSource };

export type { PluginListenerHandle };

export const NATIVE_PLAYER_PLUGIN = 'TuboraNativePlayer';

/* ------------------------------------------------------------------ types */

export type NativeCandidateKind = 'hls' | 'dash' | 'progressive' | 'audio';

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
  /** Per-candidate request headers, applied natively to the manifest /
   *  segment / media requests of this candidate only. */
  headers?: Record<string, string>;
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
    case 'invidious': return 'Invidious';
    case 'piped': return 'Piped';
    case 'local': return 'Local';
    default: return '';
  }
}

function withSource(label: string, source: StreamSource | undefined): string {
  const name = streamSourceLabel(source);
  return name && !label.includes(`(${name})`) ? `${label} (${name})` : label;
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
 * SegmentBase with no index range = one segment per Representation
 * (the whole file, range-served); seeking is coarse but playback works.
 * Returns null when no audio+video pair exists.
 */
export function buildAdaptiveDashManifest(
  formats: StreamFormat[],
  opts: { durationSec?: number; maxHeight?: number } = {},
): { url: string; source?: StreamSource; headers?: Record<string, string> } | null {
  const maxHeight = opts.maxHeight ?? 1080;
  const usable = formats.filter((f) => f.url && isNativeLoadable(f.url));
  const videos = usable.filter((f) => f.hasVideo && !f.hasAudio)
    .sort((a, b) => {
      const capA = (heightOf(a) || 720) <= maxHeight ? 0 : 1;
      const capB = (heightOf(b) || 720) <= maxHeight ? 0 : 1;
      return capA - capB || codecRank(a) - codecRank(b)
        || Math.min(heightOf(b) || 720, maxHeight)
          - Math.min(heightOf(a) || 720, maxHeight)
        || (b.bitrate ?? 0) - (a.bitrate ?? 0);
    });
  const audios = usable.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((a, b) => codecRank(a) - codecRank(b)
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
    return `<AdaptationSet mimeType="${escapeXml(mime)}" `
      + `contentType="${f.hasVideo ? 'video' : 'audio'}" `
      + `segmentAlignment="true"><Representation ${attrs}>`
      + `<BaseURL>${escapeXml(f.url)}</BaseURL><SegmentBase/>`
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
    ...(source ? { source } : {}),
    ...(headers ? { headers } : {}),
  };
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
 * Video: iOS HLS -> Invidious HLS -> proxied muxed -> direct muxed ->
 * DASH (incl. a generated adaptive-pair manifest when that is all a
 * Short returned) -> other manifests -> remaining muxed -> LBRY.
 * A video-only progressive format is NEVER a candidate on its own.
 *
 * Audio: iOS AAC -> Invidious audio -> Piped audio -> HLS (video track
 * disabled natively) -> proxied muxed -> remaining audio interleaved by
 * route -> direct muxed -> DASH -> LBRY.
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
  const pushFormat = (f: StreamFormat, label: string) => push({
    url: f.url, kind: kindForFormat(f), label: withSource(label, f.source),
    origin: classifyNativeStreamUrl(f.url),
    ...(f.source ? { source: f.source } : {}),
    ...(f.headers ? { headers: f.headers } : {}),
  });
  const pushManifest = (m: StreamManifest) => push({
    url: m.url, kind: m.kind, origin: classifyNativeStreamUrl(m.url),
    label: withSource(m.kind === 'hls' ? 'HLS stream' : 'DASH stream', m.source)
      .replace('HLS stream (', 'HLS (').replace('DASH stream (', 'DASH ('),
    ...(m.source ? { source: m.source } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
  });
  const manifestsOf = (kind: 'hls' | 'dash', source?: StreamSource) =>
    manifests.filter((m) => m.kind === kind
      && (source === undefined || m.source === source));
  // Head HLS routes: iOS and Invidious both (different routes), or —
  // when neither is present — the single best other HLS (untagged
  // legacy manifests still lead, as before tagging existed).
  const hlsHead = (): StreamManifest[] => {
    const head = [...manifestsOf('hls', 'ios'),
      ...manifestsOf('hls', 'invidious')];
    if (head.length) return head;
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
  const audioSort = (a: StreamFormat, b: StreamFormat) =>
    codecRank(a) - codecRank(b)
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
      pool.filter((f) => (f.source ?? undefined) === route));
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
      label: withSource('DASH adaptive', generated.source),
      ...(generated.source ? { source: generated.source } : {}),
      ...(generated.headers ? { headers: generated.headers } : {}),
    });
  };

  if (opts.audioOnly) {
    // Head: best audio per diverse route, then HLS, then proxied muxed.
    const headRoutes: StreamSource[] = ['ios', 'invidious', 'piped'];
    let headPushed = 0;
    for (const route of headRoutes) {
      const best = audio.find((f) => f.source === route);
      if (best) { pushFormat(best, audioLabel(best)); headPushed += 1; }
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
    if (proxiedMuxed.length) {
      pushFormat(proxiedMuxed[0], `Proxied ${proxiedMuxed[0].qualityLabel ?? 'video'}`);
    }
    if (directMuxed.length) {
      pushFormat(directMuxed[0], `Direct ${directMuxed[0].qualityLabel ?? 'video'}`);
    }
    for (const m of manifestsOf('dash')) pushManifest(m);
    pushGeneratedDash();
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
