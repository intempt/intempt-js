import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// ONE script: the tracker is bundled in (plan.md Decisions 8 Dec item 86), no shared tracker file.
export default defineConfig({
  ...createVitestConfig({
    defineSdkVersion: false,
    include: ['tests/**/*.test.ts'],
    setupFiles: ['@intempt/test-utils/setup-jsdom'],
  }),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: 'terser',
    lib: false,
    rollupOptions: {
      input: 'src/main.ts',
      output: {
        entryFileNames: 'launcher.js',
        format: 'iife',
        name: 'IntemptLauncher',
      },
    },
  },
});
