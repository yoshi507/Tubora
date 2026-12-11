<script setup lang="ts">
withDefaults(defineProps<{ count?: number; rows?: boolean }>(), { count: 8 });
</script>
<template>
  <div
    v-if="rows"
    class="rows"
    aria-busy="true"
    aria-label="Loading"
  >
    <div
      v-for="i in count"
      :key="i"
      class="skeleton row-skel"
    />
  </div>
  <div
    v-else
    class="grid"
    aria-busy="true"
    aria-label="Loading"
  >
    <div
      v-for="i in count"
      :key="i"
    >
      <div class="skeleton thumb" />
      <div class="skeleton line" /><div class="skeleton line short" />
    </div>
  </div>
</template>
<style scoped>
.thumb { aspect-ratio: 16/9; } .line { height: 14px; margin-top: 10px; } .short { width: 55%; }
.rows { display: grid; gap: var(--space-3); } .row-skel { height: 72px; }
</style>
