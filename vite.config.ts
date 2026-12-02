import { defineConfig } from 'vite';
import terser from '@rollup/plugin-terser';
import { reservedWords } from './config/reservedWords.js';
import { readFileSync } from 'node:fs';

// Single-source the SDK version from package.json — see src/shared/version.ts
const { version } = JSON.parse(readFileSync('./package.json', 'utf-8')) as {
  version: string;
};

// One config, three builds selected by BUILD_TARGET (an IIFE cannot code-split, so each CDN bundle
// is its own build): unset = launcher `intempt.min.js`, `modification` = CDN `modification.min.js`,
// `lib` = ES modules for the npm packages `intempt-tracker` and `intempt-modification`.
const target = process.env.BUILD_TARGET ?? 'launcher';

const iife = (input: string, file: string, name: string) => ({
  input,
  output: { entryFileNames: file, format: 'iife' as const, name },
});

const rollupByTarget = {
  launcher: iife('src/main.ts', 'intempt.min.js', 'IntemptSDK'),
  modification: iife(
    'src/entries/modification.iife.ts',
    'modification.min.js',
    'IntemptModificationBundle',
  ),
  lib: {
    input: {
      tracker: 'src/entries/tracker.ts',
      modification: 'src/entries/modification.ts',
    },
    output: { entryFileNames: '[name].js', format: 'es' as const },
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
    // The launcher build runs first and clears dist/; the other two add to it.
    emptyOutDir: target === 'launcher',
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
