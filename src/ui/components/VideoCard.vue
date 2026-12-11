<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { cardThumbnail } from '@/core/homeFeed';
import { fmtDuration, fmtViews, formatExact } from '../format';
import AppIcon from './AppIcon.vue';
import { usePlayerStore } from '@/stores/player';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';

const props = withDefaults(defineProps<{ video: VideoSummary; layout?: 'card' | 'row'; progress?: number; eager?: boolean }>(), { layout: 'card', eager: false, progress: 0 });
const router = useRouter();
const player = usePlayerStore();
const library = useLibraryStore();
const session = useSessionStore();
const meta = computed(() => [fmtViews(props.video.viewCount), props.video.publishedText].filter(Boolean).join(' · '));

function open() {
  if (player.musicMode) { player.play(props.video, undefined, true); router.push('/music/player'); }
  else router.push(`/watch/${props.video.id}`);
}
function queue() { player.enqueue(props.video); session.toast('Added to queue', 'ok'); }
function later() { session.toast(library.toggleWatchLater(props.video) ? 'Saved to Watch Later' : 'Removed from Watch Later', 'ok'); }
</script>
<template>
  <article
    class="vc"
    :class="layout"
  >
    <button
      class="thumb"
      :aria-label="`Play ${video.title}`"
      @click="open"
    >
      <img
        :src="cardThumbnail(video.thumbnail, layout)"
        :alt="''"
        :loading="eager ? 'eager' : 'lazy'"
        :fetchpriority="eager ? 'high' : 'low'"
        decoding="async"
        width="480"
        height="270"
      >
      <span
        v-if="video.isLive"
        class="badge live"
      >LIVE</span>
      <span
        v-else-if="fmtDuration(video.durationSec)"
        class="badge"
      >{{ fmtDuration(video.durationSec) }}</span>
      <span
        v-if="progress"
        class="resume"
      ><i :style="{ width: `${Math.min(100, progress * 100)}%` }" /></span>
    </button>
    <div class="info">
      <button
        class="title"
        @click="open"
      >
        {{ video.title }}
      </button>
      <RouterLink
        v-if="video.channelId"
        class="chan muted small"
        :to="`/channel/${video.channelId}`"
      >{{ video.channelName }}</RouterLink>
      <div
        v-if="meta"
        class="muted small"
        :title="video.viewCount !== undefined ? `${formatExact(video.viewCount)} views` : undefined"
      >
        {{ meta }}
      </div>
      <div class="acts">
        <button
          class="chip"
          @click="queue"
        >
          <AppIcon name="queue" :size="16" /> Queue
        </button>
        <button
          class="chip"
          :aria-pressed="library.inWatchLater(video.id)"
          @click="later"
        >
          <AppIcon name="watch-later" :size="16" :filled="library.inWatchLater(video.id)" /> Later
        </button>
      </div>
    </div>
  </article>
</template>
<style scoped>
.vc { min-width: 0; max-width: 100%; }
/* Offscreen cards in long grids skip layout/paint until near the viewport. */
.vc.card { content-visibility: auto; contain-intrinsic-size: auto 300px; }
.vc.row { display: flex; gap: var(--space-3); min-width: 0; }
.thumb { position: relative; display: block; width: 100%; max-width: 100%; min-width: 0; padding: 0; border-radius: var(--radius-m); overflow: hidden; aspect-ratio: 16/9; background: var(--surface-solid-2); box-shadow: var(--glass-shadow); }
/* Up-next rows at 360px: page inner width is ~336px, so a fixed 168px
   thumb + the info column's min-content (nowrap Queue/Later chips,
   long titles) exceeded the viewport and stretched the whole Watch
   layout grid. The thumb now shrinks (aspect-ratio keeps 16:9) and
   .info takes the rest with min-width:0. */
.vc.row .thumb { flex: 0 1 168px; min-width: 0; }
.thumb img { width: 100%; height: 100%; object-fit: cover; transition: transform .3s var(--ease); }
@media (hover: hover) { .thumb:hover img { transform: scale(1.04); } }
.badge { position: absolute; right: 8px; bottom: 8px; padding: 2px 7px; border-radius: 7px; background: rgba(4,8,16,.78); color: #fff; font-size: .75rem; font-weight: 700; }
.badge.live { background: var(--danger); }
.resume { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(255,255,255,.25); }
.resume i { display: block; height: 100%; background: var(--accent); }
.info { padding-top: var(--space-2); display: grid; gap: 2px; justify-items: start; min-width: 0; max-width: 100%; }
.vc.row .info { padding-top: 2px; flex: 1 1 auto; min-width: 0; }
.title { text-align: left; font-weight: 650; line-height: 1.3; padding: 0; max-width: 100%; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.chan, .info .muted { max-width: 100%; overflow-wrap: anywhere; }
.chan:hover { color: var(--accent); }
.acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; max-width: 100%; opacity: 0; transition: opacity .15s; }
.vc.row .acts .chip { padding: 0 10px; }
.vc:hover .acts, .vc:focus-within .acts { opacity: 1; }
@media (hover: none) { .acts { opacity: 1; } }
@media (pointer: coarse), (max-width: 819px) {
  .thumb { box-shadow: 0 2px 10px rgba(0,0,0,.28); }
  .thumb img { transition: none; }
}
</style>
