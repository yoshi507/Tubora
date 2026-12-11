<script setup lang="ts">
import { computed, ref } from 'vue';
import type { GlassMode } from '@/core/types';
import { useSettingsStore } from '@/stores/settings';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore, downloadText } from '@/stores/session';
import { fmtBytes } from '../format';
import EmptyState from '../components/EmptyState.vue';
import InterestPicker from '../components/InterestPicker.vue';

const settings = useSettingsStore();
const library = useLibraryStore();
const session = useSessionStore();
const s = computed(() => settings.settings);
const filter = ref('');
const importInput = ref<HTMLInputElement | null>(null);
const editingInterests = ref(false);
const accents = ['#2f7bff', '#7c3aed', '#0ea5b7', '#22c55e', '#f59e0b', '#ef4444', '#ec4899'];
const glassModes: { value: GlassMode; label: string; blurb: string }[] = [
  { value: 'full', label: 'Full glass', blurb: 'Deep blur, saturated colour, specular edges' },
  { value: 'reduced', label: 'Reduced', blurb: 'Lighter blur, more opaque — easier on battery' },
  { value: 'off', label: 'Off', blurb: 'Solid surfaces, no blur at all' },
];
const groups = [
  { id: 'interests', title: 'Homepage interests', keywords: 'interests homepage home feed customise customize personalise personalize topics onboarding' },
  { id: 'appearance', title: 'Appearance', keywords: 'glass theme dark light accent colour color larger text motion transparency' },
  { id: 'playback', title: 'Playback', keywords: 'audio only sponsorblock dearrow captions quality' },
  { id: 'network', title: 'Network & instances', keywords: 'proxy invidious piped instance route blocked' },
  { id: 'data', title: 'Your data', keywords: 'import export storage backup subscriptions history delete wipe' },
  { id: 'profile', title: 'Profile', keywords: 'name avatar profile' },
];
const visible = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return groups.filter((g) => !q || `${g.title} ${g.keywords}`.toLowerCase().includes(q));
});
const show = (id: string) => visible.value.some((g) => g.id === id);

