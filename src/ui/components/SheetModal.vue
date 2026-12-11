<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';
const props = withDefaults(defineProps<{
  open: boolean; title?: string;
  /** 'large' = taller/wider panel (comments); default keeps compact sheets. */
  size?: 'default' | 'large';
}>(), { size: 'default' });
const emit = defineEmits<{ close: [] }>();
const sheetEl = ref<HTMLElement | null>(null);
let previouslyFocused: HTMLElement | null = null;
let prevBodyOverflow = '';

function focusables(): HTMLElement[] {
  if (!sheetEl.value) return [];
  return [...sheetEl.value.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
    + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.getClientRects().length > 0);
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') { emit('close'); return; }
  if (e.key !== 'Tab') return;
  // Focus trap: keep Tab cycling inside the modal sheet.
  const items = focusables();
  if (!items.length) { e.preventDefault(); sheetEl.value?.focus(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === sheetEl.value)) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault(); first.focus();
  }
}
watch(() => props.open, async (o) => {
  if (o) {
    previouslyFocused = document.activeElement as HTMLElement | null;
    prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    addEventListener('keydown', onKey);
    await nextTick();
    // Land focus inside the dialog (close button first in DOM order).
    (focusables()[0] ?? sheetEl.value)?.focus();
  } else {
    removeEventListener('keydown', onKey);
    document.body.style.overflow = prevBodyOverflow;
    previouslyFocused?.focus?.();
    previouslyFocused = null;
  }
});
onBeforeUnmount(() => {
  removeEventListener('keydown', onKey);
  if (props.open) document.body.style.overflow = prevBodyOverflow;
});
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
          ref="sheetEl"
          class="sheet glass glass-strong"
          :class="{ large: size === 'large' }"
          role="dialog"
          aria-modal="true"
          :aria-label="title"
          tabindex="-1"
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
.sheet { width: min(560px, calc(100% - 16px)); max-height: min(86dvh, 760px); overflow: auto; border-radius: var(--radius-l); padding: var(--space-4); margin-bottom: calc(8px + var(--safe-bottom)); overscroll-behavior: contain; }
.sheet:focus { outline: none; }
/* Comments: near-full-height bottom sheet on mobile… */
.sheet.large { width: calc(100% - 16px); height: min(92dvh, 920px); max-height: min(92dvh, 920px); display: flex; flex-direction: column; }
/* …centred panel on desktop. */
@media (min-width: 820px) {
  .scrim { align-items: center; } .sheet { margin-bottom: 0; }
  .sheet.large { width: min(720px, calc(100% - 48px)); height: min(88dvh, 920px); }
}
.grab { width: 44px; height: 5px; border-radius: var(--radius-pill); background: var(--ink-3); margin: 0 auto var(--space-3); opacity: .6; flex: none; }
.head { flex: none; }
.head h2 { font-size: var(--text-l); margin: 0; }
.sheet-enter-active, .sheet-leave-active { transition: opacity .22s var(--ease); }
.sheet-enter-active .sheet, .sheet-leave-active .sheet { transition: transform .28s var(--ease); }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.sheet-enter-from .sheet, .sheet-leave-to .sheet { transform: translateY(36px) scale(.98); }
</style>
