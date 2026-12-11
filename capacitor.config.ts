import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'io.tubora.app',
  appName: 'Tubora',
  webDir: 'dist',
  // Matches the dark --bg in glass.css and the inline boot splash in
  // index.html, so native splash -> WebView -> app is one colour, no
  // white flash on launch or resume.
  backgroundColor: '#070b14',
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
