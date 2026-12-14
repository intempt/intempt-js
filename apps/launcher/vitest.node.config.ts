import { defineConfig } from 'vitest/config';
import { createVitestConfig } from '@intempt/config/vitest';

// No jsdom and no setupFiles: this tier runs publish-cdn.sh with Node built-ins.
export default defineConfig(
  createVitestConfig({
    defineSdkVersion: false,
    environment: 'node',
    include: ['tests/publish-cdn.test.ts'],
  }),
);
