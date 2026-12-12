<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { CommentPage, VideoDetails, VideoSummary } from '@/core/types';
import { commentsButtonLabel, commentsPreviewText } from '@/core/comments';
import {
  attachPlayer, hideNativeOverlay, isNativePlayback, nativePause,
  nativePlay, nativeSeek, nativeSetMuted, setNativeOverlayVisible,
  svcCommentsPage, svcVideo,
} from '@/stores/services';
import {
  buildPlaybackCandidates, clampSeekSec, formatTime,
  fullscreenOrientationFor, onPlaybackFullscreenChange,
  seekByActivePlayer, setActivePlayerFullscreen,
  type PlaybackCandidate,
} from '@/core/playback';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import { fmtViews, formatCount, formatExact } from '../format';
import AppIcon from '../components/AppIcon.vue';
import VideoCard from '../components/VideoCard.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';
import SheetModal from '../components/SheetModal.vue';
import EmptyState from '../components/EmptyState.vue';
import CommentsSheet from '../components/CommentsSheet.vue';
import CopyDiagnosticsButton from '../components/CopyDiagnosticsButton.vue';
import { concisePlaybackError } from '@/core/playback/diagnostics';

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const player = usePlayerStore();
const settings = useSettingsStore();
const session = useSessionStore();

const details = ref<VideoDetails | null>(null);
/* Comments live behind a button + sheet (scrolling past the full list to
   reach Up next took ages); only the first page loads here, for the
   button's count + top-comment preview. The sheet paginates from there. */
const commentsPage = ref<CommentPage | null>(null);
const commentsState = ref<'idle' | 'loading' | 'error' | 'done'>('idle');
const commentsOpen = ref(false);
const commentsButtonEl = ref<HTMLButtonElement | null>(null);
/**
 * Open the comments sheet. On Android the native overlay is hidden via
 * setOverlayVisible (playback + bounds kept), so the sheet can cover
 * the stage area without scrolling the video offscreen first; closing
 * restores the overlay in place.
 */
function openComments() {
  if (fullscreen.value) void exitFullscreen();
  if (native) setNativeOverlayVisible(false, videoEl.value ?? undefined);
  commentsOpen.value = true;
}
function closeComments() {
  commentsOpen.value = false;
  if (native) setNativeOverlayVisible(true, videoEl.value ?? undefined);
}
const topComment = computed(() => commentsPage.value?.comments[0]);
const commentsLabel = computed(() => commentsButtonLabel({
  state: commentsState.value,
  totalCount: commentsPage.value?.totalCount,
  totalCountText: commentsPage.value?.totalCountText,
  loadedCount: commentsPage.value?.comments.length ?? 0,
  hasMore: commentsPage.value?.hasMore,
  formatCount,
}));
const commentsPreview = computed(() => commentsPreviewText({
  state: commentsState.value, top: topComment.value,
  disabled: commentsPage.value?.disabled,
}));
const loading = ref(true);
const error = ref<unknown>(null);
const videoEl = ref<HTMLVideoElement | null>(null);
const showDesc = ref(false);
const playlistSheet = ref(false);
const newPlaylist = ref('');
const audioOnly = ref(settings.settings.audioOnlyDefault);
const playbackError = ref<string | null>(null);
const playbackDiagnostics = ref<string | null>(null);
const streamLabel = ref('');
/** Web/desktop: stream is loading/buffering — show it over the poster
 *  instead of a silent thumbnail that looks like a dead player. */
const buffering = ref(false);
/** Android native engine: <video> is a poster/bounds placeholder and the
 *  glass controls bar below the stage drives ExoPlayer. */
const native = isNativePlayback();
const muted = ref(false);
const scrubSec = ref<number | null>(null);
let saveTimer: ReturnType<typeof setInterval> | null = null;
let attachedForId = '';
/** attachPlayer succeeded: services owns ended/next (no double-advance). */
let controllerAttached = false;
let candidateCursor = 0;
let attachSeq = 0;

const displayPosition = computed(() => scrubSec.value ?? player.positionSec);
const displayDuration = computed(() =>
  player.durationSec || details.value?.durationSec || 0);

const summary = computed(() => details.value ? { ...details.value } : null);
/**
 * Instant first paint: when we already hold a summary for this id
 * (mini-player / queue advance / Watch Later / history), render its
 * thumbnail + title + channel immediately instead of a skeleton while
 * details resolve. Playback still waits for real details.
 */
const preview = computed<VideoSummary | null>(() => {
  const id = String(route.params.id);
  if (player.current?.id === id) return player.current;
  const later = library.watchLater.find((v) => v.id === id);
  if (later) return later;
  const seen = library.history.find((h) => h.videoId === id);
  return seen ? {
    id: seen.videoId, title: seen.title, channelId: '',
    channelName: seen.channelName, thumbnail: seen.thumbnail,
    durationSec: seen.durationSec,
  } : null;
});

/* ---- fullscreen (native behind-WebView / web requestFullscreen) ---- */
const stageEl = ref<HTMLElement | null>(null);
const fullscreen = ref(false);
const controlsVisible = ref(true);
let controlsHideTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeFullscreen: (() => void) | null = null;

