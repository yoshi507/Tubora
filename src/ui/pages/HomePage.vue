<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { VideoSummary } from '@/core/types';
import { dedupeSectionVideos, ensureRecordEntry, initialFetchSectionIds, needsOnboarding, planHomeSections, sectionItemCap, withSectionTimeout, type HomeSection } from '@/core/homeFeed';
import { getCached, setCached } from '@/core/resultCache';
import { svcSearch, svcSubscriptionFeed, svcTrending } from '@/stores/services';
import { useLibraryStore } from '@/stores/library';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import VideoCard from '../components/VideoCard.vue';
import InterestPicker from '../components/InterestPicker.vue';
import SheetModal from '../components/SheetModal.vue';
import EmptyState from '../components/EmptyState.vue';
import SkeletonGrid from '../components/SkeletonGrid.vue';
import AppIcon from '../components/AppIcon.vue';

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

interface SectionState { loading: boolean; started: boolean; error: unknown; videos: VideoSummary[] }
const sections = reactive<Record<string, SectionState>>({});
let generation = 0;
let observer: IntersectionObserver | null = null;

async function fetchSection(section: HomeSection): Promise<VideoSummary[]> {
  const cap = sectionItemCap(section.kind);
  switch (section.kind) {
    case 'subscriptions':
      return (await svcSubscriptionFeed(library.subscriptions.map((c) => c.id))).slice(0, cap);
    case 'interest':
      return (await svcSearch(section.query ?? section.interest ?? '', { type: 'video' })).videos.slice(0, cap);
    case 'trending':
      return (await svcTrending()).slice(0, cap);
    default:
      return [];
  }
}

/*
 * Stale-while-revalidate: sections paint instantly from the result cache
 * (even below the fold / on resume) and refresh underneath. A section
 * younger than HOME_FRESH_MS skips the network entirely; Retry forces it.
 */
const HOME_FRESH_MS = 60_000;
function sectionCacheKey(section: HomeSection): string {
  if (section.kind !== 'subscriptions') return `home:${section.id}`;
  // Key by the subscription set so unsubscribing doesn't resurrect stale rows.
  let hash = 0;
  for (const id of library.subscriptions.map((c) => c.id).sort()) {
    for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return `home:subscriptions:${hash}`;
}
/** Seed a section from cache; returns true when fresh enough to skip fetching. */
function seedFromCache(section: HomeSection): boolean {
  const state = ensureRecordEntry(sections, section.id, () => ({ loading: false, started: false, error: null, videos: [] }));
  const cached = getCached<VideoSummary[]>(sectionCacheKey(section), HOME_FRESH_MS);
  if (!cached?.value.length) return false;
  if (!state.videos.length) state.videos = cached.value;
  return cached.fresh;
}

/** Load (or retry) one section; a failure only affects that section. */
async function loadSection(section: HomeSection, gen = generation, force = false) {
  const state = ensureRecordEntry(sections, section.id, () => ({ loading: false, started: false, error: null, videos: [] }));
  state.started = true;
  const fresh = seedFromCache(section);
  if (fresh && !force) { state.loading = false; state.error = null; return; }
  state.loading = true; state.error = null;
  try {
    const videos = await withSectionTimeout(fetchSection(section));
    if (gen === generation) {
      state.videos = videos;
      if (videos.length) setCached(sectionCacheKey(section), videos);
    }
  } catch (e) {
    // Cached rows stay on screen; the error card only shows when empty.
    if (gen === generation) state.error = e;
  } finally {
    if (gen === generation) state.loading = false;
  }
}

/*
 * First sections load immediately and in parallel (skeleton-first).
 * Below-fold sections are deferred until their placeholder nears the
 * viewport, so first paint / first content isn't competing with up to
 * nine extraction requests and ~100 thumbnail decodes at once.
 * No IntersectionObserver -> load everything (old behaviour).
 */
function observeDeferred(gen: number) {
  observer?.disconnect(); observer = null;
  const pending = plan.value.filter((sec) => sec.kind !== 'continue' && !sections[sec.id]?.started);
  if (!pending.length) return;
  if (typeof IntersectionObserver === 'undefined') {
    for (const sec of pending) void loadSection(sec, gen);
    return;
  }
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const id = (entry.target as HTMLElement).dataset.sectionId;
      const sec = plan.value.find((x) => x.id === id);
      observer?.unobserve(entry.target);
      if (sec && gen === generation && !sections[sec.id]?.started) void loadSection(sec, gen);
    }
  }, { rootMargin: '900px 0px' });
  void nextTick(() => {
    if (gen !== generation || !observer) return;
    document.querySelectorAll<HTMLElement>('[data-section-id]').forEach((el) => {
      if (el.dataset.sectionId && !sections[el.dataset.sectionId]?.started) observer?.observe(el);
    });
  });
  // Failsafe: if the observer never fires (content-visibility, WebView
  // quirks), deferred sections load anyway instead of skeletoning
  // forever below the fold.
  setTimeout(() => {
    if (gen !== generation) return;
    for (const sec of pending) {
      if (!sections[sec.id]?.started) void loadSection(sec, gen);
    }
  }, 5_000);
}
onBeforeUnmount(() => { observer?.disconnect(); observer = null; });

