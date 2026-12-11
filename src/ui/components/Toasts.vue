<script setup lang="ts">
import { useSessionStore } from '@/stores/session';
import AppIcon from './AppIcon.vue';
const session = useSessionStore();
</script>
<template>
  <div
    class="toasts"
    aria-live="polite"
  >
    <TransitionGroup name="toast">
      <div
        v-for="t in session.toasts"
        :key="t.id"
        class="toast glass glass-strong"
        :class="t.kind"
      >
        <span>{{ t.text }}</span>
        <button
          v-if="t.actionLabel"
          class="act"
          @click="t.onAction?.(); session.dismiss(t.id)"
        >
          {{ t.actionLabel }}
        </button>
        <button
          class="icon-btn x"
          aria-label="Dismiss"
          @click="session.dismiss(t.id)"
        >
          <AppIcon name="close" :size="16" />
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>
<style scoped>
.toasts { position: fixed; z-index: 120; left: 50%; transform: translateX(-50%); bottom: calc(var(--bottombar-h) + var(--safe-bottom) + 84px); display: grid; gap: 8px; width: min(480px, calc(100% - 24px)); }
@media (min-width: 820px) { .toasts { bottom: 96px; } }
.toast { display: flex; align-items: center; gap: var(--space-3); padding: 10px 10px 10px 18px; border-radius: var(--radius-pill); font-weight: 600; font-size: var(--text-s); }
.toast.ok { border-color: color-mix(in srgb, var(--ok) 55%, transparent); }
.toast.error { border-color: color-mix(in srgb, var(--danger) 55%, transparent); }
.act { color: var(--accent); font-weight: 800; } .x { width: 32px; height: 32px; margin-left: auto; }
.toast-enter-active, .toast-leave-active { transition: all .25s var(--ease); }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(12px) scale(.97); }
</style>
