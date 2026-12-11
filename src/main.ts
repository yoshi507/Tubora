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

/* Apply persisted glass/theme/accent before first paint of routed content. */
const settings = useSettingsStore(pinia);
registerSettingsProvider(() => settings.settings);
settings.apply();
settings.watchSystemTheme();

const session = useSessionStore(pinia);
app.config.errorHandler = (err) => {
  session.log('error', err instanceof Error ? err.message : String(err));
};
addEventListener('unhandledrejection', (e) => {
  session.log('error', `Unhandled: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`);
});

app.mount('#app');
