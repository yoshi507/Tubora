import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'io.tubora.app',
  appName: 'Tubora',
  webDir: 'dist',
  // Matches the dark --bg in glass.css and the inline boot splash in
  // index.html, so native splash -> WebView -> app is one colour, no
  // white flash on launch or resume.
  backgroundColor: '#070b14',
  // App shell, not a web page: no pinch-zoom of the UI. (The native
  // plugin also calls setSupportZoom(false); text scaling via system
  // font size / in-app larger-text remains available.)
  android: { zoomEnabled: false },
  // LAN sync: plain-HTTP exchange with the paired desktop (payload is
  // AES-GCM encrypted); without this Android blocks cleartext.
  server: { cleartext: true },
  plugins: {
    SplashScreen: {
      launchShowDuration: 800,
      // Failsafe auto-hide; main.ts also hides it explicitly after mount.
      launchAutoHide: true,
      backgroundColor: '#070b14',
      showSpinner: false,
      splashFullScreen: false,
      splashImmersive: false,
    },
  },
};
export default config;
