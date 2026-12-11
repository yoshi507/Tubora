<script setup lang="ts">
import AppIcon, { type AppIconName } from './AppIcon.vue';
defineProps<{ title: string; body?: string; icon?: AppIconName }>();
</script>
<template>
  <div class="empty glass glass-card">
    <div
      class="glyph"
      aria-hidden="true"
    >
      <AppIcon :name="icon ?? 'sparkles'" :size="40" />
    </div>
    <h2>{{ title }}</h2>
    <p
      v-if="body"
      class="muted"
    >
      {{ body }}
    </p>
    <div class="actions">
      <slot />
    </div>
  </div>
</template>
<style scoped>
.empty { text-align: center; padding: var(--space-6) var(--space-5); max-width: 560px; margin: var(--space-5) auto; }
.glyph { color: var(--accent); line-height: 1; display: grid; place-items: center; }
h2 { margin: var(--space-3) 0 var(--space-2); font-size: var(--text-l); }
p { margin: 0 auto var(--space-4); max-width: 42ch; }
.actions { display: flex; gap: var(--space-3); justify-content: center; flex-wrap: wrap; }
</style>
