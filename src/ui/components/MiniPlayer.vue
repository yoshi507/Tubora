<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePlayerStore } from '@/stores/player';
import { fmtDuration } from '../format';
import AppIcon from './AppIcon.vue';
const player = usePlayerStore();
const router = useRouter();
const route = useRoute();
const visible = computed(() => player.current && !player.miniPlayerDismissed
  && route.name !== 'music-player' && route.name !== 'shorts'
  && !(route.name === 'watch' && route.params.id === player.current.id));
function open() {
  if (!player.current) return;
  router.push(player.musicMode ? '/music/player' : `/watch/${player.current.id}`);
}
function next() { const v = player.next(); if (v && !player.musicMode) router.push(`/watch/${v.id}`); }
</script>
<template>
  <Transition name="mini">
    <div
      v-if="visible && player.current"
      class="mini glass glass-strong"
      role="region"
      aria-label="Now playing"
    >
      <button
        class="art"
        @click="open"
      >
        <img
          :src="player.current.thumbnail"
          alt=""
        >
      </button>
      <button
        class="meta"
        @click="open"
      >
        <span class="t">{{ player.current.title }}</span>
        <span class="muted small">{{ player.current.channelName }}<template v-if="player.durationSec"> · {{ fmtDuration(player.positionSec) }} / {{ fmtDuration(player.durationSec) }}</template></span>
      </button>
      <button
        class="icon-btn"
        :aria-label="player.playing ? 'Pause' : 'Play'"
        @click="player.togglePlay()"
      >
        <AppIcon :name="player.playing ? 'pause' : 'play'" :filled="!player.playing" :size="22" />
      </button>
      <button
        class="icon-btn"
        aria-label="Next"
        :disabled="!player.hasNext"
        @click="next"
      >
        <AppIcon name="skip-next" :size="22" />
      </button>
      <button
        class="icon-btn"
        aria-label="Close player"
        @click="player.stop()"
      >
        <AppIcon name="close" :size="20" />
      </button>
      <span class="bar"><i :style="{ transform: `scaleX(${player.progress})` }" /></span>
    </div>
  </Transition>
</template>
<style scoped>
/* Watch fullscreen: chrome (incl. mini-player) hides entirely. */
:global(html.tubora-fullscreen) .mini { display: none; }
.mini { position: fixed; z-index: 80; left: 12px; right: 12px; bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 18px);
  display: flex; align-items: center; gap: var(--space-3); padding: 8px 10px; border-radius: var(--radius-l); overflow: hidden; }
@media (min-width: 820px) { .mini { left: calc(var(--rail-w) + 24px); right: 24px; bottom: 20px; max-width: 720px; margin-inline: auto; } }
.art { padding: 0; flex: none; } .art img { width: 56px; height: 42px; object-fit: cover; border-radius: 10px; }
.meta { display: grid; text-align: left; min-width: 0; flex: 1; padding: 0; }
.t { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bar { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: transparent; }
/* scaleX (compositor-only) instead of width (layout) for the tick. */
.bar i { display: block; height: 100%; width: 100%; background: var(--accent);
  transform-origin: left; transition: transform .4s linear; }
.mini-enter-active, .mini-leave-active { transition: all .3s var(--ease); }
.mini-enter-from, .mini-leave-to { opacity: 0; transform: translateY(20px) scale(.97); }
</style>
