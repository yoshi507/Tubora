<script setup lang="ts">
import DownloadsSection from './DownloadsSection.vue';
</script>
<template>
  <div class="page">
    <h1>Downloads</h1>
    <p class="muted intro">
      Saved on this device for offline watching and listening.
    </p>
    <DownloadsSection />
  </div>
</template>
<style scoped>.intro { margin-top: calc(-1 * var(--space-3)); margin-bottom: var(--space-5); }</style>
