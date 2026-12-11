<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { ChannelSummary, VideoSummary } from '@/core/types';
import { svcSearch, type SearchFilters } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import VideoCard from '../components/VideoCard.vue';
import ChannelCard from '../components/ChannelCard.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const query = ref(typeof route.query.q === 'string' ? route.query.q : '');
const videos = ref<VideoSummary[]>([]);
const channels = ref<ChannelSummary[]>([]);
const loading = ref(false);
const error = ref<unknown>(null);
const searched = ref(false);
const filters = ref<Required<SearchFilters>>({ type: 'all', sort: 'relevance', duration: 'any' });

async function run() {
  const q = query.value.trim();
  if (!q) return;
  loading.value = true; error.value = null; searched.value = true;
  library.rememberSearch(q);
  try {
    const r = await svcSearch(q, filters.value);
    videos.value = r.videos; channels.value = r.channels;
  } catch (e) { error.value = e; videos.value = []; channels.value = []; }
  finally { loading.value = false; }
}
function submit() { router.replace({ path: '/search', query: { q: query.value.trim() } }); run(); }
watch(() => route.query.q, (q) => { if (typeof q === 'string' && q !== query.value) { query.value = q; run(); } });
onMounted(() => { if (query.value) run(); });
</script>
<template>
  <div class="page">
    <h1>Search</h1>
    <form
      class="row wrap"
      role="search"
      @submit.prevent="submit"
    >
      <input
        v-model="query"
        class="field grow"
        type="search"
        placeholder="Search videos and channels…"
        aria-label="Search query"
        autofocus
      >
      <button
        class="btn btn-primary"
        type="submit"
      >
        Search
      </button>
    </form>
    <div
      class="row wrap filters"
      aria-label="Search filters"
    >
      <div
        class="segmented"
        aria-label="Result type"
      >
        <button
          v-for="t in (['all', 'video', 'channel'] as const)"
          :key="t"
          :aria-pressed="filters.type === t"
          @click="filters.type = t; searched && run()"
        >
          {{ t === 'all' ? 'All' : t === 'video' ? 'Videos' : 'Channels' }}
        </button>
      </div>
      <select
        v-model="filters.sort"
        class="field sel"
        aria-label="Sort by"
        @change="searched && run()"
      >
        <option value="relevance">
          Most relevant
        </option><option value="date">
          Newest first
        </option><option value="views">
          Most viewed
        </option>
      </select>
      <select
        v-model="filters.duration"
        class="field sel"
        aria-label="Duration"
        @change="searched && run()"
      >
        <option value="any">
          Any length
        </option><option value="short">
          Under 4 min
        </option>
        <option value="medium">
          4–20 min
        </option><option value="long">
          Over 20 min
        </option>
      </select>
    </div>

    <template v-if="!searched">
      <template v-if="library.searchHistory.length">
        <h2 class="section-title">
          Recent searches
          <button
            class="chip"
            @click="library.clearSearchHistory()"
          >
            Clear
          </button>
        </h2>
        <div class="row wrap">
          <button
            v-for="h in library.searchHistory"
            :key="h"
            class="chip"
            @click="query = h; submit()"
          >
            {{ h }}
          </button>
        </div>
      </template>
      <EmptyState
        v-else
        title="Search anything"
        icon="⌕"
        body="Results come through Tubora’s privacy routes — no account and no search history leaves this device."
      />
    </template>
    <SkeletonGrid v-else-if="loading" />
    <ErrorSurface
      v-else-if="error"
      :error="error"
      title="Search didn’t work"
      @retry="run"
    />
    <template v-else>
      <template v-if="channels.length && filters.type !== 'video'">
        <h2 class="section-title">
          Channels
        </h2>
        <div class="grid chan-grid">
          <ChannelCard
            v-for="c in channels"
            :key="c.id"
            :channel="c"
          />
        </div>
      </template>
      <template v-if="videos.length && filters.type !== 'channel'">
        <h2 class="section-title">
          Videos
        </h2>
        <div class="grid">
          <VideoCard
            v-for="v in videos"
            :key="v.id"
            :video="v"
          />
        </div>
      </template>
      <EmptyState
        v-if="!videos.length && !channels.length"
        title="No results"
        :body="`Nothing came back for “${query}”. Try different words, or check Settings → Instances.`"
      >
        <button
          class="btn btn-ghost"
          @click="router.push('/settings')"
        >
          Check instances
        </button>
      </EmptyState>
    </template>
  </div>
</template>
<style scoped>
.grow { flex: 1; min-width: 200px; } .filters { margin: var(--space-4) 0; }
.sel { width: auto; } .chan-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
</style>
