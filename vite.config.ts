import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const geminiProxy = {
  '/api/gemini': {
    target: 'https://generativelanguage.googleapis.com',
    changeOrigin: true,
    rewrite: (requestPath: string) => requestPath.replace(/^\/api\/gemini/, '/v1beta'),
  },
};

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 3000,
    proxy: geminiProxy,
  },
  preview: {
    port: 3000,
    proxy: geminiProxy,
  },
});
