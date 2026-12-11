<script setup lang="ts">
/** "Copy diagnostics" for playback/extraction error surfaces: copies the
 *  per-candidate route/label/status detail (never signed URLs) so a
 *  device failure can be pasted into a bug report. */
import { ref } from 'vue';
import { copyTextToClipboard } from '@/core/playback/diagnostics';
import { useSessionStore } from '@/stores/session';

const props = defineProps<{ text: string }>();
const session = useSessionStore();
const copied = ref(false);

async function copy() {
  const ok = await copyTextToClipboard(props.text);
  copied.value = ok;
  session.toast(
    ok ? 'Diagnostics copied' : 'Could not copy diagnostics',
    ok ? 'ok' : 'error',
  );
  if (ok) setTimeout(() => { copied.value = false; }, 2000);
}
</script>
<template>
  <button
    class="btn btn-ghost"
    @click="copy"
  >
    {{ copied ? 'Copied' : 'Copy diagnostics' }}
  </button>
</template>
