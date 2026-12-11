<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { svcSubscriptionFeed, svcTrending } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import VideoCard from '../components/VideoCard.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const library = useLibraryStore();
const router = useRouter();
const feed = ref<VideoSummary[]>([]);
const trending = ref<VideoSummary[]>([]);
const loading = ref(true);
const error = ref<unknown>(null);
const fileInput = ref<HTMLInputElement | null>(null);

async function load() {
  loading.value = true; error.value = null;
  try {
    const [f, t] = await Promise.allSettled([
      svcSubscriptionFeed(library.subscriptions.map((c) => c.id)),
      svcTrending(),
    ]);
    if (f.status === 'fulfilled') feed.value = f.value;
    if (t.status === 'fulfilled') trending.value = t.value;
    if (f.status === 'rejected' && t.status === 'rejected') error.value = t.reason;
  } finally { loading.value = false; }
}
async function onImport(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) { await library.importText(await file.text(), file.name).catch(() => undefined); load(); }
}
onMounted(load);
</script>
<template>
  <div class="page">
    <h1>{{ library.subscriptions.length ? 'For you' : 'Welcome to Tubora' }}</h1>

    <template v-if="library.continueWatching.length">
      <h2 class="section-title">
        Continue watching
      </h2>
      <div class="grid">
        <VideoCard
          v-for="h in library.continueWatching"
          :key="h.videoId"
          :video="{ id: h.videoId, title: h.title, channelId: '', channelName: h.channelName, thumbnail: h.thumbnail, durationSec: h.durationSec }"
          :progress="h.durationSec ? h.positionSec / h.durationSec : 0"
        />
      </div>
    </template>

    <SkeletonGrid
      v-if="loading"
      :count="8"
    />
    <ErrorSurface
      v-else-if="error && !feed.length && !trending.length"
      :error="error"
      fallback-label="Open your library"
      @retry="load"
      @fallback="router.push('/library')"
    />
    <template v-else>
      <template v-if="feed.length">
        <h2 class="section-title">
          Latest from your subscriptions
        </h2>
        <div class="grid">
          <VideoCard
            v-for="v in feed"
            :key="v.id"
            :video="v"
          />
        </div>
      </template>
      <template v-if="trending.length">
        <h2 class="section-title">
          Trending &amp; mixes
        </h2>
        <div class="grid">
          <VideoCard
            v-for="v in trending"
            :key="v.id"
            :video="v"
          />
        </div>
      </template>
      <EmptyState
        v-if="!feed.length && !trending.length && !library.continueWatching.length"
        title="Nothing here yet"
        icon="▶"
        body="Subscribe to channels, import your subscriptions from another app, or search for something to watch. No account, no tracking."
      >
        <button
          class="btn btn-primary"
          @click="router.push('/search')"
        >
          Search videos
        </button>
        <button
          class="btn btn-ghost"
          @click="fileInput?.click()"
        >
          Import subscriptions
        </button>
        <input
          ref="fileInput"
          type="file"
          accept=".json,.csv,.opml,.xml,.txt"
          hidden
          @change="onImport"
        >
      </EmptyState>
    </template>
  </div>
</template>
