import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      injectManifest: { globPatterns: ['**/*.{js,css,html,woff2}'] },
      manifest: {
        name: 'onki',
        short_name: 'onki',
        description: 'Daily Japanese review',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#FBFAF8',
        theme_color: '#FBFAF8',
        orientation: 'portrait',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          // A separate maskable draw, not the same file: Android crops to a
          // shape of its choosing, and the seal has to survive the circle.
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
  server: {
    proxy: {
      // The browser's own Host has to arrive: without a password the server
      // compares it with the Origin, and Vite's short form rewrites it.
      '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false },
      '/media': { target: 'http://127.0.0.1:8080', changeOrigin: false },
    },
  },
});
