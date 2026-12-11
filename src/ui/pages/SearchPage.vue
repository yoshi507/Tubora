<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { ChannelSummary, VideoSummary } from '@/core/types';
import { INTEREST_SUGGESTIONS } from '@/core/homeFeed';
import { getCached, setCached } from '@/core/resultCache';
import { createDebouncer, fetchSuggestions } from '@/core/searchSuggestions';
import { svcSearch, type SearchFilters } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { useSettingsStore } from '@/stores/settings';
import VideoCard from '../components/VideoCard.vue';
import ChannelCard from '../components/ChannelCard.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';
import AppIcon from '../components/AppIcon.vue';

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const settings = useSettingsStore();
const query = ref(typeof route.query.q === 'string' ? route.query.q : '');
const videos = ref<VideoSummary[]>([]);
const channels = ref<ChannelSummary[]>([]);
const loading = ref(false); // first load, nothing to show yet -> skeleton
const refreshing = ref(false); // cached results on screen, fresh copy loading
const error = ref<unknown>(null);
const searched = ref(false);
const filters = ref<Required<SearchFilters>>({ type: 'all', sort: 'relevance', duration: 'any' });
const inputEl = ref<HTMLInputElement | null>(null);
/* Render cap: painting hundreds of cards at once janks the WebView;
   show the first 30 and let the user expand in place. */
const SEARCH_RENDER_CAP = 30;
const renderLimit = ref(SEARCH_RENDER_CAP);
const visibleVideos = computed(() => videos.value.slice(0, renderLimit.value));
const visibleChannels = computed(() => channels.value.slice(0, renderLimit.value));

/* ------------------------- suggestions panel ------------------------- */
const panelOpen = ref(false);
const suggestions = ref<string[]>([]);
const activeIndex = ref(-1);
let suggestAbort: AbortController | null = null;
let suggestToken = 0;

interface SuggestionRow { label: string; kind: 'history' | 'suggestion' | 'interest' }
const rows = computed<SuggestionRow[]>(() => {
  const q = query.value.trim().toLowerCase();
  const seen = new Set<string>();
  const out: SuggestionRow[] = [];
  const push = (label: string, kind: SuggestionRow['kind']) => {
    const key = label.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push({ label, kind }); }
  };
  // History is instant and local: always first.
  const history = library.searchHistory
    .filter((h) => !q || h.toLowerCase().includes(q))
    .slice(0, 10);
  for (const h of history) push(h, 'history');
  if (q) {
    for (const s of suggestions.value) push(s, 'suggestion');
  } else {
    const interests = settings.settings.interests.length
      ? settings.settings.interests
      : INTEREST_SUGGESTIONS.slice(0, 8);
    for (const term of interests) push(term, 'interest');
  }
  return out.slice(0, 12);
});

const debouncedSuggest = createDebouncer((q: string) => {
  const token = ++suggestToken;
  suggestAbort?.abort();
  suggestAbort = new AbortController();
  void fetchSuggestions(q, {
    signal: suggestAbort.signal,
    invidiousInstances: settings.settings.invidiousInstances,
    pipedInstances: settings.settings.pipedInstances,
  }).then((result) => {
    // Ignore stale replies: the user has typed (or submitted) since.
    if (token === suggestToken && query.value.trim() === q) suggestions.value = result;
  });
}, 150);

function onInput() {
  panelOpen.value = true;
  activeIndex.value = -1;
  const q = query.value.trim();
  if (!q) {
    debouncedSuggest.cancel();
    suggestToken++;
    suggestAbort?.abort();
    suggestions.value = [];
    return;
  }
  debouncedSuggest.schedule(q);
}
function onFocus() { panelOpen.value = true; }
function onBlur() { panelOpen.value = false; activeIndex.value = -1; }
function pick(term: string) {
  query.value = term;
  panelOpen.value = false;
  submit();
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!rows.value.length) return;
    e.preventDefault();
    panelOpen.value = true;
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    activeIndex.value = (activeIndex.value + delta + rows.value.length) % rows.value.length;
  } else if (e.key === 'Escape') {
    panelOpen.value = false;
    activeIndex.value = -1;
  } else if (e.key === 'Enter' && panelOpen.value && activeIndex.value >= 0) {
    e.preventDefault();
    pick(rows.value[activeIndex.value].label);
  }
}
onBeforeUnmount(() => {
  debouncedSuggest.cancel();
  suggestAbort?.abort();
});

/* ------------------------------ searching ----------------------------- */
interface CachedSearch { videos: VideoSummary[]; channels: ChannelSummary[] }
/** Younger than this, cached results are shown without revalidating. */
const SEARCH_FRESH_MS = 30_000;
let runToken = 0;

