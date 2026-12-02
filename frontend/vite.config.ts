import { DEFAULT_API_PORT, DEV_UI_PORT, LOOPBACK_HOST } from '@atlasdesk/shared';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  optimizeDeps: { exclude: ['@atlasdesk/shared'] },
  server: {
    host: LOOPBACK_HOST,
    port: DEV_UI_PORT,
    strictPort: true,
    cors: false,
    proxy: {
      '/api': { target: `http://${LOOPBACK_HOST}:${DEFAULT_API_PORT}`, changeOrigin: false },
    },
  },
});
