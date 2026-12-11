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
          @click="tab = t"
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
          v-for="v in videos"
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
          v-for="c in library.subscriptions"
          :key="c.id"
          :channel="c"
        />
      </div>
      <div
        v-else-if="tab === 'live'"
        class="grid"
      >
        <VideoCard
          v-for="v in live"
          :key="v.id"
          :video="v"
        />
        <EmptyState
          v-if="!live.length"
          title="Nobody is live"
          body="When a channel you follow goes live, it will appear here."
        />
      </div>
      <EmptyState
        v-else
        title="Community posts"
        icon="edit"
        body="Posts from your channels will appear here once the extraction route returns them for your subscriptions."
      />
    </template>
  </div>
</template>
<style scoped>
.tabs { margin-bottom: var(--space-5); max-width: 100%; overflow-x: auto; }
.chan-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
</style>
