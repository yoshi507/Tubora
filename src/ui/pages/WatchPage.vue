<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { CommentItem, VideoDetails } from '@/core/types';
import { attachPlayer, svcComments, svcVideo } from '@/stores/services';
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
let saveTimer: ReturnType<typeof setInterval> | null = null;

const summary = computed(() => details.value ? { ...details.value } : null);
const nativeSrc = computed(() => {
  const d = details.value; if (!d) return '';
  const progressive = d.formats.find((f) => f.hasAudio && f.hasVideo) ?? d.formats.find((f) => f.hasAudio);
  return progressive?.url ?? d.hlsManifestUrl ?? '';
});

async function load() {
  const id = String(route.params.id);
  loading.value = true; error.value = null; details.value = null; comments.value = []; commentsState.value = 'idle';
  try {
    details.value = await svcVideo(id);
    player.play(details.value, details.value.related.length ? [details.value, ...details.value.related] : undefined);
    player.audioOnly = audioOnly.value;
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
watch(details, async (d) => {
  if (!d || !videoEl.value) return;
  const attached = await attachPlayer(videoEl.value, d);
  if (!attached && nativeSrc.value) { videoEl.value.src = nativeSrc.value; }
  videoEl.value.play().catch(() => { /* autoplay policy: user presses play */ });
});
function onTime() {
  const el = videoEl.value; if (!el) return;
  player.positionSec = el.currentTime; player.durationSec = el.duration || details.value?.durationSec || 0;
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
              @play="player.playing = true"
              @pause="player.playing = false; persistPosition()"
              @ended="onEnded"
            />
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
              @click="audioOnly = !audioOnly; player.audioOnly = audioOnly"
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
.stage { border-radius: var(--radius-l); overflow: hidden; padding: 0; background: #000; }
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
