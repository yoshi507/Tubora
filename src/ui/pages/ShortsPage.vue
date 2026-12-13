<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoDetails, VideoSummary } from '@/core/types';
import { svcSearch, svcVideo } from '@/stores/services';
import {
  TuboraNativePlayer, buildNativePlaybackCandidates,
  isNativePlayerAvailable, toNativeLoadOptions,
  type PluginListenerHandle,
} from '@/core/playback/nativePlayer';
import {
  claimNativePlaybackOwnership, invalidateNativePlaybackOwnership,
  isNativePlaybackOwner, shortsNativeBounds,
} from '@/core/playback';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
import { usePlayerStore } from '@/stores/player';
import { initials } from '../format';
import {
  buildShortsFeed,
  loadShortsFeedCache,
  loadShortsPrefs,
  needsShortsOnboarding,
  pickShortStream,
  planShortsQueries,
  saveShortsFeedCache,
  saveShortsPrefs,
  shortShareUrl,
  toggleReaction,
  type ShortReaction,
  type ShortsPrefs,
} from '../shortsInterests';
import InterestPicker from '../components/InterestPicker.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import EmptyState from '../components/EmptyState.vue';
import SheetModal from '../components/SheetModal.vue';
import AppIcon from '../components/AppIcon.vue';
import CopyDiagnosticsButton from '../components/CopyDiagnosticsButton.vue';
import {
  concisePlaybackError, formatPlaybackDiagnostics,
  type PlaybackAttemptDiagnostic,
} from '@/core/playback/diagnostics';

const router = useRouter();
const library = useLibraryStore();
const session = useSessionStore();
const player = usePlayerStore();

const prefs = ref<ShortsPrefs>(loadShortsPrefs());
const showPicker = computed(() => needsShortsOnboarding(prefs.value));
const customising = ref(false);

const feed = ref<VideoSummary[]>([]);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref<unknown>(null);
const failedQueries = ref(0);
const exhausted = ref(false);
const currentIndex = ref(0);
const muted = ref(prefs.value.muted);
const userPaused = ref(false);
const progress = reactive<Record<string, number>>({});

let round = 0;
let emptyRounds = 0;
let loadSeq = 0;

function persist(next: ShortsPrefs) {
  prefs.value = saveShortsPrefs(next);
}

/* ---- feed loading: one search per interest, failures stay per-interest ---- */
async function fetchRound(): Promise<{ videos: VideoSummary[]; failures: number; firstError: unknown }> {
  const queries = planShortsQueries(prefs.value.interests, round);
  const results = await Promise.allSettled(
    queries.map((q) => svcSearch(q, { type: 'video', duration: 'short' })),
  );
  const buckets: VideoSummary[][] = [];
  let failures = 0;
  let firstError: unknown = null;
  for (const result of results) {
    if (result.status === 'fulfilled') buckets.push(result.value.videos);
    else { failures++; firstError ??= result.reason; }
  }
  return {
    videos: buildShortsFeed(buckets, {
      excludeIds: feed.value.map((v) => v.id),
      rng: Math.random,
    }),
    failures,
    firstError,
  };
}

async function loadFeed() {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = null;
  failedQueries.value = 0;
  exhausted.value = false;
  feed.value = [];
  currentIndex.value = 0;
  round = 0;
  emptyRounds = 0;
  streamState.clear();
  detailsCache.clear();
  if (native) {
    nativeLoadedId = '';
    nativeFrameReady.value = false;
    nativeIntent = false;
    hideNativeOverlay();
    if (nativeOwner()) void TuboraNativePlayer.pause().catch(() => undefined);
  }
  try {
    const { videos, failures, firstError } = await fetchRound();
    if (seq !== loadSeq) return;
    failedQueries.value = failures;
    if (!videos.length && failures > 0 && firstError) {
      // Last-good feed beats an error wall: search routes fail in
      // bunches (client 400s, instance cooldowns) and the cached
      // Shorts still play. Only error when nothing was ever cached.
      const cached = loadShortsFeedCache();
      if (cached.length) {
        feed.value = cached;
        session.toast('Shorts search failed — showing your last feed', 'error');
      } else {
        error.value = firstError;
        return;
      }
    } else {
      feed.value = videos;
      if (videos.length) saveShortsFeedCache(videos);
      if (!videos.length) exhausted.value = true;
    }
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
  await nextTick();
  observeSections();
  feedEl.value?.scrollTo({ top: 0 });
  activate(0);
}

async function loadMore() {
  if (loading.value || loadingMore.value || exhausted.value || !feed.value.length) return;
  loadingMore.value = true;
  round++;
  try {
    const { videos, failures } = await fetchRound();
    failedQueries.value = failures;
    if (videos.length) {
      feed.value = [...feed.value, ...videos];
      emptyRounds = 0;
      await nextTick();
      observeSections();
    } else if (++emptyRounds >= 2 || round >= 8) {
      exhausted.value = true;
    }
  } finally {
    loadingMore.value = false;
  }
}

/* ---- onboarding / customise ---- */
function onPickerSave(interests: string[]) {
  persist({ ...prefs.value, interests, onboardingDone: true });
  customising.value = false;
  session.toast(interests.length ? 'Shorts updated around your interests' : 'Shorts interests cleared', 'ok');
  void loadFeed();
}
function onPickerSkip() {
  if (customising.value) { customising.value = false; return; }
  persist({ ...prefs.value, interests: [], onboardingDone: true });
  void loadFeed();
}

/* ---- lazy stream resolution: current + next short only ---- */
interface StreamState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  src?: string;
  /** Concise error for the stage note (never the duplicated wall). */
  error?: string;
  /** Copyable per-candidate diagnostics. */
  diagnostics?: string;
}
const streamState = reactive(new Map<string, StreamState>());
const streamPromises = new Map<string, Promise<void>>();
/** Android: one native ExoPlayer for the current short (looping), overlay
 *  shrunk clear of the action rail / bottom info / app chrome. */
