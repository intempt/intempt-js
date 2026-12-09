import { defineConfig } from 'vitest/config';

// No jsdom and no setupFiles: tests/unit/setup.ts reads `location`, which hides exactly the
// bug this config exists to catch (an import that touches window/document on the server).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/ssr/**/*.test.ts'],
  },
});
