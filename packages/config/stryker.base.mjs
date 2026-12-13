/**
 * Shared Stryker settings. Stryker has no native config `extends`, so each
 * package keeps a thin `stryker.conf.mjs` that spreads this object and adds
 * only its mutate scope, thresholds, report filename and rationale comments.
 *
 * `plugins` is package-relative: Stryker resolves it against the package cwd,
 * where @stryker-mutator/vitest-runner is installed. Mutation stays opt-in per
 * package; it is not a required workspace check.
 */
export const baseStrykerConfig = {
  testRunner: 'vitest',
  plugins: ['./node_modules/@stryker-mutator/vitest-runner/dist/src/index.js'],
  vitest: {
    configFile: 'vitest.config.ts',
    related: false,
  },
  coverageAnalysis: 'perTest',
  reporters: ['progress', 'clear-text', 'html'],
  clearTextReporter: {
    maxTestsToLog: 0,
  },
  timeoutMS: 20000,
  tempDirName: '.stryker-tmp',
  ignoreStatic: true,
};
