<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import AppIcon from './AppIcon.vue';
const props = defineProps<{ open: boolean; title?: string }>();
const emit = defineEmits<{ close: [] }>();
function onKey(e: KeyboardEvent) { if (e.key === 'Escape') emit('close'); }
watch(() => props.open, (o) => { o ? addEventListener('keydown', onKey) : removeEventListener('keydown', onKey); });
onBeforeUnmount(() => removeEventListener('keydown', onKey));
</script>
<template>
  <Teleport to="body">
    <Transition name="sheet">
      <div
        v-if="open"
        class="scrim"
        @click.self="emit('close')"
      >
        <div
          class="sheet glass glass-strong"
          role="dialog"
          aria-modal="true"
          :aria-label="title"
        >
          <div
            class="grab"
            aria-hidden="true"
          />
          <div
            v-if="title"
            class="row head"
          >
            <h2>{{ title }}</h2><span class="spacer" />
            <button
              class="icon-btn"
              aria-label="Close"
              @click="emit('close')"
            >
              <AppIcon name="close" :size="20" />
            </button>
          </div>
          <slot />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
<style scoped>
.scrim { position: fixed; inset: 0; z-index: 90; background: rgba(3,6,12,.45); display: flex; align-items: flex-end; justify-content: center; }
.sheet { width: min(560px, calc(100% - 16px)); max-height: min(86dvh, 760px); overflow: auto; border-radius: var(--radius-l); padding: var(--space-4); margin-bottom: calc(8px + var(--safe-bottom)); }
@media (min-width: 820px) { .scrim { align-items: center; } .sheet { margin-bottom: 0; } }
.grab { width: 44px; height: 5px; border-radius: var(--radius-pill); background: var(--ink-3); margin: 0 auto var(--space-3); opacity: .6; }
.head h2 { font-size: var(--text-l); margin: 0; }
.sheet-enter-active, .sheet-leave-active { transition: opacity .22s var(--ease); }
.sheet-enter-active .sheet, .sheet-leave-active .sheet { transition: transform .28s var(--ease); }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.sheet-enter-from .sheet, .sheet-leave-to .sheet { transform: translateY(36px) scale(.98); }
</style>
