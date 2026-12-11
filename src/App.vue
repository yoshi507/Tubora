<script setup lang="ts">
import { onErrorCaptured, ref } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore, downloadText } from '@/stores/session';
import AppShell from '@/ui/components/AppShell.vue';
import MiniPlayer from '@/ui/components/MiniPlayer.vue';
import PersistentAudio from '@/ui/components/PersistentAudio.vue';
import Toasts from '@/ui/components/Toasts.vue';

const settings = useSettingsStore();
const session = useSessionStore();
const crash = ref<Error | null>(null);

onErrorCaptured((err) => {
  crash.value = err instanceof Error ? err : new Error(String(err));
  session.log('error', `Crash: ${crash.value.message}`);
  return false; // handled here: show recovery surface instead of a blank app
});
function reload() { location.reload(); }
function resetSettings() { settings.reset(); crash.value = null; }
function exportLogs() { downloadText('tubora-logs.txt', `${crash.value?.stack ?? ''}\n\n${session.exportLogs()}`); }
</script>
<template>
  <div
    v-if="crash"
    class="crash"
  >
    <div
      class="glass glass-card crash-card"
      role="alert"
    >
      <div
        class="glyph"
        aria-hidden="true"
      >
        ⚠
      </div>
      <h1>Tubora hit a snag</h1>
      <p class="muted">
        Something in the interface crashed. Your subscriptions, playlists and downloads are stored on this device and should be untouched.
      </p>
      <p class="detail">
        {{ crash.message }}
      </p>
      <div class="actions">
        <button
          class="btn btn-primary"
          @click="reload"
        >
          Reload Tubora
        </button>
        <button
          class="btn btn-ghost"
          @click="resetSettings"
        >
          Reset settings &amp; continue
        </button>
        <button
          class="btn btn-ghost"
          @click="exportLogs"
        >
          Export logs
        </button>
      </div>
    </div>
  </div>
  <template v-else>
    <AppShell>
      <RouterView v-slot="{ Component }">
        <Transition
          name="page"
          mode="out-in"
        >
          <component :is="Component" />
        </Transition>
      </RouterView>
    </AppShell>
    <PersistentAudio />
    <MiniPlayer />
    <Toasts />
  </template>
</template>
<style scoped>
.crash { min-height: 100dvh; display: grid; place-items: center; padding: var(--space-4); }
.crash-card { max-width: 540px; text-align: center; padding: var(--space-6) var(--space-5); }
.glyph { font-size: 2.2rem; color: var(--warn); }
h1 { font-size: var(--text-xl); margin: var(--space-2) 0; }
.detail { font-family: ui-monospace, monospace; font-size: var(--text-s); overflow-wrap: anywhere; }
.actions { display: flex; gap: var(--space-3); justify-content: center; flex-wrap: wrap; margin-top: var(--space-4); }
.page-enter-active, .page-leave-active { transition: opacity .18s var(--ease), transform .18s var(--ease); }
.page-enter-from { opacity: 0; transform: translateY(8px); }
.page-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
