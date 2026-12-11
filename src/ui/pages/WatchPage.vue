<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { CommentItem, VideoDetails } from '@/core/types';
import { attachPlayer, svcComments, svcVideo } from '@/stores/services';
import { buildPlaybackCandidates, type PlaybackCandidate } from '@/core/playback';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import { fmtViews } from '../format';
import VideoCard from '../components/VideoCard.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';
import SheetModal from '../components/SheetModal.vue';
import EmptyState from '../components/EmptyState.vue';

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const player = usePlayerStore();
const settings = useSettingsStore();
const session = useSessionStore();

const details = ref<VideoDetails | null>(null);
const comments = ref<CommentItem[]>([]);
const commentsState = ref<'idle' | 'loading' | 'error' | 'done'>('idle');
const loading = ref(true);
const error = ref<unknown>(null);
const videoEl = ref<HTMLVideoElement | null>(null);
const showDesc = ref(false);
const playlistSheet = ref(false);
const newPlaylist = ref('');
const audioOnly = ref(settings.settings.audioOnlyDefault);
const playbackError = ref<string | null>(null);
const streamLabel = ref('');
let saveTimer: ReturnType<typeof setInterval> | null = null;
let attachedForId = '';
let candidateCursor = 0;

const summary = computed(() => details.value ? { ...details.value } : null);
const candidates = computed<PlaybackCandidate[]>(() => {
  const d = details.value; if (!d) return [];
  const nativeHls = Boolean(d.hlsManifestUrl) && Boolean(videoEl.value)
    && videoEl.value!.canPlayType('application/vnd.apple.mpegurl') !== '';
  return buildPlaybackCandidates(d, { audioOnly: audioOnly.value, nativeHls });
});