function armControlsHide() {
  if (controlsHideTimer) clearTimeout(controlsHideTimer);
  controlsHideTimer = null;
  if (fullscreen.value) {
    controlsHideTimer = setTimeout(() => { controlsVisible.value = false; }, 3000);
  }
}
function showControls() { controlsVisible.value = true; armControlsHide(); }
function setFullscreenUi(on: boolean) {
  fullscreen.value = on;
  document.documentElement.classList.toggle('tubora-fullscreen', on);
  if (on) showControls();
  else {
    controlsVisible.value = true;
    if (controlsHideTimer) clearTimeout(controlsHideTimer);
    controlsHideTimer = null;
  }
}
async function enterFullscreen() {
  if (fullscreen.value || audioOnly.value) return;
  const orientation = fullscreenOrientationFor(details.value);
  setFullscreenUi(true);
  if (native) {
    // Controller pins full-viewport behind-WebView bounds and asks the
    // plugin to rotate/hide system bars (defensively, if supported).
    if (!await setActivePlayerFullscreen(true, orientation)) {
      setFullscreenUi(false); // no controller to drive: don't strand UI
    }
    return;
  }
  try {
    if (stageEl.value?.requestFullscreen) await stageEl.value.requestFullscreen();
    else {
      // iPhone/WKWebView: element fullscreen unsupported; the video
      // element's native fullscreen is the only route.
      const v = videoEl.value as (HTMLVideoElement & {
        webkitEnterFullscreen?: () => void;
      }) | null;
      if (!v?.webkitEnterFullscreen) throw new Error('fullscreen unsupported');
      v.webkitEnterFullscreen();
    }
  } catch { setFullscreenUi(false); return; }
  try {
    await (screen.orientation as ScreenOrientation & {
      lock?: (o: string) => Promise<void>;
    })?.lock?.(orientation);
  } catch { /* desktop / unsupported */ }
}
async function exitFullscreen() {
  if (!fullscreen.value) return;
  setFullscreenUi(false);
  if (native) { await setActivePlayerFullscreen(false); return; }
  try { screen.orientation?.unlock?.(); } catch { /* unsupported */ }
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => undefined);
  }
}
function toggleFullscreen() {
  void (fullscreen.value ? exitFullscreen() : enterFullscreen());
}
function onDocumentFullscreenChange() {
  if (native) return;
  if (document.fullscreenElement === stageEl.value) setFullscreenUi(true);
  else if (!document.fullscreenElement && fullscreen.value) {
    // Esc / system exit from our stage fullscreen.
    setFullscreenUi(false);
    try { screen.orientation?.unlock?.(); } catch { /* unsupported */ }
  }
}
/** Tap on the fullscreen stage toggles the control bar. */
function onStageClick(event: MouseEvent) {
  if (!fullscreen.value) return;
  if ((event.target as HTMLElement).closest('button, a, input')) return;
  if (controlsVisible.value) {
    controlsVisible.value = false;
    if (controlsHideTimer) clearTimeout(controlsHideTimer);
  } else showControls();
}
const candidates = computed<PlaybackCandidate[]>(() => {
  const d = details.value; if (!d) return [];
  const nativeHls = Boolean(d.hlsManifestUrl
    || (d.manifests ?? []).some((m) => m.kind === 'hls')) && Boolean(videoEl.value)
    && videoEl.value!.canPlayType('application/vnd.apple.mpegurl') !== '';
  return buildPlaybackCandidates(d, { audioOnly: audioOnly.value, nativeHls });
});

