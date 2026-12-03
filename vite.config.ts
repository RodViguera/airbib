import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// Served from https://rodviguera.github.io/airbib/
export default defineConfig({
  base: './',
  plugins: [preact()],
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 1500 },
  server: { port: 5173, strictPort: true },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
