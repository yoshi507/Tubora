<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { svcSubscriptionFeed } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import VideoCard from '../components/VideoCard.vue';
import ChannelCard from '../components/ChannelCard.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const library = useLibraryStore();
const router = useRouter();
const tab = ref<'latest' | 'channels' | 'live' | 'posts'>('latest');
const latest = ref<VideoSummary[]>([]);
const loading = ref(false);
const error = ref<unknown>(null);
const live = computed(() => latest.value.filter((v) => v.isLive));
const videos = computed(() => latest.value.filter((v) => !v.isLive));
/* Render cap (perf): first 48 cards, expand in place. */
const SUBS_RENDER_CAP = 48;
const renderLimit = ref(SUBS_RENDER_CAP);
const visibleVideos = computed(() => videos.value.slice(0, renderLimit.value));
const visibleLive = computed(() => live.value.slice(0, renderLimit.value));
const visibleChannels = computed(
  () => library.subscriptions.slice(0, renderLimit.value));
function setTab(t: typeof tab.value) {
  tab.value = t;
  renderLimit.value = SUBS_RENDER_CAP;
}

async function load() {
  if (!library.subscriptions.length) return;
  loading.value = true; error.value = null;
  try { latest.value = await svcSubscriptionFeed(library.subscriptions.map((c) => c.id)); }
  catch (e) { error.value = e; } finally { loading.value = false; }
}
onMounted(load);
</script>
<template>
  <div class="page">
    <h1>Subscriptions</h1>
    <EmptyState
      v-if="!library.subscriptions.length"
      title="No subscriptions yet"
      icon="subscriptions"
      body="Channels you subscribe to live on this device only. Find some via search, or import an existing list in Settings."
    >
      <button
        class="btn btn-primary"
        @click="router.push('/search')"
      >
        Find channels
      </button>
      <button
        class="btn btn-ghost"
        @click="router.push('/settings')"
      >
        Import
      </button>
    </EmptyState>
    <template v-else>
      <div
        class="segmented tabs"
        role="tablist"
        aria-label="Subscription views"
      >
        <button
          v-for="t in (['latest', 'channels', 'live', 'posts'] as const)"
          :key="t"
          role="tab"
          :aria-selected="tab === t"
          :aria-pressed="tab === t"
          @click="setTab(t)"
        >
          {{ t === 'latest' ? 'Latest' : t === 'channels' ? `Channels (${library.subscriptions.length})` : t === 'live' ? `Live${live.length ? ` (${live.length})` : ''}` : 'Posts' }}
        </button>
      </div>
      <SkeletonGrid v-if="loading && tab !== 'channels'" />
      <ErrorSurface
        v-else-if="error && tab === 'latest'"
        :error="error"
        @retry="load"
      />
      <div
        v-else-if="tab === 'latest'"
        class="grid"
      >
        <VideoCard
          v-for="v in visibleVideos"
          :key="v.id"
          :video="v"
        />
        <EmptyState
          v-if="!videos.length"
          title="All caught up"
          body="No new uploads from your channels right now."
        />
      </div>
      <div
        v-else-if="tab === 'channels'"
        class="grid chan-grid"
      >
        <ChannelCard
          v-for="c in visibleChannels"
          :key="c.id"
          :channel="c"
        />
      </div>
      <div
        v-else-if="tab === 'live'"
        class="grid"
      >
        <VideoCard
          v-for="v in visibleLive"
          :key="v.id"
          :video="v"
        />
        <EmptyState
          v-if="!live.length"
          title="Nobody is live"
          body="When a channel you follow goes live, it will appear here."
        />
      </div>
      <button
        v-if="!loading && !error && ((tab === 'latest' && videos.length > renderLimit)
          || (tab === 'live' && live.length > renderLimit)
          || (tab === 'channels' && library.subscriptions.length > renderLimit))"
        class="btn btn-ghost show-more"
        @click="renderLimit += SUBS_RENDER_CAP"
      >
        Show more
      </button>
      <EmptyState
        v-else-if="tab === 'posts'"
        title="Community posts"
        icon="edit"
        body="Posts from your channels will appear here once the extraction route returns them for your subscriptions."
      />
    </template>
  </div>
</template>
<style scoped>
.tabs { margin-bottom: var(--space-5); max-width: 100%; overflow-x: auto; }
.show-more { margin-top: var(--space-4); }
.chan-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
</style>
