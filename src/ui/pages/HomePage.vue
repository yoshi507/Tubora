<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { dedupeSectionVideos, needsOnboarding, planHomeSections, type HomeSection } from '@/core/homeFeed';
import { svcSearch, svcSubscriptionFeed, svcTrending } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import VideoCard from '../components/VideoCard.vue';
import InterestPicker from '../components/InterestPicker.vue';
import SheetModal from '../components/SheetModal.vue';
import EmptyState from '../components/EmptyState.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';

const library = useLibraryStore();
const settings = useSettingsStore();
const session = useSessionStore();
const router = useRouter();
const fileInput = ref<HTMLInputElement | null>(null);
const customising = ref(false);

const interests = computed(() => settings.settings.interests);
const onboarding = computed(() => needsOnboarding(settings.settings));
const plan = computed(() => planHomeSections({
  interests: interests.value,
  hasSubscriptions: library.subscriptions.length > 0,
  hasContinueWatching: library.continueWatching.length > 0,
}));

interface SectionState { loading: boolean; error: unknown; videos: VideoSummary[] }
const sections = reactive<Record<string, SectionState>>({});
let generation = 0;

async function fetchSection(section: HomeSection): Promise<VideoSummary[]> {
  switch (section.kind) {
    case 'subscriptions':
      return (await svcSubscriptionFeed(library.subscriptions.map((c) => c.id))).slice(0, 18);
    case 'interest':
      return (await svcSearch(section.query ?? section.interest ?? '', { type: 'video' })).videos.slice(0, 12);
    case 'trending':
      return (await svcTrending()).slice(0, 18);
    default:
      return [];
  }
}

/** Load (or retry) one section; a failure only affects that section. */
async function loadSection(section: HomeSection, gen = generation) {
  const state = (sections[section.id] ??= { loading: false, error: null, videos: [] });
  state.loading = true; state.error = null;
  try {
    const videos = await fetchSection(section);
    if (gen === generation) state.videos = videos;
  } catch (e) {
    if (gen === generation) state.error = e;
  } finally {
    if (gen === generation) state.loading = false;
  }
}
function loadAll() {
  const gen = ++generation;
  for (const section of plan.value) {
    if (section.kind !== 'continue') void loadSection(section, gen);
  }
}
// Reload when the planned sections change (interests saved, subs imported…).
watch(() => plan.value.map((s) => s.id).join('|'), loadAll, { immediate: true });

/** Videos per section, lightly de-duplicated across sections in plan order. */
const display = computed<Record<string, VideoSummary[]>>(() => {
  const fetchable = plan.value.filter((s) => s.kind !== 'continue');
  const deduped = dedupeSectionVideos(
    fetchable.map((s) => sections[s.id]?.videos ?? []),
    library.continueWatching.map((h) => h.videoId),
  );
  return Object.fromEntries(fetchable.map((s, i) => [s.id, deduped[i]]));
});
const anyLoading = computed(() => plan.value.some((s) => sections[s.id]?.loading));
const anyVideos = computed(() =>
  library.continueWatching.length > 0 || Object.values(display.value).some((v) => v.length > 0));

function saveInterests(picked: string[]) {
  settings.update({ interests: picked, onboardingDone: true });
  customising.value = false;
  session.toast(picked.length ? 'Homepage updated around your interests' : 'Interests cleared', 'ok');
}
function skipOnboarding() {
  settings.update({ onboardingDone: true });
  customising.value = false;
}
async function onImport(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try { session.toast(await library.importText(await file.text(), file.name), 'ok'); }
  catch (err) { session.toast(err instanceof Error ? err.message : 'Import failed', 'error'); }
}
</script>
<template>
  <div class="page">
    <div class="row head">
      <div>
        <h1>{{ onboarding ? 'Welcome to Tubora' : 'For you' }}</h1>
        <p
          v-if="interests.length"
          class="muted sub"
        >
          Built around {{ interests.slice(0, 4).join(', ') }}{{ interests.length > 4 ? ` and ${interests.length - 4} more` : '' }}.
        </p>
      </div>
      <span class="spacer" />
      <button
        v-if="!onboarding"
        class="btn btn-ghost"
        @click="customising = true"
      >
        ✦ Customise
      </button>
    </div>

    <InterestPicker
      v-if="onboarding"
      class="onboarding"
      require-selection
      @save="saveInterests"
      @skip="skipOnboarding"
    />

    <template
      v-for="section in plan"
      :key="section.id"
    >
      <template v-if="section.kind === 'continue'">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="grid">
          <VideoCard
            v-for="h in library.continueWatching"
            :key="h.videoId"
            :video="{ id: h.videoId, title: h.title, channelId: '', channelName: h.channelName, thumbnail: h.thumbnail, durationSec: h.durationSec }"
            :progress="h.durationSec ? h.positionSec / h.durationSec : 0"
          />
        </div>
      </template>

      <template v-else-if="sections[section.id]?.loading && !display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <SkeletonGrid :count="4" />
      </template>

      <template v-else-if="sections[section.id]?.error && !display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="glass glass-card section-error">
          <p class="muted">
            Couldn’t load this section right now — the rest of your homepage is fine.
          </p>
          <button
            class="btn btn-ghost"
            @click="loadSection(section)"
          >
            Retry
          </button>
        </div>
      </template>

      <template v-else-if="display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="grid">
          <VideoCard
            v-for="v in display[section.id]"
            :key="v.id"
            :video="v"
          />
        </div>
      </template>
    </template>

    <EmptyState
      v-if="!onboarding && !anyLoading && !anyVideos"
      title="Let’s fill this page"
      icon="✦"
      body="Pick a few interests and Tubora will build sections around them, import subscriptions from another app, or search for something to watch."
    >
      <button
        class="btn btn-primary"
        @click="customising = true"
      >
        Pick interests
      </button>
      <button
        class="btn btn-ghost"
        @click="router.push('/search')"
      >
        Search videos
      </button>
      <button
        class="btn btn-ghost"
        @click="fileInput?.click()"
      >
        Import subscriptions
      </button>
    </EmptyState>

    <div class="row wrap footer-actions">
      <button
        class="btn btn-ghost"
        @click="fileInput?.click()"
      >
        Import subscriptions
      </button>
      <button
        v-if="!onboarding"
        class="btn btn-ghost"
        @click="customising = true"
      >
        {{ interests.length ? 'Edit interests' : 'Pick interests' }}
      </button>
      <input
        ref="fileInput"
        type="file"
        accept=".json,.csv,.opml,.xml,.txt"
        hidden
        @change="onImport"
      >
    </div>

    <SheetModal
      :open="customising"
      title="Customise your homepage"
      @close="customising = false"
    >
      <InterestPicker
        v-if="customising"
        :initial="interests"
        heading="What do you want to see?"
        save-label="Save interests"
        skip-label="Cancel"
        @save="saveInterests"
        @skip="customising = false"
      />
    </SheetModal>
  </div>
</template>
<style scoped>
.head { align-items: flex-start; flex-wrap: wrap; }
.head h1 { margin-bottom: var(--space-1); }
.sub { margin: 0 0 var(--space-3); }
.onboarding { margin: var(--space-4) 0 var(--space-2); }
.section-error {
  display: flex; align-items: center; gap: var(--space-4); flex-wrap: wrap;
  padding: var(--space-4);
}
.section-error p { margin: 0; flex: 1; min-width: 200px; }
.footer-actions { margin-top: var(--space-6); }
</style>
