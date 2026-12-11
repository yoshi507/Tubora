<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePlayerStore } from '@/stores/player';
import { useSessionStore } from '@/stores/session';
import { initials } from '../format';
import SheetModal from './SheetModal.vue';
import AppIcon, { type AppIconName } from './AppIcon.vue';

const router = useRouter();
const route = useRoute();
const player = usePlayerStore();
const session = useSessionStore();

/*
 * Phone bottom bar: exactly 5 destinations — Home, Shorts, Subscriptions,
 * Library, More (rendered after this list). Shorts lives ON the bar, not
 * buried in More.
 * Label fit at 360px: bar inner width = 360 − 20 (margins) − 8 (padding)
 * = 332px → ~66px/item. "Subscriptions" at a legible 11px/650 weight is
 * ~72px and would clip/overflow, so the visible label is "Subs" while
 * aria-label/title keep the full word. Every other label fits in full.
 */
const phoneNav = [
  { name: 'home', label: 'Home', ariaLabel: 'Home', icon: 'home', to: '/' },
  { name: 'shorts', label: 'Shorts', ariaLabel: 'Shorts', icon: 'shorts', to: '/shorts' },
  { name: 'subscriptions', label: 'Subs', ariaLabel: 'Subscriptions', icon: 'subscriptions', to: '/subscriptions' },
  { name: 'library', label: 'Library', ariaLabel: 'Library', icon: 'library', to: '/library' },
] as const;
const railNav = [
  { name: 'home', label: 'Home', icon: 'home', to: '/' },
  { name: 'shorts', label: 'Shorts', icon: 'shorts', to: '/shorts' },
  { name: 'subscriptions', label: 'Subscriptions', icon: 'subscriptions', to: '/subscriptions' },
  { name: 'library', label: 'Library', icon: 'library', to: '/library' },
  { name: 'music', label: 'Music', icon: 'music', to: '/music' },
  { name: 'downloads', label: 'Downloads', icon: 'download', to: '/downloads' },
  { name: 'history', label: 'History', icon: 'history', to: '/library?tab=history' },
  { name: 'later', label: 'Watch Later', icon: 'watch-later', to: '/library?tab=later' },
  { name: 'sync', label: 'Sync', icon: 'sync', to: '/sync' },
  { name: 'settings', label: 'Settings', icon: 'settings', to: '/settings' },
] as const;
/* No Shorts here any more — it is on the bottom bar / rail. */
const moreItems = [
  { label: 'Settings', icon: 'settings', to: '/settings' },
  { label: 'Sync devices', icon: 'sync', to: '/sync' },
  { label: 'Downloads', icon: 'download', to: '/downloads' },
  { label: 'History', icon: 'history', to: '/library?tab=history' },
  { label: 'Watch Later', icon: 'watch-later', to: '/library?tab=later' },
  { label: 'Music mode', icon: 'music', to: '/music' },
] as const satisfies readonly { label: string; icon: AppIconName; to: string }[];
const isActive = (name: string) => route.name === name
  || (name === 'library' && route.name === 'playlist')
  || (name === 'music' && route.name === 'music-player');
/* More lights up while the sheet is open or on a More-only destination. */
const moreActive = computed(() => session.moreSheetOpen
  || ['settings', 'sync', 'downloads', 'music', 'music-player'].includes(String(route.name)));

