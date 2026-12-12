export interface VideoSummary { id: string; title: string; channelId: string; channelName: string; thumbnail: string; durationSec?: number; viewCount?: number; publishedText?: string; isLive?: boolean;
  /** Route explicitly flagged this as a Short (Piped `isShort`, local
   *  SHORT node), when it reports one. Absent = unknown, not "not short". */
  isShort?: boolean;
  /** Source video dimensions when a route reports them (Shorts feed
   *  prefers genuinely vertical items; absent = aspect unknown). */
  width?: number; height?: number; }

/**
 * Card-sized thumbnail: rewrite maxres/sd/hq720 variants to hqdefault on
 * ANY host (Invidious/Piped proxies serve the same ytimg paths under
 * their own hosts, so a host-scoped rewrite misses them). maxres is
 * ~10x the bytes of hq for a ~330px card. Non-thumbnail URLs unchanged.
 */
export function cardThumbnailUrl(url: string): string {
  if (!url) return url;
  return url.replace(/\/(?:maxresdefault|sddefault|hq720)(\.jpg)(?=[?#]|$)/i,
    '/hqdefault$1');
}

export interface ChannelSummary { id: string; name: string; avatar: string; subscriberText?: string; subscriberCount?: number; description?: string; }
/** Route/client that minted a stream URL. URLs can be bound to the client
 *  (and network) that minted them, so playback must know which route each
 *  format/manifest came from to interleave genuinely different routes
 *  instead of retrying near-identical URLs from one route. */
export type StreamSource =
  | 'ios' | 'web' | 'android' | 'tv' | 'web-embedded' | 'mweb'
  | 'invidious' | 'piped' | 'local' | 'unknown';
/** Byte range (inclusive) of a format's init/index segment. */
export interface StreamByteRange { start: number; end: number }
/**
 * True when a stream/manifest URL carries a PO token (`pot=` query param
 * or a `/pot/<token>/` path segment, as in HLS manifest URLs).
 *
 * Why it matters (verified live 2026-12-11): pot-bearing Invidious
 * (VISIONOS-client) googlevideo URLs serve open-ended/no Range requests,
 * while pot-less iOS-client URLs 403 on open-ended or large ranges and
 * only serve bounded ranges (<= ~1MiB). Playback therefore orders
 * pot-bearing routes first and the native player bounds every
 * progressive/audio request to <=512KiB ranges regardless.
 */
export function urlHasPotToken(url: string): boolean {
  if (!url) return false;
  // Query form: ?pot=TOKEN / &pot=TOKEN (non-empty value only).
  if (/[?&]pot=[^&#]+/.test(url)) return true;
  // Path form used by manifest URLs: .../pot/TOKEN/...
  if (/\/pot\/[^/?#]+/.test(url)) return true;
  return false;
}
export interface StreamFormat {
  url: string; mimeType: string; qualityLabel?: string; bitrate?: number;
  hasAudio: boolean; hasVideo: boolean; audioOnly?: boolean;
  /** URL carries a PO token (see urlHasPotToken). Set at extraction for
   *  every route; absent = not detected (candidate builders re-check the
   *  URL, so older/cached details still order correctly). */
  hasPotToken?: boolean;
  /** Route/client that minted `url` (see StreamSource). */
  source?: StreamSource;
  /** Per-stream request headers (e.g. iOS YouTube UA for iOS-minted URLs). */
  headers?: Record<string, string>;
  /** YouTube itag when the route reports one (dedupe is itag+source). */
  itag?: number;
  width?: number; height?: number;
  /** Init/index segment byte ranges. REQUIRED for a generated DASH
   *  SegmentBase manifest: Shaka rejects one without an indexRange
   *  (error 4002 DASH_NO_SEGMENT_INFO) — the live-video desktop failure
   *  where adaptive formats carried no ranges and the generated
   *  manifest was the only candidate. Live formats have no ranges. */
  initRange?: StreamByteRange;
  indexRange?: StreamByteRange;
  contentLength?: number;
}
/** One HLS/DASH manifest from one route. A video can carry several (iOS
 *  HLS, Invidious HLS, Piped DASH, …); they are different routes, not
 *  duplicates, and the player tries them in diversity order. */
export interface StreamManifest {
  url: string;
  kind: 'hls' | 'dash';
  source?: StreamSource;
  headers?: Record<string, string>;
  /** Manifest URL carries a PO token, or the route's formats do (its
   *  segments are then pot-bearing even when the manifest URL is not). */
  hasPotToken?: boolean;
}
export interface VideoDetails extends VideoSummary {
  description: string; likeCount?: number; formats: StreamFormat[];
  /** Legacy single-manifest fields (best HLS / first DASH); `manifests`
   *  carries every route's manifest for candidate building. */
  dashManifestUrl?: string; hlsManifestUrl?: string;
  manifests?: StreamManifest[];
  captions: CaptionTrack[]; related: VideoSummary[];
}
export interface CaptionTrack { languageCode: string; name: string; baseUrl: string; }
export type CommentSort = 'top' | 'newest';
export interface CommentItem {
  id: string; author: string; avatar: string; text: string;
  likeText?: string; likeCount?: number; publishedText?: string;
  /** Reply count when the route reports one (text kept for local route). */
  replyCount?: number; replyCountText?: string;
  isPinned?: boolean; isHearted?: boolean; authorIsChannelOwner?: boolean;
  /**
   * Opaque token for svcCommentReplies(); route-specific and only valid
   * for the ExtractionService instance that issued it. Absent = no replies
   * route data (or replies already exhausted).
   */
  repliesContinuation?: string;
}
/** One page of top-level comments (or of replies, same shape). */
export interface CommentPage {
  comments: CommentItem[];
  /** Opaque next-page token; absent when the list is exhausted. */
  continuation?: string;
  hasMore: boolean;
  /** Total comment count when the route reports one. */
  totalCount?: number; totalCountText?: string;
  /** Sort actually applied (Piped cannot sort newest; see sortFallback). */
  sort: CommentSort;
  /** True when `newest` was requested but the winning route served top. */
  sortFallback?: boolean;
  /** Route explicitly reported comments disabled for this video. */
  disabled?: boolean;
  /** Winning route kind, for diagnostics / honest UI notes. */
  route?: 'local' | 'invidious' | 'piped';
}
export interface Playlist { id: string; title: string; videoIds: string[]; createdAt: number; updatedAt: number; }
export interface HistoryEntry { videoId: string; title: string; channelName: string; thumbnail: string; positionSec: number; durationSec?: number; watchedAt: number; }
export interface Profile { id: string; name: string; avatarColor: string; }
export type GlassMode = 'full' | 'reduced' | 'off';
export interface AppSettings { glassMode: GlassMode; theme: 'dark' | 'light' | 'system'; accent: string; proxyUrl: string; invidiousInstances: string[]; pipedInstances: string[]; sponsorBlock: boolean; deArrow: boolean; audioOnlyDefault: boolean; largerText: boolean; reduceMotion: boolean; syncCategories: Record<string, boolean>; interests: string[]; onboardingDone: boolean; stunUrl: string; turnUrl: string; turnUsername: string; turnCredential: string; }
export const defaultSettings: AppSettings = { glassMode: 'full', theme: 'dark', accent: '#2f7bff', proxyUrl: '', invidiousInstances: ['https://yt.chocolatemoo53.com'], pipedInstances: ['https://pipedapi.ducks.party'], sponsorBlock: true, deArrow: true, audioOnlyDefault: false, largerText: false, reduceMotion: false, syncCategories: { subscriptions: true, playlists: true, history: true, settings: false }, interests: [], onboardingDone: false, stunUrl: '', turnUrl: '', turnUsername: '', turnCredential: '' };