const native = isNativePlayerAvailable();
const detailsCache = new Map<string, VideoDetails>();

function resolveStream(video: VideoSummary, force = false): Promise<void> {
  const existing = streamPromises.get(video.id);
  if (existing && !force) return existing;
  const status = streamState.get(video.id)?.status;
  if (!force && (status === 'ready' || status === 'error')) {
    return Promise.resolve();
  }
  streamState.set(video.id, { status: 'loading' });
  const promise = (async () => {
    let details: VideoDetails | undefined;
    try {
      // Retry passes force so stream URLs are reminted, not reused
      // from cache after they started answering 403.
      details = await svcVideo(video.id, { force });
      detailsCache.set(video.id, details);
      backfillFromDetails(video, details);
      if (native) {
        if (!buildNativePlaybackCandidates(details).length) {
          throw new Error('No playable stream was returned for this short.');
        }
        streamState.set(video.id, { status: 'ready' });
        return;
      }
      const src = pickShortStream(details);
      if (!src) throw new Error('No playable stream was returned for this short.');
      streamState.set(video.id, { status: 'ready', src });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const candidates = details && native
        ? buildNativePlaybackCandidates(details) : [];
      streamState.set(video.id, {
        status: 'error',
        error: concisePlaybackError(message, candidates),
        diagnostics: formatPlaybackDiagnostics({
          videoId: video.id, title: video.title, message,
          attempts: candidates.map((c) => ({
            label: c.label, source: c.source, kind: c.kind,
            origin: c.origin, url: c.url,
          })),
          notes: details ? [
            `formats: ${details.formats.length} (sources: ${
              [...new Set(details.formats.map((f) => f.source ?? 'unknown'))]
                .join(', ') || 'none'})`,
            `manifests: ${(details.manifests ?? [])
              .map((m) => `${m.kind}:${m.source ?? 'unknown'}`)
              .join(', ') || 'none'}`,
          ] : undefined,
        }),
      });
    } finally {
      streamPromises.delete(video.id);
    }
  })();
  streamPromises.set(video.id, promise);
  return promise;
}
/**
 * Search routes sometimes omit channel name/id (the screenshot bug:
 * title with no channel row). Details routes carry them, so patch the
 * feed item in place once resolved — the overlay meta then shows the
 * real channel above the title. Dimensions from the largest video
 * format likewise record the true aspect for later ordering.
 */
function backfillFromDetails(video: VideoSummary, details: VideoDetails) {
  const item = feed.value.find((v) => v.id === video.id) ?? video;
  if (!item.channelName && details.channelName) item.channelName = details.channelName;
  if (!item.channelId && details.channelId) item.channelId = details.channelId;
  if ((!item.title || item.title === 'Untitled') && details.title) item.title = details.title;
  if (item.durationSec === undefined && details.durationSec) {
    item.durationSec = details.durationSec;
  }
  if (details.isShort) item.isShort = true;
  if (item.width === undefined || item.height === undefined) {
    const sized = details.formats
      .filter((f) => f.hasVideo && f.width && f.height)
      .sort((a, b) => (b.width! * b.height!) - (a.width! * a.height!))[0];
    if (sized) { item.width = sized.width; item.height = sized.height; }
  }
}
function retryStream(video: VideoSummary) {
  streamState.delete(video.id);
  detailsCache.delete(video.id);
  if (nativeLoadedId === video.id) nativeLoadedId = '';
  // Fresh URLs on retry: cached ones may be expired/IP-bound (403).
  void resolveStream(video, true).then(() => playCurrent());
}

/* ---- playback ---- */
const feedEl = ref<HTMLElement | null>(null);
const videoEls = new Map<string, HTMLVideoElement>();
const sectionEls = new Map<number, HTMLElement>();
let observer: IntersectionObserver | null = null;

function setVideoEl(id: string, el: unknown) {
  if (el instanceof HTMLVideoElement) {
    el.muted = muted.value;
    videoEls.set(id, el);
  } else {
    videoEls.delete(id);
  }
}
function setSectionEl(index: number, el: unknown) {
  if (el instanceof HTMLElement) sectionEls.set(index, el);
  else sectionEls.delete(index);
}
function observeSections() {
  if (!feedEl.value) return;
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const index = Number((entry.target as HTMLElement).dataset.index);
      if (Number.isFinite(index) && index !== currentIndex.value) activate(index);
    }
  }, { root: feedEl.value, threshold: 0.6 });
  for (const el of sectionEls.values()) observer.observe(el);
}

/* ---- native shorts engine (direct bridge; one player, current short) ---- */
let nativeToken = 0;
let nativeLoadedId = '';
/** True once the loaded short has rendered (else poster, not the
 *  previous short's retained TextureView frame, covers the switch). */
