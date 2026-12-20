import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// No jsdom and no setupFiles: the unit setup reads `location`, which hides exactly the
// bug this config exists to catch (an import that touches window/document on the server).
// `mode: 'test'` pins the mode so an inherited NODE_ENV=production cannot make
// vite externalize `node:` builtins (vitest#11324).
export default defineConfig(
  createVitestConfig({
    defineSdkVersion: false,
    environment: 'node',
    include: ['tests/ssr/**/*.test.ts'],
    test: { mode: 'test' },
  }),
);
