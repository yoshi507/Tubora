import { defineStore } from 'pinia';
import { defaultSettings, type AppSettings, type GlassMode } from '@/core/types';
import { sanitiseInterests } from '@/core/homeFeed';
import { resetExtraction } from './services';

const KEY = 'tubora.settings.v1';
/** Merge stored settings over defaults (old saves may lack newer fields). */
function merge(stored: Partial<AppSettings>): AppSettings {
  const merged = { ...defaultSettings, ...stored };
  merged.interests = sanitiseInterests(merged.interests);
  merged.onboardingDone = merged.onboardingDone === true;
  return merged;
}
function load(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return merge(JSON.parse(raw) as Partial<AppSettings>);
  } catch { /* corrupted storage -> defaults */ }
  return { ...defaultSettings };
}

export const useSettingsStore = defineStore('settings', {
  state: (): { settings: AppSettings; systemDark: boolean } => ({
    settings: load(),
    systemDark: typeof matchMedia !== 'undefined' ? matchMedia('(prefers-color-scheme: dark)').matches : true,
  }),
  getters: {
    effectiveTheme(state): 'dark' | 'light' {
      return state.settings.theme === 'system' ? (state.systemDark ? 'dark' : 'light') : state.settings.theme;
    },
  },
  actions: {
    /** Apply glass mode / theme / accent / accessibility to <html>. The glass switch goes through here. */
    apply() {
      const s = this.settings;
      const root = document.documentElement;
      root.dataset.glass = s.glassMode;
      root.dataset.theme = this.effectiveTheme;
      root.style.setProperty('--accent', s.accent || defaultSettings.accent);
      root.classList.toggle('larger-text', s.largerText);
      root.classList.toggle('reduce-motion', s.reduceMotion);
    },
    persist() {
      try { localStorage.setItem(KEY, JSON.stringify(this.settings)); } catch { /* storage full/blocked */ }
    },
    update(patch: Partial<AppSettings>) {
      if (patch.interests) patch = { ...patch, interests: sanitiseInterests(patch.interests) };
      Object.assign(this.settings, patch);
      this.persist();
      this.apply();
      if (patch.proxyUrl !== undefined || patch.invidiousInstances || patch.pipedInstances) resetExtraction();
    },
    setGlassMode(mode: GlassMode) { this.update({ glassMode: mode }); },
    watchSystemTheme() {
      if (typeof matchMedia === 'undefined') return;
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        this.systemDark = e.matches;
        if (this.settings.theme === 'system') this.apply();
      });
    },
    reset() {
      this.settings = { ...defaultSettings };
      this.persist();
      this.apply();
      resetExtraction();
    },
    exportJson(): string { return JSON.stringify(this.settings, null, 2); },
    importJson(text: string): boolean {
      try {
        const parsed = JSON.parse(text) as Partial<AppSettings>;
        this.settings = merge(parsed);
        this.persist(); this.apply(); resetExtraction();
        return true;
      } catch { return false; }
    },
  },
});
