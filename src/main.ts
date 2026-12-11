import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import { registerSettingsProvider } from '@/stores/services';
import '@/ui/styles/glass.css';
import '@/ui/styles/base.css';

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
app.use(router);

/*
 * Apply persisted glass/theme/accent before first paint of routed content.
 * This is the only store work on the critical path: it is a small
 * localStorage read, and index.html has already painted the matching
 * background + boot splash, so there is no white frame to cover.
 * Library/session state loads lazily with the first page that needs it.
 */
const settings = useSettingsStore(pinia);
registerSettingsProvider(() => settings.settings);
settings.apply();

const session = useSessionStore(pinia);
app.config.errorHandler = (err) => {
  session.log('error', err instanceof Error ? err.message : String(err));
};
addEventListener('unhandledrejection', (e) => {
  session.log('error', `Unhandled: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`);
});

app.mount('#app');

/* Everything below is deferred off the first-paint path. */
function whenIdle(fn: () => void) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 50);
}

whenIdle(() => {
  settings.watchSystemTheme();
  // Native splash: hide now that real UI is mounted (auto-hide is the
  // failsafe in capacitor.config.ts if this import ever fails).
  void import('@capacitor/splash-screen')
    .then(({ SplashScreen }) => SplashScreen.hide())
    .catch(() => { /* web/Electron: no native splash */ });
});

/* Fade the inline boot splash once the app has painted a frame. */
requestAnimationFrame(() => {
  const splash = document.getElementById('boot-splash');
  if (!splash) return;
  splash.classList.add('done');
  setTimeout(() => splash.remove(), 300);
});