function lines(v: string): string[] { return v.split('\n').map((x) => x.trim()).filter(Boolean); }
async function onImport(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try { session.toast(await library.importText(await file.text(), file.name), 'ok'); }
  catch (err) { session.toast(err instanceof Error ? err.message : 'Import failed', 'error'); }
}
function exportAll() {
  downloadText('tubora-backup.json', JSON.stringify({ settings: s.value, library: JSON.parse(library.exportJson()) }, null, 2), 'application/json');
}
function wipe() {
  if (confirm('Delete subscriptions, playlists, history, downloads list and settings on this device?')) {
    library.wipe(); settings.reset(); session.toast('Everything on this device was cleared', 'ok');
  }
}
</script>
<template>
  <div class="page settings">
    <h1>Settings</h1>
    <input
      v-model="filter"
      class="field search"
      type="search"
      placeholder="Search settings…"
      aria-label="Search settings"
    >
    <EmptyState
      v-if="!visible.length"
      title="No matching settings"
      :body="`Nothing matches “${filter}”.`"
    />

    <section
      v-if="show('interests')"
      class="glass glass-card group"
    >
      <h2>Homepage interests</h2>
      <p class="muted small">
        Tubora builds homepage and music sections around these. Stored only on this device.
      </p>
      <div
        v-if="s.interests.length"
        class="row wrap"
      >
        <span
          v-for="interest in s.interests"
          :key="interest"
          class="chip"
          aria-pressed="true"
        >{{ interest }}</span>
      </div>
      <p
        v-else
        class="muted small"
      >
        No interests picked yet — your homepage is just subscriptions and trending.
      </p>
      <div class="row wrap">
        <button
          class="btn btn-primary"
          @click="editingInterests = !editingInterests"
        >
          {{ editingInterests ? 'Close editor' : (s.interests.length ? 'Edit interests' : 'Pick interests') }}
        </button>
      </div>
      <InterestPicker
        v-if="editingInterests"
        :initial="s.interests"
        heading="What do you want to see?"
        save-label="Save interests"
        skip-label="Cancel"
        @save="(picked) => { settings.update({ interests: picked, onboardingDone: true }); editingInterests = false; session.toast('Interests saved', 'ok'); }"
        @skip="editingInterests = false"
      />
    </section>

    <section
      v-if="show('appearance')"
      class="glass glass-card group"
    >
      <h2>Appearance</h2>
      <div class="glass-hero">
        <div>
          <div class="row-title">
            Liquid glass
          </div>
          <p class="muted small">
            How much blur and transparency Tubora uses. Applies instantly, everywhere.
          </p>
        </div>
        <div
          class="segmented glass-switch"
          role="group"
          aria-label="Glass mode"
        >
          <button
            v-for="m in glassModes"
            :key="m.value"
            :aria-pressed="s.glassMode === m.value"
            :title="m.blurb"
            @click="settings.setGlassMode(m.value)"
          >
            {{ m.label }}
          </button>
        </div>
        <p class="muted small">
          {{ glassModes.find((m) => m.value === s.glassMode)?.blurb }}
        </p>
      </div>
      <div class="row-item">
        <div>
          <div class="row-title">
            Theme
          </div><p class="muted small">
            Dark, light, or follow your system.
          </p>
        </div>
        <div
          class="segmented"
          role="group"
          aria-label="Theme"
        >
          <button
            v-for="t in (['dark', 'light', 'system'] as const)"
            :key="t"
            :aria-pressed="s.theme === t"
            @click="settings.update({ theme: t })"
          >
            {{ t[0].toUpperCase() + t.slice(1) }}
          </button>
        </div>
      </div>
      <div class="row-item">
        <div>
          <div class="row-title">
            Accent colour
          </div><p class="muted small">
            Buttons, highlights and the ambient wash.
          </p>
        </div>
        <div class="swatches">
          <button
            v-for="c in accents"
            :key="c"
            class="swatch"
            :style="{ background: c }"
            :aria-label="`Accent ${c}`"
            :aria-pressed="s.accent === c"
            @click="settings.update({ accent: c })"
          />
          <label
            class="swatch swatch-custom"
            :aria-pressed="!accents.includes(s.accent)"
            title="Custom accent colour"
          >
            <span aria-hidden="true">+</span>
            <input
              type="color"
              :value="s.accent"
              aria-label="Custom accent colour"
              @input="settings.update({ accent: ($event.target as HTMLInputElement).value })"
            >
          </label>
        </div>
      </div>
      <label class="row-item">
        <div><div class="row-title">Larger text</div><p class="muted small">Scales interface text up.</p></div>
        <span class="switch"><input
          type="checkbox"
          :checked="s.largerText"
          @change="settings.update({ largerText: ($event.target as HTMLInputElement).checked })"
        ><span class="track" /></span>
      </label>
      <label class="row-item">
        <div><div class="row-title">Reduce motion</div><p class="muted small">Calms animations. Your system setting is always respected too.</p></div>
        <span class="switch"><input
          type="checkbox"
          :checked="s.reduceMotion"
          @change="settings.update({ reduceMotion: ($event.target as HTMLInputElement).checked })"
        ><span class="track" /></span>
      </label>
    </section>

    <section
      v-if="show('playback')"
      class="glass glass-card group"
    >
      <h2>Playback</h2>
      <label class="row-item">
        <div><div class="row-title">SponsorBlock</div><p class="muted small">Skip sponsor and self-promo segments automatically.</p></div>
        <span class="switch"><input
          type="checkbox"
          :checked="s.sponsorBlock"
          @change="settings.update({ sponsorBlock: ($event.target as HTMLInputElement).checked })"
        ><span class="track" /></span>
      </label>
      <label class="row-item">
        <div><div class="row-title">DeArrow</div><p class="muted small">Replace clickbait titles and thumbnails with calmer ones where available.</p></div>
        <span class="switch"><input
          type="checkbox"
          :checked="s.deArrow"
          @change="settings.update({ deArrow: ($event.target as HTMLInputElement).checked })"
        ><span class="track" /></span>
      </label>
      <label class="row-item">
        <div><div class="row-title">Audio-only by default</div><p class="muted small">Start videos as audio with artwork — saves data and battery.</p></div>
        <span class="switch"><input
          type="checkbox"
          :checked="s.audioOnlyDefault"
          @change="settings.update({ audioOnlyDefault: ($event.target as HTMLInputElement).checked })"
        ><span class="track" /></span>
      </label>
    </section>

    <section
      v-if="show('network')"
      class="glass glass-card group"
    >
      <h2>Network &amp; instances</h2>
      <p class="muted small">
        Tubora tries its own route first, then these community instances. If YouTube blocks your network, adding a proxy here usually fixes it.
      </p>
      <label class="stack-field">Proxy URL
        <input
          class="field"
          :value="s.proxyUrl"
          placeholder="https://proxy.example.com (optional)"
          @change="settings.update({ proxyUrl: ($event.target as HTMLInputElement).value.trim() })"
        ></label>
      <label class="stack-field">Invidious instances (one per line)
        <textarea
          class="field"
          :value="s.invidiousInstances.join('\n')"
          @change="settings.update({ invidiousInstances: lines(($event.target as HTMLTextAreaElement).value) })"
        /></label>
      <label class="stack-field">Piped instances (one per line)
        <textarea
          class="field"
          :value="s.pipedInstances.join('\n')"
          @change="settings.update({ pipedInstances: lines(($event.target as HTMLTextAreaElement).value) })"
        /></label>
    </section>

    <section
      v-if="show('profile')"
      class="glass glass-card group"
    >
      <h2>Profile</h2>
      <label class="stack-field">Display name
        <input
          class="field"
          :value="session.profile.name"
          @change="session.setProfile({ ...session.profile, name: ($event.target as HTMLInputElement).value.trim() || 'You' })"
        ></label>
      <div class="row-item">
        <div>
          <div class="row-title">
            Avatar colour
          </div>
        </div>
        <div class="swatches">
          <button
            v-for="c in accents"
            :key="c"
            class="swatch"
            :style="{ background: c }"
            :aria-label="`Avatar colour ${c}`"
            :aria-pressed="session.profile.avatarColor === c"
            @click="session.setProfile({ ...session.profile, avatarColor: c })"
          />
        </div>
      </div>
    </section>

    <section
      v-if="show('data')"
      class="glass glass-card group"
    >
      <h2>Your data</h2>
      <p class="muted small">
        Library data on this device: {{ fmtBytes(library.storageBytes()) }} ·
        {{ library.subscriptions.length }} subscriptions · {{ library.playlists.length }} playlists · {{ library.history.length }} history entries.
      </p>
      <div class="row wrap">
        <button
          class="btn btn-primary"
          @click="importInput?.click()"
        >
          Import…
        </button>
        <input
          ref="importInput"
          type="file"
          accept=".json,.csv,.opml,.xml,.txt"
          hidden
          @change="onImport"
        >
        <button
          class="btn btn-ghost"
          @click="exportAll"
        >
          Export backup
        </button>
        <button
          class="btn btn-ghost"
          @click="downloadText('tubora-logs.txt', session.exportLogs())"
        >
          Export logs
        </button>
        <button
          class="btn btn-ghost"
          @click="settings.reset(); session.toast('Settings reset to defaults', 'ok')"
        >
          Reset settings
        </button>
        <button
          class="btn btn-danger"
          @click="wipe"
        >
          Delete everything
        </button>
      </div>
      <p class="muted small">
        Import accepts Tubora backups and subscription exports from other apps (Takeout / OPML / CSV / JSON).
      </p>
    </section>
  </div>
