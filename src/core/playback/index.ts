/**
 * Playback core for Tubora (original MIT code).
 *
 * Two engines behind one PlayerController:
 * - Android with the native plugin: Media3 ExoPlayer in a foreground
 *   service (see ./nativePlayer) renders into a native overlay positioned
 *   over the in-page placeholder element; the element itself never loads a
 *   stream, and the background-audio bridge stays out of the way (the
 *   native player owns the session/notification).
 * - Web/desktop/iOS: Shaka Player handles DASH/HLS where supported; a plain
 *   muxed/audio format via `video.src` is the fallback (and the audio-only
 *   path). Shaka is loaded dynamically so importing this module never
 *   touches `window` (tests, SSR).
 */
import type shaka from 'shaka-player';
import { Capacitor } from '@capacitor/core';
import type {
  StreamFormat, StreamManifest, StreamSource, VideoDetails, VideoSummary,
} from '@/core/types';
import type { SponsorSegment } from '@/core/extraction';
import {
  backgroundAudio, mediaActionToCommand, shouldSyncPosition,
  toNowPlaying, toPlaybackState,
} from './backgroundAudio';
import type {
  BackgroundAudioBridge, MediaActionEvent, PluginListenerHandle,
  PositionSyncMark,
} from './backgroundAudio';
import {
  TuboraNativePlayer, buildAdaptiveDashManifest,
  buildAdaptiveMergedCandidates, buildNativePlaybackCandidates,
  collectManifests, formatHasPotToken, isNativePlayerAvailable,
  manifestHasPotToken, streamSourceLabel, toNativeLoadOptions,
} from './nativePlayer';
import {
  concisePlaybackError, formatPlaybackDiagnostics,
} from './diagnostics';
import { getElectronHttpBridge } from '@/core/httpFetch';
import type {
  ElectronHttpBridge, ElectronHttpFetchResponse,
} from '@/core/httpFetch';
import type { PlaybackAttemptDiagnostic } from './diagnostics';

export {
  concisePlaybackError, copyTextToClipboard, dedupeErrorText,
  formatPlaybackDiagnostics, sanitiseAttemptError, statusOfError,
} from './diagnostics';
export type { PlaybackAttemptDiagnostic } from './diagnostics';
import type {
  NativeBounds, NativeMediaActionEvent, NativePlaybackCandidate,
  NativePlayerPlugin, NativePlayerState, NativePlayerStateEvent,
} from './nativePlayer';

export type { SponsorSegment };
export type { MediaActionEvent, NowPlayingInfo } from './backgroundAudio';
export type {
  NativeBounds, NativePlaybackCandidate, NativePlayerStateEvent,
} from './nativePlayer';
export { isNativePlayerAvailable };
/** Alias for pages/services: true when playback goes through ExoPlayer. */
export const isNativePlaybackAvailable = isNativePlayerAvailable;

/* ------------------------------------------------------------ pure helpers */

function heightOf(format: StreamFormat): number {
  const m = format.qualityLabel?.match(/(\d{3,4})p/);
  return m ? Number(m[1]) : 0;
}

/**
 * Pick a single playable format.
 * - audioOnly: best audio-only stream, else best muxed (audio still plays).
 * - video: best muxed stream (has sound in one file) up to `maxHeight`,
 *   else the best video-only stream — callers should prefer a DASH/HLS
 *   manifest over a video-only format, which has no audio track.
 */
export function chooseFormat(
  formats: StreamFormat[], audioOnly = false, maxHeight = 1080,
): StreamFormat | undefined {
  const usable = formats.filter((f) => f.url);
  if (!usable.length) return undefined;
  const byBitrate = (a: StreamFormat, b: StreamFormat) =>
    (b.bitrate ?? 0) - (a.bitrate ?? 0);
  if (audioOnly) {
    const audio = usable.filter((f) => f.hasAudio && !f.hasVideo)
      .sort((a, b) => potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
        || originRank(a.url) - originRank(b.url)
        || codecRank(a) - codecRank(b) || byBitrate(a, b));
    if (audio.length) return audio[0];
    return usable.filter((f) => f.hasAudio).sort(byBitrate)[0] ?? usable[0];
  }
  const muxed = usable.filter((f) => f.hasAudio && f.hasVideo);
  if (muxed.length) {
    const withinCap = muxed.filter((f) => heightOf(f) === 0 || heightOf(f) <= maxHeight);
    const pool = withinCap.length ? withinCap : muxed;
    // Pot-bearing first, then proxied (CORS/range), then height.
    return [...pool].sort((a, b) =>
      potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || originRank(a.url) - originRank(b.url)
      || heightOf(b) - heightOf(a) || byBitrate(a, b))[0];
  }
  const videoOnly = usable.filter((f) => f.hasVideo);
  if (videoOnly.length) {
    return [...videoOnly].sort((a, b) =>
      heightOf(b) - heightOf(a) || byBitrate(a, b))[0];
  }
  return usable.sort(byBitrate)[0];
}

/* ------------------------------------------------- playback candidates */

/**
 * Where a stream URL is served from. Verified live 2026-12-11:
 * - googlevideo/youtube: no CORS headers, so Shaka/fetch segment loads are
 *   blocked in a WebView, but a plain media-element `src` load is not
 *   CORS-gated and direct adaptive/muxed URLs serve range requests (206).
 *   Exception: deciphered WEB-client muxed URLs answer 403 without a PO
 *   token, so they must never be the only candidate tried.
 * - proxied (Piped proxy / instance host): CORS `*` + range support;
 *   playable via src and via Shaka.
 * - lbry (odycdn): muxed but often multi-GB; last resort on mobile data.
 */
export type StreamOrigin = 'proxied' | 'googlevideo' | 'youtube' | 'lbry' | 'data' | 'other';

export function classifyStreamUrl(url: string): StreamOrigin {
  if (url.startsWith('data:')) return 'data';
  try {
    const host = new URL(url).host.toLowerCase();
    if (host.endsWith('googlevideo.com')) return 'googlevideo';
    if (host.endsWith('youtube.com')) return 'youtube';
    if (host.endsWith('odycdn.com')) return 'lbry';
    return 'proxied';
  } catch { return 'other'; }
}

export type CandidateKind = 'hls' | 'dash' | 'muxed' | 'audio' | 'video-only' | 'merged';
export interface PlaybackCandidate {
  kind: CandidateKind;
  url: string;
  /** Human label for error/retry UI, route included when known,
   *  e.g. "Proxied 360p (Piped)", "HLS (Invidious)". */
  label: string;
  origin: StreamOrigin;
  format?: StreamFormat;
  /** Route/client that minted the URL (diagnostics + diversity). */
  source?: StreamSource;
  /** Stream/manifest is pot-bearing (diagnostics; pot routes lead). */
  hasPotToken?: boolean;
  headers?: Record<string, string>;
  /** True when this candidate needs Shaka (MSE) rather than plain src. */
  viaShaka: boolean;
  /** Merged-MSE candidate: audio track URL paired with `url` (video). */
  audioUrl?: string;
  audioMimeType?: string;
  /** Live adaptive pair played by fetching fMP4 segment snapshots via
   *  the bridge and appending them to MSE SourceBuffers (desktop). */
  mergedMse?: boolean;
}

function labelled(
  label: string, source: StreamSource | undefined, hasPot = false,
): string {
  const name = streamSourceLabel(source);
  const tag = [name, hasPot ? 'pot' : ''].filter(Boolean).join(', ');
  return tag && !label.includes(`(${tag})`) ? `${label} (${tag})` : label;
}
const potRank = (hasPot: boolean): number => (hasPot ? 0 : 1);

function codecRank(format: StreamFormat): number {
  // Android WebViews reliably decode AVC+AAC; VP9 varies, AV1 rarely.
  const mime = format.mimeType.toLowerCase();
  if (mime.includes('avc1') || mime.includes('mp4a')) return 0;
  if (mime.includes('vp9') || mime.includes('vp09') || mime.includes('opus')) return 1;
  if (mime.includes('av01')) return 3;
  return 2;
}
function originRank(url: string): number {
  const origin = classifyStreamUrl(url);
  return origin === 'proxied' ? 0 : origin === 'lbry' ? 3 : 1;
}

/**
 * Ordered list of ways to play `details`, most-likely-to-work first.
 * The player tries each in turn on error/stall instead of betting on one
 * stream and sitting at 0:00.
 *
 * Video: native HLS (media-element load, no CORS; carries audio+video at
 * real quality) -> proxied muxed -> direct muxed -> Shaka manifest (only
 * proxied manifests first; googlevideo/data manifests are CORS-suspect and
 * go later) -> LBRY muxed -> silent video-only (AVC, capped height).
 * With `preferShakaManifests` (Electron desktop, where the main process
 * injects CORS headers for googlevideo so Shaka segments are readable)
 * pot/HLS/DASH manifests lead instead of the 360p muxed fallback, and a
 * generated adaptive DASH pairing is included even when muxed exists.
 * Audio: pot-bearing audio first, then proxied -> direct (mp4/AAC
 * first) -> proxied muxed -> direct muxed -> native HLS -> LBRY.
 * Pot-bearing HLS likewise leads the native-HLS group.
 */