async function load(force = false) {
  const id = String(route.params.id);
  // Watch owns playback from here: leaving music mode stops the music
  // engine racing this page for the same track (native: one player, the
  // watch load supersedes; web: PersistentAudio pauses its element).
  player.setMusicMode(false);
  loading.value = true; error.value = null; details.value = null; commentsPage.value = null; commentsState.value = 'idle'; commentsOpen.value = false;
  playbackError.value = null; playbackDiagnostics.value = null; streamLabel.value = ''; attachedForId = ''; candidateCursor = 0;
  if (native) setNativeOverlayVisible(true, videoEl.value ?? undefined);
  controllerAttached = false; scrubSec.value = null;
  try {
    details.value = await svcVideo(id, { force });
    player.play(details.value, details.value.related.length ? [details.value, ...details.value.related] : undefined);
    player.audioOnly = audioOnly.value;
    // Duration from metadata immediately, even if every stream fails.
    if (details.value.durationSec) player.durationSec = details.value.durationSec;
    library.recordHistory({ videoId: id, title: details.value.title, channelName: details.value.channelName,
      thumbnail: details.value.thumbnail, positionSec: 0, durationSec: details.value.durationSec, watchedAt: Date.now() });
    loadComments(id);
  } catch (e) { error.value = e; }
  finally { loading.value = false; }
}
async function loadComments(id: string) {
  commentsState.value = 'loading';
  try {
    const page = await svcCommentsPage(id, { sort: 'top' });
    if (details.value?.id !== id) return; // navigated away mid-load
    commentsPage.value = page; commentsState.value = 'done';
  } catch {
    if (details.value?.id === id) commentsState.value = 'error';
  }
}
async function attachCurrent(startAtSec = 0): Promise<void> {
  const d = details.value, el = videoEl.value;
  if (!d || !el) return;
  const seq = ++attachSeq;
  attachedForId = d.id;
  if (!native) buffering.value = true;
  const attached = await attachPlayer(el, d, {
    audioOnly: audioOnly.value, kind: 'watch', startAtSec,
  });
  if (seq !== attachSeq || details.value?.id !== d.id) return;
  controllerAttached = attached;
  if (!attached) {
    if (native) {
      // No plain-src fallback on native: it would fight the overlay.
      // The controller already reported the honest candidate summary.
      playbackError.value ??= player.playbackError
        ?? 'Native playback failed for this video.';
      playbackDiagnostics.value ??= player.playbackDiagnostics;
      return;
    }
    // PlayerController unavailable or every candidate failed: walk the
    // candidate list directly so the user still gets playback or an
    // honest error with a next-stream retry.
    tryNextCandidate(true);
    return;
  }
  playbackError.value = null;
  if (!native) el.play().catch(() => { /* autoplay policy: user presses play */ });
}
// Watch BOTH details and the element: the old watch(details) fired while
// the skeleton was still up (videoEl null) and never re-ran once the
// <video> rendered, so no src was ever set and the player sat at 0:00.
watch([details, videoEl], async ([d, el]) => {
  if (!d || !el || attachedForId === d.id) return;
  await attachCurrent();
});
function onPlaybackStatus(e: Event) {
  const detail = (e as CustomEvent<{
    error: string | null; candidateLabel: string | null;
    diagnostics?: string | null;
  }>).detail;
  playbackError.value = detail?.error
    ? concisePlaybackError(detail.error) : null;
  if (detail?.error) buffering.value = false;
  else if (!native && detail?.candidateLabel?.startsWith('Trying ')) {
    buffering.value = true;
  }
  playbackDiagnostics.value = detail?.diagnostics
    ?? player.playbackDiagnostics;
  if (detail?.candidateLabel) streamLabel.value = detail.candidateLabel;
}
function tryNextCandidate(fromStart = false) {
  const el = videoEl.value;
  // Plain-src retry can't do Shaka/MSE manifests; skip those here.
  const list = candidates.value.filter((c) => !c.viaShaka);
  if (!el || !list.length) {
    playbackError.value = 'No playable stream was returned for this video.';
    return;
  }
  if (fromStart) candidateCursor = 0;
  const candidate = list[candidateCursor % list.length];
  candidateCursor += 1;
  playbackError.value = null;
  streamLabel.value = candidate.label;
  const position = el.currentTime;
  el.src = candidate.url;
  el.load();
  if (position > 1) {
    el.addEventListener('loadedmetadata', () => { el.currentTime = position; }, { once: true });
  }
  el.play().catch(() => { /* user presses play */ });
}
async function retryPlayback() {
  // Retry remints stream URLs (force) instead of reusing cached ones
  // that may be expired or IP/client-bound to a route now answering 403.
  const position = player.positionSec;
  playbackError.value = null;
  playbackDiagnostics.value = null;
  const id = details.value?.id;
  if (id) {
    try {
      details.value = await svcVideo(id, { force: true });
    } catch (e) {
      playbackError.value = concisePlaybackError(
        e instanceof Error ? e.message : 'Could not reload this video.');
      return;
    }
  }
  await nextTick();
  await attachCurrent(position);
}
async function toggleAudioOnly() {
  if (!audioOnly.value && fullscreen.value) await exitFullscreen();
  const position = native
    ? player.positionSec : (videoEl.value?.currentTime ?? player.positionSec);
  audioOnly.value = !audioOnly.value;
  player.audioOnly = audioOnly.value;
  // Actually switch streams (audio candidate <-> video candidate),
  // keeping position, instead of only hiding the picture. Re-attach
  // through the controller in both modes (native overlay hides/shows
  // with the audio-only flag); plain-src is only the web fallback.
  candidateCursor = 0;
  await nextTick();
  await attachCurrent(position);
}
/* ---- controls bar (below the stage, clear of the overlay) ---- */
async function togglePlay() {
  if (native) {
    if (player.playing) { player.playing = false; await nativePause(); }
    else { player.playing = true; await nativePlay(); }
    return;
  }
  const el = videoEl.value;
  if (!el) return;
  if (el.paused) void el.play().catch(() => undefined);
  else el.pause();
}
/** ±10s skip via controller.seekBy (bridge), with element/nativeSeek
 *  fallbacks if no controller is registered (plain-src fallback). */