const nativeFrameReady = ref(false);
let nativeIntent = false;
let nativeStopped = false;
let nativeListeners: PluginListenerHandle[] = [];
let nativeFailures: PlaybackAttemptDiagnostic[] = [];
let boundsTimer: ReturnType<typeof setInterval> | null = null;
let lastBoundsKey = '';

function nativeOwner(): boolean {
  return native && isNativePlaybackOwner(nativeToken);
}
function syncNativeBounds(force = false) {
  if (!nativeOwner()) return;
  const current = feed.value[currentIndex.value];
  // Full-bleed behind the transparent WebView (see shortsNativeBounds):
  // header/rail/meta/progress are web UI over the video, so no insets
  // shrink or offset the picture. Paused keeps the frame visible under
  // the big-play button; only loading/error/customise hide it (poster).
  // Visible bounds go out BEFORE load() (loadNativeShort syncs right
  // after claiming): gating on nativeFrameReady meant the overlay was
  // still hidden/zero-sized when the first frame arrived and on some
  // devices never appeared. The poster covers the stage until the
  // first frame, so showing the (still-loading) surface is invisible.
  const show = Boolean(current && !customising.value
    && nativeLoadedId === current.id
    && streamState.get(current.id)?.status === 'ready');
  const bounds = shortsNativeBounds(
    { width: window.innerWidth, height: window.innerHeight }, show);
  const key = [bounds.x, bounds.y, bounds.width, bounds.height,
    bounds.visible, bounds.resizeMode, bounds.behindWebView].join(':');
  if (!force && key === lastBoundsKey) return;
  lastBoundsKey = key;
  void TuboraNativePlayer.setBounds(bounds).catch(() => undefined);
}
function hideNativeOverlay() {
  lastBoundsKey = '';
  if (nativeOwner()) {
    // Keep behind/zoom mode while hidden so the plugin does not restore
    // the opaque WebView background under the (transparent) feed.
    void TuboraNativePlayer.setBounds(shortsNativeBounds(
      { width: window.innerWidth, height: window.innerHeight }, false))
      .catch(() => undefined);
  }
}
async function loadNativeShort(video: VideoSummary): Promise<void> {
  const details = detailsCache.get(video.id);
  if (!details || customising.value) return;
  nativeToken = claimNativePlaybackOwnership();
  nativeFailures = [];
  const token = nativeToken;
  nativeLoadedId = video.id;
  nativeFrameReady.value = false;
  nativeStopped = false;
  nativeIntent = !userPaused.value;
  progress[video.id] = 0;
  syncNativeBounds(true);
  try {
    await TuboraNativePlayer.setOverlayVisible?.({ visible: true })
      .catch(() => undefined);
    await TuboraNativePlayer.setMuted({ muted: muted.value });
    await TuboraNativePlayer.load(toNativeLoadOptions(details, {
      loop: true,
      autoplay: !userPaused.value,
    }));
    if (!isNativePlaybackOwner(token)) return;
    nativeFrameReady.value = true;
    syncNativeBounds(true);
  } catch (e) {
    if (!isNativePlaybackOwner(token)) return;
    nativeIntent = false;
    const message = e instanceof Error ? e.message : String(e);
    const candidates = buildNativePlaybackCandidates(details);
    const failed = new Map(nativeFailures.map((f) => [f.label, f]));
    const attempts = candidates.map((c) => ({
      label: c.label, source: c.source, kind: c.kind, origin: c.origin,
      url: c.url, error: failed.get(c.label)?.error,
    }));
    streamState.set(video.id, {
      status: 'error',
      error: concisePlaybackError(
        `Couldn't play this short — ${message}`, attempts),
      diagnostics: formatPlaybackDiagnostics({
        videoId: video.id, title: video.title, message, attempts,
      }),
    });
    hideNativeOverlay();
  }
}
function subscribeNative() {
  if (!native) return;
  const keep = (p: Promise<PluginListenerHandle>) => {
    void p.then((h) => nativeListeners.push(h)).catch(() => undefined);
  };
  keep(TuboraNativePlayer.addListener('stateChanged', (event) => {
    if (!nativeOwner()) return;
    const current = feed.value[currentIndex.value];
    if (!current || nativeLoadedId !== current.id) return;
    if (event.durationMs > 0) {
      progress[current.id] = Math.min(1, event.positionMs / event.durationMs);
    }
    if (event.state === 'playing') {
      nativeIntent = true;
      if (!nativeFrameReady.value) { nativeFrameReady.value = true; syncNativeBounds(true); }
    }
    else if (event.state === 'paused' || event.state === 'ended') {
      nativeIntent = false;
    } else if (event.state === 'error') {
      nativeIntent = false;
      nativeFrameReady.value = false;
      streamState.set(current.id, { status: 'error' });
      hideNativeOverlay();
    }
    // loop=true: 'ended' should not fire; if it does, replay in place.
    if (event.state === 'ended' && !userPaused.value) {
      void TuboraNativePlayer.seekTo({ positionMs: 0 })
        .then(() => TuboraNativePlayer.play()).catch(() => undefined);
    }
  }));
  keep(TuboraNativePlayer.addListener('candidateFailed', (event) => {
    if (!nativeOwner()) return;
    const current = feed.value[currentIndex.value];
    const details = current ? detailsCache.get(current.id) : undefined;
    const candidate = details
      ? buildNativePlaybackCandidates(details)[event.index] : undefined;
    nativeFailures.push({
      label: event.label, source: event.source ?? candidate?.source,
      kind: candidate?.kind, origin: candidate?.origin,
      url: candidate?.url, error: event.error,
    });
  }));
  keep(TuboraNativePlayer.addListener('tap', () => {
    if (nativeOwner()) togglePlay();
  }));
  keep(TuboraNativePlayer.addListener('swipe', (event) => {
    if (!nativeOwner()) return;
    goTo(currentIndex.value + (event.direction === 'next' ? 1 : -1));
  }));
  keep(TuboraNativePlayer.addListener('mediaAction', (event) => {
    if (!nativeOwner()) return;
    // Next/previous are ignored: the feed is swipe-driven, not a queue.
    if (event.action === 'pause') { userPaused.value = true; nativeIntent = false; }
    else if (event.action === 'play') { userPaused.value = false; nativeIntent = true; }
    else if (event.action === 'stop') {
      userPaused.value = true; nativeIntent = false; nativeStopped = true;
      nativeFrameReady.value = false;
      hideNativeOverlay();
    }
  }));
}
function onNativeResize() { syncNativeBounds(true); }
function onVisibilityChange() {
  if (!native) return;
  if (document.hidden) {
    hideNativeOverlay();
    if (nativeOwner() && nativeIntent) {
      void TuboraNativePlayer.pause().catch(() => undefined);
    }
  } else if (!userPaused.value && !customising.value) {
    void playCurrent();
  }
}

