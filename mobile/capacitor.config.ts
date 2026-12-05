import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'io.tubora.app',
  appName: 'Tubora',
  webDir: '../dist/web',
  bundledWebRuntime: false,
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    allowNavigation: [
      'www.youtube.com',
      'youtube.com',
      'youtu.be',
      '*.googlevideo.com',
      '*.youtube.com'
    ]
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      launchAutoHide: true,
      backgroundColor: '#10131b',
      showSpinner: false
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#10131b'
    }
  }
}

export default config