function seekBy(deltaSec: number) {
  const target = clampSeekSec(
    player.positionSec + deltaSec, displayDuration.value);
  player.positionSec = target;
  if (fullscreen.value) showControls();
  if (seekByActivePlayer(deltaSec)) return;
  if (native) void nativeSeek(target);
  else if (videoEl.value) videoEl.value.currentTime = target;
}
function onScrub(e: Event) {
  scrubSec.value = clampSeekSec(
    Number((e.target as HTMLInputElement).value), displayDuration.value);
}
async function commitScrub() {
  if (scrubSec.value === null) return;
  const target = scrubSec.value;
  scrubSec.value = null;
  player.positionSec = target;
  if (native) await nativeSeek(target);
  else if (videoEl.value) videoEl.value.currentTime = target;
  if (fullscreen.value) showControls();
}
async function toggleMuted() {
  muted.value = !muted.value;
  if (native) await nativeSetMuted(muted.value);
  else if (videoEl.value) videoEl.value.muted = muted.value;
}
function onTime() {
  if (native) return; // position arrives via services callbacks
  const el = videoEl.value; if (!el) return;
  player.positionSec = el.currentTime;
  player.durationSec = (Number.isFinite(el.duration) && el.duration > 0)
    ? el.duration : details.value?.durationSec || player.durationSec || 0;
}
function onPlayEvent() { if (!native) player.playing = true; }
function onPlayingEvent() { buffering.value = false; }
function onWaitingEvent() { if (!native && !playbackError.value) buffering.value = true; }
function onPauseEvent() {
  if (native) return;
  player.playing = false;
  persistPosition();
}
function onVideoError() {
  if (native) return; // placeholder has no stream to error
  // Candidate fallthrough inside PlayerController handles load-time
  // errors; this catches post-load failures for the overlay UI.
  if (!playbackError.value && videoEl.value?.error) {
    playbackError.value = 'This stream stopped working. Try the next stream or retry.';
  }
}
function persistPosition() {
  const d = details.value, el = videoEl.value;
  if (!d) return;
  const position = native ? player.positionSec : (el?.currentTime ?? 0);
  if (position < 5) return;
  const duration = native
    ? (player.durationSec || d.durationSec)
    : (el?.duration || d.durationSec);
  library.recordHistory({ videoId: d.id, title: d.title, channelName: d.channelName, thumbnail: d.thumbnail,
    positionSec: position, durationSec: duration, watchedAt: Date.now() });
}
function onEnded() {
  persistPosition();
  // Controller-attached playback (incl. all native): services already
  // advances/navigates from the controller callback. Only the plain-src
  // fallback advances here.
  if (controllerAttached) return;
  const next = player.next(true);
  if (next && next.id !== details.value?.id) router.push(`/watch/${next.id}`);
}
function toggleSub() {
  const d = details.value; if (!d) return;
  session.toast(library.toggleSubscribe({ id: d.channelId, name: d.channelName, avatar: '' }) ? 'Subscribed' : 'Unsubscribed', 'ok');
}
async function download() {
  if (!summary.value) return;
  const rec = await library.enqueueDownload(summary.value, audioOnly.value);
  session.toast(rec.status === 'error' ? (rec.error ?? 'Download failed') : 'Download started', rec.status === 'error' ? 'error' : 'ok',
    'View downloads', () => router.push('/downloads'));
}
function addTo(playlistId: string) {
  if (!summary.value) return;
  library.addToPlaylist(playlistId, summary.value);
  playlistSheet.value = false;
  session.toast('Added to playlist', 'ok');
}
function createAndAdd() {
  const p = library.createPlaylist(newPlaylist.value);
  newPlaylist.value = '';
  addTo(p.id);
}
function onKey(event: KeyboardEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
    || target.isContentEditable)) return;
  switch (event.key) {
    case 'j': case 'J': seekBy(-10); break;
    case 'l': case 'L': seekBy(10); break;
    case 'ArrowLeft': event.preventDefault(); seekBy(-10); break;
    case 'ArrowRight': event.preventDefault(); seekBy(10); break;
    case 'f': case 'F': toggleFullscreen(); break;
    case 'Escape':
      // Web Esc is handled by the browser/fullscreenchange; native
      // needs us (plugin back event also lands here via the bridge).
      if (fullscreen.value && native) void exitFullscreen();
      break;
    default: break;
  }
}
watch(() => route.params.id, () => { void load(); });
onMounted(() => {
  load();
  saveTimer = setInterval(persistPosition, 10000);
  addEventListener('keydown', onKey);
  document.addEventListener('fullscreenchange', onDocumentFullscreenChange);
  // Native system back / plugin fullscreenChanged syncs the UI class.
  unsubscribeFullscreen = onPlaybackFullscreenChange((enabled) => {
    if (native) setFullscreenUi(enabled);
  });
});
onBeforeUnmount(() => {
  persistPosition();
  if (saveTimer) clearInterval(saveTimer);
  removeEventListener('keydown', onKey);
  document.removeEventListener('fullscreenchange', onDocumentFullscreenChange);
  unsubscribeFullscreen?.();
  unsubscribeFullscreen = null;
  if (fullscreen.value) void exitFullscreen();
  document.documentElement.classList.remove('tubora-fullscreen');
  // Native overlay must never stick over other pages; playback itself
  // keeps going behind the mini-player (existing behaviour).
  if (native) hideNativeOverlay(videoEl.value ?? undefined);
});
</script>
<template>
  <div class="page watch">
    <template v-if="loading && preview">
      <div class="stage glass">
        <img
          :src="preview.thumbnail"
          alt=""
          class="preview-art"
        >
      </div>
      <h1 class="title">
        {{ preview.title }}
      </h1>
      <p class="muted">
        {{ preview.channelName }}<template v-if="preview.durationSec"> · {{ formatTime(preview.durationSec) }}</template>
      </p>
      <SkeletonGrid :count="2" />
    </template>
    <SkeletonGrid
      v-else-if="loading"
      :count="4"
    />
    <ErrorSurface
      v-else-if="error"
      :error="error"
      title="Video didn’t load"
      fallback-label="Back to Home"
      @retry="load(true)"
      @fallback="router.push('/')"
    />
    <template v-else-if="details">
      <div class="layout">
        <div class="main">
          <div
            ref="stageEl"
            class="stage glass"
            :class="{ 'is-native': native }"
            @click="onStageClick"
          >
            <img
              v-if="audioOnly"
              :src="details.thumbnail"
              alt=""
              class="audio-art"
            >
            <!-- Native: poster placeholder; ExoPlayer overlay sits exactly
                 over this 16:9 rect, controls live below the stage. -->
            <video
              ref="videoEl"
              :poster="details.thumbnail"
              :controls="!native && !fullscreen"
              playsinline
              :class="{ hidden: audioOnly }"
              @timeupdate="onTime"
              @loadedmetadata="onTime"
              @play="onPlayEvent"
              @playing="onPlayingEvent"
              @waiting="onWaitingEvent"
              @stalled="onWaitingEvent"
              @pause="onPauseEvent"
              @ended="onEnded"
              @error="onVideoError"
              @tubora:playback-status="onPlaybackStatus"
            />
            <div
              v-if="!native && buffering && !playbackError && !audioOnly"
              class="playback-loading"
              role="status"
              aria-live="polite"
            >
              <span class="spinner" aria-hidden="true" />
              <span>{{ streamLabel || 'Loading stream…' }}</span>
            </div>
            <div
              v-if="playbackError"
              class="playback-error"
              role="alert"
            >
              <p>{{ concisePlaybackError(playbackError) }}</p>
              <div class="row wrap">
                <button
                  class="btn btn-primary"
                  @click="retryPlayback"
                >
                  Retry playback
                </button>
                <button
                  v-if="!native && candidates.length > 1"
                  class="btn btn-ghost"
                  @click="tryNextCandidate()"
                >
                  Try next stream{{ streamLabel ? ` (now: ${streamLabel})` : '' }}
                </button>
                <CopyDiagnosticsButton
                  v-if="playbackDiagnostics"
                  :text="playbackDiagnostics"
                />
              </div>
            </div>
          </div>
          <div
            class="native-controls glass"
            aria-label="Playback controls"
          >
            <button
              class="icon-btn"
              :aria-label="player.playing ? 'Pause' : 'Play'"
              @click="togglePlay"
            >
              <AppIcon :name="player.playing ? 'pause' : 'play'" :filled="!player.playing" :size="24" />
            </button>
            <button
              class="icon-btn"
              aria-label="Back 10 seconds"
              title="Back 10 seconds (J)"
              @click="seekBy(-10)"
            >
              <AppIcon name="seek-back-10" :size="24" />
            </button>
            <button
              class="icon-btn"
              aria-label="Forward 10 seconds"
              title="Forward 10 seconds (L)"
              @click="seekBy(10)"
            >
              <AppIcon name="seek-forward-10" :size="24" />
            </button>
            <span class="small time">{{ formatTime(displayPosition) }}</span>
            <input
              type="range"
              min="0"
              :max="displayDuration || 0"
              step="1"
              :value="displayPosition"
              aria-label="Seek"
              @input="onScrub"
              @change="commitScrub"
            >
            <span class="small time">{{ formatTime(displayDuration) }}</span>
            <button
              class="icon-btn"
              :aria-label="muted ? 'Unmute' : 'Mute'"
              :aria-pressed="muted"
              @click="toggleMuted"
            >
              <AppIcon :name="muted ? 'mute' : 'volume'" :size="22" />
            </button>
            <button
              class="icon-btn"
              :class="{ on: audioOnly }"
              aria-label="Audio only"
              :aria-pressed="audioOnly"
              @click="toggleAudioOnly"
            >
              <AppIcon name="audio-only" :size="22" />
            </button>
            <button
              class="icon-btn"
              aria-label="Fullscreen"
              title="Fullscreen (F)"
              :disabled="audioOnly"
              @click="toggleFullscreen"
            >
              <AppIcon name="fullscreen" :size="22" />
            </button>
          </div>
          <p
            v-if="streamLabel && !playbackError"
            class="muted small stream-label"
          >
            {{ streamLabel }}
          </p>
          <h1 class="title">
            {{ details.title }}
          </h1>
          <div class="row wrap meta">
            <RouterLink
              v-if="details.channelId"
              :to="`/channel/${details.channelId}`"
              class="chan"
            >{{ details.channelName }}</RouterLink>
            <span
              class="muted small"
              :title="details.viewCount !== undefined ? `${formatExact(details.viewCount)} views` : undefined"
            >{{ [fmtViews(details.viewCount), details.publishedText].filter(Boolean).join(' · ') }}</span>
            <span class="spacer" />
            <button
              class="btn"
              :class="library.isSubscribed(details.channelId) ? 'btn-ghost' : 'btn-primary'"
              @click="toggleSub"
            >
              {{ library.isSubscribed(details.channelId) ? 'Subscribed' : 'Subscribe' }}
            </button>
          </div>
          <div class="row wrap actions">
            <span
              v-if="details.likeCount !== undefined"
              class="chip note"
              :title="`${formatExact(details.likeCount)} likes`"
            ><AppIcon name="like" :size="17" /> {{ formatCount(details.likeCount) }}</span>
            <button
              class="chip"
              :aria-pressed="audioOnly"
              @click="toggleAudioOnly"
            >
              <AppIcon name="audio-only" :size="17" /> Audio only
            </button>
            <button
              class="chip"
              :aria-pressed="library.inWatchLater(details.id)"
              @click="summary && session.toast(library.toggleWatchLater(summary) ? 'Saved to Watch Later' : 'Removed from Watch Later', 'ok')"
            >
              <AppIcon name="watch-later" :size="17" :filled="library.inWatchLater(details.id)" /> Watch Later
            </button>
            <button
              class="chip"
              @click="playlistSheet = true"
            >
              <AppIcon name="playlist" :size="17" /> Playlist
            </button>
            <button
              class="chip"
              @click="summary && (player.enqueue(summary), session.toast('Added to queue', 'ok'))"
            >
              <AppIcon name="queue" :size="17" /> Queue
            </button>
            <button
              class="chip"
              @click="download"
            >
              <AppIcon name="download" :size="17" /> Download
            </button>
            <span
              v-if="settings.settings.sponsorBlock"
              class="chip note"
              title="SponsorBlock segments are skipped automatically when available"
            ><AppIcon name="shield" :size="17" /> SponsorBlock on</span>
            <span
              v-if="details.captions.length"
              class="chip note"
            ><AppIcon name="captions" :size="17" /> {{ details.captions.length }} caption track{{ details.captions.length === 1 ? '' : 's' }}</span>
          </div>

          <section class="glass glass-card desc">
            <p :class="{ clamp: !showDesc }">
              {{ details.description || 'No description was returned for this video.' }}
            </p>
            <button
              v-if="details.description.length > 280"
              class="more"
              @click="showDesc = !showDesc"
            >
              {{ showDesc ? 'Show less' : 'Show more' }}
            </button>
          </section>

          <button
            ref="commentsButtonEl"
            class="comments-button glass glass-card"
            aria-haspopup="dialog"
            :aria-expanded="commentsOpen"
            :aria-label="`${commentsLabel}. Open comments`"
            @click="openComments"
          >
            <span class="cb-head">
              <AppIcon name="comment" :size="20" />
              <strong>{{ commentsLabel }}</strong>
              <span class="spacer" />
              <AppIcon name="chevron-down" :size="18" />
            </span>
            <span
              v-if="commentsState === 'loading' || commentsState === 'idle'"
              class="cb-skeleton"
              aria-hidden="true"
            >
              <span class="skeleton cb-skel-avatar" />
              <span class="skeleton cb-skel-line" />
            </span>
            <span
              v-else-if="topComment"
              class="cb-preview"
            >
              <img
                v-if="topComment.avatar"
                :src="topComment.avatar"
                alt=""
                class="cb-avatar"
                loading="lazy"
              >
              <span
                v-else
                class="cb-avatar cb-fallback"
                aria-hidden="true"
              ><AppIcon name="profile" :size="16" /></span>
              <span class="cb-text">
                <strong class="small">{{ topComment.author }}</strong>
                <span class="cb-body">{{ commentsPreview }}</span>
              </span>
            </span>
            <span
              v-else
              class="cb-empty muted"
            >{{ commentsPreview }}</span>
          </button>
        </div>

        <aside class="upnext">
          <h2 class="section-title">
            Up next
          </h2>
          <div class="stack">
            <VideoCard
              v-for="v in details.related"
              :key="v.id"
              :video="v"
              layout="row"
            />
            <EmptyState
              v-if="!details.related.length"
              title="No suggestions"
              body="Nothing related was returned for this video."
            />
          </div>
        </aside>
      </div>

      <!-- Fullscreen control bar: web UI over the (behind-WebView native
           or stage) video; auto-hides after 3s, stage tap toggles it. -->
      <div
        v-if="fullscreen"
        class="fs-bar glass glass-strong"
        :class="{ 'controls-hidden': !controlsVisible }"
        aria-label="Fullscreen playback controls"
        @click.stop
      >
        <button
          class="icon-btn"
          :aria-label="player.playing ? 'Pause' : 'Play'"
          @click="togglePlay(); showControls()"
        >
          <AppIcon :name="player.playing ? 'pause' : 'play'" :filled="!player.playing" :size="26" />
        </button>
        <button
          class="icon-btn"
          aria-label="Back 10 seconds"
          @click="seekBy(-10)"
        >
          <AppIcon name="seek-back-10" :size="26" />
        </button>
        <button
          class="icon-btn"
          aria-label="Forward 10 seconds"
          @click="seekBy(10)"
        >
          <AppIcon name="seek-forward-10" :size="26" />
        </button>
        <span class="small time">{{ formatTime(displayPosition) }}</span>
        <input
          type="range"
          min="0"
          :max="displayDuration || 0"
          step="1"
          :value="displayPosition"
          aria-label="Seek"
          @input="onScrub"
          @change="commitScrub"
        >
        <span class="small time">{{ formatTime(displayDuration) }}</span>
        <button
          class="icon-btn"
          :aria-label="muted ? 'Unmute' : 'Mute'"
          :aria-pressed="muted"
          @click="toggleMuted(); showControls()"
        >
          <AppIcon :name="muted ? 'mute' : 'volume'" :size="23" />
        </button>
        <button
          class="icon-btn"
          aria-label="Exit fullscreen"
          @click="exitFullscreen"
        >
          <AppIcon name="fullscreen-exit" :size="23" />
        </button>
      </div>

      <CommentsSheet
        :key="details.id"
        :open="commentsOpen"
        :video-id="details.id"
        :initial-page="commentsPage"
        :initial-state="commentsState"
        @close="closeComments"
      />

      <SheetModal
        :open="playlistSheet"
        title="Add to playlist"
        @close="playlistSheet = false"
      >
        <button
          v-for="p in library.playlists"
          :key="p.id"
          class="list-row pick"
          @click="addTo(p.id)"
        >
          <span>{{ p.title }}</span><span class="spacer" /><span class="muted small">{{ p.videoIds.length }} videos</span>
        </button>
        <form
          class="row"
          @submit.prevent="createAndAdd"
        >
          <input
            v-model="newPlaylist"
            class="field"
            placeholder="New playlist name"
            aria-label="New playlist name"
          >
          <button
            class="btn btn-primary"
            type="submit"
          >
            Create
          </button>
        </form>
      </SheetModal>
    </template>
  </div>