function loadAll() {
  const gen = ++generation;
  const initial = initialFetchSectionIds(plan.value);
  for (const section of plan.value) {
    if (section.kind === 'continue') continue;
    const state = ensureRecordEntry(sections, section.id, () => ({ loading: false, started: false, error: null, videos: [] }));
    if (initial.has(section.id)) {
      void loadSection(section, gen); // parallel, not a waterfall
    } else {
      state.started = false; state.loading = false; state.error = null;
      seedFromCache(section); // stale rows now, network refresh when scrolled near
    }
  }
  observeDeferred(gen);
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
const anyLoading = computed(() => plan.value.some(
  (s) => s.kind !== 'continue' && (sections[s.id]?.loading || !sections[s.id]?.started)));
/* Only the very first visible cards load eagerly; the rest stay lazy. */
const eagerSectionId = computed(() => (library.continueWatching.length
  ? 'continue'
  : plan.value.find((s) => s.kind !== 'continue')?.id));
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
        <AppIcon name="customise" :size="18" /> Customise
      </button>
    </div>

    <InterestPicker
      v-if="onboarding"
      class="onboarding"
      require-selection
      @save="saveInterests"
      @skip="skipOnboarding"
    />

    <section
      v-for="section in plan"
      :key="section.id"
      class="home-section"
      :data-section-id="section.id"
    >
      <template v-if="section.kind === 'continue'">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <div class="grid">
          <VideoCard
            v-for="(h, i) in library.continueWatching.slice(0, sectionItemCap('continue'))"
            :key="h.videoId"
            :video="{ id: h.videoId, title: h.title, channelId: '', channelName: h.channelName, thumbnail: h.thumbnail, durationSec: h.durationSec }"
            :progress="h.durationSec ? h.positionSec / h.durationSec : 0"
            :eager="i < 2"
          />
        </div>
      </template>

      <template v-else-if="(!sections[section.id]?.started || sections[section.id]?.loading) && !display[section.id]?.length">
        <h2 class="section-title">
          {{ section.title }}
        </h2>
        <SkeletonGrid :count="sections[section.id]?.started ? 4 : 2" />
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
            @click="loadSection(section, generation, true)"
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
            v-for="(v, i) in display[section.id]"
            :key="v.id"
            :video="v"
            :eager="section.id === eagerSectionId && i < 2"
          />
        </div>
      </template>
    </section>

    <EmptyState
      v-if="!onboarding && !anyLoading && !anyVideos"
      title="Let’s fill this page"
      icon="sparkles"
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
/* Below-fold sections skip layout/paint until near the viewport. */
.home-section { content-visibility: auto; contain-intrinsic-size: auto 520px; }
</style>
