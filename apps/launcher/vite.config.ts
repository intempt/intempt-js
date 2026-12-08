import { defineConfig } from 'vitest/config';

// ONE script: the tracker is bundled in (plan.md Decisions 8 Dec item 86), no shared tracker file.
export default defineConfig({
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
  test: { environment: 'jsdom', include: ['tests/**/*.test.ts'] },
});
