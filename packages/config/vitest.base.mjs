import { readFileSync } from 'node:fs';

/**
 * Shared vitest preset. Packages pass only what differs: their test globs,
 * setup files, coverage thresholds and any extra `test` options. The
 * `__SDK_VERSION__` define mirrors the vite build so SDK_VERSION resolves the
 * same way under test; packages that have no versioned bundle can turn it off.
 */
export function createVitestConfig({
  defineSdkVersion = true,
  environment = 'jsdom',
  include,
  setupFiles,
  test = {},
  coverage,
  packageJson = './package.json',
} = {}) {
  const config = {
    test: {
      environment,
      ...(include ? { include } : {}),
      ...(setupFiles ? { setupFiles } : {}),
      ...test,
      ...(coverage ? { coverage } : {}),
    },
  };

  if (defineSdkVersion) {
    const { version } = JSON.parse(readFileSync(packageJson, 'utf-8'));
    config.define = { __SDK_VERSION__: JSON.stringify(version) };
  }

  return config;
}