async function run() {
  const q = query.value.trim();
  if (!q) return;
  renderLimit.value = SEARCH_RENDER_CAP;
  const token = ++runToken;
  searched.value = true;
  error.value = null;
  library.rememberSearch(q);
  const cacheKey = `search:${q.toLowerCase()}|${filters.value.type}|${filters.value.sort}|${filters.value.duration}`;
  const cached = getCached<CachedSearch>(cacheKey, SEARCH_FRESH_MS);
  if (cached && (cached.value.videos.length || cached.value.channels.length)) {
    // Stale-while-revalidate: paint instantly, refresh underneath.
    videos.value = cached.value.videos;
    channels.value = cached.value.channels;
    loading.value = false;
    if (cached.fresh) { refreshing.value = false; return; }
    refreshing.value = true;
  } else {
    loading.value = true;
    refreshing.value = false;
  }
  try {
    const r = await svcSearch(q, filters.value);
    if (token !== runToken) return; // a newer search superseded this one
    videos.value = r.videos; channels.value = r.channels;
    if (r.videos.length || r.channels.length) {
      setCached<CachedSearch>(cacheKey, { videos: r.videos, channels: r.channels });
    }
  } catch (e) {
    if (token !== runToken) return;
    // Keep cached results on screen rather than replacing them with an error.
    if (!videos.value.length && !channels.value.length) error.value = e;
  } finally {
    if (token === runToken) { loading.value = false; refreshing.value = false; }
  }
}
function submit() {
  panelOpen.value = false;
  activeIndex.value = -1;
  debouncedSuggest.cancel();
  suggestToken++;
  suggestAbort?.abort();
  router.replace({ path: '/search', query: { q: query.value.trim() } });
  void run();
}
watch(() => route.query.q, (q) => {
  if (typeof q === 'string' && q && q !== query.value) { query.value = q; void run(); }
});
onMounted(() => {
  if (query.value) void run();
  else void nextTick(() => inputEl.value?.focus({ preventScroll: true }));
});
</script>
<template>
  <div class="page">
    <h1>Search</h1>
    <form
      class="row wrap search-form"
      role="search"
      @submit.prevent="submit"
    >
      <div class="search-wrap grow">
        <input
          ref="inputEl"
          v-model="query"
          class="field"
          type="search"
          placeholder="Search videos and channels…"
          aria-label="Search query"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          enterkeyhint="search"
          role="combobox"
          aria-autocomplete="list"
          :aria-expanded="panelOpen && rows.length > 0"
          :aria-activedescendant="activeIndex >= 0 ? `sugg-${activeIndex}` : undefined"
          @input="onInput"
          @focus="onFocus"
          @blur="onBlur"
          @keydown="onKeydown"
        >
        <div
          v-if="panelOpen && rows.length"
          class="glass glass-card sugg-panel"
          role="listbox"
          aria-label="Search suggestions"
        >
          <button
            v-for="(row, i) in rows"
            :id="`sugg-${i}`"
            :key="`${row.kind}:${row.label}`"
            type="button"
            class="sugg-row"
            :class="{ active: i === activeIndex }"
            role="option"
            :aria-selected="i === activeIndex"
            @mousedown.prevent="pick(row.label)"
            @mouseenter="activeIndex = i"
          >
            <span
              class="sugg-icon"
              aria-hidden="true"
            ><AppIcon :name="row.kind === 'history' ? 'history' : row.kind === 'interest' ? 'sparkles' : 'search'" :size="18" /></span>
            <span class="sugg-label">{{ row.label }}</span>
          </button>
          <div
            v-if="library.searchHistory.length && !query.trim()"
            class="sugg-foot"
          >
            <button
              type="button"
              class="chip"
              @mousedown.prevent="library.clearSearchHistory()"
            >
              Clear recent searches
            </button>
          </div>
        </div>
      </div>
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
      <span
        v-if="refreshing"
        class="muted small"
        role="status"
      >Updating…</span>
    </div>

    <template v-if="!searched">
      <EmptyState
        title="Search anything"
        icon="search"
        body="Recent searches and suggestions appear as you type — they stay on this device."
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
            v-for="c in visibleChannels"
            :key="c.id"
            :channel="c"
          />
        </div>
        <button
          v-if="channels.length > renderLimit && !videos.length"
          class="btn btn-ghost show-more"
          @click="renderLimit += SEARCH_RENDER_CAP"
        >
          Show more
        </button>
      </template>
      <template v-if="videos.length && filters.type !== 'channel'">
        <h2 class="section-title">
          Videos
        </h2>
        <div class="grid">
          <VideoCard
            v-for="v in visibleVideos"
            :key="v.id"
            :video="v"
          />
        </div>
        <button
          v-if="videos.length > renderLimit || channels.length > renderLimit"
          class="btn btn-ghost show-more"
          @click="renderLimit += SEARCH_RENDER_CAP"
        >
          Show more
        </button>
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
.show-more { margin-top: var(--space-4); }
.grow { flex: 1; min-width: 200px; } .filters { margin: var(--space-4) 0; }
.sel { width: auto; } .chan-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
.search-form { align-items: flex-start; }
.search-wrap { position: relative; }
.search-wrap .field { width: 100%; }
.sugg-panel {
  position: absolute; top: calc(100% + 8px); left: 0; right: 0; z-index: 40;
  padding: var(--space-2); display: grid; gap: 2px;
  max-height: min(60dvh, 480px); overflow-y: auto;
}
.sugg-row {
  display: flex; align-items: center; gap: var(--space-3); text-align: left;
  min-height: 44px; padding: 0 var(--space-3); border-radius: var(--radius-m);
  font-weight: 600;
}
.sugg-row.active, .sugg-row:hover { background: var(--glass-tint-strong); }
.sugg-icon { color: var(--ink-3); flex: none; display: grid; place-items: center; }
.sugg-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sugg-foot { padding: var(--space-2) var(--space-3) var(--space-1); }
</style>
