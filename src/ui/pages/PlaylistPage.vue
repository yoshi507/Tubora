<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import VideoCard from '../components/VideoCard.vue';
import EmptyState from '../components/EmptyState.vue';
import AppIcon from '../components/AppIcon.vue';
const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const player = usePlayerStore();
const playlist = computed(() => library.playlists.find((p) => p.id === route.params.id));
const videos = computed(() => (playlist.value ? library.playlistVideos[playlist.value.id] ?? [] : []));
function playAll(music = false) {
  if (!videos.value.length) return;
  player.play(videos.value[0], videos.value, music);
  router.push(music ? '/music/player' : `/watch/${videos.value[0].id}`);
}
</script>
<template>
  <div class="page">
    <EmptyState
      v-if="!playlist"
      title="Playlist not found"
      icon="playlist"
      body="It may have been deleted, or this link is from another device."
    >
      <button
        class="btn btn-primary"
        @click="router.push('/library')"
      >
        Back to Library
      </button>
    </EmptyState>
    <template v-else>
      <h1>{{ playlist.title }}</h1>
      <p class="muted">
        {{ videos.length }} video{{ videos.length === 1 ? '' : 's' }}
      </p>
      <div class="row wrap acts">
        <button
          class="btn btn-primary"
          :disabled="!videos.length"
          @click="playAll()"
        >
          <AppIcon name="play" :size="18" filled /> Play all
        </button>
        <button
          class="btn btn-ghost"
          :disabled="!videos.length"
          @click="playAll(true)"
        >
          <AppIcon name="music" :size="18" /> Play as music
        </button>
      </div>
      <EmptyState
        v-if="!videos.length"
        title="This playlist is empty"
        icon="playlist"
        body="Add videos from any watch page with the Playlist button."
      />
      <div
        v-else
        class="stack"
      >
        <div
          v-for="v in videos"
          :key="v.id"
          class="row"
        >
          <VideoCard
            class="grow"
            :video="v"
            layout="row"
          />
          <button
            class="chip"
            @click="library.removeFromPlaylist(playlist.id, v.id)"
          >
            Remove
          </button>
        </div>
      </div>
    </template>
  </div>
</template>
<style scoped>
.acts { margin: var(--space-4) 0 var(--space-5); } .stack { display: grid; gap: var(--space-4); } .grow { flex: 1; min-width: 0; }
</style>
