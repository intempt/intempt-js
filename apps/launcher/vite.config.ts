import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const appDir = dirname(fileURLToPath(import.meta.url));

// ONE script: the tracker is bundled in (plan.md Decisions 8 Dec item 86), no shared tracker file.
export default defineConfig({
  ...createVitestConfig({
    defineSdkVersion: false,
    include: ['tests/**/*.test.ts'],
    setupFiles: ['@intempt/test-utils/setup-jsdom'],
    // The publish-script test runs in the node tier, see vitest.node.config.ts.
    test: { exclude: ['tests/publish-cdn.test.ts'] },
  }),
  // Same .env.<target> files as the tracker, one source of truth.
  envDir: resolve(appDir, '../tracker'),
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
