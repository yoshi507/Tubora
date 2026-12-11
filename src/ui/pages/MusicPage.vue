<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { dedupeSectionVideos, planMusicSections, withSectionTimeout, type MusicSection } from '@/core/homeFeed';
import { getCached, setCached } from '@/core/resultCache';
import { svcSearch, svcTrending } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { useSettingsStore } from '@/stores/settings';
import { fmtDuration } from '../format';
import EmptyState from '../components/EmptyState.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';
import AppIcon from '../components/AppIcon.vue';

const router = useRouter();
const library = useLibraryStore();
const player = usePlayerStore();
const settings = useSettingsStore();
const query = ref('');

const plan = computed(() => planMusicSections(settings.settings.interests));
interface SectionState { loading: boolean; error: unknown; tracks: VideoSummary[] }
const sections = reactive<Record<string, SectionState>>({});
let generation = 0;

async function fetchSection(section: MusicSection): Promise<VideoSummary[]> {
  if (section.kind === 'interest-music')
    return (await svcSearch(section.query ?? '', { type: 'video' })).videos.slice(0, 10);
  return (await svcTrending()).slice(0, 15);
}
/** Load (or retry) one section; a failure only affects that section. */
const MUSIC_FRESH_MS = 60_000;
async function loadSection(section: MusicSection, gen = generation, force = false) {
  const state = (sections[section.id] ??= { loading: false, error: null, tracks: [] });
  // Cached tracks paint instantly (stale-while-revalidate, like Home);
  // fresh cache skips the network. Previously Music had neither cache
  // nor timeout, so a slow ladder left skeleton cards up indefinitely.
  const cached = getCached<VideoSummary[]>(`music:${section.id}`, MUSIC_FRESH_MS);
  if (cached?.value.length && !state.tracks.length) state.tracks = cached.value;
  if (cached?.fresh && cached.value.length && !force) {
    state.loading = false; state.error = null; return;
  }
  state.loading = true; state.error = null;
  try {
    const tracks = await withSectionTimeout(fetchSection(section));
    if (gen === generation) {
      state.tracks = tracks;
      if (tracks.length) setCached(`music:${section.id}`, tracks);
    }
  } catch (e) {
    if (gen === generation) state.error = e;
  } finally {
    if (gen === generation) state.loading = false;
  }
}
function loadAll() {
  const gen = ++generation;
  for (const section of plan.value) void loadSection(section, gen);
}
watch(() => plan.value.map((s) => s.id).join('|'), loadAll, { immediate: true });

const display = computed<Record<string, VideoSummary[]>>(() => {
  const deduped = dedupeSectionVideos(plan.value.map((s) => sections[s.id]?.tracks ?? []));
  return Object.fromEntries(plan.value.map((s, i) => [s.id, deduped[i]]));
});
const anyLoading = computed(() => plan.value.some((s) => sections[s.id]?.loading));
const anyTracks = computed(() => Object.values(display.value).some((t) => t.length > 0));

const results = ref<VideoSummary[]>([]);
const searchedFor = ref('');
const searching = ref(false);
const searchError = ref<unknown>(null);
async function search() {
  const q = query.value.trim(); if (!q) return;
  searching.value = true; searchError.value = null; searchedFor.value = q;
  try { results.value = (await withSectionTimeout(svcSearch(`${q} audio`, { type: 'video' }))).videos; }
  catch (e) { searchError.value = e; results.value = []; }
  finally { searching.value = false; }
}
function play(t: VideoSummary, queue: VideoSummary[]) {
  player.play(t, queue, true);
  router.push('/music/player');
}
onMounted(() => player.setMusicMode(true));
</script>
<template>
  <div class="page">
    <h1 class="music-title"><AppIcon name="music" :size="30" /> Music</h1>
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
          <AppIcon name="playlist" :size="17" /> {{ p.title }} · {{ p.videoIds.length }}</RouterLink>
      </div>
    </template>

    <template v-if="searchedFor">
      <h2 class="section-title">
        Results for “{{ searchedFor }}”
      </h2>
      <SkeletonGrid
        v-if="searching"
        :count="4"
        rows
      />
      <div
        v-else-if="searchError"
        class="glass glass-card section-error"
      >
        <p class="muted">
          That search didn’t load — your mixes below are unaffected.
        </p>
        <button
          class="btn btn-ghost"
          @click="search"
        >
          Retry search
        </button>
      </div>
      <div
        v-else-if="results.length"
        class="tracks"
      >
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
          <span class="muted small">{{ fmtDuration(t.durationSec) }}</span><AppIcon name="play" :size="18" filled />
        </button>
      </div>
      <p
        v-else
        class="muted"
      >
        No tracks matched “{{ searchedFor }}”. Try another search.
      </p>
    </template>

    <template
      v-for="section in plan"
      :key="section.id"
    >
      <template v-if="sections[section.id]?.loading && !display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <SkeletonGrid
          :count="4"
          rows
        />
      </template>
      <template v-else-if="sections[section.id]?.error && !display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="glass glass-card section-error">
          <p class="muted">
            Couldn’t load this section right now — the rest of Music still works.
          </p>
          <button
            class="btn btn-ghost"
            @click="loadSection(section, generation, true)"
          >
            Retry
          </button>
        </div>
      </template>
      <template v-else-if="display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="tracks">
          <button
            v-for="t in display[section.id]"
            :key="t.id"
            class="track glass"
            @click="play(t, display[section.id])"
          >
            <img
              :src="t.thumbnail"
              alt=""
              loading="lazy"
            >
            <span class="meta"><span class="t">{{ t.title }}</span><span class="muted small">{{ t.channelName }}</span></span>
            <span class="muted small">{{ fmtDuration(t.durationSec) }}</span><AppIcon name="play" :size="18" filled />
          </button>
        </div>
      </template>
    </template>

    <EmptyState
      v-if="!anyLoading && !anyTracks && !results.length"
      title="No tracks loaded yet"
      icon="music"
      body="Search above, play a playlist from your Library as music, or pick interests on the homepage so Music can build sections around them."
    >
      <button
        class="btn btn-primary"
        @click="loadAll"
      >
        Try again
      </button>
      <button
        class="btn btn-ghost"
        @click="router.push('/')"
      >
        Pick interests
      </button>
    </EmptyState>
  </div>
</template>
<style scoped>
.music-title { display: flex; align-items: center; gap: var(--space-2); }
.intro { margin-top: calc(-1 * var(--space-3)); }
.search { margin: var(--space-4) 0; max-width: 640px; } .grow { flex: 1; min-width: 0; }
.big { min-height: 44px; padding: 0 18px; font-size: var(--text-m); }
.tracks { display: grid; gap: var(--space-2); max-width: 860px; }
.track { display: flex; align-items: center; gap: var(--space-3); padding: 8px 14px 8px 8px; border-radius: var(--radius-m); text-align: left; }
.track:hover { background: var(--glass-tint-strong); }
.track img { width: 64px; height: 48px; object-fit: cover; border-radius: 10px; flex: none; }
.meta { display: grid; flex: 1; min-width: 0; }
.t { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.section-error { display: flex; align-items: center; gap: var(--space-4); flex-wrap: wrap; max-width: 860px; }
.section-error p { margin: 0; flex: 1; min-width: 200px; }
</style>
