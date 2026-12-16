// Tracker-specific ESLint additions on top of the shared @intempt/config base.
// The generic rule floor, test overrides and prettier switch-off live there;
// only the tracker/modification package boundary is local.
import { createEslintConfig } from '@intempt/config/eslint';

export default createEslintConfig({
  overrides: [
    {
      // Package boundary (INT-8032 T6.1): tracker and modification never import
      // each other, so each can ship alone. Direct imports only: intemptJs.ts
      // still pulls the legacy ChoicesModule, kept for old snippets (decision 92).
      files: [
        'src/entries/tracker.ts',
        'src/intemptJs/modules/autoTracker/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                // `modification/shared/**` is the neutral contract surface
                // (C-6.1/C-6.2) that both packages and the launcher use.
                group: [
                  '**/modification/*.ts',
                  '**/modification/adapters/**',
                  '**/entries/choose*',
                ],
                message: 'tracker code must not import modification code.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['src/modification/**/*.ts', 'src/entries/choose*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  '**/intemptJs/intemptJs.ts',
                  '**/intemptJs/modules/autoTracker/**',
                  '**/entries/tracker*',
                ],
                message: 'modification code must not import tracker code.',
              },
            ],
          },
        ],
      },
    },
  ],
});
