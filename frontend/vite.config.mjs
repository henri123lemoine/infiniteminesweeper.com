import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  build: {
    outDir: '../backend/dist',
    emptyOutDir: true,
    manifest: false,
    minify: mode === 'production',
    sourcemap: mode === 'development',
  },
  server: {
    proxy: {
      '/ws': { target: 'http://localhost:8080', ws: true },
      '/spectate': { target: 'http://localhost:8080', ws: true },
      '/overview/world.png': { target: 'http://localhost:8080' },
    },
  },
  define: {
    __DEV__: mode === 'development',
  },
  esbuild: mode === 'development' ? {
    minify: false,
    keepNames: true,
  } : undefined,
}));
