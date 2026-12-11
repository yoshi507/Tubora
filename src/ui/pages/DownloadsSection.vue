<script setup lang="ts">
import { useLibraryStore } from '@/stores/library';
import { fmtDate } from '../format';
import EmptyState from '../components/EmptyState.vue';
const library = useLibraryStore();
const label = (s: string) => ({ queued: 'Queued', downloading: 'Downloading', paused: 'Paused', done: 'Downloaded', error: 'Failed', cancelled: 'Cancelled' }[s] ?? s);
</script>
<template>
  <EmptyState
    v-if="!library.downloads.length"
    title="No downloads"
    icon="download"
    body="Download a video or its audio from the watch page and it will be managed here — progress, pause and resume included."
  />
  <div
    v-else
    class="stack"
  >
    <article
      v-for="d in library.downloads"
      :key="d.id"
      class="glass glass-card dl"
    >
      <img
        :src="d.thumbnail"
        alt=""
        class="thumb"
        loading="lazy"
      >
      <div class="grow">
        <div class="t">
          {{ d.title }}
        </div>
        <div class="muted small">
          {{ d.channelName }} · {{ d.audioOnly ? 'Audio' : 'Video' }} · {{ fmtDate(d.addedAt) }}
        </div>
        <div
          class="progress"
          role="progressbar"
          :aria-valuenow="Math.round(d.progress * 100)"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <i :style="{ width: `${d.progress * 100}%` }" />
        </div>
        <div
          class="small"
          :class="{ err: d.status === 'error' }"
        >
          {{ label(d.status) }}<template v-if="d.status === 'downloading' || d.status === 'paused'">
            · {{ Math.round(d.progress * 100) }}%
          </template>
          <template v-if="d.error">
            — {{ d.error }}
          </template>
        </div>
      </div>
      <div class="acts">
        <button
          v-if="d.status === 'downloading'"
          class="chip"
          @click="library.downloadAction(d.id, 'pause')"
        >
          Pause
        </button>
        <button
          v-if="d.status === 'paused'"
          class="chip"
          @click="library.downloadAction(d.id, 'resume')"
        >
          Resume
        </button>
        <button
          v-if="['downloading', 'paused', 'queued'].includes(d.status)"
          class="chip"
          @click="library.downloadAction(d.id, 'cancel')"
        >
          Cancel
        </button>
        <button
          class="chip"
          @click="library.removeDownload(d.id)"
        >
          Remove
        </button>
      </div>
    </article>
  </div>
</template>
<style scoped>
.stack { display: grid; gap: var(--space-3); }
.dl { display: flex; gap: var(--space-4); align-items: center; flex-wrap: wrap; }
.thumb { width: 120px; aspect-ratio: 16/9; object-fit: cover; border-radius: var(--radius-s); }
.grow { flex: 1; min-width: 200px; display: grid; gap: 6px; }
.t { font-weight: 650; } .err { color: var(--danger); }
.acts { display: flex; gap: 6px; flex-wrap: wrap; }
</style>
