import { defineConfig } from 'vite';
import terser from '@rollup/plugin-terser';
import { reservedWords } from './config/reservedWords.js';
import { readFileSync } from 'node:fs';

// Single-source the SDK version from package.json — see src/shared/version.ts
const { version } = JSON.parse(readFileSync('./package.json', 'utf-8')) as {
  version: string;
};

// One config, builds selected by BUILD_TARGET: unset/`launcher` = the script-tag file
// `intempt-launcher.js` (the npm `init` and the page-start code), `choose` = the lazy file
// `intempt-js-choose.js` (run after `launcher`, same dist/), `lib` = ES modules for the npm package `intemptjs` (entry `.` and subpath `./choose`).
const target = process.env.BUILD_TARGET ?? 'launcher';

const iife = (input: string, file: string, name: string) => ({
  input,
  output: { entryFileNames: file, format: 'iife' as const, name },
});

const rollupByTarget = {
  launcher: iife(
    'src/entries/launcher.iife.ts',
    'intempt-launcher.js',
    'IntemptLauncher',
  ),
  // Second CDN file, loaded by the launcher in parallel. Its own build: IIFE output takes one input.
  choose: iife(
    'src/entries/choose.iife.ts',
    'intempt-js-choose.js',
    'IntemptChoose',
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

// Run as an output plugin: Vite's esbuild pass renames identifiers again, which undid the mangle
// (bigger bundles, `reservedWords` not applied) when terser ran before it.
const mangle = (mode: string) =>
  terser({
    mangle: {
      reserved: reservedWords,
    },
    format: {
      comments: false,
      // build:staging and build:dev pass `--minify false`; keep their output readable.
      beautify: mode === 'staging' || mode === 'development',
    },
  });

export default defineConfig(({ mode }) => ({
  define: {
    __SDK_VERSION__: JSON.stringify(version),
  },

  esbuild: {
    pure: ['console.log'],
    minifyIdentifiers: false,
  },

  build: {
    outDir: target === 'lib' ? 'dist/lib/' : 'dist/',
    // The launcher build runs first and clears dist/; the lib build clears dist/lib/.
    // Without the launcher clearing, a stale file from an earlier build would leak
    // into the published tarball.
    // The choose build runs after the launcher build and must keep its output.
    emptyOutDir: target !== 'choose',
    minify: 'terser', // Switch to terser for better control
    rollupOptions: {
      ...rollupByTarget,
      output: [rollupByTarget.output]
        .flat()
        .map((output) => ({ ...output, plugins: [mangle(mode)] })),
    },
  },
}));
