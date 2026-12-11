<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { svcSearch, svcTrending } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { fmtDuration } from '../format';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const router = useRouter();
const library = useLibraryStore();
const player = usePlayerStore();
const tracks = ref<VideoSummary[]>([]);
const results = ref<VideoSummary[]>([]);
const query = ref('');
const loading = ref(true);
const error = ref<unknown>(null);

async function load() {
  loading.value = true; error.value = null;
  player.setMusicMode(true);
  try { tracks.value = await svcTrending(); }
  catch (e) { error.value = e; } finally { loading.value = false; }
}
async function search() {
  const q = query.value.trim(); if (!q) return;
  loading.value = true; error.value = null;
  try { results.value = (await svcSearch(`${q} audio`, { type: 'video' })).videos; }
  catch (e) { error.value = e; } finally { loading.value = false; }
}
function play(t: VideoSummary, queue: VideoSummary[]) {
  player.play(t, queue, true);
  router.push('/music/player');
}
onMounted(load);
</script>
<template>
  <div class="page">
    <h1>♪ Music</h1>
    <p class="muted intro">
      Audio-first listening. Tap the Tubora wordmark any time to leave music mode.
    </p>
    <form
      class="row search"
      role="search"
      @submit.prevent="search"
    >
      <input
        v-model="query"
        class="field grow"
        type="search"
        placeholder="Search songs, artists, mixes…"
        aria-label="Search music"
      >
      <button
        class="btn btn-primary"
        type="submit"
      >
        Search
      </button>
    </form>

    <template v-if="library.playlists.length">
      <h2 class="section-title">
        Your playlists
      </h2>
      <div class="row wrap">
        <RouterLink
          v-for="p in library.playlists"
          :key="p.id"
          :to="`/playlist/${p.id}`"
          class="chip big"
        >
          ▤ {{ p.title }} · {{ p.videoIds.length }}</RouterLink>
      </div>
    </template>

    <SkeletonGrid
      v-if="loading"
      :count="6"
      rows
    />
    <ErrorSurface
      v-else-if="error"
      :error="error"
      title="Music didn’t load"
      @retry="load"
    />
    <template v-else>
      <template v-if="results.length">
        <h2 class="section-title">
          Results for “{{ query }}”
        </h2>
        <div class="tracks">
          <button
            v-for="t in results"
            :key="t.id"
            class="track glass"
            @click="play(t, results)"
          >
            <img
              :src="t.thumbnail"
              alt=""
              loading="lazy"
            >
            <span class="meta"><span class="t">{{ t.title }}</span><span class="muted small">{{ t.channelName }}</span></span>
            <span class="muted small">{{ fmtDuration(t.durationSec) }}</span><span aria-hidden="true">▶</span>
          </button>
        </div>
      </template>
      <h2 class="section-title">
        Mixes &amp; trending audio
      </h2>
      <div
        v-if="tracks.length"
        class="tracks"
      >
        <button
          v-for="t in tracks"
          :key="t.id"
          class="track glass"
          @click="play(t, tracks)"
        >
          <img
            :src="t.thumbnail"
            alt=""
            loading="lazy"
          >
          <span class="meta"><span class="t">{{ t.title }}</span><span class="muted small">{{ t.channelName }}</span></span>
          <span class="muted small">{{ fmtDuration(t.durationSec) }}</span><span aria-hidden="true">▶</span>
        </button>
      </div>
      <EmptyState
        v-else
        title="No tracks returned"
        icon="♪"
        body="Search above, or play a playlist from your Library as music."
      />
    </template>
  </div>
</template>
<style scoped>
.intro { margin-top: calc(-1 * var(--space-3)); }
.search { margin: var(--space-4) 0; max-width: 640px; } .grow { flex: 1; min-width: 0; }
.big { min-height: 44px; padding: 0 18px; font-size: var(--text-m); }
.tracks { display: grid; gap: var(--space-2); max-width: 860px; }
.track { display: flex; align-items: center; gap: var(--space-3); padding: 8px 14px 8px 8px; border-radius: var(--radius-m); text-align: left; }
.track:hover { background: var(--glass-tint-strong); }
.track img { width: 64px; height: 48px; object-fit: cover; border-radius: 10px; flex: none; }
.meta { display: grid; flex: 1; min-width: 0; }
.t { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