export function buildPlaybackCandidates(
  details: VideoDetails,
  opts: {
    audioOnly?: boolean; nativeHls?: boolean; maxHeight?: number;
    /** Desktop/Electron: Shaka pot/HLS/DASH candidates before muxed. */
    preferShakaManifests?: boolean;
  } = {},
): PlaybackCandidate[] {
  const maxHeight = opts.maxHeight ?? 1080;
  const formats = details.formats.filter((f) => f.url);
  const out: PlaybackCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: PlaybackCandidate) => {
    if (!c.url || seen.has(c.url)) return;
    seen.add(c.url);
    out.push(c);
  };
  const fmtCandidate = (kind: CandidateKind, f: StreamFormat, label: string) =>
    push({
      kind, url: f.url, label: labelled(label, f.source, formatHasPotToken(f)),
      origin: classifyStreamUrl(f.url), format: f, viaShaka: false,
      ...(f.source ? { source: f.source } : {}),
      ...(formatHasPotToken(f) ? { hasPotToken: true } : {}),
      ...(f.headers ? { headers: f.headers } : {}),
    });

  const muxed = formats.filter((f) => f.hasAudio && f.hasVideo)
    .sort((a, b) => potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || originRank(a.url) - originRank(b.url)
      || codecRank(a) - codecRank(b)
      || Math.min(heightOf(b) || 360, maxHeight) - Math.min(heightOf(a) || 360, maxHeight)
      || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const proxiedMuxed = muxed.filter((f) => classifyStreamUrl(f.url) === 'proxied');
  const directMuxed = muxed.filter((f) => ['googlevideo', 'youtube', 'other']
    .includes(classifyStreamUrl(f.url)));
  const lbryMuxed = muxed.filter((f) => classifyStreamUrl(f.url) === 'lbry');
  const audio = formats.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((a, b) => potRank(formatHasPotToken(a)) - potRank(formatHasPotToken(b))
      || originRank(a.url) - originRank(b.url)
      || codecRank(a) - codecRank(b)
      || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const manifests = collectManifests(details);
  const potSources = new Set(
    formats.filter(formatHasPotToken).map((f) => f.source));
  const manifestPot = (m: StreamManifest): boolean =>
    manifestHasPotToken(m)
    || (m.source !== undefined && potSources.has(m.source));
  const manifestCandidate = (m: StreamManifest, viaShaka: boolean) => {
    push({
      kind: m.kind, url: m.url, viaShaka, origin: classifyStreamUrl(m.url),
      label: labelled(
        m.kind === 'hls' ? 'HLS stream' : 'DASH stream', m.source, manifestPot(m))
        .replace('HLS stream (', 'HLS (').replace('DASH stream (', 'DASH ('),
      ...(m.source ? { source: m.source } : {}),
      ...(manifestPot(m) ? { hasPotToken: true } : {}),
      ...(m.headers ? { headers: m.headers } : {}),
    });
  };
  const hlsManifests = manifests.filter((m) => m.kind === 'hls');

  if (opts.audioOnly) {
    for (const f of audio) fmtCandidate('audio', f, `Audio ${f.qualityLabel ?? ''}`.trim());
    for (const f of proxiedMuxed) fmtCandidate('muxed', f, `Proxied ${f.qualityLabel ?? 'video'}`);
    for (const f of directMuxed) fmtCandidate('muxed', f, `Direct ${f.qualityLabel ?? 'video'}`);
    if (opts.nativeHls) {
      for (const m of hlsManifests) manifestCandidate(m, false);
    }
    for (const f of lbryMuxed) fmtCandidate('muxed', f, 'LBRY stream');
    return out.slice(0, 10);
  }

  if (opts.nativeHls) {
    // Every route's HLS: pot-bearing first (Invidious pot before
    // pot-less iOS), then iOS, then Invidious (diversity order).
    const rank = (m: StreamManifest) => potRank(manifestPot(m)) * 10
      + (manifestPot(m)
        ? (m.source === 'invidious' ? 0 : 1)
        : (m.source === 'ios' ? 0 : m.source === 'invidious' ? 1 : 2));
    for (const m of [...hlsManifests].sort((a, b) => rank(a) - rank(b))) {
      manifestCandidate(m, false);
    }
  }
  // Shaka manifests: pot-bearing first, then proxied (Invidious/Piped),
  // then CORS-suspect googlevideo/data. Every route's manifest is a
  // candidate.
  const shakaManifests = [...manifests]
    .sort((a, b) => potRank(manifestPot(a)) - potRank(manifestPot(b))
      || originRank(a.url) - originRank(b.url));
  // A manifest is only worth leading with when its segments are likely
  // to be served: pot-bearing, or proxied through an instance (CORS +
  // its own pot handling). Pot-less googlevideo HLS/DASH manifests load
  // fine but their segments answer 403 — leading with them (the old
  // desktop order) left the player sitting on the poster/thumbnail
  // through every stall timeout before the muxed safety net was even
  // tried ("just a thumbnail viewer" on desktop).
  const trustedManifest = (m: StreamManifest): boolean =>
    manifestPot(m) || classifyStreamUrl(m.url) === 'proxied'
    // Live: the HLS manifest (mobile-web route) is the ONLY real
    // playback path — no muxed, no ranges for a generated DASH — so it
    // leads instead of trailing as "pot-less, segments may 403".
    || (details.isLive === true && m.kind === 'hls');
  const generatedDash = (opts.preferShakaManifests
    || (!muxed.length && !manifests.length))
    ? buildAdaptiveDashManifest(formats, {
      durationSec: details.durationSec, maxHeight,
    })
    : null;
  const pushDash = (
    dash: ReturnType<typeof buildAdaptiveDashManifest>, label: string,
  ) => {
    // No indexRange on a track = Shaka 4002 (DASH_NO_SEGMENT_INFO)
    // guaranteed, e.g. live adaptive formats. Skip it entirely so the
    // walk (and diagnostics) only contain attempts that could work;
    // candidate exhaustion then triggers the enrichment re-resolve.
    if (!dash?.hasSegmentInfo) return;
    push({
      kind: 'dash', url: dash.url, viaShaka: true, origin: 'data',
      label: labelled(label, dash.source, dash.hasPotToken),
      ...(dash.source ? { source: dash.source } : {}),
      ...(dash.hasPotToken ? { hasPotToken: true } : {}),
      ...(dash.headers ? { headers: dash.headers } : {}),
    });
  };
  const pushGeneratedDash = () => pushDash(generatedDash, 'DASH adaptive');
  // Second generated DASH pairing a <=480p track: when the lead pair's
  // segments 403/stall (pot-less iOS URLs do this past ~1MB on some
  // tracks), a smaller pair is a genuinely different attempt instead
  // of the walk ending at two candidates (Oliver's VOD report).
  const lowDash = generatedDash?.hasSegmentInfo && generatedDash.height > 480
    ? buildAdaptiveDashManifest(formats, {
      durationSec: details.durationSec, maxHeight: 480,
    })
    : null;
  const pushLowDash = () => {
    if (lowDash && lowDash.url !== generatedDash?.url) {
      pushDash(lowDash, 'DASH adaptive 480p');
    }
  };
  const pushManifests = (trusted: boolean | null) => {
    for (const m of shakaManifests) {
      if (m.kind === 'hls' && opts.nativeHls) continue; // native candidate
      if (trusted !== null && trustedManifest(m) !== trusted) continue;
      manifestCandidate(m, true);
    }
  };
  const pushShakaCandidates = () => {
    pushManifests(null);
    // Pair audio+video in a generated DASH manifest for Shaka: the only
    // option for adaptive-only details (a Short with no muxed/HLS), and
    // on desktop a real-quality fallback when route manifests fail.
    pushGeneratedDash();
    pushLowDash();
  };
  const pushMuxedCandidates = () => {
    for (const f of proxiedMuxed) fmtCandidate('muxed', f, `Proxied ${f.qualityLabel ?? 'video'}`);
    for (const f of directMuxed) fmtCandidate('muxed', f, `Direct ${f.qualityLabel ?? 'video'}`);
  };
  // Muxed that can actually be served: proxied, or pot-bearing. A
  // pot-less direct googlevideo muxed URL answers 403 to every UA
  // (verified live 2026-12-13, mweb itag 18) and surfaces as media
  // error 4 — it must not lead the walk ahead of a ranged DASH pair
  // whose segments do serve.
  const pushServableMuxed = () => {
    for (const f of proxiedMuxed) fmtCandidate('muxed', f, `Proxied ${f.qualityLabel ?? 'video'}`);
    for (const f of directMuxed.filter(formatHasPotToken)) {
      fmtCandidate('muxed', f, `Direct ${f.qualityLabel ?? 'video'}`);
    }
  };
  const pushPotlessMuxed = () => {
    for (const f of directMuxed.filter((f) => !formatHasPotToken(f))) {
      fmtCandidate('muxed', f, `Direct ${f.qualityLabel ?? 'video'}`);
    }
  };
  // Live merged-MSE pair: iOS adaptive URLs serve fMP4 segment
  // snapshots to bounded/plain fetches even when HLS segments 403
  // (IP-bound manifest) and no DASH segment info exists. Desktop
  // fetches the pair through the bridge and appends to MSE — the
  // desktop equivalent of Android's MergingMediaSource. Live only:
  // a VOD adaptive URL is the whole file, not a segment snapshot.
  const pushMergedLiveCandidates = () => {
    if (!details.isLive) return;
    const iosFormats = formats.filter((f) => f.source === 'ios');
    const pairs = buildAdaptiveMergedCandidates(
      iosFormats.length ? iosFormats : formats, { maxHeight });
    for (const pair of pairs.slice(0, 2)) {
      const audioFormat = formats.find((f) => f.url === pair.audioUrl);
      push({
        kind: 'merged', url: pair.url, audioUrl: pair.audioUrl,
        label: pair.label.replace('Adaptive', 'Live adaptive'),
        origin: classifyStreamUrl(pair.url), viaShaka: false,
        mergedMse: true,
        ...(pair.source ? { source: pair.source } : {}),
        ...(pair.hasPotToken ? { hasPotToken: true } : {}),
        ...(pair.headers ? { headers: pair.headers } : {}),
        ...(audioFormat ? { audioMimeType: audioFormat.mimeType } : {}),
        format: formats.find((f) => f.url === pair.url),
      });
    }
  };
  if (opts.preferShakaManifests && !opts.nativeHls) {
    // Desktop: trusted adaptive first for real quality, then the muxed
    // plain-src safety net (no CORS, no MSE — the path that actually
    // plays), and only then the pot-less manifests that 403 their
    // segments. The safety net must be reachable in seconds, not after
    // a queue of stall timeouts.
    pushManifests(true);
    pushServableMuxed();
    // Ranged generated DASH (iOS adaptive segments serve bounded
    // ranges via the bridge) before pot-less muxed, which 403s.
    pushGeneratedDash();
    pushLowDash();
    pushPotlessMuxed();
    pushMergedLiveCandidates();
    pushManifests(false);
  } else {
    pushMuxedCandidates();
    pushMergedLiveCandidates();
    pushShakaCandidates();
  }
  for (const f of lbryMuxed) fmtCandidate('muxed', f, 'LBRY stream');
  // Silent video-only is a last resort ONLY when nothing with audio
  // exists. Accepting it after muxed/manifest failures masks total
  // failure (and blocks the candidate-exhaustion re-resolve that joins
  // background enrichment for a pot route) — the user just gets a
  // muted video that looks broken in a different way.
  const videoOnly = (out.length ? [] : formats)
    .filter((f) => f.hasVideo && !f.hasAudio)
    .filter((f) => (heightOf(f) || 720) <= Math.max(maxHeight, 720))
    .sort((a, b) => codecRank(a) - codecRank(b)
      || Math.min(heightOf(b) || 720, 720) - Math.min(heightOf(a) || 720, 720)
      || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  for (const f of videoOnly.slice(0, 2)) {
    fmtCandidate('video-only', f, `Video-only ${f.qualityLabel ?? ''} (no audio)`.trim());
  }
  // Desktop list is longer (manifests + generated DASH + muxed net);
  // keep the muxed fallback reachable instead of slicing it off.
  return out.slice(0, opts.preferShakaManifests ? 12 : 10);
}

/** How long a candidate gets to reach canplay/progress before the next.
 *  Shaka candidates get less: a manifest whose segments 403/stall must
 *  not hold the poster hostage while a working muxed stream waits. */
export function candidateTimeoutMs(index: number, viaShaka = false): number {
  if (viaShaka) return index === 0 ? 7_000 : 6_000;
  return index === 0 ? 9_000 : 7_000;
}

export interface StallSnapshot {
  elapsedMs: number;
  timeoutMs: number;
  readyState: number;
  currentTime: number;
  startAtSec: number;
  hasError: boolean;
  /** Playback was requested automatically for this attempt. */
  autoplay?: boolean;
  /** Element is currently paused. */
  paused?: boolean;
  /** play() was rejected by autoplay policy (user gesture needed). */
  playRejected?: boolean;
}
/**
 * Pure fallthrough decision for one candidate attempt: 'ready' once the
 * element is actually progressing, 'failed' on error or stall timeout,
 * otherwise 'wait'. A metadata-only load (duration known, readyState < 2,
 * no progress) at timeout is a stall — the old silent 0:00. With
 * autoplay, readyState >= 2 alone is NOT enough: that is exactly the
 * frozen first frame / poster state ("thumbnail viewer"), so the
 * candidate must advance currentTime — unless autoplay policy rejected
 * play(), in which case canplay (3) is the honest ready signal and the
 * user pressing play is the remaining step.
 */
export function candidateVerdict(s: StallSnapshot): 'ready' | 'failed' | 'wait' {
  if (s.hasError) return 'failed';
  if (s.currentTime > s.startAtSec + 0.25) return 'ready';
  if (!s.autoplay || s.playRejected) {
    // HAVE_CURRENT_DATA (2) proves decodable media when nobody asked
    // it to move yet; with a policy rejection, wait for canplay (3).
    if (s.readyState >= (s.playRejected ? 3 : 2)) return 'ready';
  } else if (!s.paused && s.readyState >= 3) {
    // play() took effect and the element can play through: the decoder
    // is running (the frozen-thumbnail state is paused at readyState 2).
    return 'ready';
  }
  if (s.elapsedMs >= s.timeoutMs) return 'failed';
  return 'wait';
}

/** `m:ss` under an hour, `h:mm:ss` above. NaN/negative clamp to `0:00`. */
export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Segment covering `timeSec` whose category is enabled, else null. */
export function segmentAt(
  segments: SponsorSegment[], timeSec: number, categories: readonly string[],
): SponsorSegment | null {
  const enabled = new Set(categories);
  return segments.find((s) => enabled.has(s.category)
    && s.actionType !== 'mute' && s.actionType !== 'poi'
    && timeSec >= s.startSec && timeSec < s.endSec - 0.25) ?? null;
}

/* ------------------------------------------------------- native pure helpers */

export interface RectLike { x: number; y: number; width: number; height: number }
export interface BoundsInsets { top?: number; right?: number; bottom?: number; left?: number }
export interface NativeBoundsOptions {
  /** Audio-only loads never show the overlay. */
  audioOnly?: boolean;
  /** Shrink the rect by these CSS px (action rail, bottom info, chrome). */
  insets?: BoundsInsets;
  /**
   * Fixed app chrome the overlay must not cover when the placeholder
   * scrolls underneath it: the rect is clamped to start below
   * `occlusionTop` and end above `viewportHeight - occlusionBottom`.
   */
  occlusionTop?: number;
  occlusionBottom?: number;
  /** Forwarded to the plugin (see NativeBounds). */
  resizeMode?: NativeBounds['resizeMode'];
  behindWebView?: boolean;
}

/**
 * Overlay bounds for a placeholder rect: apply insets, clamp to the
 * viewport (and fixed-chrome occlusion bands), and report invisible when
 * nothing of the placeholder is on screen or playback is audio-only.
 * Coordinates are CSS px, ready for the plugin's setBounds.
 */
export function nativeBoundsForRect(
  rect: RectLike,
  viewport: { width: number; height: number },
  opts: NativeBoundsOptions = {},
): NativeBounds {
  const hidden: NativeBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
  if (opts.audioOnly) return hidden;
  const insets = opts.insets ?? {};
  let left = rect.x + (insets.left ?? 0);
  let top = rect.y + (insets.top ?? 0);
  let right = rect.x + rect.width - (insets.right ?? 0);
  let bottom = rect.y + rect.height - (insets.bottom ?? 0);
  if (![left, top, right, bottom].every(Number.isFinite)) return hidden;
  const minTop = Math.max(0, opts.occlusionTop ?? 0);
  const maxBottom = viewport.height - Math.max(0, opts.occlusionBottom ?? 0);
  left = Math.max(left, 0);
  top = Math.max(top, minTop);
  right = Math.min(right, viewport.width);
  bottom = Math.min(bottom, maxBottom);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return hidden;
  return {
    x: left, y: top, width, height, visible: true,
    ...(opts.resizeMode ? { resizeMode: opts.resizeMode } : {}),
    ...(opts.behindWebView ? { behindWebView: true } : {}),
  };
}

/**
 * Full-bleed Shorts bounds: the whole viewport, aspect-fill (`zoom`,
 * centre-crop — no letterbox bars for landscape clips) rendered *behind*
 * the transparent WebView. That z-order is the occlusion mechanism: the
 * app header, feed chips, right action rail, channel/title block,
 * progress bar and bottom nav are web UI, so they draw (and take
 * touches) over the video instead of the overlay having to shrink clear
 * of them — the old inset rect (top 124 / right 76 / bottom 212) was
 * visibly offset and narrower than the screen, with the rail floating
 * over the poster/grey surround and the picture letterboxed inside it.
 * No stage-rect measurement either, so bounds can never drift out of
 * alignment with the viewport during snap scrolling.
 */
export function shortsNativeBounds(
  viewport: { width: number; height: number },
  visible = true,
): NativeBounds {
  const hidden: NativeBounds = {
    x: 0, y: 0, width: 0, height: 0, visible: false,
    resizeMode: 'zoom', behindWebView: true,
  };
  if (!visible || !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || viewport.width <= 0 || viewport.height <= 0) return hidden;
  return {
    x: 0, y: 0, width: viewport.width, height: viewport.height,
    visible: true, resizeMode: 'zoom', behindWebView: true,
  };
}

export type NativeFullscreenOrientation = 'landscape' | 'portrait';

/**
 * Fullscreen Watch bounds: whole viewport, aspect-fit (`fit`, letterbox —
 * never crop a 16:9 video to fill a phone screen) rendered *behind* the
 * transparent WebView, so the web fullscreen control bar draws and takes
 * touches over the picture (same z-order trick as Shorts). The page must
 * clear html/body/#app/.content backgrounds while fullscreen (WatchPage
 * does, via html.tubora-fullscreen) or they paint over the video.
 */
export function fullscreenNativeBounds(
  viewport: { width: number; height: number },
  visible = true,
): NativeBounds {
  const hidden: NativeBounds = {
    x: 0, y: 0, width: 0, height: 0, visible: false,
    resizeMode: 'fit', behindWebView: true,
  };
  if (!visible || !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || viewport.width <= 0 || viewport.height <= 0) return hidden;
  return {
    x: 0, y: 0, width: viewport.width, height: viewport.height,
    visible: true, resizeMode: 'fit', behindWebView: true,
  };
}

/** Orientation to request for fullscreen: portrait only for genuinely
 *  vertical video (largest video format, else summary dimensions);
 *  landscape otherwise (the overwhelmingly common Watch case). */
export function fullscreenOrientationFor(
  details: Pick<VideoDetails, 'width' | 'height' | 'formats'> | null | undefined,
): NativeFullscreenOrientation {
  const sized = details?.formats
    ?.filter((f) => f.hasVideo && f.width && f.height)
    .sort((a, b) => (b.width! * b.height!) - (a.width! * a.height!))[0];
  const width = sized?.width ?? details?.width;
  const height = sized?.height ?? details?.height;
  return width && height && height > width ? 'portrait' : 'landscape';
}

/**
 * Play intent implied by a native state, or null when the state says
 * nothing about intent. `buffering` is the trap: ExoPlayer reports it
 * whether playWhenReady is on or off, so it must never flip UI state to
 * "paused" (that would feed back into a real pause).
 */
export function nativeStateIntent(state: NativePlayerState): boolean | null {
  switch (state) {
    case 'playing': return true;
    case 'paused': case 'ended': case 'error': case 'idle': return false;
    case 'buffering': return null;
  }
}

/** Effective playing flag: buffering keeps the previous intent. */
export function nativeStatePlaying(
  state: NativePlayerState, intent: boolean,
): boolean {
  return nativeStateIntent(state) ?? intent;
}

/** Clamp a seek target into [0, duration] (duration 0 = unknown/live). */
export function clampSeekSec(sec: number, durationSec: number): number {
  if (!Number.isFinite(sec) || sec < 0) return 0;
  return durationSec > 0 ? Math.min(sec, durationSec) : sec;
}

/*
 * Native ownership: there is exactly one native player, but several
 * PlayerControllers (Watch, PersistentAudio) plus Shorts can subscribe to
 * its events. The most recent load() claims ownership; every other
 * subscriber ignores events (and cleans itself up) instead of
 * double-advancing queues or fighting over overlay bounds.
 */
let nativeOwnershipGeneration = 0;
export function claimNativePlaybackOwnership(): number {
  nativeOwnershipGeneration += 1;
  return nativeOwnershipGeneration;
}
export function isNativePlaybackOwner(token: number): boolean {
  return token > 0 && token === nativeOwnershipGeneration;
}
/** Invalidate `token` if it is current (owner stopped / left the page). */
export function invalidateNativePlaybackOwnership(token: number): void {
  if (isNativePlaybackOwner(token)) nativeOwnershipGeneration += 1;
}

/* ------------------------------------------------------------- sleep timer */

export type SleepMode = 'off' | 'minutes' | 'end-of-video';
export interface SleepTimerState { mode: SleepMode; endsAt: number | null }
export type SleepAction = 'none' | 'pause-now';

/** Pure decision: should playback pause right now? */
export function nextSleepAction(
  timer: SleepTimerState, nowMs: number, opts: { ended?: boolean } = {},
): SleepAction {
  if (timer.mode === 'minutes' && timer.endsAt !== null && nowMs >= timer.endsAt) {
    return 'pause-now';
  }
  if (timer.mode === 'end-of-video' && opts.ended) return 'pause-now';
  return 'none';
}

export class SleepTimer {
  state: SleepTimerState = { mode: 'off', endsAt: null };
  constructor(private now: () => number = Date.now) {}
  setMinutes(minutes: number): void {
    this.state = minutes > 0
      ? { mode: 'minutes', endsAt: this.now() + minutes * 60_000 }
      : { mode: 'off', endsAt: null };
  }
  setEndOfVideo(): void { this.state = { mode: 'end-of-video', endsAt: null }; }
  cancel(): void { this.state = { mode: 'off', endsAt: null }; }
  get remainingSec(): number | null {
    return this.state.endsAt === null
      ? null : Math.max(0, Math.round((this.state.endsAt - this.now()) / 1000));
  }
  /** Returns true (and disarms) when the timer fires. */
  check(opts: { ended?: boolean } = {}): boolean {
    if (nextSleepAction(this.state, this.now(), opts) === 'pause-now') {
      this.cancel();
      return true;
    }
    return false;
  }
}

/* ------------------------------------------------------------------- queue */

export type RepeatMode = 'off' | 'all' | 'one';

export class Queue<T extends { id: string } = VideoSummary> {
  private items: T[] = [];
  private order: number[] = []; // indices into items, playback order
  private cursor = -1; // position within order
  repeat: RepeatMode = 'off';
  shuffled = false;

  constructor(private rng: () => number = Math.random) {}

  get length(): number { return this.items.length; }
  get current(): T | null {
    return this.cursor >= 0 ? this.items[this.order[this.cursor]] ?? null : null;
  }
  get index(): number { return this.cursor >= 0 ? this.order[this.cursor] : -1; }
  /** Items in playback order. */
  get list(): T[] { return this.order.map((i) => this.items[i]); }
  get hasNext(): boolean {
    return this.repeat !== 'off' || this.cursor < this.order.length - 1;
  }
  get hasPrev(): boolean { return this.repeat === 'all' || this.cursor > 0; }

  setItems(items: T[], startIndex = 0): T | null {
    this.items = [...items];
    this.order = items.map((_, i) => i);
    this.shuffled = false;
    this.cursor = items.length ? Math.min(Math.max(startIndex, 0), items.length - 1) : -1;
    return this.current;
  }
  add(item: T, opts: { playNext?: boolean } = {}): void {
    this.items.push(item);
    const idx = this.items.length - 1;
    if (opts.playNext && this.cursor >= 0) this.order.splice(this.cursor + 1, 0, idx);
    else this.order.push(idx);
    if (this.cursor === -1) this.cursor = 0;
  }
  addMany(items: T[]): void { for (const i of items) this.add(i); }
  remove(id: string): boolean {
    const at = this.order.findIndex((i) => this.items[i].id === id);
    if (at === -1) return false;
    const [removed] = this.order.splice(at, 1);
    this.items.splice(removed, 1);
    this.order = this.order.map((i) => (i > removed ? i - 1 : i));
    if (at < this.cursor) this.cursor -= 1;
    if (this.cursor >= this.order.length) this.cursor = this.order.length - 1;
    return true;
  }
  clear(): void { this.items = []; this.order = []; this.cursor = -1; this.shuffled = false; }
  jumpTo(id: string): T | null {
    const at = this.order.findIndex((i) => this.items[i].id === id);
    if (at === -1) return null;
    this.cursor = at;
    return this.current;
  }
  peekNext(): T | null {
    if (!this.order.length) return null;
    if (this.repeat === 'one') return this.current;
    const next = this.cursor + 1;
    if (next < this.order.length) return this.items[this.order[next]];
    return this.repeat === 'all' ? this.items[this.order[0]] : null;
  }
  /**
   * Advance. `manual=false` is the auto-advance on `ended`, where repeat-one
   * replays the current item; a manual next always moves on.
   */
  next(manual = true): T | null {
    if (!this.order.length) return null;
    if (!manual && this.repeat === 'one') return this.current;
    if (this.cursor + 1 < this.order.length) {
      this.cursor += 1;
      return this.current;
    }
    if (this.repeat === 'all' || (!manual && this.repeat === 'one')) {
      this.cursor = 0;
      return this.current;
    }
    return null;
  }
  prev(): T | null {
    if (!this.order.length) return null;
    if (this.cursor > 0) { this.cursor -= 1; return this.current; }
    if (this.repeat === 'all') {
      this.cursor = this.order.length - 1;
      return this.current;
    }
    return this.current;
  }
  setShuffle(on: boolean): void {
    if (on === this.shuffled) return;
    this.shuffled = on;
    const currentIdx = this.index;
    if (on) {
      const rest = this.order.filter((i) => i !== currentIdx);
      for (let i = rest.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.rng() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      this.order = currentIdx >= 0 ? [currentIdx, ...rest] : rest;
      this.cursor = currentIdx >= 0 ? 0 : this.cursor;
    } else {
      this.order = this.items.map((_, i) => i);
      this.cursor = currentIdx;
    }
  }
  cycleRepeat(): RepeatMode {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    return this.repeat;
  }
}

/* ------------------------------------------- Shaka over the Electron bridge */

/**
 * Why Shaka segment loads go through the main-process bridge on desktop:
 * renderer fetch/XHR to googlevideo is CORS-gated, and the main
 * process's Access-Control-Allow-Origin injection cannot fix a failed
 * preflight (Range requests — DASH SegmentBase — trigger one, and
 * googlevideo answers OPTIONS with an error status). Routing Shaka's
 * http(s) scheme through net.fetch in main removes CORS/preflight from
 * the equation entirely; plain-src muxed playback is unaffected.
 */
export interface ShakaBridgeResponse {
  uri: string;
  originalUri: string;
  data: ArrayBuffer;
  headers: Record<string, string>;
  status: number;
  timeMs: number;
  fromCache: boolean;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Convert a bridge httpFetch result into Shaka's scheme-plugin shape.
 *  Throws on HTTP error status so Shaka's retry/fallthrough sees it. */
export function shakaResponseFromBridge(
  uri: string,
  result: ElectronHttpFetchResponse,
  timeMs = 0,
): ShakaBridgeResponse {
  if (!result || typeof result.status !== 'number' || result.status === 0) {
    throw new Error(`bridge request failed for ${new URL(uri).host}`);
  }
  if (result.status >= 400) {
    throw new Error(`HTTP ${result.status} for ${new URL(uri).host}`);
  }
  const data = result.bodyBase64 !== undefined
    ? base64ToArrayBuffer(result.bodyBase64)
    : new TextEncoder().encode(result.bodyText ?? '').buffer as ArrayBuffer;
  return {
    uri: result.url || uri,
    originalUri: uri,
    data,
    headers: { ...(result.headers ?? {}) },
    status: result.status,
    timeMs,
    fromCache: false,
  };
}

/** Structural slice of a Shaka request (headers/method/body). */
export interface ShakaBridgeRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer | ArrayBufferView | null;
}

/**
 * Build the scheme-plugin function Shaka calls for http(s) loads.
 * `wrap` turns the promise into Shaka's AbortableOperation (injected so
 * this stays testable without loading Shaka).
 */
export function createShakaSchemePlugin<T>(
  bridge: ElectronHttpBridge,
  wrap: (_promise: Promise<ShakaBridgeResponse>) => T,
): (_uri: string, _request: ShakaBridgeRequest) => T {
  return (uri, request) => wrap((async () => {
    const started = Date.now();
    const method = (request.method || 'GET').toUpperCase();
    const body = request.body
      ? (ArrayBuffer.isView(request.body)
        ? request.body.buffer.slice(
          request.body.byteOffset,
          request.body.byteOffset + request.body.byteLength)
        : request.body)
      : null;
    const result = await bridge.httpFetch({
      url: uri,
      method,
      headers: { ...(request.headers ?? {}) },
      ...(body && method !== 'GET' && method !== 'HEAD'
        ? { bodyBase64: arrayBufferToBase64(body as ArrayBuffer) }
        : {}),
      timeoutMs: 25_000,
    });
    if (result.status >= 400) {
      // Diagnostics: segment 403s were invisible before (main-process
      // traffic never shows in renderer network logs).
      console.warn(
        `[tubora] shaka bridge HTTP ${result.status} ${new URL(uri).host}`);
    }
    return shakaResponseFromBridge(uri, result, Date.now() - started);
  })());
}

let shakaBridgeSchemeRegistered = false;

/* ------------------------------------------- live merged-MSE (desktop) */

/**
 * Split one fMP4 segment snapshot (ftyp+moov+emsg+moof+mdat, as iOS
 * adaptive live URLs serve per fetch) into the init segment
 * (ftyp+moov) and the media segment (moof+mdat), with the moof's
 * baseMediaDecodeTime (tfdt) for de-duplication: re-fetching the same
 * live edge returns the same tfdt and must not be appended twice.
 * Pure + exported for tests.
 */
export function splitFmp4Segment(buffer: ArrayBuffer): {
  init: Uint8Array | null; media: Uint8Array | null; tfdt: bigint | null;
} {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const boxType = (at: number) => String.fromCharCode(
    bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
  let initEnd = 0;
  let mediaStart = -1;
  let mediaEnd = bytes.length;
  let tfdt: bigint | null = null;
  let at = 0;
  while (at + 8 <= bytes.length) {
    let size = view.getUint32(at);
    const type = boxType(at);
    if (size === 1) size = Number(view.getBigUint64(at + 8));
    if (size === 0) size = bytes.length - at;
    if (size < 8 || at + size > bytes.length) break;
    if (type === 'ftyp' || type === 'moov') {
      if (mediaStart === -1) initEnd = at + size;
    } else if (type === 'moof') {
      if (mediaStart === -1) mediaStart = at;
      // moof > traf > tfdt (version 1 = 64-bit decode time).
      let inner = at + 8;
      while (inner + 8 <= at + size) {
        const innerSize = view.getUint32(inner);
        if (innerSize < 8 || inner + innerSize > at + size) break;
        if (boxType(inner) === 'traf') {
          let leaf = inner + 8;
          while (leaf + 8 <= inner + innerSize) {
            const leafSize = view.getUint32(leaf);
            if (leafSize < 8 || leaf + leafSize > inner + innerSize) break;
            if (boxType(leaf) === 'tfdt') {
              const version = bytes[leaf + 8];
              tfdt = version === 1
                ? view.getBigUint64(leaf + 12)
                : BigInt(view.getUint32(leaf + 12));
            }
            leaf += leafSize;
          }
        }
        inner += innerSize;
      }
    } else if (type === 'mdat') {
      if (mediaStart === -1) mediaStart = at;
      mediaEnd = at + size;
    }
    at += size;
  }
  return {
    init: initEnd > 0 ? bytes.slice(0, initEnd) : null,
    media: mediaStart >= 0 ? bytes.slice(mediaStart, mediaEnd) : null,
    tfdt,
  };
}

/** Fetch one segment snapshot as bytes: Electron bridge first (no
 *  CORS, iOS UA defaulting in main), plain fetch as web fallback. */
async function fetchSegmentBytes(
  url: string, headers?: Record<string, string>,
): Promise<ArrayBuffer> {
  const bridge = getElectronHttpBridge();
  if (bridge) {
    const result = await bridge.httpFetch({
      url, method: 'GET', headers: { ...(headers ?? {}) },
      timeoutMs: 20_000,
    });
    if (result.status >= 400) {
      throw new Error(`HTTP ${result.status} for ${new URL(url).host}`);
    }
    return result.bodyBase64 !== undefined
      ? base64ToArrayBuffer(result.bodyBase64)
      : new TextEncoder().encode(result.bodyText ?? '').buffer as ArrayBuffer;
  }
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.arrayBuffer();
}

/* ----------------------------------------------------------- player control */

export interface LoadOptions {
  audioOnly?: boolean;
  startAtSec?: number;
  autoplay?: boolean;
  sponsorSegments?: SponsorSegment[];
  maxHeight?: number;
  /** Loop the item natively (Shorts); web mode leaves looping to the page. */
  loop?: boolean;
}
export interface PlayerCallbacks {
  onPosition?: (positionSec: number, durationSec: number) => void;
  onStateChange?: (playing: boolean) => void;
  onEnded?: () => void;
  /** Notification/lock-screen next: the queue lives outside the controller
   *  (player store), so services answers instead of the internal queue. */
  onNext?: () => void;
  onPrevious?: () => void;
  onSkip?: (segment: SponsorSegment) => void;
  /** Resolve the next queue summary into playable details. */
  loadNext?: (summary: VideoSummary) => Promise<VideoDetails>;
  onError?: (error: Error) => void;
  /** Native fullscreen entered/exited (incl. system back gesture). */
  onFullscreenChange?: (enabled: boolean) => void;
  /** A candidate stream started working (label for UI/diagnostics). */
  onCandidate?: (candidate: PlaybackCandidate, index: number, total: number) => void;
}

/** Injectable native bridge (tests); defaults to the real plugin. */
export interface NativePlayerDeps {
  plugin?: NativePlayerPlugin;
  isAvailable?: () => boolean;
}

/** POST_NOTIFICATIONS is asked once per app run, not once per controller. */
let nativeNotificationPermissionRequested = false;
export const DEFAULT_SKIP_CATEGORIES = ['sponsor', 'selfpromo', 'interaction'] as const;

export class PlayerController {
  readonly queue = new Queue<VideoSummary>();
  readonly sleepTimer = new SleepTimer();
  private video: HTMLVideoElement | null = null;
  private shakaPlayer: shaka.Player | null = null;
  private shakaFailed = false;
  private details: VideoDetails | null = null;
  private segments: SponsorSegment[] = [];
  private skipCategories: readonly string[] = DEFAULT_SKIP_CATEGORIES;
  private skipEnabled = true;
  private sleepInterval: ReturnType<typeof setInterval> | null = null;
  private detachFns: (() => void)[] = [];
  // Background audio (native foreground service / web Media Session mirror).
  private bgListener: PluginListenerHandle | null = null;
  private bgSubscribed = false;
  private bgActive = false;
  private notificationPermissionRequested = false;
  private lastPositionSync: PositionSyncMark | null = null;
  /** Incremented per load()/destroy() so stale attempts stop touching the element. */
  private loadGeneration = 0;
  /** True while load() is walking candidates; element errors are handled there. */
  private loadingCandidate = false;
  private shakaErrorHook: ((message: string) => void) | null = null;
  /** Stop function for the live merged-MSE fetch loop, when active. */
  private mergedStop: (() => void) | null = null;
  /** Candidates of the current load, for retry-next-stream UI. */
  private candidates: PlaybackCandidate[] = [];
  private candidateIndex = -1;
  /** Headers for the Shaka candidate being attempted (route binding,
   *  e.g. iOS UA) — applied by the networking request filter. */
  private shakaCandidateHeaders: Record<string, string> = {};
  // Native engine state (Android). The placeholder element never loads a
  // stream in this mode; these fields mirror the last plugin event.
  private readonly nativePlugin: NativePlayerPlugin;
  private readonly nativeAvailable: () => boolean;
  private nativeListeners: PluginListenerHandle[] = [];
  private nativeAttachGeneration = 0;
  /** Ownership token from the last native load(); 0 = never loaded. */
  private nativeToken = 0;
  private nativeState: NativePlayerStateEvent | null = null;
  private nativeIntent = false;
  private nativeAudioOnly = false;
  private nativeLoaded = false;
  private nativeLoading = false;
  private nativeStopped = false;
  private nativeEndedHandled = false;
  private nativeCandidates: NativePlaybackCandidate[] = [];
  private nativeFailures: PlaybackAttemptDiagnostic[] = [];
  /** Diagnostics text for the last failure (Copy diagnostics UI). */
  private lastDiagnostics: string | null = null;
  /** Overlay hidden for a sheet (comments) while bounds sync continues. */
  private overlaySheetHidden = false;
  private lastLoadOptions: LoadOptions = {};
  private boundsInterval: ReturnType<typeof setInterval> | null = null;
  private boundsDetachFns: (() => void)[] = [];
  private lastBounds: NativeBounds | null = null;
  private overlaySuppressed = false;
  private boundsSyncQueued = false;
  /** Fullscreen Watch: bounds override the placeholder rect entirely. */
  private fullscreen = false;
  private fullscreenOrientation: NativeFullscreenOrientation = 'landscape';

  constructor(
    private callbacks: PlayerCallbacks = {},
    private bg: BackgroundAudioBridge = backgroundAudio,
    nativeDeps: NativePlayerDeps = {},
  ) {
    this.nativePlugin = nativeDeps.plugin ?? TuboraNativePlayer;
    this.nativeAvailable = nativeDeps.isAvailable ?? isNativePlayerAvailable;
  }

  /** True when playback runs through the native ExoPlayer engine. */
  get isNativeMode(): boolean {
    try { return this.nativeAvailable(); } catch { return false; }
  }
  /** True while this controller is the native player's current owner. */
  get isNativeOwner(): boolean { return isNativePlaybackOwner(this.nativeToken); }
  /** True while this controller drives native fullscreen bounds. */
  get isFullscreen(): boolean { return this.fullscreen; }
  get current(): VideoDetails | null { return this.details; }
  get playing(): boolean {
    if (this.isNativeMode) {
      // Intent wins over a stale cached state (pause/stop land here
      // before the next stateChanged); buffering keeps intent.
      if (!this.nativeIntent) return false;
      const state = this.nativeState?.state;
      return !state || state === 'playing' || state === 'buffering';
    }
    return Boolean(this.video && !this.video.paused);
  }
  get positionSec(): number {
    if (this.isNativeMode) return (this.nativeState?.positionMs ?? 0) / 1000;
    return this.video?.currentTime ?? 0;
  }
  get durationSec(): number {
    if (this.isNativeMode) {
      const d = (this.nativeState?.durationMs ?? 0) / 1000;
      return d > 0 ? d : this.details?.durationSec ?? 0;
    }
    const d = this.video?.duration;
    return d && Number.isFinite(d) ? d : this.details?.durationSec ?? 0;
  }

  setSkipCategories(categories: readonly string[], enabled = true): void {
    this.skipCategories = categories;
    this.skipEnabled = enabled;
  }

  async attach(videoEl: HTMLVideoElement): Promise<void> {
    this.detachListeners();
    this.video = videoEl;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- UI bridge registry
    activePlayerController = this;
    if (this.isNativeMode) {
      // Native mode: the element is only a bounds placeholder (+ poster).
      // Make sure no WebView stream fights the overlay, subscribe to the
      // plugin, and skip Shaka + background-audio entirely — the native
      // player owns the media session/notification.
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
      } catch { /* test doubles */ }
      this.subscribeNative();
      this.startSleepWatcher();
      return;
    }
    const on = (type: string, fn: () => void) => {
      videoEl.addEventListener(type, fn);
      this.detachFns.push(() => videoEl.removeEventListener(type, fn));
    };
    on('timeupdate', () => this.handleTimeUpdate());
    on('play', () => this.handlePlayEvent());
    on('pause', () => this.handlePauseEvent());
    // External seeks (sponsor skip sets currentTime directly) land here;
    // seek() itself syncs immediately, this catches the rest.
    on('seeked', () => this.syncBackgroundPosition(true));
    on('ended', () => { void this.handleEnded(); });
    on('error', () => {
      const err = videoEl.error;
      // During candidate fallthrough load() owns error handling; only
      // surface errors that arrive after a candidate was accepted.
      if (err && !this.loadingCandidate) {
        const error = new Error(`Media error ${err.code}: ${err.message || 'stream failed'}`);
        this.callbacks.onError?.(error);
        this.reportStatus(error.message);
      }
    });
    this.subscribeBackgroundAudio();
    await this.ensureShaka();
    this.startSleepWatcher();
  }

  /** Subscribe to lock-screen/notification actions, once per controller. */
  private subscribeBackgroundAudio(): void {
    if (this.bgSubscribed) return;
    this.bgSubscribed = true;
    void this.bg.addMediaActionListener((event) => this.handleMediaAction(event))
      .then((handle) => {
        // destroy() may have run while subscribing; don't leak the handle.
        if (!this.bgSubscribed) { void handle.remove(); return; }
        this.bgListener = handle;
      })
      .catch(() => undefined); // bridge never rejects; belt and braces
  }

  private handleMediaAction(event: MediaActionEvent): void {
    const command = mediaActionToCommand(event);
    if (!command) return;
    switch (command.type) {
      case 'play': void this.play().catch(() => undefined); break;
      case 'pause': this.pause(); break;
      case 'next': void this.playNext(); break;
      case 'previous': void this.playPrev(); break;
      case 'seek': this.seek(command.positionSec); break;
      case 'stop':
        this.pause();
        void this.stopBackgroundAudio();
        break;
    }
  }

  /* ------------------------------------------------------ native engine */

  private subscribeNative(): void {
    const generation = ++this.nativeAttachGeneration;
    const keep = (handle: PluginListenerHandle) => {
      // detach()/re-attach may have run while subscribing; don't leak.
      if (generation !== this.nativeAttachGeneration) {
        void handle.remove().catch(() => undefined);
        return;
      }
      this.nativeListeners.push(handle);
    };
    const sub = (promise: Promise<PluginListenerHandle>) => {
      void promise.then(keep).catch(() => undefined);
    };
    sub(this.nativePlugin.addListener('stateChanged',
      (event) => this.handleNativeState(event)));
    sub(this.nativePlugin.addListener('mediaAction',
      (event) => this.handleNativeMediaAction(event)));
    sub(this.nativePlugin.addListener('tap', () => {
      if (!this.isNativeOwner || !this.nativeLoaded) return;
      void this.toggle().catch(() => undefined);
    }));
    // Fullscreen bridge (plugin setFullscreen/fullscreenChanged/back is
    // landing separately): subscribe defensively so an older plugin
    // without these events never breaks attach.
    const fsPlugin = this.nativePlugin as unknown as FullscreenCapablePlugin;
    try {
      sub(fsPlugin.addListener('fullscreenChanged', (event) => {
        if (!this.isNativeOwner) return;
        const enabled = event?.enabled ?? event?.fullscreen;
        if (typeof enabled === 'boolean' && enabled !== this.fullscreen) {
          this.fullscreen = enabled;
          this.syncNativeBounds(true);
          this.emitFullscreenChange();
        }
      }));
    } catch { /* plugin without fullscreen events */ }
    try {
      sub(fsPlugin.addListener('back', () => {
        // Hardware/system back in fullscreen exits fullscreen first
        // (the page stays put); outside fullscreen it is not ours.
        if (this.isNativeOwner && this.fullscreen) {
          void this.setFullscreen(false);
        }
      }));
    } catch { /* plugin without a back event */ }
    sub(this.nativePlugin.addListener('candidateFailed', (event) => {
      if (!this.isNativeOwner) return;
      const candidate = this.nativeCandidates[event.index];
      this.nativeFailures.push({
        label: event.label,
        source: event.source ?? candidate?.source,
        kind: candidate?.kind,
        origin: candidate?.origin,
        url: candidate?.url,
        error: event.error,
      });
      this.emitStatusEvent(null, `${event.label} failed — trying next stream`);
    }));
  }

  private removeNativeListeners(): void {
    this.nativeAttachGeneration += 1;
    const listeners = this.nativeListeners;
    this.nativeListeners = [];
    for (const handle of listeners) {
      void handle.remove().catch(() => undefined);
    }
  }

  /**
   * A superseded controller (another load claimed the native player)
   * removes its listeners and bounds sync so it can never double-advance
   * a queue or fight the new owner over the overlay.
   */
  private cleanupIfSuperseded(): boolean {
    if (this.nativeToken === 0 || this.isNativeOwner) return false;
    if (this.fullscreen) void this.setFullscreen(false);
    this.removeNativeListeners();
    this.stopBoundsSync();
    this.nativeLoaded = false;
    return true;
  }

  private handleNativeState(event: NativePlayerStateEvent): void {
    if (this.cleanupIfSuperseded() || !this.isNativeOwner) return;
    this.nativeState = event;
    const intent = nativeStateIntent(event.state);
    if (intent !== null) this.nativeIntent = intent;
    const positionSec = Math.max(0, event.positionMs / 1000);
    const durationSec = event.durationMs > 0
      ? event.durationMs / 1000 : this.details?.durationSec ?? 0;

    if (event.state === 'ended') {
      this.callbacks.onPosition?.(positionSec, durationSec);
      this.callbacks.onStateChange?.(false);
      if (!this.nativeEndedHandled) {
        this.nativeEndedHandled = true;
        void this.handleEnded();
      }
      return;
    }
    if (event.state === 'error') {
      // During load() the rejection path reports with the candidate
      // summary; this branch is for post-load total failure.
      if (!this.nativeLoading) {
        const attempts = this.attemptDiagnostics();
        const error = new Error(concisePlaybackError(
          event.error || 'Native playback failed.', attempts));
        this.lastDiagnostics = formatPlaybackDiagnostics({
          videoId: this.details?.id, title: this.details?.title,
          message: event.error, attempts,
        });
        this.nativeLoaded = false;
        this.hideNativeOverlay();
        this.reportStatus(error.message, durationSec || undefined,
          this.lastDiagnostics);
        this.emitStatusEvent(error.message, null, this.lastDiagnostics);
        this.callbacks.onStateChange?.(false);
        this.callbacks.onError?.(error);
      }
      return;
    }
    if (event.state !== 'idle') this.nativeEndedHandled = false;

    // SponsorBlock: same rule as the WebView timeupdate handler.
    if (this.skipEnabled && this.segments.length
      && (event.state === 'playing' || event.state === 'buffering')) {
      const segment = segmentAt(this.segments, positionSec, this.skipCategories);
      if (segment && segment.endSec < durationSec) {
        this.seek(segment.endSec);
        this.callbacks.onSkip?.(segment);
        this.callbacks.onPosition?.(segment.endSec, durationSec);
        return;
      }
    }
    this.callbacks.onPosition?.(positionSec, durationSec);
    if (intent !== null) this.callbacks.onStateChange?.(intent);
  }

  private handleNativeMediaAction(event: NativeMediaActionEvent): void {
    if (this.cleanupIfSuperseded() || !this.isNativeOwner) return;
    switch (event.action) {
      // Play/pause/seek already acted natively; these events only keep JS
      // state in sync. Next/previous cannot act natively (single item) —
      // the queue answer comes from callbacks / the internal queue.
      case 'play':
        this.nativeIntent = true;
        this.callbacks.onStateChange?.(true);
        break;
      case 'pause':
        this.nativeIntent = false;
        this.callbacks.onStateChange?.(false);
        break;
      case 'seek':
        if (event.positionMs !== undefined) {
          this.callbacks.onPosition?.(
            event.positionMs / 1000, this.durationSec);
        }
        break;
      case 'next':
        if (this.callbacks.onNext) this.callbacks.onNext();
        else void this.playNext();
        break;
      case 'previous':
        if (this.callbacks.onPrevious) this.callbacks.onPrevious();
        else void this.playPrev();
        break;
      case 'stop':
        // Native already tore down overlay + service. Keep details so a
        // later play() reloads instead of poking a dead service.
        this.nativeIntent = false;
        this.nativeLoaded = false;
        this.nativeStopped = true;
        this.stopBoundsSync();
        this.callbacks.onStateChange?.(false);
        break;
    }
  }

  /**
   * Enter/leave native fullscreen: ask the plugin to rotate + hide the
   * system bars (setFullscreen, when the plugin implements it) and pin
   * the overlay to the full viewport behind the WebView. Works even
   * without the plugin method — bounds/UI still go fullscreen, only
   * rotation/system-bar hiding is missing. No-op when not the owner.
   */
  async setFullscreen(
    enabled: boolean,
    orientation: NativeFullscreenOrientation = this.fullscreenOrientation,
  ): Promise<void> {
    if (!this.isNativeMode) { this.fullscreen = enabled; return; }
    if (enabled && !this.isNativeOwner) return;
    if (enabled && this.nativeAudioOnly) return; // nothing to show
    const changed = enabled !== this.fullscreen;
    this.fullscreen = enabled;
    this.fullscreenOrientation = orientation;
    // Only the controller that entered fullscreen may ask the plugin
    // to leave it: a superseded controller cleaning up must not rotate
    // the new owner's fullscreen back to portrait.
    const wasFullscreenOwner = fullscreenOwner === this;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- ownership token
    if (enabled) fullscreenOwner = this;
    else if (wasFullscreenOwner) fullscreenOwner = null;
    if (enabled || wasFullscreenOwner) {
      const plugin = this.nativePlugin as unknown as FullscreenCapablePlugin;
      try {
        await plugin.setFullscreen?.({ enabled, orientation });
      } catch { /* older plugin: bounds override below still applies */ }
    }
    // Rotation resizes the viewport asynchronously; sync now and let
    // the resize listener + bounds poll settle the final rect.
    this.syncNativeBounds(true);
    if (changed && (enabled || wasFullscreenOwner)) {
      this.emitFullscreenChange();
    }
  }

  private emitFullscreenChange(): void {
    this.callbacks.onFullscreenChange?.(this.fullscreen);
    for (const cb of [...fullscreenChangeListeners]) {
      try { cb(this.fullscreen); } catch { /* listener bug */ }
    }
  }

  /** Position the overlay over the placeholder; hide it when offscreen. */
  private syncNativeBounds(force = false): void {
    if (!this.isNativeOwner) { this.stopBoundsSync(); return; }
    let bounds: NativeBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
    if (this.fullscreen && !this.nativeAudioOnly
      && !this.overlaySuppressed && !this.overlaySheetHidden
      && typeof window !== 'undefined') {
      // Fullscreen override: ignore the placeholder rect (and scroll
      // position / chrome occlusion) entirely.
      bounds = fullscreenNativeBounds(
        { width: window.innerWidth, height: window.innerHeight });
    } else if (!this.overlaySuppressed && !this.overlaySheetHidden && this.video
      && typeof window !== 'undefined') {
      try {
        const rect = this.video.getBoundingClientRect();
        bounds = nativeBoundsForRect(
          { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          { width: window.innerWidth, height: window.innerHeight },
          {
            audioOnly: this.nativeAudioOnly,
            // Fixed top bar / bottom bar must stay clickable when the
            // stage scrolls underneath them.
            occlusionTop: 76,
            occlusionBottom: window.innerWidth < 820 ? 88 : 0,
          });
      } catch { /* placeholder gone: hide */ }
    }
    const last = this.lastBounds;
    if (!force && last
      && last.visible === bounds.visible
      && last.resizeMode === bounds.resizeMode
      && Boolean(last.behindWebView) === Boolean(bounds.behindWebView)
      && Math.abs(last.x - bounds.x) < 1
      && Math.abs(last.y - bounds.y) < 1
      && Math.abs(last.width - bounds.width) < 1
      && Math.abs(last.height - bounds.height) < 1) return;
    this.lastBounds = bounds;
    void this.nativePlugin.setBounds(bounds).catch(() => undefined);
  }

  private startBoundsSync(): void {
    this.stopBoundsSync();
    if (typeof window === 'undefined') return;
    const queueSync = () => {
      if (this.boundsSyncQueued) return;
      this.boundsSyncQueued = true;
      const run = () => { this.boundsSyncQueued = false; this.syncNativeBounds(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else run();
    };
    const onScroll = () => queueSync();
    const onResize = () => queueSync();
    // Capture: the page scrolls inside nested containers, not just window.
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onResize);
    this.boundsDetachFns = [
      () => window.removeEventListener('scroll', onScroll, { capture: true }),
      () => window.removeEventListener('resize', onResize),
    ];
    // Layout shifts (images loading, sheets) move the placeholder without
    // a scroll/resize; a light poll keeps the overlay glued to it.
    this.boundsInterval = setInterval(() => this.syncNativeBounds(), 300);
    this.syncNativeBounds(true);
  }

  private stopBoundsSync(): void {
    for (const fn of this.boundsDetachFns) fn();
    this.boundsDetachFns = [];
    if (this.boundsInterval) clearInterval(this.boundsInterval);
    this.boundsInterval = null;
  }

  /**
   * Hide the overlay and stop tracking the placeholder, without stopping
   * playback or dropping state/media listeners (Watch page unmount:
   * audio keeps playing behind the mini-player, overlay must not stick
   * over other pages). No-op for a superseded controller.
   */
  hideNativeOverlay(): void {
    if (!this.isNativeMode) return;
    // Leaving the Watch page (or a load failure) must not strand the
    // app rotated / system-bars-hidden behind the mini-player.
    if (this.fullscreen) void this.setFullscreen(false);
    this.overlaySuppressed = true;
    this.stopBoundsSync();
    if (this.isNativeOwner) {
      this.lastBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
      void this.nativePlugin.setBounds(this.lastBounds)
        .catch(() => undefined);
    }
  }

  /**
   * Show/hide the overlay for a sheet (comments) without stopping
   * bounds sync or playback: hiding keeps the last bounds, showing
   * restores the video in place — no scrolling the stage offscreen.
   */
  setOverlayVisible(visible: boolean): void {
    if (!this.isNativeMode) return;
    this.overlaySheetHidden = !visible;
    if (this.isNativeOwner) {
      void this.nativePlugin.setOverlayVisible?.({ visible })
        .catch(() => undefined);
    }
    if (visible && !this.overlaySuppressed) this.syncNativeBounds(true);
    else if (!visible && this.isNativeOwner) {
      // Keep behind/fit mode while hidden in fullscreen so the plugin
      // does not restore the opaque WebView background under the page.
      this.lastBounds = this.fullscreen && typeof window !== 'undefined'
        ? fullscreenNativeBounds(
          { width: window.innerWidth, height: window.innerHeight }, false)
        : { x: 0, y: 0, width: 0, height: 0, visible: false };
      void this.nativePlugin.setBounds(this.lastBounds)
        .catch(() => undefined);
    }
  }

  /** Copyable diagnostics for the last playback failure, if any. */
  get playbackDiagnostics(): string | null { return this.lastDiagnostics; }

  /** Candidate attempts with recorded failures, for diagnostics. */
  private attemptDiagnostics(): PlaybackAttemptDiagnostic[] {
    const failed = new Map(this.nativeFailures.map((f) => [f.label, f]));
    const pool = this.nativeCandidates.length
      ? this.nativeCandidates.map((c) => ({
        label: c.label, source: c.source, kind: c.kind,
        origin: c.origin, url: c.url, hasPotToken: c.hasPotToken,
      }))
      : this.candidates.map((c) => ({
        label: c.label, source: c.source, kind: c.kind,
        origin: c.origin, url: c.url, hasPotToken: c.hasPotToken,
      }));
    if (!pool.length) return this.nativeFailures;
    return pool.map((c) => {
      const failure = failed.get(c.label);
      return {
        ...c,
        source: c.source ?? failure?.source,
        error: failure?.error,
      };
    });
  }

  /** Context lines for diagnostics: what extraction actually returned,
   *  so a truncated paste still shows live/muxed/manifest shape. */
  private candidateNotes(details: VideoDetails): string[] {
    const sources = [...new Set(details.formats.map((f) => f.source ?? 'unknown'))];
    const manifestSources = [...new Set(
      collectManifests(details).map((m) => `${m.kind}:${m.source ?? 'unknown'}`))];
    const muxed = details.formats.filter((f) => f.hasAudio && f.hasVideo).length;
    const ranged = details.formats.filter((f) => f.indexRange).length;
    return [
      `live: ${details.isLive ? 'yes' : 'no'} · candidates tried: ${this.candidates.length}`,
      `formats: ${details.formats.length} (muxed: ${muxed}, with indexRange: ${ranged}, `
        + `sources: ${sources.join(', ') || 'none'})`,
      `manifests: ${manifestSources.join(', ') || 'none'}`,
    ];
  }

  private noCandidateDiagnostics(details: VideoDetails, message: string): string {
    return formatPlaybackDiagnostics({
      videoId: details.id, title: details.title, message, attempts: [],
      notes: this.candidateNotes(details),
    });
  }

  /**
   * Detach from the placeholder element: removes every listener and hides
   * the overlay (owner only), but does not stop native playback. Web mode
   * pauses the element so a superseded controller can't double-play.
   */
  detach(): void {
    this.stopMergedMse();
    this.detachListeners();
    this.stopBoundsSync();
    if (this.isNativeMode) {
      this.hideNativeOverlay();
      this.removeNativeListeners();
    } else if (this.video) {
      try { this.video.pause(); } catch { /* ignore */ }
    }
    this.video = null;
  }

  private handlePlayEvent(): void {
    this.callbacks.onStateChange?.(true);
    if (this.details) {
      if (this.bgActive) {
        void this.bg.setPlaybackState(
          toPlaybackState(true, this.positionSec, this.durationSec));
      } else {
        // First play, or resume after stop/ended tore the service down:
        // setPlaybackState alone may not recreate the notification.
        this.bgActive = true;
        void this.bg.setNowPlaying(this.nowPlayingInfo(true));
      }
      this.markPositionSync(true);
    }
    this.requestNotificationPermissionOnce();
  }

  private handlePauseEvent(): void {
    this.callbacks.onStateChange?.(false);
    // bgActive guard: a pause event queued before a stop action / ended /
    // destroy must not resurrect the service after stop().
    if (this.details && this.bgActive) {
      void this.bg.setPlaybackState(
        toPlaybackState(false, this.positionSec, this.durationSec));
      this.markPositionSync(false);
    }
  }

  /** Ask once, on the first native play. Android only: iOS Now Playing
   *  needs no notification permission and nothing posts notifications
   *  there, so prompting would be a permission nothing uses. */
  private requestNotificationPermissionOnce(): void {
    if (this.notificationPermissionRequested || !this.bg.isNativeAvailable()) return;
    try {
      if (Capacitor.getPlatform() === 'ios') return;
    } catch { /* unknown platform: bridge availability already gated */ }
    this.notificationPermissionRequested = true;
    void this.bg.requestNotificationPermission().then(({ granted }) => {
      // The now-playing notification may have been suppressed pre-grant;
      // refresh it so it appears without waiting for the next track.
      if (granted && this.details && this.bgActive) {
        void this.bg.setNowPlaying(this.nowPlayingInfo(this.playing));
      }
    }).catch(() => undefined);
  }

  /** Now-playing payload, preferring the element's real duration. */
  private nowPlayingInfo(playing: boolean, positionSec = this.positionSec) {
    const details = this.details as VideoDetails;
    return toNowPlaying(
      { ...details, durationSec: this.durationSec || details.durationSec },
      playing, positionSec);
  }

  private markPositionSync(playing: boolean): void {
    this.lastPositionSync = {
      positionSec: this.positionSec, atMs: Date.now(), playing,
    };
  }

  /** Push position/play state out, throttled unless `force` (seek). */
  private syncBackgroundPosition(force = false): void {
    if (!this.details || !this.bgActive) return;
    const playing = this.playing;
    if (!force && !shouldSyncPosition(
      this.lastPositionSync, this.positionSec, playing, Date.now(),
      { playbackRate: this.video?.playbackRate },
    )) return;
    // A forced sync to the position we just synced (seek() then `seeked`)
    // is a duplicate native call; skip it.
    if (force && this.lastPositionSync
      && Math.abs(this.positionSec - this.lastPositionSync.positionSec) < 0.5
      && Date.now() - this.lastPositionSync.atMs < 1000) return;
    void this.bg.setPlaybackState(
      toPlaybackState(playing, this.positionSec, this.durationSec));
    this.markPositionSync(playing);
  }

  private async stopBackgroundAudio(): Promise<void> {
    this.bgActive = false;
    this.lastPositionSync = null;
    await this.bg.stop();
  }

  private async ensureShaka(): Promise<shaka.Player | null> {
    if (this.shakaPlayer || this.shakaFailed || !this.video) return this.shakaPlayer;
    try {
      const mod = await import('shaka-player');
      const shakaLib = mod.default;
      shakaLib.polyfill?.installAll?.();
      if (!shakaLib.Player.isBrowserSupported()) { this.shakaFailed = true; return null; }
      // Desktop: route Shaka's http(s) loads through the main-process
      // bridge (no CORS/preflight — see createShakaSchemePlugin).
      const bridge = getElectronHttpBridge();
      if (bridge && !shakaBridgeSchemeRegistered) {
        try {
          const plugin = createShakaSchemePlugin(bridge, (promise) =>
            shakaLib.util.AbortableOperation.notAbortable(promise));
          shakaLib.net.NetworkingEngine.registerScheme(
            'https', plugin as never, 2, false);
          shakaLib.net.NetworkingEngine.registerScheme(
            'http', plugin as never, 2, false);
          shakaBridgeSchemeRegistered = true;
        } catch { /* default fetch plugin + CORS injection still apply */ }
      }
      this.shakaPlayer = new shakaLib.Player();
      await this.shakaPlayer.attach(this.video);
      this.shakaPlayer.configure({
        streaming: {
          bufferingGoal: 15, rebufferingGoal: 2,
          retryParameters: {
            maxAttempts: 2, baseDelay: 500, backoffFactor: 2,
            fuzzFactor: 0.5, timeout: 15_000,
          },
        },
        manifest: {
          retryParameters: {
            maxAttempts: 2, baseDelay: 500, backoffFactor: 2,
            fuzzFactor: 0.5, timeout: 15_000,
          },
        },
        abr: { enabled: true, defaultBandwidthEstimate: 2_500_000 },
        // Weak desktop hardware (Oliver's Pentium Acer) cannot software
        // -decode 1080p AV1/VP9 — ABR picking it looks like a frozen
        // thumbnail. Prefer AVC (hardware decode everywhere) and cap
        // height; 720p AVC actually plays.
        preferredVideoCodecs: ['avc1', 'vp09', 'vp9', 'av01'],
        preferredAudioCodecs: ['mp4a', 'opus'],
        restrictions: { maxHeight: 720 },
      });
      // Route-bound headers (iOS UA etc.) for manifest + segment loads;
      // plain-src candidates cannot set headers, Shaka can.
      try {
        this.shakaPlayer.getNetworkingEngine()?.registerRequestFilter(
          (_type, request) => {
            Object.assign(request.headers, this.shakaCandidateHeaders);
          });
      } catch { /* older Shaka: headers are belt-and-braces */ }
      // Segment/manifest failures after load() resolves used to be silent
      // (stuck at 0:00). Route them into the candidate attempt waiter.
      this.shakaPlayer.addEventListener('error', (event: Event) => {
        const detail = (event as Event & { detail?: { code?: number; message?: string } }).detail;
        this.shakaErrorHook?.(
          `Shaka error ${detail?.code ?? ''} ${detail?.message ?? ''}`.trim());
      });
      return this.shakaPlayer;
    } catch {
      this.shakaFailed = true; // native src fallback still works
      return null;
    }
  }

  /**
   * Load details by walking the candidate list (see
   * buildPlaybackCandidates) until one actually reaches canplay/progress.
   * Each candidate gets an error+stall timeout; failures fall through to
   * the next route/format instead of sitting silently at 0:00. Only when
   * every candidate fails does load() throw, with every attempt named.
   */
  async load(details: VideoDetails, opts: LoadOptions = {}): Promise<void> {
    if (!this.video) throw new Error('PlayerController.load called before attach()');
    const generation = ++this.loadGeneration;
    this.stopMergedMse();
    this.details = details;
    this.segments = opts.sponsorSegments ?? [];
    this.lastLoadOptions = { ...opts };
    const startAt = Math.max(0, opts.startAtSec ?? 0);
    const audioOnly = opts.audioOnly ?? false;
    // Duration is known from metadata right away; don't wait for the
    // element (music UI showed --:-- until/unless a stream loaded).
    this.lastDiagnostics = null;
    this.reportStatus(null, details.durationSec);
    this.callbacks.onPosition?.(startAt, details.durationSec ?? 0);
    if (this.isNativeMode) {
      await this.loadNative(details, opts, generation);
      return;
    }

    const nativeHls = Boolean(details.hlsManifestUrl
      || (details.manifests ?? []).some((m) => m.kind === 'hls'))
      && this.video.canPlayType('application/vnd.apple.mpegurl') !== '';
    // Electron desktop: main process makes googlevideo CORS-readable,
    // so lead with Shaka pot/HLS/DASH instead of 360p muxed. Plain web
    // keeps muxed first (segment CORS there is genuinely suspect).
    const preferShakaManifests = !nativeHls && !audioOnly
      && getElectronHttpBridge() !== undefined;
    this.candidates = buildPlaybackCandidates(details, {
      audioOnly, nativeHls, maxHeight: opts.maxHeight, preferShakaManifests,
    });
    if (!this.candidates.length) {
      const error = new Error('No playable stream was returned for this video.');
      this.lastDiagnostics = this.noCandidateDiagnostics(details, error.message);
      this.reportStatus(error.message, details.durationSec, this.lastDiagnostics);
      this.emitStatusEvent(error.message, null, this.lastDiagnostics);
      throw error;
    }

    const failures: PlaybackAttemptDiagnostic[] = [];
    this.loadingCandidate = true;
    try {
      for (let i = 0; i < this.candidates.length; i += 1) {
        if (generation !== this.loadGeneration) return; // superseded
        const candidate = this.candidates[i];
        try {
          await this.attemptCandidate(candidate, i, startAt, generation, opts.autoplay !== false);
          this.candidateIndex = i;
          this.callbacks.onCandidate?.(candidate, i, this.candidates.length);
          this.emitStatusEvent(null, candidate);
          break;
        } catch (err) {
          failures.push({
            label: candidate.label, source: candidate.source,
            kind: candidate.kind, origin: candidate.origin, url: candidate.url,
            hasPotToken: candidate.hasPotToken,
            error: err instanceof Error ? err.message : String(err),
          });
          if (i === this.candidates.length - 1) {
            const raw = `Couldn't play this ${audioOnly ? 'track' : 'video'} `
              + '— every stream failed.';
            const error = new Error(concisePlaybackError(raw, failures));
            this.lastDiagnostics = formatPlaybackDiagnostics({
              videoId: details.id, title: details.title,
              message: raw, attempts: failures,
              notes: this.candidateNotes(details),
            });
            this.reportStatus(error.message, details.durationSec,
              this.lastDiagnostics);
            this.emitStatusEvent(error.message, null, this.lastDiagnostics);
            this.callbacks.onError?.(error);
            throw error;
          }
        }
      }
    } finally {
      if (generation === this.loadGeneration) this.loadingCandidate = false;
    }
    if (generation !== this.loadGeneration) return;

    const accepted = this.candidates[this.candidateIndex];
    await this.installCaptions(details, accepted?.viaShaka ? this.shakaPlayer : null);
    this.updateMediaSession(details);
    // Start/refresh the background service for the new track. Playing state
    // is corrected by the play event (or stays paused if autoplay is off /
    // blocked, leaving a paused notification the user can resume from).
    this.bgActive = true;
    this.lastPositionSync = {
      positionSec: startAt, atMs: Date.now(), playing: this.playing,
    };
    void this.bg.setNowPlaying(this.nowPlayingInfo(this.playing, startAt));
    if (opts.autoplay !== false) await this.play().catch(() => undefined);
  }

  /**
   * Native load: claim ownership (last load wins across Watch / music /
   * Shorts), hand the ordered candidates to ExoPlayer, and let the native
   * fallthrough walk them. Resolves once a candidate is ready/playing;
   * rejects with every candidate named when all fail. Video-only formats
   * are never candidates (the builder excludes them).
   */
  private async loadNative(
    details: VideoDetails, opts: LoadOptions, generation: number,
  ): Promise<void> {
    const audioOnly = opts.audioOnly ?? false;
    const startAt = Math.max(0, opts.startAtSec ?? 0);
    this.nativeToken = claimNativePlaybackOwnership();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- UI bridge registry
    activePlayerController = this;
    this.nativeAudioOnly = audioOnly;
    if (audioOnly && this.fullscreen) void this.setFullscreen(false);
    else if (this.fullscreen) {
      // Auto-advance inside fullscreen: keep it, re-orient per video.
      void this.setFullscreen(true, fullscreenOrientationFor(details));
    }
    this.nativeIntent = opts.autoplay !== false;
    this.nativeLoaded = false;
    this.nativeStopped = false;
    this.nativeEndedHandled = false;
    this.nativeFailures = [];
    this.overlaySuppressed = false;
    this.overlaySheetHidden = false;
    void this.nativePlugin.setOverlayVisible?.({ visible: true })
      .catch(() => undefined);
    this.nativeState = {
      state: 'buffering', positionMs: startAt * 1000,
      durationMs: (details.durationSec ?? 0) * 1000, candidateIndex: -1,
    };
    this.nativeCandidates = buildNativePlaybackCandidates(details, {
      audioOnly, maxHeight: opts.maxHeight,
    });
    // Mirror into the web candidate shape for retry/diagnostics UI.
    this.candidates = this.nativeCandidates.map((c) => ({
      kind: c.kind === 'progressive' ? 'muxed' : c.kind,
      url: c.url, label: c.label, origin: c.origin, viaShaka: false,
      ...(c.source ? { source: c.source } : {}),
      ...(c.hasPotToken ? { hasPotToken: true } : {}),
      ...(c.headers ? { headers: c.headers } : {}),
    }));
    this.candidateIndex = -1;
    if (!this.nativeCandidates.length) {
      const error = new Error(
        `No playable stream was returned for this ${audioOnly ? 'track' : 'video'} `
        + '(no muxed/audio format or manifest the native player can use).');
      this.lastDiagnostics = this.noCandidateDiagnostics(details, error.message);
      this.hideNativeOverlay();
      this.reportStatus(error.message, details.durationSec, this.lastDiagnostics);
      this.emitStatusEvent(error.message, null, this.lastDiagnostics);
      this.callbacks.onError?.(error);
      throw error;
    }
    // Bounds first: the plugin stores them and attaches the overlay as
    // soon as the service has media, so video appears in the right rect
    // (and audio-only hides any overlay left by a previous video).
    this.startBoundsSync();
    if (!nativeNotificationPermissionRequested) {
      nativeNotificationPermissionRequested = true;
      try {
        await this.nativePlugin.requestNotificationPermission();
      } catch { /* playback works without the notification */ }
    }
    if (generation !== this.loadGeneration || !this.isNativeOwner) return;
    this.nativeLoading = true;
    try {
      const result = await this.nativePlugin.load(toNativeLoadOptions(details, {
        audioOnly,
        maxHeight: opts.maxHeight,
        startPositionMs: startAt * 1000,
        autoplay: opts.autoplay !== false,
        loop: opts.loop ?? false,
      }));
      if (generation !== this.loadGeneration || !this.isNativeOwner) return;
      this.nativeLoaded = true;
      this.nativeState = result;
      const index = result.candidateIndex >= 0
        ? result.candidateIndex : 0;
      this.candidateIndex = index;
      const candidate = this.candidates[index];
      if (candidate) {
        this.callbacks.onCandidate?.(candidate, index, this.candidates.length);
      }
      this.emitStatusEvent(null, candidate ?? null);
      this.reportStatus(null, this.durationSec || details.durationSec);
      const intent = nativeStateIntent(result.state);
      if (intent !== null) {
        this.nativeIntent = intent;
        this.callbacks.onStateChange?.(intent);
      } else if (opts.autoplay !== false) {
        this.callbacks.onStateChange?.(true);
      }
      this.syncNativeBounds(true);
    } catch (err) {
      if (generation !== this.loadGeneration || !this.isNativeOwner) return;
      // The native rejection already joins every candidate failure;
      // appending "Tried: <same>" again was the duplicated error wall.
      // UI gets one concise line; the full detail is diagnostics-only.
      const message = err instanceof Error ? err.message : String(err);
      const attempts = this.attemptDiagnostics();
      const subject = audioOnly ? 'track' : 'video';
      const error = new Error(concisePlaybackError(
        `Couldn't play this ${subject} — ${message}`, attempts));
      this.lastDiagnostics = formatPlaybackDiagnostics({
        videoId: details.id, title: details.title,
        message, attempts,
      });
      this.nativeLoaded = false;
      this.nativeIntent = false;
      this.hideNativeOverlay();
      this.reportStatus(error.message, details.durationSec, this.lastDiagnostics);
      this.emitStatusEvent(error.message, null, this.lastDiagnostics);
      this.callbacks.onStateChange?.(false);
      this.callbacks.onError?.(error);
      throw error;
    } finally {
      if (generation === this.loadGeneration) this.nativeLoading = false;
    }
  }

  /** Candidates from the last load() and which one is playing (retry UI). */
  get playbackCandidates(): PlaybackCandidate[] { return this.candidates; }
  get activeCandidateIndex(): number { return this.candidateIndex; }

  /**
   * Unload Shaka before a plain-src candidate, with a hard timeout:
   * after a failed manifest/segment load, unload() can hang forever,
   * which wedged the whole candidate walk on the poster (the muxed
   * candidate never even set src). On timeout, abandon the player —
   * ensureShaka() recreates it for the next Shaka candidate.
   */
  private async unloadShaka(): Promise<void> {
    const player = this.shakaPlayer;
    if (!player) return;
    const unloaded = await Promise.race([
      player.unload().then(() => true).catch(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 1_500);
      }),
    ]);
    if (!unloaded) {
      this.shakaPlayer = null;
      this.shakaFailed = false;
      void Promise.race([
        player.destroy().catch(() => undefined),
        new Promise((resolve) => { setTimeout(resolve, 1_000); }),
      ]);
      // The abandoned player may still hold MSE on the element; a
      // fresh src assignment below replaces it.
      try {
        this.video?.removeAttribute('src');
        this.video?.load?.();
      } catch { /* test doubles */ }
    }
  }

  private async attemptCandidate(
    candidate: PlaybackCandidate, index: number, startAt: number,
    generation: number, autoplay: boolean,
  ): Promise<void> {
    const video = this.video as HTMLVideoElement;
    const timeoutMs = candidateTimeoutMs(index, candidate.viaShaka);
    this.emitStatusEvent(null, `Trying ${candidate.label}…`);
    if (candidate.viaShaka) {
      const player = await this.ensureShaka();
      if (!player) throw new Error('Shaka unsupported here');
      this.shakaCandidateHeaders = { ...(candidate.headers ?? {}) };
      if (generation !== this.loadGeneration) throw new Error('superseded');
      try {
        await this.waitForCandidate(
          candidate, startAt, timeoutMs, generation, autoplay, async () => {
            // Explicit MIME type: without it Shaka sniffs the parser
            // from the URL/response, and a generated data: DASH
            // manifest was fed to the HLS parser — Shaka 4032
            // HLS_PLAYLIST_HEADER_MISSING on a perfectly valid MPD
            // (Oliver's nQdXp6HKKik VOD, v0.2.4). data:/extensionless
            // manifest URLs have nothing reliable to sniff.
            const mimeType = candidate.kind === 'dash'
              ? 'application/dash+xml'
              : candidate.kind === 'hls' ? 'application/x-mpegURL'
                : undefined;
            await player.load(candidate.url, startAt, mimeType);
          });
      } catch (err) {
        // A failed/wedged Shaka load must not poison the next candidate.
        await this.unloadShaka();
        throw err;
      }
      return;
    }
    await this.unloadShaka();
    if (generation !== this.loadGeneration) throw new Error('superseded');
    if (candidate.mergedMse && candidate.audioUrl) {
      try {
        await this.waitForCandidate(
          candidate, startAt, timeoutMs, generation, autoplay, async () => {
            await this.startMergedMse(candidate, generation);
          });
      } catch (err) {
        this.stopMergedMse();
        throw err;
      }
      return;
    }
    await this.waitForCandidate(
      candidate, startAt, timeoutMs, generation, autoplay, async () => {
        // Force buffering so canplay/loadeddata can fire during the attempt
        // (default preload=metadata would stall the verdict at readyState 1).
        video.preload = 'auto';
        video.removeAttribute('src');
        video.src = candidate.url;
        video.load?.();
      });
  }

  private stopMergedMse(): void {
    const stop = this.mergedStop;
    this.mergedStop = null;
    try { stop?.(); } catch { /* already stopped */ }
  }

  /**
   * Live merged-MSE: fetch iOS adaptive video+audio fMP4 segment
   * snapshots (each fetch returns the current live-edge segment) and
   * append init once + moof/mdat per new tfdt to MSE SourceBuffers.
   * The loop keeps running after candidate acceptance until the next
   * load/destroy/detach stops it. Throws when MSE/codecs/fetch fail so
   * the candidate walk falls through honestly.
   */
  private async startMergedMse(
    candidate: PlaybackCandidate, generation: number,
  ): Promise<void> {
    const video = this.video as HTMLVideoElement;
    if (typeof MediaSource === 'undefined') {
      throw new Error('MediaSource unsupported here');
    }
    const videoMime = candidate.format?.mimeType
      || 'video/mp4; codecs="avc1.4D401F"';
    const audioMime = candidate.audioMimeType
      || 'audio/mp4; codecs="mp4a.40.2"';
    for (const mime of [videoMime, audioMime]) {
      if (!MediaSource.isTypeSupported(mime)) {
        throw new Error(`MSE codec unsupported: ${mime}`);
      }
    }
    this.stopMergedMse();
    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    this.mergedStop = () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    };
    video.preload = 'auto';
    video.removeAttribute('src');
    video.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('MediaSource error')); };
      const cleanup = () => {
        mediaSource.removeEventListener('sourceopen', onOpen);
        mediaSource.removeEventListener('error', onError);
      };
      mediaSource.addEventListener('sourceopen', onOpen);
      mediaSource.addEventListener('error', onError);
      setTimeout(() => { cleanup(); reject(new Error('MediaSource open timeout')); }, 5_000);
    });
    if (stopped || generation !== this.loadGeneration) {
      throw new Error('superseded');
    }
    const buffers = {
      video: mediaSource.addSourceBuffer(videoMime),
      audio: mediaSource.addSourceBuffer(audioMime),
    };
    const lastTfdt: Record<'video' | 'audio', bigint | null> = {
      video: null, audio: null,
    };
    const append = async (
      kind: 'video' | 'audio', data: Uint8Array,
    ): Promise<void> => {
      const buffer = buffers[kind];
      if (buffer.updating) {
        await new Promise<void>((resolve) => {
          buffer.addEventListener('updateend', () => resolve(), { once: true });
        });
      }
      if (stopped) return;
      await new Promise<void>((resolve, reject) => {
        const onEnd = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error(`MSE ${kind} append failed`)); };
        const cleanup = () => {
          buffer.removeEventListener('updateend', onEnd);
          buffer.removeEventListener('error', onErr);
        };
        buffer.addEventListener('updateend', onEnd);
        buffer.addEventListener('error', onErr);
        try { buffer.appendBuffer(data as BufferSource); } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };
    const fetchTrack = async (
      kind: 'video' | 'audio', url: string, first: boolean,
    ): Promise<void> => {
      const bytes = await fetchSegmentBytes(url, candidate.headers);
      const { init, media, tfdt } = splitFmp4Segment(bytes);
      if (!media) throw new Error(`live ${kind} segment had no media data`);
      if (first) {
        if (!init) throw new Error(`live ${kind} segment had no init data`);
        await append(kind, init);
      }
      if (tfdt !== null && lastTfdt[kind] === tfdt) return; // same edge
      await append(kind, media);
      lastTfdt[kind] = tfdt;
    };
    // First segment pair must land before the attempt verdict clock
    // runs out; failures here fail the candidate.
    await Promise.all([
      fetchTrack('video', candidate.url, true),
      fetchTrack('audio', candidate.audioUrl as string, true),
    ]);
    if (stopped || generation !== this.loadGeneration) {
      throw new Error('superseded');
    }
    // Jump to the live edge (timestamps are the broadcast timeline,
    // e.g. currentTime ~825000s, not 0).
    try {
      const end = video.buffered.length
        ? video.buffered.end(video.buffered.length - 1) : 0;
      if (end > 0 && Math.abs(video.currentTime - end) > 10) {
        video.currentTime = Math.max(0, end - 2);
      }
    } catch { /* not seekable yet; play() lands at edge */ }
    let fetching = false;
    timer = setInterval(() => {
      if (stopped || fetching || generation !== this.loadGeneration) return;
      fetching = true;
      void (async () => {
        try {
          await Promise.all([
            fetchTrack('video', candidate.url, false),
            fetchTrack('audio', candidate.audioUrl as string, false),
          ]);
          // Evict old buffer so a long live session cannot grow MSE
          // without bound; keep ~2 minutes behind the playhead.
          for (const buffer of [buffers.video, buffers.audio]) {
            try {
              if (!buffer.updating && buffer.buffered.length
                && video.currentTime - buffer.buffered.start(0) > 180) {
                buffer.remove(0, video.currentTime - 120);
              }
            } catch { /* eviction is best-effort */ }
          }
        } catch (err) {
          console.warn('[tubora] live merged segment fetch failed',
            err instanceof Error ? err.message : String(err));
        } finally {
          fetching = false;
        }
      })();
    }, 4_000);
  }

  /**
   * Run `start` (set src / Shaka load) and wait until the element can
   * actually play, errors, or stalls past the timeout. Resolving on
   * Shaka's load() alone is not enough: segment fetches fail afterwards.
   */
  private waitForCandidate(
    candidate: PlaybackCandidate,
    startAt: number,
    timeoutMs: number,
    generation: number,
    autoplay: boolean,
    start: () => Promise<void>,
  ): Promise<void> {
    const video = this.video as HTMLVideoElement;
    return new Promise<void>((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      // The Shaka path used to never call play() during the attempt, so
      // a manifest could sit paused on the poster until the stall
      // timeout. Play as soon as the candidate is loaded, and keep
      // nudging while paused with data; a policy rejection is recorded
      // so the verdict can accept canplay instead of progress.
      let playRejected = false;
      let lastPlayAttempt = 0;
      // Live merged-MSE timestamps are the broadcast timeline
      // (currentTime ~825000s): progress must be measured from the
      // first observed position, not from startAt, or a frozen frame
      // at the live edge would count as playing.
      let mergedBase: number | null = null;
      const tryPlay = () => {
        if (!autoplay || settled || playRejected) return;
        if (!video.paused) return;
        const now = Date.now();
        if (now - lastPlayAttempt < 500) return;
        lastPlayAttempt = now;
        try {
          const played = video.play();
          if (played && typeof played.catch === 'function') {
            played.catch((err: unknown) => {
              const name = (err as { name?: string })?.name;
              if (name === 'NotAllowedError') playRejected = true;
            });
          }
        } catch { /* test doubles */ }
      };
      const cleanup = () => {
        clearInterval(poll);
        for (const type of ['canplay', 'playing', 'error', 'loadedmetadata', 'loadeddata']) {
          video.removeEventListener(type, check);
        }
        if (this.shakaErrorHook === onShakaError) this.shakaErrorHook = null;
      };
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err); else resolve();
      };
      const onShakaError = (message: string) => {
        if (candidate.viaShaka) settle(new Error(message));
      };
      const check = () => {
        if (generation !== this.loadGeneration) {
          settle(new Error('superseded'));
          return;
        }
        if (startAt > 0 && video.readyState >= 1
          && Math.abs(video.currentTime - startAt) > 1
          && video.currentTime < startAt) {
          try { video.currentTime = startAt; } catch { /* not seekable yet */ }
        }
        if (video.readyState >= 2) tryPlay();
        if (candidate.mergedMse && mergedBase === null
          && video.readyState >= 2) {
          mergedBase = video.currentTime;
        }
        const verdict = candidateVerdict({
          elapsedMs: Date.now() - startedAt,
          timeoutMs,
          readyState: video.readyState,
          currentTime: video.currentTime,
          startAtSec: mergedBase ?? startAt,
          hasError: Boolean(video.error),
          autoplay,
          paused: video.paused,
          playRejected,
        });
        if (verdict === 'ready') settle();
        else if (verdict === 'failed') {
          settle(new Error(video.error
            ? `media error ${video.error.code}${video.error.message ? `: ${video.error.message}` : ''}`
            : `stalled (no progress within ${Math.round(timeoutMs / 1000)}s)`));
        }
      };
      const poll = setInterval(check, 250);
      for (const type of ['canplay', 'playing', 'error', 'loadedmetadata', 'loadeddata']) {
        video.addEventListener(type, check);
      }
      this.shakaErrorHook = onShakaError;
      start().then(() => { tryPlay(); check(); }).catch((err: unknown) => {
        settle(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private emitStatusEvent(
    error: string | null,
    candidate: PlaybackCandidate | string | null,
    diagnostics: string | null = null,
  ): void {
    try {
      this.video?.dispatchEvent(new CustomEvent('tubora:playback-status', {
        detail: {
          error,
          candidateLabel: typeof candidate === 'string'
            ? candidate : candidate?.label ?? null,
          diagnostics,
        },
      }));
    } catch { /* non-DOM test doubles */ }
  }

  /**
   * Mirror playback status into the player store so pages that don't own
   * the media element (music player, mini-player) can show duration and
   * honest errors. Guarded dynamic import: services.ts constructs this
   * controller without callbacks, and core must stay importable in tests
   * without an active Pinia.
   */
  private reportStatus(
    error: string | null, durationSec?: number, diagnostics?: string | null,
  ): void {
    void (async () => {
      try {
        const [{ getActivePinia }, { usePlayerStore }] = await Promise.all([
          import('pinia'), import('@/stores/player'),
        ]);
        if (!getActivePinia()) return;
        usePlayerStore().setPlaybackStatus(error, durationSec, diagnostics);
      } catch { /* store unavailable (tests/SSR): element event still fired */ }
    })();
  }

  private async installCaptions(
    details: VideoDetails, player: shaka.Player | null,
  ): Promise<void> {
    if (!this.video) return;
    for (const track of [...this.video.querySelectorAll('track')]) track.remove();
    for (const caption of details.captions) {
      // YouTube timedtext serves WebVTT with fmt=vtt; Invidious/Piped
      // caption URLs are already VTT.
      const url = caption.baseUrl.includes('timedtext')
        ? `${caption.baseUrl}${caption.baseUrl.includes('?') ? '&' : '?'}fmt=vtt`
        : caption.baseUrl;
      if (player) {
        try {
          await player.addTextTrackAsync(url, caption.languageCode, 'subtitle',
            'text/vtt', undefined, caption.name);
          continue;
        } catch { /* fall back to a native track element */ }
      }
      const el = document.createElement('track');
      el.kind = 'subtitles';
      el.label = caption.name;
      el.srclang = caption.languageCode;
      el.src = url;
      this.video.appendChild(el);
    }
  }

  /** Select a caption language, or `null` to turn captions off.
   *  Native mode has no caption rendering yet — a documented gap. */
  selectCaption(languageCode: string | null): void {
    if (this.isNativeMode) return;
    if (this.shakaPlayer) {
      try {
        if (languageCode === null) { this.shakaPlayer.setTextTrackVisibility(false); return; }
        const track = this.shakaPlayer.getTextTracks()
          .find((t) => t.language === languageCode);
        if (track) {
          this.shakaPlayer.selectTextTrack(track);
          this.shakaPlayer.setTextTrackVisibility(true);
          return;
        }
      } catch { /* fall through to native tracks */ }
    }
    if (!this.video) return;
    for (const track of [...this.video.textTracks]) {
      track.mode = languageCode !== null && track.language === languageCode
        ? 'showing' : 'disabled';
    }
  }

  play(): Promise<void> {
    if (this.isNativeMode) {
      if (!this.isNativeOwner) return Promise.resolve();
      this.nativeIntent = true;
      this.callbacks.onStateChange?.(true);
      // After a notification stop the service is gone; reload the item
      // instead of poking a dead player.
      if ((this.nativeStopped || !this.nativeLoaded) && this.details
        && !this.nativeLoading) {
        return this.load(this.details, {
          ...this.lastLoadOptions, autoplay: true,
          startAtSec: this.positionSec,
        });
      }
      return this.nativePlugin.play().catch(() => undefined);
    }
    return this.video?.play() ?? Promise.resolve();
  }
  pause(): void {
    if (this.isNativeMode) {
      if (!this.isNativeOwner) return;
      this.nativeIntent = false;
      this.callbacks.onStateChange?.(false);
      void this.nativePlugin.pause().catch(() => undefined);
      return;
    }
    this.video?.pause();
  }
  toggle(): Promise<void> {
    if (this.playing) { this.pause(); return Promise.resolve(); }
    return this.play();
  }
  seek(sec: number): void {
    const target = clampSeekSec(sec, this.durationSec);
    if (this.isNativeMode) {
      if (!this.isNativeOwner) return;
      if (this.nativeState) {
        this.nativeState = { ...this.nativeState, positionMs: target * 1000 };
      }
      this.callbacks.onPosition?.(target, this.durationSec);
      void this.nativePlugin.seekTo({ positionMs: Math.round(target * 1000) })
        .catch(() => undefined);
      return;
    }
    if (!this.video) return;
    this.video.currentTime = target;
    this.syncBackgroundPosition(true);
  }
  seekBy(deltaSec: number): void { this.seek(this.positionSec + deltaSec); }
  setRate(rate: number): void {
    const clamped = Math.min(3, Math.max(0.25, rate));
    if (this.isNativeMode) {
      void this.nativePlugin.setRate({ rate: clamped }).catch(() => undefined);
      return;
    }
    if (this.video) this.video.playbackRate = clamped;
  }
  setVolume(volume: number): void {
    const clamped = Math.min(1, Math.max(0, volume));
    if (this.isNativeMode) {
      void this.nativePlugin.setVolume({ volume: clamped })
        .catch(() => undefined);
      void this.nativePlugin.setMuted({ muted: clamped === 0 })
        .catch(() => undefined);
      return;
    }
    if (!this.video) return;
    this.video.volume = clamped;
    this.video.muted = clamped === 0;
  }
  setMuted(muted: boolean): void {
    if (this.isNativeMode) {
      void this.nativePlugin.setMuted({ muted }).catch(() => undefined);
      return;
    }
    if (this.video) this.video.muted = muted;
  }
  /** Stop native playback entirely (owner only); web mode just pauses. */
  async stop(): Promise<void> {
    if (this.isNativeMode) {
      if (!this.isNativeOwner) return;
      if (this.fullscreen) void this.setFullscreen(false);
      this.nativeIntent = false;
      this.nativeLoaded = false;
      this.nativeStopped = true;
      this.stopBoundsSync();
      this.callbacks.onStateChange?.(false);
      try { await this.nativePlugin.stop(); } catch { /* already gone */ }
      return;
    }
    this.pause();
    this.stopMergedMse();
    await this.stopBackgroundAudio();
  }

  setSponsorSegments(segments: SponsorSegment[]): void { this.segments = segments; }

  private handleTimeUpdate(): void {
    if (!this.video) return;
    const t = this.video.currentTime;
    if (this.skipEnabled && this.segments.length) {
      const segment = segmentAt(this.segments, t, this.skipCategories);
      if (segment && segment.endSec < this.durationSec) {
        this.video.currentTime = segment.endSec;
        this.callbacks.onSkip?.(segment);
      }
    }
    this.callbacks.onPosition?.(t, this.durationSec);
    this.updatePositionState();
    this.syncBackgroundPosition();
  }

  private async handleEnded(): Promise<void> {
    if (this.sleepTimer.check({ ended: true })) {
      this.pause();
      // Playback is over: tear the service/notification down rather than
      // leaving a paused notification for a finished track. A later play
      // re-creates it via handlePlayEvent (web) or reloads (native).
      if (this.isNativeMode) void this.stop();
      else void this.stopBackgroundAudio();
      this.callbacks.onEnded?.();
      return;
    }
    const next = this.queue.next(false);
    if (next && this.callbacks.loadNext && next.id !== this.details?.id) {
      try {
        const details = await this.callbacks.loadNext(next);
        await this.load(details);
        return;
      } catch (err) {
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    } else if (next && next.id === this.details?.id && this.queue.repeat === 'one') {
      this.seek(0);
      await this.play().catch(() => undefined);
      return;
    }
    // Queue exhausted (or next track failed to load): stop the web
    // background service. Native keeps its service up — onEnded (services)
    // usually loads the next queue item straight away, and starting a
    // fresh foreground service from the background is restricted; if
    // nothing follows, services stops it. Auto-advance/repeat paths above
    // return early and keep it running either way.
    if (!this.isNativeMode) void this.stopBackgroundAudio();
    this.callbacks.onEnded?.();
  }

  /** Manual next/prev: external queue callbacks win over the internal one. */
  async playNext(): Promise<boolean> {
    if (this.callbacks.onNext) { this.callbacks.onNext(); return true; }
    return this.playQueueItem(this.queue.next(true));
  }
  async playPrev(): Promise<boolean> {
    if (this.callbacks.onPrevious) { this.callbacks.onPrevious(); return true; }
    if (this.positionSec > 3) { this.seek(0); return true; }
    return this.playQueueItem(this.queue.prev());
  }
  private async playQueueItem(item: VideoSummary | null): Promise<boolean> {
    if (!item || !this.callbacks.loadNext) return false;
    const details = await this.callbacks.loadNext(item);
    await this.load(details);
    return true;
  }

  private startSleepWatcher(): void {
    if (this.sleepInterval) return;
    this.sleepInterval = setInterval(() => {
      if (this.sleepTimer.check()) this.pause();
    }, 1000);
  }

  private updateMediaSession(details: VideoDetails): void {
    try {
      const session = (navigator as Navigator & { mediaSession?: MediaSession })
        .mediaSession;
      if (!session || typeof MediaMetadata === 'undefined') return;
      session.metadata = new MediaMetadata({
        title: details.title,
        artist: details.channelName,
        artwork: details.thumbnail
          ? [{ src: details.thumbnail, sizes: '480x360', type: 'image/jpeg' }] : [],
      });
      const set = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
        try { session.setActionHandler(action, fn); } catch { /* unsupported */ }
      };
      set('play', () => { void this.play(); });
      set('pause', () => this.pause());
      set('nexttrack', () => { void this.playNext(); });
      set('previoustrack', () => { void this.playPrev(); });
      set('seekbackward', (d) => this.seekBy(-(d.seekOffset ?? 10)));
      set('seekforward', (d) => this.seekBy(d.seekOffset ?? 10));
      set('seekto', (d) => { if (d.seekTime !== undefined) this.seek(d.seekTime); });
    } catch { /* Media Session is progressive enhancement */ }
  }
  private updatePositionState(): void {
    try {
      const session = (navigator as Navigator & { mediaSession?: MediaSession })
        .mediaSession;
      const duration = this.durationSec;
      if (session?.setPositionState && duration > 0 && this.video) {
        session.setPositionState({
          duration, position: Math.min(this.positionSec, duration),
          playbackRate: this.video.playbackRate,
        });
      }
    } catch { /* ignore */ }
  }

  private detachListeners(): void {
    for (const fn of this.detachFns) fn();
    this.detachFns = [];
  }
  async destroy(): Promise<void> {
    this.loadGeneration += 1;
    this.stopMergedMse();
    this.loadingCandidate = false;
    this.detachListeners();
    this.stopBoundsSync();
    if (this.sleepInterval) clearInterval(this.sleepInterval);
    this.sleepInterval = null;
    if (this.isNativeMode) {
      // Stop the native player only if this controller loaded it and still
      // owns it — destroying a superseded Watch controller must not kill
      // the music that replaced it. Hiding the overlay is likewise
      // owner-only (see hideNativeOverlay).
      const wasOwner = this.isNativeOwner;
      const hadLoaded = this.nativeLoaded || this.nativeLoading;
      if (this.fullscreen) void this.setFullscreen(false);
      this.hideNativeOverlay();
      this.removeNativeListeners();
      if (wasOwner && hadLoaded) {
        try { await this.nativePlugin.stop(); } catch { /* already gone */ }
      }
      if (wasOwner) invalidateNativePlaybackOwnership(this.nativeToken);
      this.nativeLoaded = false;
      this.video = null;
      this.details = null;
      return;
    }
    // Unsubscribe first (a superseded controller's remove() is a no-op for
    // the current subscriber), then stop the service/notification.
    this.bgSubscribed = false;
    const listener = this.bgListener;
    this.bgListener = null;
    try { await listener?.remove(); } catch { /* ignore */ }
    await this.stopBackgroundAudio();
    if (this.shakaPlayer) {
      try { await this.shakaPlayer.destroy(); } catch { /* ignore */ }
      this.shakaPlayer = null;
    }
    if (this.video) { this.video.pause(); this.video.removeAttribute('src'); }
    this.video = null;
    this.details = null;
  }
}

/* ------------------------------------------- fullscreen / UI bridge */

/**
 * Optional plugin fullscreen surface (setFullscreen + fullscreenChanged
 * + back), declared locally so this module compiles whether or not
 * nativePlayer.ts has grown the methods yet. Everything is called
 * defensively (optional chaining / try-catch): an older plugin simply
 * gets the bounds override without rotation/system-bar control.
 */
export interface FullscreenCapablePlugin {
  setFullscreen?(options: {
    enabled: boolean;
    orientation?: NativeFullscreenOrientation;
  }): Promise<void>;
  addListener(
    event: 'fullscreenChanged',
    cb: (event: { enabled?: boolean; fullscreen?: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'back',
    cb: () => void,
  ): Promise<PluginListenerHandle>;
}

/*
 * UI bridge: pages reach playback through stores/services, whose
 * structural controller view does not (yet) expose seekBy/fullscreen.
 * The most recently attached/loaded controller registers itself here
 * (same last-load-wins rule as services), so WatchPage can drive
 * controller.seekBy / setFullscreen without a services change.
 */
let activePlayerController: PlayerController | null = null;
let fullscreenOwner: PlayerController | null = null;
const fullscreenChangeListeners = new Set<(enabled: boolean) => void>();

/** Skip the active player by ±seconds via controller.seekBy. */
export function seekByActivePlayer(deltaSec: number): boolean {
  if (!activePlayerController) return false;
  activePlayerController.seekBy(deltaSec);
  return true;
}

/** Enter/leave native fullscreen on the active controller. */
export async function setActivePlayerFullscreen(
  enabled: boolean,
  orientation?: NativeFullscreenOrientation,
): Promise<boolean> {
  if (!activePlayerController) return false;
  await activePlayerController.setFullscreen(enabled, orientation);
  return true;
}

export function activePlayerFullscreen(): boolean {
  return activePlayerController?.isFullscreen ?? false;
}

/** Observe native fullscreen changes (incl. system back). Returns an
 *  unsubscribe function. */
export function onPlaybackFullscreenChange(
  cb: (enabled: boolean) => void,
): () => void {
  fullscreenChangeListeners.add(cb);
  return () => { fullscreenChangeListeners.delete(cb); };
}
