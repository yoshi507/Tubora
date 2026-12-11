<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePlayerStore } from '@/stores/player';
import { useSessionStore } from '@/stores/session';
import { initials } from '../format';
import SheetModal from './SheetModal.vue';

const router = useRouter();
const route = useRoute();
const player = usePlayerStore();
const session = useSessionStore();
const query = ref(typeof route.query.q === 'string' ? route.query.q : '');

/* Phone bottom bar: EXACTLY these 4 destinations. Everything else is in More. */
const phoneNav = [
  { name: 'home', label: 'Home', icon: '⌂', to: '/' },
  { name: 'subscriptions', label: 'Subscriptions', icon: '▦', to: '/subscriptions' },
  { name: 'library', label: 'Library', icon: '▤', to: '/library' },
] as const;
const railNav = [
  ...phoneNav,
  { name: 'shorts', label: 'Shorts', icon: '⚡', to: '/shorts' },
  { name: 'music', label: 'Music', icon: '♪', to: '/music' },
  { name: 'downloads', label: 'Downloads', icon: '⬇', to: '/downloads' },
  { name: 'history', label: 'History', icon: '↺', to: '/library?tab=history' },
  { name: 'later', label: 'Watch Later', icon: '◷', to: '/library?tab=later' },
  { name: 'sync', label: 'Sync', icon: '⇄', to: '/sync' },
  { name: 'settings', label: 'Settings', icon: '⚙', to: '/settings' },
] as const;
const moreItems = [
  { label: 'Shorts', icon: '⚡', to: '/shorts' },
  { label: 'Settings', icon: '⚙', to: '/settings' },
  { label: 'Sync devices', icon: '⇄', to: '/sync' },
  { label: 'Downloads', icon: '⬇', to: '/downloads' },
  { label: 'History', icon: '↺', to: '/library?tab=history' },
  { label: 'Watch Later', icon: '◷', to: '/library?tab=later' },
  { label: 'Music mode', icon: '♪', to: '/music' },
];
const isActive = (name: string) => route.name === name
  || (name === 'library' && ['playlist'].includes(String(route.name)))
  || (name === 'music' && route.name === 'music-player');

function toggleMusic() {
  player.toggleMusicMode();
  session.toast(player.musicMode ? 'Music mode on — audio-first, tap Tubora again to leave' : 'Music mode off', 'ok');
  router.push(player.musicMode ? '/music' : '/');
}
function submitSearch() {
  const q = query.value.trim();
  if (q) router.push({ path: '/search', query: { q } });
}
function go(to: string) { session.moreSheetOpen = false; router.push(to); }
</script>
<template>
  <header class="topbar glass">
    <button
      class="wordmark"
      :aria-pressed="player.musicMode"
      title="Tap to toggle music mode"
      @click="toggleMusic"
    >
      <span
        class="orb"
        aria-hidden="true"
      >{{ player.musicMode ? '♪' : '▶' }}</span>
      <span class="word">Tubora</span>
      <span
        v-if="player.musicMode"
        class="music-tag"
      >MUSIC</span>
    </button>
    <form
      class="search"
      role="search"
      @submit.prevent="submitSearch"
    >
      <input
        v-model="query"
        class="field"
        type="search"
        placeholder="Search videos, channels…"
        aria-label="Search"
        enterkeyhint="search"
      >
      <button
        class="icon-btn search-btn"
        type="submit"
        aria-label="Search"
      >
        ⌕
      </button>
    </form>
    <button
      class="avatar"
      :style="{ background: session.profile.avatarColor }"
      :aria-label="`Profile: ${session.profile.name}. Open settings`"
      @click="router.push('/settings')"
    >
      {{ initials(session.profile.name) }}
    </button>
  </header>

  <nav
    class="rail glass"
    aria-label="Primary"
  >
    <RouterLink
      v-for="item in railNav"
      :key="item.name"
      :to="item.to"
      class="rail-item"
      :class="{ active: isActive(item.name) }"
    >
      <span
        class="ic"
        aria-hidden="true"
      >{{ item.icon }}</span><span>{{ item.label }}</span>
    </RouterLink>
    <div class="rail-foot muted small">
      Private by default.<br>No account needed.
    </div>
  </nav>

  <main class="content">
    <slot />
  </main>

  <!-- Phone: floating glass bottom bar, exactly 4 items with full labels. -->
  <nav
    class="bottombar glass glass-strong"
    aria-label="Primary"
  >
    <RouterLink
      v-for="item in phoneNav"
      :key="item.name"
      :to="item.to"
      class="tab"
      :class="{ active: isActive(item.name) }"
    >
      <span
        class="ic"
        aria-hidden="true"
      >{{ item.icon }}</span>
      <span class="tab-label">{{ item.label }}</span>
    </RouterLink>
    <button
      class="tab"
      :class="{ active: session.moreSheetOpen }"
      aria-haspopup="dialog"
      @click="session.moreSheetOpen = true"
    >
      <span
        class="ic"
        aria-hidden="true"
      >•••</span>
      <span class="tab-label">More</span>
    </button>
  </nav>

  <SheetModal
    :open="session.moreSheetOpen"
    title="More"
    @close="session.moreSheetOpen = false"
  >
    <button
      v-for="item in moreItems"
      :key="item.label"
      class="more-row"
      @click="go(item.to)"
    >
      <span
        class="more-ic glass"
        aria-hidden="true"
      >{{ item.icon }}</span>
      <span>{{ item.label }}</span><span class="spacer" /><span
        class="muted"
        aria-hidden="true"
      >›</span>
    </button>
  </SheetModal>