async function playCurrent() {
  const video = feed.value[currentIndex.value];
  if (!video || userPaused.value || customising.value) return;
  if (native) {
    if (streamState.get(video.id)?.status !== 'ready') return;
    if (nativeLoadedId === video.id && nativeOwner() && !nativeStopped) {
      nativeIntent = true;
      syncNativeBounds(true);
      await TuboraNativePlayer.play().catch(() => undefined);
      return;
    }
    await loadNativeShort(video);
    return;
  }
  const el = videoEls.get(video.id);
  if (!el || streamState.get(video.id)?.status !== 'ready') return;
  el.muted = muted.value;
  try {
    await el.play();
  } catch {
    /* Autoplay with sound blocked: fall back to muted and remember it. */
    if (!muted.value) {
      setMuted(true);
      el.muted = true;
      session.toast('Started muted — tap the speaker for sound', 'info');
      el.play().catch(() => { /* poster + tap-to-play remain */ });
    }
  }
}

function activate(index: number) {
  currentIndex.value = index;
  userPaused.value = false;
  for (const [id, el] of videoEls) {
    if (id !== feed.value[index]?.id && !el.paused) el.pause();
  }
  if (native && nativeLoadedId && nativeLoadedId !== feed.value[index]?.id) {
    // Previous short must not keep sounding over the next poster while
    // it resolves; the new load supersedes it once ready.
    nativeIntent = false;
    nativeFrameReady.value = false;
    hideNativeOverlay();
    if (nativeOwner()) void TuboraNativePlayer.pause().catch(() => undefined);
  }
  if (native) syncNativeBounds(true);
  const current = feed.value[index];
  const next = feed.value[index + 1];
  if (current) void resolveStream(current).then(() => playCurrent());
  if (next) void resolveStream(next);
  if (index >= feed.value.length - 3) void loadMore();
}

function goTo(index: number) {
  const max = exhausted.value ? feed.value.length : feed.value.length - 1;
  const clamped = Math.max(0, Math.min(index, max));
  sectionEls.get(clamped)?.scrollIntoView({ behavior: 'smooth' });
  activate(clamped);
}
function togglePlay() {
  const video = feed.value[currentIndex.value];
  if (native) {
    if (!video) return;
    if (nativeIntent && nativeLoadedId === video.id) {
      userPaused.value = true;
      nativeIntent = false;
      // Frame stays full-bleed behind the big-play button (no poster jump).
      void TuboraNativePlayer.pause().catch(() => undefined);
    } else {
      userPaused.value = false;
      void playCurrent();
    }
    return;
  }
  const el = video && videoEls.get(video.id);
  if (!el) return;
  if (el.paused) { userPaused.value = false; void playCurrent(); }
  else { userPaused.value = true; el.pause(); }
}
function setMuted(value: boolean) {
  muted.value = value;
  for (const el of videoEls.values()) el.muted = value;
  if (native) void TuboraNativePlayer.setMuted({ muted: value }).catch(() => undefined);
  persist({ ...prefs.value, muted: value });
}
/* The native video sits behind the WebView, so taps/swipes land here:
 * feed scroll-snap handles swipes; a genuine tap (not a swipe, not a
 * rail/meta control) toggles play. */
let stagePointer: { x: number; y: number } | null = null;
function onStagePointerDown(event: PointerEvent) {
  stagePointer = { x: event.clientX, y: event.clientY };
}
function onStageClick(event: MouseEvent, index: number) {
  if (index !== currentIndex.value) return;
  if ((event.target as HTMLElement).closest('button, a')) return;
  if (stagePointer
    && Math.hypot(event.clientX - stagePointer.x,
      event.clientY - stagePointer.y) > 12) return;
  togglePlay();
}
function onTimeUpdate(video: VideoSummary, event: Event) {
  const el = event.target as HTMLVideoElement;
  if (el.duration > 0) progress[video.id] = Math.min(1, el.currentTime / el.duration);
}

