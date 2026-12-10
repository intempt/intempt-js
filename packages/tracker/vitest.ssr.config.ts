import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// No jsdom and no setupFiles: the unit setup reads `location`, which hides exactly the
// bug this config exists to catch (an import that touches window/document on the server).
export default defineConfig(
  createVitestConfig({
    defineSdkVersion: false,
    environment: 'node',
    include: ['tests/ssr/**/*.test.ts'],
  }),
);
