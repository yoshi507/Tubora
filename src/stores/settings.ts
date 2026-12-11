import { defineStore } from 'pinia';
import { defaultSettings, type AppSettings, type GlassMode } from '@/core/types';
import { sanitiseInterests } from '@/core/homeFeed';
import { resetExtraction } from './services';

const KEY = 'tubora.settings.v1';
/*
 * Glass default (performance): backdrop blur is the main Android WebView
 * cost, so first-run / no-saved-choice installs on native or small/touch
 * screens start on Reduced instead of Full. A glass mode the user has
 * actually saved is always respected, and the Settings switch can still
 * pick Full anywhere (glass.css also caps blur radius on touch screens).
 */
export interface GlassEnv { native?: boolean; coarsePointer?: boolean; viewportWidth?: number }
function detectGlassEnv(): GlassEnv {
  try {
    const w = globalThis as { Capacitor?: { isNativePlatform?: () => boolean }; innerWidth?: number };
    return {
      native: w.Capacitor?.isNativePlatform?.() === true,
      coarsePointer: typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches,
      viewportWidth: typeof w.innerWidth === 'number' ? w.innerWidth : undefined,
    };
  } catch { return {}; }
}
export function defaultGlassMode(env: GlassEnv = detectGlassEnv()): GlassMode {
  return env.native || env.coarsePointer
    || (env.viewportWidth !== undefined && env.viewportWidth < 820)
    ? 'reduced' : 'full';
}
/** Saved choice wins; anything missing/invalid falls back to the performant default. */
export function resolveGlassMode(stored: unknown, env?: GlassEnv): GlassMode {
  return stored === 'full' || stored === 'reduced' || stored === 'off'
    ? stored : defaultGlassMode(env);
}
/*
 * One-time glass migration (v0.2.0 perf): installs that saved Full glass
 * before the performant default existed stay on Full forever, and Full
 * backdrop blur is the main Android WebView jank. On the first load
 * after this shipped, a stored Full on a native/coarse-pointer device
 * becomes Reduced — once. The versioned flag is set on that first load
 * whatever the outcome, so re-picking Full in Settings afterwards
 * sticks permanently. Desktop/fine-pointer Full is untouched.
 */
export const GLASS_MIGRATION_KEY = 'tubora.glassMigration.v1';
/** 'reduced' when the one-time migration applies, else null. Pure. */
export function glassMigration(
  stored: unknown, env: GlassEnv, alreadyMigrated: boolean,
): GlassMode | null {
  if (alreadyMigrated || stored !== 'full') return null;
  return env.native || env.coarsePointer ? 'reduced' : null;
}
function freshSettings(): AppSettings {
  return { ...defaultSettings, glassMode: defaultGlassMode() };
}

/** Merge stored settings over defaults (old saves may lack newer fields). */
function merge(stored: Partial<AppSettings>): AppSettings {
  const merged = { ...defaultSettings, ...stored };
  merged.glassMode = resolveGlassMode(stored.glassMode);
  merged.interests = sanitiseInterests(merged.interests);
  merged.onboardingDone = merged.onboardingDone === true;
  return merged;
}
function load(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<AppSettings>;
      const merged = merge(stored);
      const alreadyMigrated = localStorage.getItem(GLASS_MIGRATION_KEY) !== null;
      const migrated = glassMigration(stored.glassMode, detectGlassEnv(), alreadyMigrated);
      if (!alreadyMigrated) {
        // Stamp the flag on first load regardless of outcome, and write
        // the migrated mode back so it is the new saved choice.
        try {
          localStorage.setItem(GLASS_MIGRATION_KEY, '1');
          if (migrated) {
            merged.glassMode = migrated;
            localStorage.setItem(KEY, JSON.stringify(merged));
          }
        } catch { /* storage blocked: migration retries next load */ }
      }
      return merged;
    }
    // Fresh install already defaults to Reduced on native/coarse;
    // stamp the flag so a later deliberate Full is never migrated.
    try { localStorage.setItem(GLASS_MIGRATION_KEY, '1'); } catch { /* ignore */ }
  } catch { /* corrupted storage -> defaults */ }
  return freshSettings();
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
      this.settings = freshSettings();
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
