import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.seupaulo.delivery',
  appName: 'Seu Paulo Delivery',
  webDir: 'dist',
  backgroundColor: '#121010',
  ios: {
    // AppDelegate owns foreground presentation and notification tap routing.
    handleApplicationNotifications: false,
  },
  server: {
    androidScheme: 'https',
  },
};

export default config;