async function load() {
  const id = String(route.params.id);
  loading.value = true; error.value = null; details.value = null; comments.value = []; commentsState.value = 'idle';
  playbackError.value = null; streamLabel.value = ''; attachedForId = ''; candidateCursor = 0;
  try {
    details.value = await svcVideo(id);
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
  try { comments.value = await svcComments(id); commentsState.value = 'done'; }
  catch { commentsState.value = 'error'; }
}
// Watch BOTH details and the element: the old watch(details) fired while
// the skeleton was still up (videoEl null) and never re-ran once the
// <video> rendered, so no src was ever set and the player sat at 0:00.
watch([details, videoEl], async ([d, el]) => {
  if (!d || !el || attachedForId === d.id) return;
  attachedForId = d.id;
  const attached = await attachPlayer(el, d, { audioOnly: audioOnly.value });
  if (!attached) {
    // PlayerController unavailable or every candidate failed: walk the
    // candidate list directly so the user still gets playback or an
    // honest error with a next-stream retry.
    tryNextCandidate(true);
    return;
  }
  el.play().catch(() => { /* autoplay policy: user presses play */ });
});
function onPlaybackStatus(e: Event) {
  const detail = (e as CustomEvent<{ error: string | null; candidateLabel: string | null }>).detail;
  playbackError.value = detail?.error ?? null;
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
  playbackError.value = null;
  attachedForId = '';
  await nextTick();
  if (details.value && videoEl.value) {
    attachedForId = details.value.id;
    const attached = await attachPlayer(videoEl.value, details.value, { audioOnly: audioOnly.value });
    if (!attached) tryNextCandidate(true);
    else videoEl.value.play().catch(() => undefined);
  }
}
function toggleAudioOnly() {
  audioOnly.value = !audioOnly.value;
  player.audioOnly = audioOnly.value;
  // Actually switch streams (audio candidate <-> video candidate),
  // keeping position, instead of only hiding the picture.
  candidateCursor = 0;
  void nextTick(() => tryNextCandidate(true));
}
function onTime() {
  const el = videoEl.value; if (!el) return;
  player.positionSec = el.currentTime;
  player.durationSec = (Number.isFinite(el.duration) && el.duration > 0)
    ? el.duration : details.value?.durationSec || player.durationSec || 0;
}
function onVideoError() {
  // Candidate fallthrough inside PlayerController handles load-time
  // errors; this catches post-load failures for the overlay UI.
  if (!playbackError.value && videoEl.value?.error) {
    playbackError.value = 'This stream stopped working. Try the next stream or retry.';
  }
}
function persistPosition() {
  const d = details.value, el = videoEl.value;
  if (!d || !el || el.currentTime < 5) return;
  library.recordHistory({ videoId: d.id, title: d.title, channelName: d.channelName, thumbnail: d.thumbnail,
    positionSec: el.currentTime, durationSec: el.duration || d.durationSec, watchedAt: Date.now() });
}
function onEnded() {
  persistPosition();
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
watch(() => route.params.id, load);
onMounted(() => { load(); saveTimer = setInterval(persistPosition, 10000); });
onBeforeUnmount(() => { persistPosition(); if (saveTimer) clearInterval(saveTimer); });
</script>
<template>
  <div class="page watch">
    <SkeletonGrid
      v-if="loading"
      :count="4"
    />
    <ErrorSurface
      v-else-if="error"
      :error="error"
      title="Video didn’t load"
      fallback-label="Back to Home"
      @retry="load"
      @fallback="router.push('/')"
    />
    <template v-else-if="details">
      <div class="layout">
        <div class="main">
          <div class="stage glass">
            <img
              v-if="audioOnly"
              :src="details.thumbnail"
              alt=""
              class="audio-art"
            >
            <video
              ref="videoEl"
              :poster="details.thumbnail"
              controls
              playsinline
              :class="{ hidden: audioOnly }"
              @timeupdate="onTime"
              @loadedmetadata="onTime"
              @play="player.playing = true"
              @pause="player.playing = false; persistPosition()"
              @ended="onEnded"
              @error="onVideoError"
              @tubora:playback-status="onPlaybackStatus"
            />
            <div
              v-if="playbackError"
              class="playback-error"
              role="alert"
            >
              <p>{{ playbackError }}</p>
              <div class="row wrap">
                <button
                  class="btn btn-primary"
                  @click="retryPlayback"
                >
                  Retry playback
                </button>
                <button
                  v-if="candidates.length > 1"
                  class="btn btn-ghost"
                  @click="tryNextCandidate()"
                >
                  Try next stream{{ streamLabel ? ` (now: ${streamLabel})` : '' }}
                </button>
              </div>
            </div>
          </div>
          <h1 class="title">
            {{ details.title }}
          </h1>
          <div class="row wrap meta">
            <RouterLink
              v-if="details.channelId"
              :to="`/channel/${details.channelId}`"
              class="chan"
            >{{ details.channelName }}</RouterLink>
            <span class="muted small">{{ [fmtViews(details.viewCount), details.publishedText].filter(Boolean).join(' · ') }}</span>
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
            <button
              class="chip"
              :aria-pressed="audioOnly"
              @click="toggleAudioOnly"
            >
              ♪ Audio only
            </button>
            <button
              class="chip"
              :aria-pressed="library.inWatchLater(details.id)"
              @click="summary && session.toast(library.toggleWatchLater(summary) ? 'Saved to Watch Later' : 'Removed from Watch Later', 'ok')"
            >
              ◷ Watch Later
            </button>
            <button
              class="chip"
              @click="playlistSheet = true"
            >
              ＋ Playlist
            </button>
            <button
              class="chip"
              @click="summary && (player.enqueue(summary), session.toast('Added to queue', 'ok'))"
            >
              ☰ Queue
            </button>
            <button
              class="chip"
              @click="download"
            >
              ⬇ Download
            </button>
            <span
              v-if="settings.settings.sponsorBlock"
              class="chip note"
              title="SponsorBlock segments are skipped automatically when available"
            >⛨ SponsorBlock on</span>
            <span
              v-if="details.captions.length"
              class="chip note"
            >{{ details.captions.length }} caption track{{ details.captions.length === 1 ? '' : 's' }}</span>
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

          <section class="comments">
            <h2 class="section-title">
              Comments
            </h2>
            <SkeletonGrid
              v-if="commentsState === 'loading'"
              :count="3"
              rows
            />
            <EmptyState
              v-else-if="commentsState === 'error'"
              title="Comments didn’t load"
              body="The video still plays — comments come through a separate route that failed this time."
            >
              <button
                class="btn btn-ghost"
                @click="loadComments(details.id)"
              >
                Retry comments
              </button>
            </EmptyState>
            <EmptyState
              v-else-if="!comments.length"
              title="No comments"
              body="Either comments are off for this video or none were returned."
            />
            <article
              v-for="c in comments"
              :key="c.id"
              class="comment"
            >
              <img
                v-if="c.avatar"
                :src="c.avatar"
                alt=""
                class="c-avatar"
                loading="lazy"
              >
              <div>
                <div class="small">
                  <strong>{{ c.author }}</strong> <span class="muted">{{ c.publishedText }}</span>
                </div>
                <p>{{ c.text }}</p>
                <div
                  v-if="c.likeText"
                  class="muted small"
                >
                  ♥ {{ c.likeText }}
                </div>
              </div>
            </article>
          </section>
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
.watch { max-width: 1500px; }
.layout { display: grid; gap: var(--space-5); }
@media (min-width: 1080px) { .layout { grid-template-columns: minmax(0, 1fr) 380px; } }
.stage { border-radius: var(--radius-l); overflow: hidden; padding: 0; background: #000; position: relative; }
.playback-error { position: absolute; inset: auto 12px 12px; padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-m); background: color-mix(in srgb, #000 72%, transparent); color: #fff; }
.playback-error p { margin: 0 0 var(--space-3); overflow-wrap: anywhere; }
video { width: 100%; aspect-ratio: 16/9; display: block; background: #000; }
video.hidden { height: 0; aspect-ratio: auto; }
.audio-art { width: 100%; aspect-ratio: 16/9; object-fit: cover; }
.title { font-size: var(--text-l); margin: var(--space-4) 0 var(--space-2); }
.chan { font-weight: 700; } .chan:hover { color: var(--accent); }
.actions { margin: var(--space-3) 0 var(--space-4); } .note { cursor: default; }
.desc p { white-space: pre-wrap; margin: 0; overflow-wrap: anywhere; }
.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.more { color: var(--accent); font-weight: 700; padding: 6px 0 0; }
.comment { display: flex; gap: var(--space-3); padding: var(--space-3) 0; border-bottom: 1px solid var(--glass-border); }
.comment p { margin: 2px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.c-avatar { width: 38px; height: 38px; border-radius: 50%; object-fit: cover; flex: none; }
.stack { display: grid; gap: var(--space-4); }
.pick { width: 100%; text-align: left; font-weight: 600; }
</style>
