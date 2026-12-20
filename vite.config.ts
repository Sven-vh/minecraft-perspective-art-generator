import { defineConfig } from 'vite';
import { localFiles } from './tools/local-files.ts';

// Relative base so the build works from any folder or local server.
// localFiles() adds the small /api that saves exports straight into a folder (dev and preview server only).
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  worker: { format: 'es' },
  plugins: [localFiles()],
});
