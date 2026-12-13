import { defineConfig } from 'vite';
import terser from '@rollup/plugin-terser';
import { reservedWords } from './config/reservedWords.js';
import { readFileSync } from 'node:fs';

// Single-source the SDK version from package.json — see src/shared/version.ts
const { version } = JSON.parse(readFileSync('./package.json', 'utf-8')) as {
  version: string;
};

// One config, three builds selected by BUILD_TARGET: unset = core `intempt.min.js` (staging's
// entry, unchanged), `launcher` = the script-tag file `intempt-launcher.js` (the npm `init` and
// `intemptjs/choose` entries bundled into one IIFE), `lib` = ES modules for the npm package
// `intemptjs` (entry `.` and subpath `./choose`).
const target = process.env.BUILD_TARGET ?? 'core';

const iife = (input: string, file: string, name: string) => ({
  input,
  output: { entryFileNames: file, format: 'iife' as const, name },
});

const rollupByTarget = {
  core: iife('frozen/src/main.ts', 'intempt.min.js', 'IntemptSDK'),
  launcher: iife(
    'src/entries/launcher.iife.ts',
    'intempt-launcher.js',
    'IntemptLauncher',
  ),
  lib: {
    // Without 'strict' Vite's app mode tree-shakes the entries' exports away (the shipped lib
    // build exported nothing).
    preserveEntrySignatures: 'strict' as const,
    input: {
      tracker: 'src/entries/tracker.ts',
      choose: 'src/entries/choose.ts',
    },
    output: [
      {
        entryFileNames: '[name].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        format: 'es' as const,
      },
      {
        entryFileNames: '[name].cjs',
        chunkFileNames: 'assets/[name]-[hash].cjs',
        format: 'cjs' as const,
      },
    ],
  },
}[target];

if (!rollupByTarget) throw new Error(`unknown BUILD_TARGET "${target}"`);

export default defineConfig({
  define: {
    __SDK_VERSION__: JSON.stringify(version),
  },

  esbuild: {
    pure: ['console.log'],
    minifyIdentifiers: false,
  },

  build: {
    outDir: target === 'lib' ? 'dist/lib/' : 'dist/',
    // The core build runs first and clears dist/; the others add to it.
    emptyOutDir: target === 'core' || target === 'lib',
    minify: 'terser', // Switch to terser for better control
    rollupOptions: {
      ...rollupByTarget,
      plugins: [
        terser({
          mangle: {
            reserved: reservedWords,
          },
          format: {
            comments: false,
          },
        }),
      ],
    },
  },
});