</template>
<style scoped>
.settings { max-width: 860px; }
.search { margin-bottom: var(--space-5); }
.group { margin-bottom: var(--space-4); display: grid; gap: var(--space-3); }
.group h2 { margin: 0; font-size: var(--text-l); }
.glass-hero { display: grid; gap: var(--space-3); padding: var(--space-4); border-radius: var(--radius-m);
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 22%, transparent), transparent 65%);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); }
.glass-switch { justify-self: start; max-width: 100%; overflow-x: auto; }
.glass-switch button { min-height: 44px; padding: 0 20px; font-size: var(--text-m); }
.row-item { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); padding: var(--space-2) 0; flex-wrap: wrap; }
.row-title { font-weight: 700; } .row-item p, .glass-hero p { margin: 2px 0 0; }
.swatches { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.swatch { width: 34px; height: 34px; border-radius: 50%; box-shadow: var(--glass-specular), var(--glass-shadow); }
.swatch[aria-pressed="true"] { outline: 3px solid var(--ink); outline-offset: 2px; }
/* Custom colour: a circle in the swatch row (rainbow + plus), with the
   native colour input invisibly covering it — no stray square swatch. */
.swatch-custom { position: relative; display: grid; place-items: center; cursor: pointer;
  background: conic-gradient(#ef4444, #f59e0b, #22c55e, #0ea5b7, #2f7bff, #7c3aed, #ec4899, #ef4444);
  color: #fff; font-size: 20px; font-weight: 700; text-shadow: 0 1px 3px rgba(0,0,0,.45); }
.swatch-custom input[type="color"] { position: absolute; inset: 0; width: 100%; height: 100%;
  opacity: 0; border: 0; padding: 0; cursor: pointer; }
.stack-field { display: grid; gap: 6px; font-weight: 650; }
</style>
