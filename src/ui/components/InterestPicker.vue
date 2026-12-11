<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { INTEREST_SUGGESTIONS, MAX_INTERESTS, sanitiseInterests } from '@/core/homeFeed';
import AppIcon from './AppIcon.vue';

const props = withDefaults(defineProps<{
  /** Currently saved interests, pre-selected. */
  initial?: string[];
  heading?: string;
  subheading?: string;
  saveLabel?: string;
  skipLabel?: string;
  /** Onboarding: require at least one pick to save (Skip covers "none"). */
  requireSelection?: boolean;
}>(), {
  initial: () => [],
  heading: 'What do you want to see?',
  subheading: 'Pick a few things you’re into and Tubora will build your homepage around them. No account, no tracking — this stays on your device.',
  saveLabel: 'Build my homepage',
  skipLabel: 'Skip for now',
  requireSelection: false,
});
const emit = defineEmits<{ save: [interests: string[]]; skip: [] }>();

const selected = ref<string[]>(sanitiseInterests(props.initial));
const draft = ref('');
watch(() => props.initial, (v) => { selected.value = sanitiseInterests(v); });

/** Suggestion chips plus any custom interests already selected. */
const chips = computed(() => {
  const known = new Set(INTEREST_SUGGESTIONS.map((s) => s.toLowerCase()));
  return [...INTEREST_SUGGESTIONS, ...selected.value.filter((s) => !known.has(s.toLowerCase()))];
});
const isSelected = (chip: string) =>
  selected.value.some((s) => s.toLowerCase() === chip.toLowerCase());
const full = computed(() => selected.value.length >= MAX_INTERESTS);

function toggle(chip: string) {
  selected.value = isSelected(chip)
    ? selected.value.filter((s) => s.toLowerCase() !== chip.toLowerCase())
    : sanitiseInterests([...selected.value, chip]);
}
function addDraft() {
  const [cleaned] = sanitiseInterests([draft.value]);
  if (!cleaned) return;
  if (!isSelected(cleaned)) selected.value = sanitiseInterests([...selected.value, cleaned]);
  draft.value = '';
}
</script>
<template>
  <section class="picker glass glass-card">
    <h2>{{ heading }}</h2>
    <p class="muted">
      {{ subheading }}
    </p>

    <div
      class="chips"
      role="group"
      aria-label="Interests"
    >
      <button
        v-for="chip in chips"
        :key="chip"
        type="button"
        class="chip pick"
        :aria-pressed="isSelected(chip)"
        :disabled="full && !isSelected(chip)"
        @click="toggle(chip)"
      >
        <span
          v-if="isSelected(chip)"
          aria-hidden="true"
        ><AppIcon name="check" :size="16" /></span>{{ chip }}
      </button>
    </div>

    <form
      class="row add"
      @submit.prevent="addDraft"
    >
      <input
        v-model="draft"
        class="field grow"
        type="text"
        maxlength="40"
        placeholder="Add your own — e.g. Formula 1, LEGO, space…"
        aria-label="Add your own interest"
      >
      <button
        class="btn btn-ghost"
        type="submit"
        :disabled="!draft.trim() || full"
      >
        Add
      </button>
    </form>
    <p
      v-if="full"
      class="muted small"
    >
      That’s {{ MAX_INTERESTS }} — plenty for one homepage. Remove one to add another.
    </p>

    <div class="row actions">
      <button
        class="btn btn-primary"
        type="button"
        :disabled="requireSelection && !selected.length"
        @click="emit('save', [...selected])"
      >
        {{ saveLabel }}{{ selected.length ? ` (${selected.length})` : '' }}
      </button>
      <button
        class="btn btn-ghost"
        type="button"
        @click="emit('skip')"
      >
        {{ skipLabel }}
      </button>
    </div>
  </section>
</template>
<style scoped>
.picker { display: grid; gap: var(--space-4); padding: var(--space-5); }
.picker h2 { margin: 0; font-size: var(--text-xl); letter-spacing: -.01em; }
.picker p { margin: 0; max-width: 56ch; }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.pick {
  min-height: 44px; padding: 0 18px; font-size: var(--text-m);
  box-shadow: var(--glass-specular); transition: transform .15s var(--ease), background .15s;
}
.pick:active { transform: scale(.96); }
.pick[disabled] { opacity: .4; pointer-events: none; }
.add { max-width: 560px; }
.grow { flex: 1; min-width: 0; }
.actions { flex-wrap: wrap; }
</style>
