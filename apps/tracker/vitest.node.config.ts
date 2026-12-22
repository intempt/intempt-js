import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// Node tier: workflow and publish-script checks using Node built-ins, no jsdom.
export default defineConfig(
  createVitestConfig({
    defineSdkVersion: false,
    environment: 'node',
    include: ['tests/node/**/*.test.ts'],
  }),
);