</template>
<style scoped>
.topbar { position: sticky; top: calc(8px + var(--safe-top)); z-index: 70; margin: calc(8px + var(--safe-top)) 12px 0;
  height: var(--topbar-h); border-radius: var(--radius-pill); display: flex; align-items: center; gap: var(--space-3);
  padding: 0 10px 0 16px; }
@media (min-width: 820px) { .topbar { margin-left: calc(var(--rail-w) + 24px); margin-right: 24px; } }
.wordmark { display: flex; align-items: center; gap: 9px; padding: 6px 4px; flex: none; }
.orb { width: 34px; height: 34px; border-radius: 12px; display: grid; place-items: center; color: #fff; font-size: .95rem;
  background: linear-gradient(140deg, var(--accent), #7c3aed); box-shadow: 0 6px 16px color-mix(in srgb, var(--accent) 50%, transparent), inset 0 1px 0 rgba(255,255,255,.5); }
.word { font-size: 1.22rem; font-weight: 800; letter-spacing: -.03em; }
.music-tag { font-size: .62rem; font-weight: 800; letter-spacing: .12em; color: var(--accent); border: 1px solid var(--accent); padding: 2px 6px; border-radius: var(--radius-pill); }
@media (max-width: 480px) { .word { font-size: 1.05rem; } .music-tag { display: none; } }
.search { flex: 1; display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 620px; margin-inline: auto; }
.search .field { min-width: 0; }
.search-btn { font-size: 1.3rem; }
.avatar { width: 40px; height: 40px; border-radius: 50%; color: #fff; font-weight: 800; flex: none; box-shadow: var(--glass-specular), var(--glass-shadow); }
.content { min-height: 60dvh; }
@media (min-width: 820px) { .content { margin-left: var(--rail-w); } }

.rail { display: none; }
@media (min-width: 820px) {
  .rail { display: flex; flex-direction: column; gap: 4px; position: fixed; z-index: 65;
    left: 12px; top: calc(8px + var(--safe-top)); bottom: calc(12px + var(--safe-bottom));
    width: calc(var(--rail-w) - 24px); border-radius: var(--radius-l); padding: 84px 10px 14px; }
  .rail-item { display: flex; align-items: center; gap: 12px; min-height: 46px; padding: 0 14px; border-radius: var(--radius-pill); font-weight: 600; color: var(--ink-2); }
  .rail-item:hover { background: var(--glass-tint-strong); color: var(--ink); }
  .rail-item.active { background: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 45%, transparent); }
  .rail-foot { margin-top: auto; padding: 0 14px; line-height: 1.5; }
}
.bottombar { position: fixed; z-index: 75; left: 12px; right: 12px; bottom: calc(10px + var(--safe-bottom));
  height: var(--bottombar-h); border-radius: 26px; display: flex; padding: 6px; }
@media (min-width: 820px) { .bottombar { display: none; } }
/* 360px fit: bar inner width = 360 − 24 (margins) − 12 (padding) = 324px → 81px/item.
   Longest label "Subscriptions" at 11px system-ui ≈ 72px, nowrap, so full labels fit. */
.tab { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  border-radius: 20px; color: var(--ink-2); font-weight: 650; }
.tab .ic { font-size: 1.25rem; line-height: 1.1; }
.tab-label { font-size: 11px; letter-spacing: -.02em; white-space: nowrap; }
.tab.active { background: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 45%, transparent), inset 0 1px 0 rgba(255,255,255,.45); }
.more-row { display: flex; align-items: center; gap: var(--space-3); width: 100%; min-height: 58px; padding: 6px 8px; border-radius: var(--radius-m); font-weight: 650; text-align: left; }
.more-row:hover { background: var(--glass-tint); }
.more-ic { width: 42px; height: 42px; border-radius: 14px; display: grid; place-items: center; font-size: 1.1rem; }
</style>
