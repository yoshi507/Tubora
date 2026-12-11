import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';

/* Hash history: works identically in Electron, Capacitor and plain file hosting.
   Deliberately NO About page/route. */
const routes: RouteRecordRaw[] = [
  { path: '/', name: 'home', component: () => import('@/ui/pages/HomePage.vue') },
  { path: '/subscriptions', name: 'subscriptions', component: () => import('@/ui/pages/SubscriptionsPage.vue') },
  { path: '/shorts', name: 'shorts', component: () => import('@/ui/pages/ShortsPage.vue') },
  { path: '/channel/:id', name: 'channel', component: () => import('@/ui/pages/ChannelPage.vue') },
  { path: '/watch/:id', name: 'watch', component: () => import('@/ui/pages/WatchPage.vue') },
  { path: '/library', name: 'library', component: () => import('@/ui/pages/LibraryPage.vue') },
  { path: '/playlist/:id', name: 'playlist', component: () => import('@/ui/pages/PlaylistPage.vue') },
  { path: '/search', name: 'search', component: () => import('@/ui/pages/SearchPage.vue') },
  { path: '/downloads', name: 'downloads', component: () => import('@/ui/pages/DownloadsPage.vue') },
  { path: '/history', redirect: { path: '/library', query: { tab: 'history' } } },
  { path: '/watch-later', redirect: { path: '/library', query: { tab: 'later' } } },
  { path: '/music', name: 'music', component: () => import('@/ui/pages/MusicPage.vue') },
  { path: '/music/player', name: 'music-player', component: () => import('@/ui/pages/MusicPlayerPage.vue') },
  { path: '/sync', name: 'sync', component: () => import('@/ui/pages/SyncPage.vue') },
  { path: '/settings', name: 'settings', component: () => import('@/ui/pages/SettingsPage.vue') },
  { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('@/ui/pages/NotFoundPage.vue') },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});
export default router;
