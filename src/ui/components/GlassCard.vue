<script setup lang="ts">
withDefaults(defineProps<{ strong?: boolean; padded?: boolean }>(), { padded: true });
</script>
<template>
  <div
    class="glass"
    :class="{ 'glass-strong': strong, 'glass-card': padded }"
    :style="padded ? undefined : { borderRadius: 'var(--radius-l)' }"
  >
    <slot />
  </div>
</template>
