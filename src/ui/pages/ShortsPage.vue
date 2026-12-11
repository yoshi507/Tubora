<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { svcSearch, svcVideo } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
import { usePlayerStore } from '@/stores/player';
import { initials } from '../format';
import {
  buildShortsFeed,
  loadShortsPrefs,
  needsShortsOnboarding,
  pickShortStream,
  planShortsQueries,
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
  try {
    const { videos, failures, firstError } = await fetchRound();
    if (seq !== loadSeq) return;
    failedQueries.value = failures;
    if (!videos.length && failures > 0 && firstError) {
      error.value = firstError;
      return;
    }
    feed.value = videos;
    if (!videos.length) exhausted.value = true;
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
interface StreamState { status: 'idle' | 'loading' | 'ready' | 'error'; src?: string }
const streamState = reactive(new Map<string, StreamState>());
const streamPromises = new Map<string, Promise<void>>();

function resolveStream(video: VideoSummary): Promise<void> {
  const existing = streamPromises.get(video.id);
  if (existing) return existing;
  const status = streamState.get(video.id)?.status;
  if (status === 'ready' || status === 'error') return Promise.resolve();
  streamState.set(video.id, { status: 'loading' });
  const promise = (async () => {
    try {
      const details = await svcVideo(video.id);
      const src = pickShortStream(details);
      if (!src) throw new Error('No playable stream was returned for this short.');
      streamState.set(video.id, { status: 'ready', src });
    } catch {
      streamState.set(video.id, { status: 'error' });
    } finally {
      streamPromises.delete(video.id);
    }
  })();
  streamPromises.set(video.id, promise);
  return promise;
}
function retryStream(video: VideoSummary) {
  streamState.delete(video.id);
  void resolveStream(video).then(() => playCurrent());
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

async function playCurrent() {
  const video = feed.value[currentIndex.value];
  if (!video || userPaused.value || customising.value) return;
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
  const el = video && videoEls.get(video.id);
  if (!el) return;
  if (el.paused) { userPaused.value = false; void playCurrent(); }
  else { userPaused.value = true; el.pause(); }
}
function setMuted(value: boolean) {
  muted.value = value;
  for (const el of videoEls.values()) el.muted = value;
  persist({ ...prefs.value, muted: value });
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

watch(customising, (open) => {
  if (open) for (const el of videoEls.values()) el.pause();
  else void playCurrent();
});

onMounted(() => {
  player.playing = false;
  addEventListener('keydown', onKey);
  if (!showPicker.value) void loadFeed();
});
onBeforeUnmount(() => {
  removeEventListener('keydown', onKey);
  observer?.disconnect();
  for (const el of videoEls.values()) el.pause();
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
    aria-label="Shorts feed"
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
        ⚙ Customise
      </button>
      <button
        class="chip overlay-chip"
        :aria-label="muted ? 'Unmute' : 'Mute'"
        @click="setMuted(!muted)"
      >
        {{ muted ? '🔇 Sound off' : '🔊 Sound on' }}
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
      <div class="stage">
        <img
          v-if="streamState.get(video.id)?.status !== 'ready'"
          :src="`https://i.ytimg.com/vi/${video.id}/oardefault.jpg`"
          alt=""
          class="poster"
          :loading="index === 0 ? 'eager' : 'lazy'"
          @error="($event.target as HTMLImageElement).src = video.thumbnail"
        >
        <video
          v-if="streamState.get(video.id)?.status === 'ready'"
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
          ▶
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
          <p>This short couldn't be loaded.</p>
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
              Skip ›
            </button>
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
            <span aria-hidden="true">👍</span><span>Like</span>
          </button>
          <button
            class="action"
            :class="{ active: prefs.reactions[video.id] === 'dislike' }"
            :aria-pressed="prefs.reactions[video.id] === 'dislike'"
            aria-label="Dislike"
            @click="react(video, 'dislike')"
          >
            <span aria-hidden="true">👎</span><span>Dislike</span>
          </button>
          <button
            class="action"
            :class="{ active: library.inWatchLater(video.id) }"
            :aria-pressed="library.inWatchLater(video.id)"
            aria-label="Save to Watch Later"
            @click="save(video)"
          >
            <span aria-hidden="true">◷</span><span>Save</span>
          </button>
          <button
            class="action"
            aria-label="Share"
            @click="share(video)"
          >
            <span aria-hidden="true">↗</span><span>Share</span>
          </button>
          <button
            class="action"
            :aria-label="muted ? 'Unmute' : 'Mute'"
            @click="setMuted(!muted)"
          >
            <span aria-hidden="true">{{ muted ? '🔇' : '🔊' }}</span><span>{{ muted ? 'Unmute' : 'Mute' }}</span>
          </button>
        </div>

        <div
          class="progress-track"
          aria-hidden="true"
        >
          <i :style="{ width: `${(progress[video.id] ?? 0) * 100}%` }" />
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
        ↑
      </button>
      <button
        class="step-btn glass"
        aria-label="Next short"
        :disabled="currentIndex >= feed.length - 1 && exhausted"
        @click="goTo(currentIndex + 1)"
      >
        ↓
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
  height: 100dvh; scroll-snap-align: start; scroll-snap-stop: always;
  display: grid; place-items: center;
}
.stage {
  position: relative; width: min(100%, calc(100dvh * 9 / 16), 520px); height: 100%;
  background: #000; overflow: hidden;
}
@media (min-width: 820px) {
  .stage { height: min(100%, 920px); border-radius: var(--radius-l); }
}
.poster, .stage video {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: cover; display: block; background: #000;
}
.big-play {
  position: absolute; inset: 0; margin: auto; width: 76px; height: 76px;
  border-radius: 50%; font-size: 1.8rem; color: #fff;
  background: rgba(10,14,22,.5); backdrop-filter: blur(10px);
  border: 1px solid rgba(255,255,255,.3);
}
.stage-note {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
  color: #fff; text-align: center; padding: var(--space-4);
  background: rgba(10,14,22,.55); border-radius: var(--radius-m); backdrop-filter: blur(12px);
  max-width: calc(100% - 32px);
}
.stage-note p { margin: 0 0 var(--space-3); }
.note-actions { flex-wrap: wrap; justify-content: center; }

.meta {
  position: absolute; z-index: 3; left: 14px; right: 84px;
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 30px);
  color: #fff; text-shadow: 0 1px 8px rgba(0,0,0,.65); pointer-events: none;
}
@media (min-width: 820px) { .meta { bottom: 34px; } }
.meta a { pointer-events: auto; }
.channel { display: flex; align-items: center; gap: 9px; font-weight: 750; margin: 0 0 8px; color: #fff; }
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
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 34px);
  display: grid; gap: 14px; justify-items: center;
}
@media (min-width: 820px) { .rail-actions { bottom: 40px; } }
.action {
  display: grid; justify-items: center; gap: 3px; color: #fff;
  font-size: .72rem; font-weight: 700; text-shadow: 0 1px 6px rgba(0,0,0,.65);
}
.action > span:first-child {
  width: 50px; height: 50px; border-radius: 50%; display: grid; place-items: center;
  font-size: 1.25rem; background: rgba(10,14,22,.5); backdrop-filter: blur(12px);
  border: 1px solid rgba(255,255,255,.22);
}
.action:active > span:first-child { transform: scale(.92); }
.action.active > span:first-child { background: var(--accent); border-color: transparent; }

.progress-track {
  position: absolute; z-index: 4; left: 0; right: 0;
  bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 14px);
  height: 3px; background: rgba(255,255,255,.25);
}
@media (min-width: 820px) { .progress-track { bottom: 0; } }
.progress-track > i { display: block; height: 100%; background: var(--accent); }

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
    width: 52px; height: 52px; border-radius: 50%; font-size: 1.3rem; font-weight: 800;
    display: grid; place-items: center; color: var(--ink);
  }
  .step-btn[disabled] { opacity: .35; pointer-events: none; }
}

.end-card { padding: var(--space-4); }
.end-inner { max-width: 440px; text-align: center; }
.end-inner h2 { margin-top: 0; }
.end-actions { flex-wrap: wrap; justify-content: center; }
</style>
