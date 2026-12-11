<script setup lang="ts">
import type { ChannelSummary } from '@/core/types';
import { initials } from '../format';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
const props = defineProps<{ channel: ChannelSummary }>();
const library = useLibraryStore();
const session = useSessionStore();
function toggle() {
  session.toast(library.toggleSubscribe(props.channel) ? `Subscribed to ${props.channel.name}` : `Unsubscribed from ${props.channel.name}`, 'ok');
}
</script>
<template>
  <div class="cc glass glass-card">
    <RouterLink
      :to="`/channel/${channel.id}`"
      class="head"
    >
      <img
        v-if="channel.avatar"
        :src="channel.avatar"
        alt=""
        class="avatar"
        loading="lazy"
      >
      <span
        v-else
        class="avatar fallback"
      >{{ initials(channel.name) }}</span>
      <span class="name">{{ channel.name }}</span>
      <span
        v-if="channel.subscriberText"
        class="muted small"
      >{{ channel.subscriberText }}</span>
    </RouterLink>
    <button
      class="btn"
      :class="library.isSubscribed(channel.id) ? 'btn-ghost' : 'btn-primary'"
      @click="toggle"
    >
      {{ library.isSubscribed(channel.id) ? 'Subscribed' : 'Subscribe' }}
    </button>
  </div>
</template>
<style scoped>
.cc { display: grid; gap: var(--space-3); justify-items: center; text-align: center; }
.head { display: grid; gap: 4px; justify-items: center; }
.avatar { width: 76px; height: 76px; border-radius: 50%; object-fit: cover; box-shadow: var(--glass-shadow); }
.fallback { display: grid; place-items: center; background: var(--accent); color: var(--accent-ink); font-size: var(--text-xl); font-weight: 800; }
.name { font-weight: 700; }
</style>