</template>
<style scoped>
.watch { max-width: 1500px; min-width: 0; }
/* minmax(0,1fr), not an implicit auto column: an auto grid column sizes
   to its widest child's min-content (up-next row, long title/URL), which
   at 360-412px pushed the stage, title and Subscribe past the right
   edge. Every level below also gets min-width:0 so flex/grid children
   can actually shrink instead of forcing the column wide. */
.layout { display: grid; gap: var(--space-5); grid-template-columns: minmax(0, 1fr);
  min-width: 0; max-width: 100%; }
@media (min-width: 1080px) { .layout { grid-template-columns: minmax(0, 1fr) 380px; } }
.main, .upnext { min-width: 0; max-width: 100%; }
.stage { border-radius: var(--radius-l); overflow: hidden; padding: 0; background: #000; position: relative;
  width: 100%; max-width: 100%; min-width: 0; }
.playback-error { position: absolute; inset: auto 12px 12px; padding: var(--space-3) var(--space-4);
  max-width: calc(100% - 24px);
  border-radius: var(--radius-m); background: color-mix(in srgb, #000 72%, transparent); color: #fff; }
.playback-error p { margin: 0 0 var(--space-3); overflow-wrap: anywhere; }
/* Long stream labels ("Try next stream (now: ...)") wrap inside the pill. */
.playback-error .btn { white-space: normal; text-align: center; overflow-wrap: anywhere; }
.playback-loading { position: absolute; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: var(--space-3);
  background: color-mix(in srgb, #000 45%, transparent); color: #fff;
  font-size: var(--text-s); pointer-events: none; text-align: center; padding: var(--space-4); }
.playback-loading .spinner { width: 40px; height: 40px; border-radius: 50%;
  border: 4px solid color-mix(in srgb, #fff 30%, transparent);
  border-top-color: #fff; animation: tubora-spin 0.9s linear infinite; }
@keyframes tubora-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .playback-loading .spinner { animation: none; }
}
/* The native overlay is positioned from this element's rect (clamped to
   the viewport in nativeBoundsForRect), so the rect itself must fit. */
video { width: 100%; max-width: 100%; min-width: 0; aspect-ratio: 16/9; display: block; background: #000; }
video.hidden { height: 0; aspect-ratio: auto; }
.native-controls { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap;
  margin-top: var(--space-3); padding: 6px 10px; border-radius: var(--radius-l);
  min-width: 0; max-width: 100%; }
.native-controls input[type='range'] { flex: 1 1 140px; min-width: 0; accent-color: var(--accent); height: 36px; }
.native-controls .time { font-variant-numeric: tabular-nums; min-width: 38px; text-align: center; flex: none; }
.native-controls .on { color: var(--accent); }
@media (max-width: 560px) {
  .native-controls { gap: 4px; padding: 6px; }
  .native-controls .time { min-width: 32px; }
  .native-controls .icon-btn { width: 38px; height: 38px; }
  /* Scrubber gets its own full-width row; buttons/times share row one. */
  .native-controls input[type='range'] { order: 10; flex-basis: 100%; }
}
.stream-label { margin: var(--space-2) 2px 0; overflow-wrap: anywhere; }
.preview-art { width: 100%; max-width: 100%; aspect-ratio: 16/9; object-fit: cover; }

/* Fullscreen: video behind the transparent WebView (native) or filling
   the stage (web). Clear the whole ancestor chain — index.html paints
   html,body opaque, which would cover the native video (Shorts bug). */
:global(html.tubora-fullscreen) { background: transparent; }
:global(html.tubora-fullscreen body) { background: transparent; overflow: hidden; }
:global(html.tubora-fullscreen body::before) { display: none; }
:global(html.tubora-fullscreen #app) { background: transparent; }
:global(html.tubora-fullscreen .content) { background: transparent; }
:global(html.tubora-fullscreen) .watch { padding: 0; max-width: none; }
:global(html.tubora-fullscreen) .stage {
  position: fixed; inset: 0; z-index: 90; border-radius: 0; background: #000; }
:global(html.tubora-fullscreen) .stage.is-native { background: transparent; }
/* Native placeholder (poster) must not paint over the behind video. */
:global(html.tubora-fullscreen) .stage.is-native video { visibility: hidden; }
:global(html.tubora-fullscreen) .stage video {
  width: 100%; height: 100%; aspect-ratio: auto; object-fit: contain; }
:global(html.tubora-fullscreen) .native-controls,
:global(html.tubora-fullscreen) .stream-label { display: none; }
.fs-bar { position: fixed; z-index: 95; left: 12px; right: 12px;
  bottom: calc(12px + var(--safe-bottom));
  display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap;
  padding: 8px 12px; border-radius: var(--radius-l); color: #fff;
  background: rgba(10,14,22,.55); backdrop-filter: blur(14px);
  transition: opacity .25s var(--ease), transform .25s var(--ease); }
.fs-bar.controls-hidden { opacity: 0; pointer-events: none; transform: translateY(10px); }
.fs-bar input[type='range'] { flex: 1 1 140px; min-width: 0; accent-color: var(--accent); height: 36px; }
.fs-bar .time { font-variant-numeric: tabular-nums; min-width: 38px; text-align: center; flex: none; }
@media (max-width: 560px) {
  .fs-bar { gap: 4px; padding: 6px; }
  .fs-bar .time { min-width: 32px; }
  .fs-bar input[type='range'] { order: 10; flex-basis: 100%; }
}
.audio-art { width: 100%; max-width: 100%; aspect-ratio: 16/9; object-fit: cover; }
.title { font-size: var(--text-l); margin: var(--space-4) 0 var(--space-2); overflow-wrap: anywhere; }
/* Channel / views shrink and wrap; Subscribe keeps its full label and
   wraps to its own line rather than being clipped off the right edge. */
.meta .chan { font-weight: 700; min-width: 0; overflow-wrap: anywhere; }
.chan:hover { color: var(--accent); }
.meta .btn { flex: none; white-space: nowrap; }
.actions { margin: var(--space-3) 0 var(--space-4); } .note { cursor: default; }
/* Action chips wrap their text inside the pill if one is wider than the
   row (e.g. caption-track count at larger text sizes). */
.actions .chip { white-space: normal; text-align: center; overflow-wrap: anywhere; }
.desc { min-width: 0; max-width: 100%; }
.desc p { white-space: pre-wrap; margin: 0; overflow-wrap: anywhere; word-break: break-word; }
.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.more { color: var(--accent); font-weight: 700; padding: 6px 0 0; }
.comments-button { display: block; width: 100%; max-width: 100%; min-width: 0; text-align: left; margin-top: var(--space-4);
  transition: transform .15s var(--ease), background .15s; }
.comments-button:active { transform: scale(.99); }
.cb-head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.cb-head strong { min-width: 0; overflow-wrap: anywhere; }
.cb-preview, .cb-skeleton { display: flex; gap: var(--space-3); align-items: flex-start; margin-top: var(--space-3); min-width: 0; max-width: 100%; }
.cb-avatar { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; flex: none; }
.cb-fallback { display: grid; place-items: center; background: var(--glass-tint-strong); color: var(--ink-2); }
.cb-text { display: grid; gap: 1px; min-width: 0; }
.cb-text strong { overflow-wrap: anywhere; }
.cb-body { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  overflow-wrap: anywhere; color: var(--ink-2); }
.cb-empty { display: block; margin-top: var(--space-2); overflow-wrap: anywhere; }
.cb-skel-avatar { width: 32px; height: 32px; border-radius: 50%; flex: none; }
.cb-skel-line { height: 16px; flex: 1; min-width: 0; align-self: center; }
.stack { display: grid; gap: var(--space-4); grid-template-columns: minmax(0, 1fr); min-width: 0; max-width: 100%; }
.pick { width: 100%; max-width: 100%; text-align: left; font-weight: 600; }
.pick span { overflow-wrap: anywhere; }
/* Playlist sheet: input shrinks (or the row wraps) instead of pushing
   Create off the sheet's right edge. */
form.row { flex-wrap: wrap; }
form.row .field { flex: 1 1 160px; min-width: 0; }
form.row .btn { flex: none; }
</style>
