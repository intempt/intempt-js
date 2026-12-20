import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// Node tier: workflow and publish-script checks using Node built-ins, no jsdom.
// `mode: 'test'` pins the mode so an inherited NODE_ENV=production cannot make
// vite externalize the `node:` builtins this tier is built on (vitest#11324).
export default defineConfig(
  createVitestConfig({
    defineSdkVersion: false,
    environment: 'node',
    include: ['tests/node/**/*.test.ts'],
    test: { mode: 'test' },
  }),
);
