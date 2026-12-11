<script setup lang="ts">
import { useRouter } from 'vue-router';
import EmptyState from '../components/EmptyState.vue';
const router = useRouter();
</script>
<template>
  <div class="page">
    <EmptyState
      title="Page not found"
      icon="home"
      body="That link doesn’t lead anywhere in Tubora."
    >
      <button
        class="btn btn-primary"
        @click="router.push('/')"
      >
        Go Home
      </button>
      <button
        class="btn btn-ghost"
        @click="router.push('/search')"
      >
        Search instead
      </button>
    </EmptyState>
  </div>
</template>