/* ---- actions rail ---- */
function react(video: VideoSummary, reaction: ShortReaction) {
  persist({ ...prefs.value, reactions: toggleReaction(prefs.value.reactions, video.id, reaction) });
}
function save(video: VideoSummary) {
  session.toast(library.toggleWatchLater(video) ? 'Saved to Watch Later' : 'Removed from Watch Later', 'ok');
}
async function share(video: VideoSummary) {
  const url = shortShareUrl(video.id);
  if (navigator.share) {
    try { await navigator.share({ title: video.title, url }); return; }
    catch (e) { if (e instanceof Error && e.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(url);
    session.toast('Link copied', 'ok');
  } catch {
    session.toast(url, 'info');
  }
}

/* ---- keyboard ---- */
function onKey(event: KeyboardEvent) {
  if (customising.value || showPicker.value) return;
  const target = event.target as HTMLElement | null;
  if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
  if (event.key === 'ArrowDown' || event.key === 'PageDown') { event.preventDefault(); goTo(currentIndex.value + 1); }
  else if (event.key === 'ArrowUp' || event.key === 'PageUp') { event.preventDefault(); goTo(currentIndex.value - 1); }
  else if (event.key === 'm' || event.key === 'M') setMuted(!muted.value);
}

const showFeed = computed(() => !showPicker.value && !loading.value
  && !error.value && feed.value.length > 0);
watch(showFeed, (show) => {
  // Transparent page background only while the feed (and the native
  // video behind it) is on screen; setup/loading/error stay opaque.
  document.documentElement.classList.toggle(
    'tubora-shorts-native', native && show);
}, { immediate: true });

watch(customising, (open) => {
  if (open) {
    for (const el of videoEls.values()) el.pause();
    if (native) {
      hideNativeOverlay();
      nativeIntent = false;
      if (nativeOwner()) void TuboraNativePlayer.pause().catch(() => undefined);
    }
  } else void playCurrent();
});

onMounted(() => {
  player.playing = false;
  if (native) {
    // Claim the one native player immediately and pause whoever had it
    // (Watch/music): their controller is superseded (bounds sync stops,
    // events ignored) instead of sounding over the feed until the first
    // short happens to load. Hidden behind-mode bounds also clear any
    // stale Watch overlay rect from over the feed.
    nativeToken = claimNativePlaybackOwnership();
    hideNativeOverlay();
    void TuboraNativePlayer.pause().catch(() => undefined);
  }
  addEventListener('keydown', onKey);
  if (native) {
    subscribeNative();
    document.addEventListener('visibilitychange', onVisibilityChange);
    addEventListener('resize', onNativeResize);
    // Snap scrolling moves the stage without resize; keep overlay glued.
    boundsTimer = setInterval(() => syncNativeBounds(), 250);
  }
  if (!showPicker.value) void loadFeed();
});
onBeforeUnmount(() => {
  document.documentElement.classList.remove('tubora-shorts-native');
  removeEventListener('keydown', onKey);
  observer?.disconnect();
  for (const el of videoEls.values()) el.pause();
  if (native) {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    removeEventListener('resize', onNativeResize);
    if (boundsTimer) clearInterval(boundsTimer);
    boundsTimer = null;
    for (const handle of nativeListeners) {
      void handle.remove().catch(() => undefined);
    }
    nativeListeners = [];
    // Leaving Shorts stops the short (music/watch were already
    // superseded when it loaded; nothing to hand back to).
    if (nativeOwner()) {
      hideNativeOverlay();
      // Stop only a short we actually loaded; if we merely claimed +
      // paused the previous owner on mount, leave it paused (its
      // mini-player can resume it) rather than tearing it down.
      if (nativeLoadedId) void TuboraNativePlayer.stop().catch(() => undefined);
    }
    invalidateNativePlaybackOwnership(nativeToken);
    nativeLoadedId = '';
    nativeIntent = false;
  }
});
</script>
<template>
  <div
    v-if="showPicker"
    class="page shorts-setup"
  >
    <h1>Shorts</h1>
    <InterestPicker
      heading="What Shorts do you want to see?"
      subheading="Pick a few things you're into and Tubora will build your Shorts feed around them. No account, no tracking — this stays on your device, and you can change it any time."
      save-label="Build my Shorts feed"
      skip-label="Skip — show general Shorts"
      require-selection
      @save="onPickerSave"
      @skip="onPickerSkip"
    />
  </div>

  <div
    v-else-if="loading"
    class="page shorts-setup"
    aria-busy="true"
  >
    <h1>Shorts</h1>
    <div class="skeleton short-skeleton" />
    <p class="muted">
      Building your Shorts feed{{ prefs.interests.length ? ` around ${prefs.interests.slice(0, 3).join(', ')}` : '' }}…
    </p>
  </div>

  <div
    v-else-if="error"
    class="page shorts-setup"
  >
    <h1>Shorts</h1>
    <ErrorSurface
      :error="error"
      title="Shorts didn't load"
      fallback-label="Customise interests"
      @retry="loadFeed"
      @fallback="customising = true"
    />
  </div>

  <div
    v-else-if="!feed.length"
    class="page shorts-setup"
  >
    <h1>Shorts</h1>
    <EmptyState
      title="No Shorts found"
      body="Nothing short came back for those interests this time. Try different interests, or retry — routes come and go."
    >
      <button
        class="btn btn-primary"
        @click="customising = true"
      >
        Customise interests
      </button>
      <button
        class="btn btn-ghost"
        @click="loadFeed"
      >
        Try again
      </button>
    </EmptyState>
  </div>

  <div
    v-else
    ref="feedEl"
    class="shorts-feed"
    :class="{ 'is-native-behind': native }"
    aria-label="Shorts feed"
    @scroll.passive="syncNativeBounds()"
  >
    <div class="feed-top">
      <span class="feed-title">Shorts</span>
      <span
        v-if="failedQueries"
        class="chip warn-chip"
        title="Some interest searches failed; showing what loaded"
      >Some interests didn't load</span>
      <span class="spacer" />
      <button
        class="chip overlay-chip"
        @click="customising = true"
      >
        <AppIcon name="customise" :size="17" /> Customise
      </button>
      <button
        class="chip overlay-chip"
        :aria-label="muted ? 'Unmute' : 'Mute'"
        @click="setMuted(!muted)"
      >
        <AppIcon :name="muted ? 'mute' : 'volume'" :size="17" /> {{ muted ? 'Sound off' : 'Sound on' }}
      </button>
    </div>

    <section
      v-for="(video, index) in feed"
      :key="video.id"
      :ref="(el) => setSectionEl(index, el)"
      class="short"
      :data-index="index"
      :aria-label="video.title"
    >
      <div
        class="stage"
        @pointerdown.passive="onStagePointerDown"
        @click="onStageClick($event, index)"
      >
        <!-- Native: video renders full-bleed behind the WebView, so the
             current ready short needs no poster (it would cover the
             video); poster covers loading/error and off-screen shorts. -->
        <img
          v-if="!native
            ? streamState.get(video.id)?.status !== 'ready'
            : index !== currentIndex || !nativeFrameReady
              || streamState.get(video.id)?.status !== 'ready'"
          :src="`https://i.ytimg.com/vi/${video.id}/oardefault.jpg`"
          alt=""
          class="poster"
          :loading="index === 0 ? 'eager' : 'lazy'"
          @error="($event.target as HTMLImageElement).src = video.thumbnail"
        >
        <video
          v-if="!native && streamState.get(video.id)?.status === 'ready'"
          :ref="(el) => setVideoEl(video.id, el)"
          :src="streamState.get(video.id)?.src"
          :poster="video.thumbnail"
          loop
          playsinline
          preload="metadata"
          @click="index === currentIndex && togglePlay()"
          @timeupdate="onTimeUpdate(video, $event)"
        />
        <button
          v-if="index === currentIndex && userPaused"
          class="big-play"
          aria-label="Play"
          @click="togglePlay"
        >
          <AppIcon name="play" :size="34" filled />
        </button>
        <div
          v-if="streamState.get(video.id)?.status === 'loading' && index === currentIndex"
          class="stage-note"
          aria-live="polite"
        >
          Loading…
        </div>
        <div
          v-else-if="streamState.get(video.id)?.status === 'error' && index === currentIndex"
          class="stage-note error-note"
          role="alert"
        >
          <p>
            {{ streamState.get(video.id)?.error
              ?? "This short couldn't be loaded." }}
          </p>
          <div class="row note-actions">
            <button
              class="btn btn-primary"
              @click="retryStream(video)"
            >
              Retry
            </button>
            <button
              class="btn btn-ghost"
              @click="router.push(`/watch/${video.id}`)"
            >
              Open in player
            </button>
            <button
              class="btn btn-ghost"
              @click="goTo(index + 1)"
            >
              Skip <AppIcon name="chevron-right" :size="16" />
            </button>
            <CopyDiagnosticsButton
              v-if="streamState.get(video.id)?.diagnostics"
              :text="streamState.get(video.id)!.diagnostics!"
            />
          </div>
        </div>

        <div class="meta">
          <RouterLink
            v-if="video.channelId"
            :to="`/channel/${video.channelId}`"
            class="channel"
          >
            <span
              class="channel-avatar"
              aria-hidden="true"
            >{{ initials(video.channelName || '?') }}</span>
            <span>{{ video.channelName }}</span>
          </RouterLink>
          <p
            v-else-if="video.channelName"
            class="channel"
          >
            <span
              class="channel-avatar"
              aria-hidden="true"
            >{{ initials(video.channelName) }}</span>
            <span>{{ video.channelName }}</span>
          </p>
          <p class="title">
            {{ video.title }}
          </p>
        </div>

        <div
          class="rail-actions"
          role="group"
          :aria-label="`Actions for ${video.title}`"
        >
          <button
            class="action"
            :class="{ active: prefs.reactions[video.id] === 'like' }"
            :aria-pressed="prefs.reactions[video.id] === 'like'"
            aria-label="Like"
            @click="react(video, 'like')"
          >
            <span aria-hidden="true"><AppIcon name="like" :size="25" :filled="prefs.reactions[video.id] === 'like'" /></span><span>Like</span>
          </button>
          <button
            class="action"
            :class="{ active: prefs.reactions[video.id] === 'dislike' }"
            :aria-pressed="prefs.reactions[video.id] === 'dislike'"
            aria-label="Dislike"
            @click="react(video, 'dislike')"
          >
            <span aria-hidden="true"><AppIcon name="dislike" :size="25" :filled="prefs.reactions[video.id] === 'dislike'" /></span><span>Dislike</span>
          </button>
          <button
            class="action"
            :class="{ active: library.inWatchLater(video.id) }"
            :aria-pressed="library.inWatchLater(video.id)"
            aria-label="Save to Watch Later"
            @click="save(video)"
          >
            <span aria-hidden="true"><AppIcon name="save" :size="25" :filled="library.inWatchLater(video.id)" /></span><span>Save</span>
          </button>
          <button
            class="action"
            aria-label="Share"
            @click="share(video)"
          >
            <span aria-hidden="true"><AppIcon name="share" :size="25" /></span><span>Share</span>
          </button>
          <button
            class="action"
            :aria-label="muted ? 'Unmute' : 'Mute'"
            @click="setMuted(!muted)"
          >
            <span aria-hidden="true"><AppIcon :name="muted ? 'mute' : 'volume'" :size="25" /></span><span>{{ muted ? 'Unmute' : 'Mute' }}</span>
          </button>
        </div>

        <div
          class="progress-track"
          aria-hidden="true"
        >
          <i :style="{ transform: `scaleX(${progress[video.id] ?? 0})` }" />
        </div>
      </div>
    </section>

    <section
      v-if="exhausted"
      :ref="(el) => setSectionEl(feed.length, el)"
      class="short end-card"
      :data-index="feed.length"
    >
      <div class="end-inner glass glass-card">
        <h2>You're all caught up</h2>
        <p class="muted">
          That's everything Tubora could find for now.
        </p>
        <div class="row end-actions">
          <button
            class="btn btn-primary"
            @click="loadFeed"
          >
            Refresh feed
          </button>
          <button
            class="btn btn-ghost"
            @click="customising = true"
          >
            Customise interests
          </button>
        </div>
      </div>
    </section>

    <div
      v-if="loadingMore"
      class="loading-more chip overlay-chip"
      aria-live="polite"
    >
      Loading more…
    </div>

    <div class="stepper">
      <button
        class="step-btn glass"
        aria-label="Previous short"
        :disabled="currentIndex === 0"
        @click="goTo(currentIndex - 1)"
      >
        <AppIcon name="chevron-up" :size="24" />
      </button>
      <button
        class="step-btn glass"
        aria-label="Next short"
        :disabled="currentIndex >= feed.length - 1 && exhausted"
        @click="goTo(currentIndex + 1)"
      >
        <AppIcon name="chevron-down" :size="24" />
      </button>
    </div>
  </div>

  <SheetModal
    :open="customising"
    title="Customise Shorts"
    @close="customising = false"
  >
    <InterestPicker
      :initial="prefs.interests"
      heading="What Shorts do you want to see?"
      subheading="Pick a few things you're into and Tubora will rebuild your Shorts feed around them. Saved on this device only."
      save-label="Save & rebuild feed"
      skip-label="Cancel"
      @save="onPickerSave"
      @skip="onPickerSkip"
    />
  </SheetModal>
</template>
<style scoped>
.shorts-setup { max-width: 760px; }
.short-skeleton { height: min(70dvh, 640px); border-radius: var(--radius-l); margin-bottom: var(--space-4); }

/* Full-screen snap feed behind the glass top/bottom bars. */
.shorts-feed {
  position: fixed; inset: 0; z-index: 1;
  overflow-y: auto; overflow-x: hidden;
  scroll-snap-type: y mandatory; overscroll-behavior: contain;
  scrollbar-width: none; background: #000;
}
/* Native video renders behind the WebView: page/feed/stage backgrounds
 * must be transparent over it or they would paint over the picture.
 * Header, rail, meta and progress (web UI) then sit over the video. */
/* index.html paints html,body opaque (--boot-bg) and base.css paints
   body var(--bg): clearing only body left the html background covering
   the behind-WebView video entirely (Shorts never showed). Clear the
   whole ancestor chain; specificity beats the boot/base rules. */
:global(html.tubora-shorts-native) { background: transparent; }
:global(html.tubora-shorts-native body) { background: transparent; }
:global(html.tubora-shorts-native body::before) { display: none; }
:global(html.tubora-shorts-native #app) { background: transparent; }
:global(html.tubora-shorts-native .content) { background: transparent; }
.shorts-feed.is-native-behind { background: transparent; }
.shorts-feed.is-native-behind .stage { background: transparent; }
/* Legibility scrims over the video, under the header/meta/rail. */
.shorts-feed::before {
  content: ''; position: fixed; z-index: 2; pointer-events: none;
  top: 0; left: 0; right: 0;
  height: calc(var(--topbar-h) + var(--safe-top) + 96px);
  background: linear-gradient(to bottom, rgba(0,0,0,.45), transparent);
}
@media (min-width: 820px) { .shorts-feed::before { left: var(--rail-w); } }
.shorts-feed::-webkit-scrollbar { display: none; }
@media (min-width: 820px) { .shorts-feed { left: var(--rail-w); } }

.feed-top {
  position: fixed; z-index: 5;
  top: calc(var(--topbar-h) + var(--safe-top) + 16px);
  left: calc(12px + var(--safe-left)); right: calc(12px + var(--safe-right));
  display: flex; align-items: center; gap: var(--space-2); pointer-events: none;
}
@media (min-width: 820px) { .feed-top { left: calc(var(--rail-w) + 24px); right: 24px; } }
.feed-top > * { pointer-events: auto; }
.feed-title { color: #fff; font-size: var(--text-l); font-weight: 800; letter-spacing: -.02em; text-shadow: 0 1px 8px rgba(0,0,0,.6); }
.spacer { flex: 1; }
.overlay-chip { background: rgba(10,14,22,.55); color: #fff; border-color: rgba(255,255,255,.25); backdrop-filter: blur(12px); }
.warn-chip { background: rgba(120,72,0,.65); color: #fff; border-color: rgba(255,255,255,.25); }

.short {
  /* Exactly the feed viewport (not 100dvh, which can exceed it and push
   * meta/progress below the visible bottom edge). */
  height: 100%; scroll-snap-align: start; scroll-snap-stop: always;
  display: grid; place-items: center;
}
.stage {
  position: relative; width: min(100%, calc(100dvh * 9 / 16), 520px); height: 100%;
  background: #000; overflow: hidden;
}
@media (min-width: 820px) {
  .stage { height: min(100%, 920px); border-radius: var(--radius-l); }
}
.stage::after {
  content: ''; position: absolute; z-index: 2; pointer-events: none;
  left: 0; right: 0; bottom: 0; height: 42%;
  background: linear-gradient(to top, rgba(0,0,0,.55), transparent);
}
.poster, .stage video {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: cover; display: block; background: #000;
}
.big-play {
  position: absolute; z-index: 3; inset: 0; margin: auto; width: 76px; height: 76px;
  border-radius: 50%; color: #fff; display: grid; place-items: center;
  background: rgba(10,14,22,.5); backdrop-filter: blur(10px);
  border: 1px solid rgba(255,255,255,.3);
}
.stage-note {
  position: absolute; z-index: 3; left: 50%; top: 50%; transform: translate(-50%, -50%);
  color: #fff; text-align: center; padding: var(--space-4);
  background: rgba(10,14,22,.55); border-radius: var(--radius-m); backdrop-filter: blur(12px);
  max-width: calc(100% - 32px);
}
.stage-note p { margin: 0 0 var(--space-3); }
.note-actions { flex-wrap: wrap; justify-content: center; }

.meta {
  position: absolute; z-index: 3; left: 14px; right: 84px;
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 40px);
  color: #fff; text-shadow: 0 1px 8px rgba(0,0,0,.65); pointer-events: none;
}
@media (min-width: 820px) { .meta { bottom: 44px; } }
.meta a { pointer-events: auto; }
.channel { display: flex; align-items: center; gap: 9px; font-weight: 750; margin: 0 0 8px; color: #fff; min-width: 0; }
.channel > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.channel-avatar {
  width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center;
  background: linear-gradient(140deg, var(--accent), #7c3aed); color: #fff;
  font-size: .8rem; font-weight: 800; flex: none; border: 1.5px solid rgba(255,255,255,.7);
}
.title {
  margin: 0; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}

.rail-actions {
  position: absolute; z-index: 3; right: 10px;
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 44px);
  display: grid; gap: 14px; justify-items: center;
}
@media (min-width: 820px) { .rail-actions { bottom: 50px; } }
.action {
  display: grid; justify-items: center; gap: 3px; color: #fff;
  font-size: .72rem; font-weight: 700; text-shadow: 0 1px 6px rgba(0,0,0,.65);
}
.action > span:first-child {
  width: 50px; height: 50px; border-radius: 50%; display: grid; place-items: center;
  background: rgba(10,14,22,.5); backdrop-filter: blur(12px);
  border: 1px solid rgba(255,255,255,.22);
}
.action:active > span:first-child { transform: scale(.92); }
.action.active > span:first-child { background: var(--accent); border-color: transparent; }

.progress-track {
  position: absolute; z-index: 4; left: 0; right: 0;
  /* Above the floating bottom nav (its top edge is bottombar-h + 10px
   * + safe-bottom from the screen bottom), never at the screen edge. */
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 22px);
  height: 3px; background: rgba(255,255,255,.25);
}
@media (min-width: 820px) { .progress-track { bottom: 12px; left: 12px; right: 12px; border-radius: 3px; } }
.progress-track > i { display: block; height: 100%; width: 100%; background: var(--accent);
  transform-origin: left; }

.loading-more {
  position: fixed; z-index: 5; left: 50%; transform: translateX(-50%);
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 24px);
}
.stepper { display: none; }
@media (min-width: 820px) {
  .stepper {
    position: fixed; z-index: 5; right: 28px; top: 50%; transform: translateY(-50%);
    display: grid; gap: 10px;
  }
  .step-btn {
    width: 52px; height: 52px; border-radius: 50%;
    display: grid; place-items: center; color: var(--ink);
  }
  .step-btn[disabled] { opacity: .35; pointer-events: none; }
}

.end-card { padding: var(--space-4); }
.end-inner { max-width: 440px; text-align: center; }
.end-inner h2 { margin-top: 0; }
.end-actions { flex-wrap: wrap; justify-content: center; }
</style>
