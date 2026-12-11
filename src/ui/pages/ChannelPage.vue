<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { svcChannel, type ChannelPage } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
import { fmtSubscribers, initials } from '../format';
import VideoCard from '../components/VideoCard.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorSurface from '../components/ErrorSurface.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const route = useRoute();
const library = useLibraryStore();
const session = useSessionStore();
const data = ref<ChannelPage | null>(null);
const loading = ref(true);
const error = ref<unknown>(null);
const tab = ref<'videos' | 'live' | 'posts' | 'about'>('videos');

async function load() {
  loading.value = true; error.value = null; data.value = null;
  try { data.value = await svcChannel(String(route.params.id)); }
  catch (e) { error.value = e; } finally { loading.value = false; }
}
function toggleSub() {
  if (!data.value) return;
  session.toast(library.toggleSubscribe(data.value.channel) ? 'Subscribed' : 'Unsubscribed', 'ok');
}
watch(() => route.params.id, load);
onMounted(load);
</script>
<template>
  <div class="page">
    <SkeletonGrid v-if="loading" />
    <ErrorSurface
      v-else-if="error"
      :error="error"
      title="Channel didn’t load"
      @retry="load"
    />
    <template v-else-if="data">
      <header class="head glass glass-card">
        <img
          v-if="data.channel.avatar"
          :src="data.channel.avatar"
          alt=""
          class="avatar"
        >
        <span
          v-else
          class="avatar fallback"
        >{{ initials(data.channel.name) }}</span>
        <div class="grow">
          <h1>{{ data.channel.name }}</h1>
          <p
            v-if="fmtSubscribers(data.channel)"
            class="muted"
          >
            {{ fmtSubscribers(data.channel) }}
          </p>
          <p
            v-if="data.channel.description"
            class="muted desc"
          >
            {{ data.channel.description }}
          </p>
        </div>
        <button
          class="btn"
          :class="library.isSubscribed(data.channel.id) ? 'btn-ghost' : 'btn-primary'"
          @click="toggleSub"
        >
          {{ library.isSubscribed(data.channel.id) ? 'Subscribed' : 'Subscribe' }}
        </button>
      </header>
      <div
        class="segmented tabs"
        role="tablist"
        aria-label="Channel sections"
      >
        <button
          v-for="t in (['videos', 'live', 'posts', 'about'] as const)"
          :key="t"
          role="tab"
          :aria-selected="tab === t"
          :aria-pressed="tab === t"
          @click="tab = t"
        >
          {{ t[0].toUpperCase() + t.slice(1) }}
        </button>
      </div>
      <div
        v-if="tab === 'videos'"
        class="grid"
      >
        <VideoCard
          v-for="v in data.videos"
          :key="v.id"
          :video="v"
        />
        <EmptyState
          v-if="!data.videos.length"
          title="No videos returned"
          body="This channel may have no public uploads, or the route returned an empty list."
        />
      </div>
      <div
        v-else-if="tab === 'live'"
        class="grid"
      >
        <VideoCard
          v-for="v in data.live"
          :key="v.id"
          :video="v"
        />
        <EmptyState
          v-if="!data.live.length"
          title="Not live right now"
          body="Past streams, when returned, show under Videos."
        />
      </div>
      <div
        v-else-if="tab === 'posts'"
        class="posts"
      >
        <article
          v-for="p in data.posts"
          :key="p.id"
          class="glass glass-card"
        >
          <p>{{ p.text }}</p><p
            v-if="p.publishedText"
            class="muted small"
          >
            {{ p.publishedText }}
          </p>
        </article>
        <EmptyState
          v-if="!data.posts.length"
          title="No posts"
          body="Community posts for this channel will appear here when available."
        />
      </div>
      <div
        v-else
        class="glass glass-card"
      >
        <p>{{ data.channel.description || 'No channel description was returned.' }}</p>
        <p
          v-if="fmtSubscribers(data.channel)"
          class="muted"
        >
          {{ fmtSubscribers(data.channel) }}
        </p>
      </div>
    </template>
  </div>
</template>
<style scoped>
.head { display: flex; gap: var(--space-4); align-items: center; flex-wrap: wrap; margin-bottom: var(--space-5); }
.head h1 { margin: 0; } .grow { flex: 1; min-width: 200px; }
.avatar { width: 92px; height: 92px; border-radius: 50%; object-fit: cover; box-shadow: var(--glass-shadow); }
.fallback { display: grid; place-items: center; background: var(--accent); color: #fff; font-size: var(--text-2xl); font-weight: 800; }
.desc { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tabs { margin-bottom: var(--space-5); } .posts { display: grid; gap: var(--space-3); max-width: 720px; }
</style>
