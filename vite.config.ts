import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
export default defineConfig({
  plugins: [vue()],
  base: './',
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 2500,
    // Modern WebView (Capacitor) + Electron: no legacy helpers/polyfills.
    target: 'es2022',
    minify: 'esbuild',
    cssCodeSplit: true,
    cssMinify: 'esbuild',
    // Native modulepreload support in target WebViews; skip the polyfill.
    modulePreload: { polyfill: false },
    reportCompressedSize: false,
    rollupOptions: {
      output: {
        /*
         * Keep the two heavyweights in their own chunks so they can never
         * be merged into (or preloaded with) the initial bundle. Both are
         * only reached via dynamic import: shaka from playback, youtubei
         * from extraction — neither is on the first-paint path.
         */
        manualChunks(id: string) {
          if (id.includes('node_modules/shaka-player')) return 'shaka';
          if (id.includes('node_modules/youtubei.js') || id.includes('node_modules/bgutils-js')) return 'youtubei';
          return undefined;
        },
      },
    },
  },
});
