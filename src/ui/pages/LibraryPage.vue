<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
import { fmtDate, fmtDuration } from '../format';
import VideoCard from '../components/VideoCard.vue';
import EmptyState from '../components/EmptyState.vue';
import DownloadsSection from './DownloadsSection.vue';
import AppIcon from '../components/AppIcon.vue';

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const session = useSessionStore();
type Tab = 'playlists' | 'history' | 'downloads' | 'later';
const valid = (t: unknown): Tab => (['playlists', 'history', 'downloads', 'later'].includes(String(t)) ? t as Tab : 'playlists');
const tab = ref<Tab>(valid(route.query.tab));
const newPlaylist = ref('');
watch(() => route.query.tab, (t) => { tab.value = valid(t); });
function setTab(t: Tab) {
  tab.value = t;
  historyLimit.value = HISTORY_RENDER_CAP;
  router.replace({ path: '/library', query: { tab: t } });
}
/* History render cap (perf): first 60 rows, expand in place. */
const HISTORY_RENDER_CAP = 60;
const historyLimit = ref(HISTORY_RENDER_CAP);
const visibleHistory = computed(
  () => library.history.slice(0, historyLimit.value));
function create() {
  const p = library.createPlaylist(newPlaylist.value);
  newPlaylist.value = '';
  session.toast(`Playlist “${p.title}” created`, 'ok');
}
</script>
<template>
  <div class="page">
    <h1>Library</h1>
    <div
      class="segmented tabs"
      role="tablist"
      aria-label="Library sections"
    >
      <button
        v-for="t in (['playlists', 'history', 'downloads', 'later'] as const)"
        :key="t"
        role="tab"
        :aria-selected="tab === t"
        :aria-pressed="tab === t"
        @click="setTab(t)"
      >
        {{ t === 'later' ? 'Watch Later' : t[0].toUpperCase() + t.slice(1) }}
      </button>
    </div>

    <template v-if="tab === 'playlists'">
      <form
        class="row create"
        @submit.prevent="create"
      >
        <input
          v-model="newPlaylist"
          class="field"
          placeholder="New playlist name"
          aria-label="New playlist name"
        >
        <button
          class="btn btn-primary"
          type="submit"
        >
          Create playlist
        </button>
      </form>
      <EmptyState
        v-if="!library.playlists.length"
        title="No playlists yet"
        icon="playlist"
        body="Create one above, then add videos from any watch page."
      />
      <div
        v-else
        class="grid"
      >
        <article
          v-for="p in library.playlists"
          :key="p.id"
          class="glass glass-card pl"
        >
          <RouterLink
            :to="`/playlist/${p.id}`"
            class="pl-head"
          >
            <img
              v-if="library.playlistVideos[p.id]?.[0]"
              :src="library.playlistVideos[p.id][0].thumbnail"
              alt=""
              class="pl-thumb"
              loading="lazy"
            >
            <span
              v-else
              class="pl-thumb ph"
            ><AppIcon name="playlist" :size="34" /></span>
            <span class="pl-title">{{ p.title }}</span>
            <span class="muted small">{{ p.videoIds.length }} video{{ p.videoIds.length === 1 ? '' : 's' }}<template v-if="fmtDate(p.updatedAt)"> · updated {{ fmtDate(p.updatedAt) }}</template></span>
          </RouterLink>
          <button
            class="btn btn-danger"
            @click="library.deletePlaylist(p.id); session.toast('Playlist deleted', 'ok')"
          >
            Delete
          </button>
        </article>
      </div>
    </template>

    <template v-else-if="tab === 'history'">
      <div
        v-if="library.history.length"
        class="row end"
      >
        <button
          class="chip"
          @click="library.clearHistory(); session.toast('History cleared', 'ok')"
        >
          Clear history
        </button>
      </div>
      <EmptyState
        v-if="!library.history.length"
        title="No watch history"
        icon="history"
        body="Videos you watch are remembered here, on this device only, so you can pick up where you left off."
      />
      <div
        v-else
        class="stack"
      >
        <div
          v-for="h in visibleHistory"
          :key="h.videoId"
          class="row"
        >
          <VideoCard
            class="grow"
            layout="row"
            :video="{ id: h.videoId, title: h.title, channelId: '', channelName: h.channelName, thumbnail: h.thumbnail, durationSec: h.durationSec }"
            :progress="h.durationSec ? h.positionSec / h.durationSec : 0"
          />
          <div class="muted small meta">
            <div v-if="h.positionSec > 5">
              Stopped at {{ fmtDuration(h.positionSec) }}
            </div>
            <div>{{ fmtDate(h.watchedAt) }}</div>
            <button
              class="chip"
              @click="library.removeHistory(h.videoId)"
            >
              Remove
            </button>
          </div>
        </div>
        <button
          v-if="library.history.length > historyLimit"
          class="btn btn-ghost show-more"
          @click="historyLimit += HISTORY_RENDER_CAP"
        >
          Show more ({{ library.history.length - historyLimit }} more)
        </button>
      </div>
    </template>

    <DownloadsSection v-else-if="tab === 'downloads'" />

    <template v-else>
      <EmptyState
        v-if="!library.watchLater.length"
        title="Watch Later is empty"
        icon="watch-later"
        body="Tap “Later” on any video and it will wait for you here."
      />
      <div
        v-else
        class="grid"
      >
        <VideoCard
          v-for="v in library.watchLater"
          :key="v.id"
          :video="v"
        />
      </div>
    </template>
  </div>
</template>
<style scoped>
.tabs { margin-bottom: var(--space-5); max-width: 100%; overflow-x: auto; }
.show-more { justify-self: start; }
.create { margin-bottom: var(--space-5); max-width: 560px; } .create .field { flex: 1; }
.pl { display: grid; gap: var(--space-3); } .pl-head { display: grid; gap: 4px; }
.pl-thumb { width: 100%; aspect-ratio: 16/9; object-fit: cover; border-radius: var(--radius-m); }
.ph { display: grid; place-items: center; background: var(--glass-tint-strong); color: var(--accent); }
.pl-title { font-weight: 700; font-size: var(--text-l); }
.stack { display: grid; gap: var(--space-4); } .grow { flex: 1; min-width: 0; }
.meta { display: grid; gap: 6px; justify-items: end; text-align: right; flex: none; }
.end { justify-content: flex-end; margin-bottom: var(--space-3); }
</style>
