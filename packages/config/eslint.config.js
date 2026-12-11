// Shared ESLint flat-config base for the intempt-js workspace.
//
// The rule floor is zero warnings: every rule below is an error, because the
// repo sweep that removed the last 97 warnings left a floor at zero rather than
// a number that has to be edited downward. Consumers add their own
// package-specific blocks through `overrides`; the prettier switch-off config
// always stays last so the two tools cannot disagree.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

const GENERATED_OUTPUT = [
  'dist/**',
  'frozen/**',
  'coverage/**',
  'reports/**',
  '.stryker-tmp/**',
  'node_modules/**',
  '**/node_modules/**',
  'examples/nextjs/.next/**',
  'examples/nextjs/next-env.d.ts',
  'standalone/**',
  '.claude/**',
  'test-results/**',
  'playwright-report/**',
  'docs/api-generated/**',
];

export function createEslintConfig({ ignores = [], overrides = [] } = {}) {
  return tseslint.config(
    {
      ignores: [...GENERATED_OUTPUT, ...ignores],
    },

    js.configs.recommended,
    ...tseslint.configs.recommended,

    {
      // Type-aware linting is deliberately NOT enabled: this repo imports with
      // explicit `.ts` extensions, and `tsc` is already the typecheck gate.
      files: ['**/*.ts', '**/*.js'],
      languageOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
      },
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        'no-console': 'error',

        'no-debugger': 'error',
        'no-alert': 'error',
        // `catch {}` is a deliberate idiom in this SDK (storage quota failures
        // must never throw into a host page).
        'no-empty': ['error', { allowEmptyCatch: true }],
        eqeqeq: ['error', 'smart'],
        'no-var': 'error',

        '@typescript-eslint/no-unused-expressions': 'error',
        'no-extra-boolean-cast': 'error',
        'no-useless-escape': 'error',
        'prefer-const': 'error',
        'no-prototype-builtins': 'error',
        'no-async-promise-executor': 'error',
        '@typescript-eslint/no-unsafe-function-type': 'error',
        'no-useless-catch': 'error',

        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
        ],
        '@typescript-eslint/ban-ts-comment': 'error',
        '@typescript-eslint/no-non-null-assertion': 'off',
        'no-undef': 'off',
      },
    },

    {
      // Test files legitimately use `any` to poke at internals and `console` to
      // report. Chai's `expect(x).to.be.true` is a bare member expression, so
      // the unused-expressions rule is off for the Cypress specs only.
      files: ['tests/**/*.ts', '__tests__/**/*.ts', 'cypress/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        'no-console': 'off',
        '@typescript-eslint/no-unused-expressions': 'off',
      },
    },

    {
      // Build/config scripts run in Node, not the browser.
      files: [
        '*.config.ts',
        '*.config.js',
        'scripts/**/*.js',
        'scripts/**/*.mjs',
        'config/**/*.js',
      ],
      languageOptions: {
        globals: {
          console: 'readonly',
          process: 'readonly',
          __dirname: 'readonly',
          Buffer: 'readonly',
        },
      },
      rules: {
        'no-console': 'off',
        '@typescript-eslint/no-require-imports': 'off',
      },
    },

    ...overrides,

    // Must stay LAST: switches off every stylistic rule that would fight prettier.
    prettierConfig,
  );
}
