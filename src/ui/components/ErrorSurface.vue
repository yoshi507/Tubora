<script setup lang="ts">
import { computed } from 'vue';
import AppIcon from './AppIcon.vue';
import { isBlockedError, routesTriedOf } from '@/stores/services';
import { useSessionStore, downloadText } from '@/stores/session';
import CopyDiagnosticsButton from './CopyDiagnosticsButton.vue';
import { concisePlaybackError } from '@/core/playback/diagnostics';

const props = defineProps<{ title?: string; error: unknown; fallbackLabel?: string }>();
const emit = defineEmits<{ retry: []; fallback: [] }>();
const session = useSessionStore();
const rawMessage = computed(() => (props.error instanceof Error ? props.error.message : String(props.error ?? 'Something went wrong.')));
const message = computed(() => concisePlaybackError(rawMessage.value));
const routes = computed(() => routesTriedOf(props.error));
const blocked = computed(() => isBlockedError(props.error));
const diagnostics = computed(() => [
  'Tubora diagnostics',
  `error: ${rawMessage.value}`,
  ...(routes.value.length
    ? ['routes tried:', ...routes.value.map((r) => `- ${r}`)] : []),
].join('\n'));
function exportLogs() { downloadText('tubora-logs.txt', `${message.value}\nRoutes tried:\n${routes.value.map((r) => `- ${r}`).join('\n') || '- n/a'}\n\n${session.exportLogs()}`); }
</script>
<template>
  <div
    class="err glass glass-card"
    role="alert"
  >
    <div
      class="glyph"
      aria-hidden="true"
    >
      <AppIcon name="warning" :size="36" />
    </div>
    <h2>{{ title ?? 'That didn’t load' }}</h2>
    <p class="muted">
      {{ blocked ? 'YouTube is asking this network to prove it isn’t a bot. Tubora can retry through another route — your library and downloads still work offline.' : message }}
    </p>
    <div
      v-if="routes.length"
      class="routes"
    >
      <span class="small muted">Routes tried:</span>
      <span
        v-for="r in routes"
        :key="r"
        class="chip"
      >{{ r }}</span>
    </div>
    <div class="actions">
      <button
        class="btn btn-primary"
        @click="emit('retry')"
      >
        Try again
      </button>
      <button
        v-if="fallbackLabel"
        class="btn btn-ghost"
        @click="emit('fallback')"
      >
        {{ fallbackLabel }}
      </button>
      <CopyDiagnosticsButton :text="diagnostics" />
      <button
        class="btn btn-ghost"
        @click="exportLogs"
      >
        Export logs
      </button>
    </div>
  </div>
</template>
<style scoped>
.err { text-align: center; max-width: 600px; margin: var(--space-5) auto; padding: var(--space-6) var(--space-5); }
.glyph { color: var(--warn); display: grid; place-items: center; }
h2 { margin: var(--space-2) 0; font-size: var(--text-l); }
p { max-width: 48ch; margin: 0 auto var(--space-4); }
.routes { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; align-items: center; margin-bottom: var(--space-4); }
.actions { display: flex; gap: var(--space-3); justify-content: center; flex-wrap: wrap; }
</style>