function toggleMusic() {
  player.toggleMusicMode();
  session.toast(player.musicMode ? 'Music mode on — audio-first, tap Tubora again to leave' : 'Music mode off', 'ok');
  router.push(player.musicMode ? '/music' : '/');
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
      ><AppIcon :name="player.musicMode ? 'music' : 'play'" :size="18" filled /></span>
      <span class="word">Tubora</span>
      <span
        v-if="player.musicMode"
        class="music-tag"
      >MUSIC</span>
    </button>
    <span class="spacer" />
    <button
      class="icon-btn search-btn"
      :class="{ active: route.name === 'search' }"
      aria-label="Search"
      title="Search"
      @click="router.push('/search')"
    >
      <AppIcon name="search" :size="23" />
    </button>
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
      ><AppIcon :name="item.icon" :size="22" :filled="isActive(item.name)" /></span><span>{{ item.label }}</span>
    </RouterLink>
    <div class="rail-foot muted small">
      Private by default.<br>No account needed.
    </div>
  </nav>

  <main class="content">
    <slot />
  </main>

  <!-- Phone: floating glass bottom bar, exactly 5 items (Home, Shorts, Subs, Library, More). -->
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
      :aria-label="item.ariaLabel"
      :title="item.ariaLabel"
      :aria-current="isActive(item.name) ? 'page' : undefined"
    >
      <span
        class="ic"
        aria-hidden="true"
      ><AppIcon :name="item.icon" :size="23" :filled="isActive(item.name)" /></span>
      <span class="tab-label">{{ item.label }}</span>
    </RouterLink>
    <button
      class="tab"
      :class="{ active: moreActive }"
      aria-haspopup="dialog"
      @click="session.moreSheetOpen = true"
    >
      <span
        class="ic"
        aria-hidden="true"
      ><AppIcon name="more" :size="24" /></span>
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
      ><AppIcon :name="item.icon" :size="21" /></span>
      <span>{{ item.label }}</span><span class="spacer" /><span
        class="muted"
        aria-hidden="true"
      ><AppIcon name="chevron-right" :size="18" /></span>
    </button>
  </SheetModal>
</template>
<style scoped>
/* Watch fullscreen (html.tubora-fullscreen, set by WatchPage): all app
   chrome hides so only the video + fullscreen control bar remain. */
:global(html.tubora-fullscreen) .topbar,
:global(html.tubora-fullscreen) .rail,
:global(html.tubora-fullscreen) .bottombar { display: none; }
.topbar { position: sticky; top: calc(8px + var(--safe-top)); z-index: 70; margin: calc(8px + var(--safe-top)) 12px 0;
  max-width: calc(100% - 24px); min-width: 0;
  height: var(--topbar-h); border-radius: var(--radius-pill); display: flex; align-items: center; gap: var(--space-3);
  padding: 0 10px 0 16px; }
@media (min-width: 820px) { .topbar { margin-left: calc(var(--rail-w) + 24px); margin-right: 24px; } }
.wordmark { display: flex; align-items: center; gap: 9px; padding: 6px 4px; flex: none; }
.orb { width: 34px; height: 34px; border-radius: 12px; display: grid; place-items: center; color: #fff;
  background: linear-gradient(140deg, var(--accent), #7c3aed); box-shadow: 0 6px 16px color-mix(in srgb, var(--accent) 50%, transparent), inset 0 1px 0 rgba(255,255,255,.5); }
.word { font-size: 1.22rem; font-weight: 800; letter-spacing: -.03em; }
.music-tag { font-size: .62rem; font-weight: 800; letter-spacing: .12em; color: var(--accent); border: 1px solid var(--accent); padding: 2px 6px; border-radius: var(--radius-pill); }
@media (max-width: 480px) { .word { font-size: 1.05rem; } .music-tag { display: none; } }
.search-btn { width: 44px; height: 44px; }
.search-btn.active { background: var(--accent); color: var(--accent-ink); }
.avatar { width: 40px; height: 40px; border-radius: 50%; color: #fff; font-weight: 800; flex: none; box-shadow: var(--glass-specular), var(--glass-shadow); }
/* overflow-x:clip here is sticky-safe: the sticky .topbar is a sibling
   of .content, not inside it, and clip creates no scroll container. */
.content { min-height: 60dvh; min-width: 0; max-width: 100%; overflow-x: clip; }
@media (min-width: 820px) { .content { margin-left: var(--rail-w); } }

.rail { display: none; }
@media (min-width: 820px) {
  .rail { display: flex; flex-direction: column; gap: 4px; position: fixed; z-index: 65;
    left: 12px; top: calc(8px + var(--safe-top)); bottom: calc(12px + var(--safe-bottom));
    width: calc(var(--rail-w) - 24px); border-radius: var(--radius-l); padding: 84px 10px 14px; }
  .rail-item { display: flex; align-items: center; gap: 12px; min-height: 46px; padding: 0 14px; border-radius: var(--radius-pill); font-weight: 600; color: var(--ink-2); }
  .rail-item .ic { display: grid; place-items: center; }
  .rail-item:hover { background: var(--glass-tint-strong); color: var(--ink); }
  .rail-item.active { background: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 45%, transparent); }
  .rail-foot { margin-top: auto; padding: 0 14px; line-height: 1.5; }
}
.bottombar { position: fixed; z-index: 75; left: 10px; right: 10px; bottom: calc(10px + var(--safe-bottom));
  height: var(--bottombar-h); border-radius: 26px; display: flex; padding: 4px; }
@media (min-width: 820px) { .bottombar { display: none; } }
/* 360px fit, 5 items: inner width 332px → ~66px/item. "Subs" (full word in
   aria-label) is the only shortened label; see phoneNav comment. */
.tab { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  border-radius: 20px; color: var(--ink-2); font-weight: 650; }
.tab .ic { display: grid; place-items: center; line-height: 1; }
.tab-label { font-size: 11px; letter-spacing: -.02em; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.tab.active { background: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 45%, transparent), inset 0 1px 0 rgba(255,255,255,.45); }
.more-row { display: flex; align-items: center; gap: var(--space-3); width: 100%; min-height: 58px; padding: 6px 8px; border-radius: var(--radius-m); font-weight: 650; text-align: left; }
.more-row:hover { background: var(--glass-tint); }
.more-ic { width: 42px; height: 42px; border-radius: 14px; display: grid; place-items: center; }
</style>
