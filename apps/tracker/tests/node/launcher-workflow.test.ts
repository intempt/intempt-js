import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(
  fileURLToPath(
    new URL('../../../../.github/workflows/launcher.yml', import.meta.url),
  ),
  'utf8',
);

const LAUNCHER_INPUTS = [
  'apps/tracker/package.json',
  'apps/tracker/src/**',
  'apps/tracker/.env.*',
  'apps/tracker/vite.config.ts',
  'apps/tracker/config/**',
  'apps/tracker/tsconfig.json',
  'apps/tracker/scripts/publish-cdn.sh',
  'packages/config/tsconfig.base.json',
  '.github/workflows/launcher.yml',
];

const gateInputs =
  workflow.match(/launcher_inputs="([^"]*)"/)?.[1]?.split(' ') ?? [];

describe('Launcher workflow publishes the tracker launcher entry', () => {
  it('builds apps/tracker with BUILD_TARGET=launcher in production mode', () => {
    expect(workflow).toMatch(
      /working-directory: apps\/tracker[\s\S]*?BUILD_TARGET=launcher[\s\S]*?vite build --mode production/,
    );
  });

  it('publishes apps/tracker/dist/intempt-launcher.js via apps/tracker/scripts/publish-cdn.sh', () => {
    expect(workflow).toMatch(
      /working-directory: apps\/tracker\n\s+run: \|\n\s+scripts\/publish-cdn\.sh "\$\{\{ env\.AWS_S3_BUCKET_NAME \}\}" choose\n\s+scripts\/publish-cdn\.sh "\$\{\{ env\.AWS_S3_BUCKET_NAME \}\}" launcher/,
    );
    expect(workflow).toContain('apps/tracker/dist/intempt-launcher.js');
    expect(workflow).toContain(
      'apps/tracker/dist-manifest/intempt-js-launcher.js.manifest.json',
    );
  });

  it('builds the choose target and publishes it before the launcher', () => {
    expect(workflow).toMatch(/BUILD_TARGET=choose pnpm exec vite build/);
    expect(workflow).toContain(
      'publish-cdn.sh "${{ env.AWS_S3_BUCKET_NAME }}" choose',
    );
    expect(
      workflow.indexOf('publish-cdn.sh "${{ env.AWS_S3_BUCKET_NAME }}" choose'),
    ).toBeLessThan(
      workflow.indexOf(
        'publish-cdn.sh "${{ env.AWS_S3_BUCKET_NAME }}" launcher',
      ),
    );
  });

  it('invalidates and keeps the choose file and its manifest beside the launcher', () => {
    expect(workflow).toContain("'/v1/intempt-js-choose.js'");
    expect(workflow).toContain("'/v1/intempt-js-choose.js.manifest.json'");
    expect(workflow).toContain('apps/tracker/dist/intempt-js-choose.js');
    expect(workflow).toContain(
      'apps/tracker/dist-manifest/intempt-js-choose.js.manifest.json',
    );
  });

  it('has no reference to the old tracker-only apps/launcher build', () => {
    expect(workflow).not.toContain('apps/launcher');
    expect(workflow).not.toContain('intempt-launcher run build');
    expect(workflow).not.toContain('--filter intempt-launcher');
    expect(workflow).not.toContain('BUILD_TARGET=lib');
  });

  it.each(LAUNCHER_INPUTS)('triggers on %s', (input) => {
    expect(workflow).toContain(`      - '${input}'`);
  });

  it('gates the publish on the same inputs the launcher build reads', () => {
    expect(workflow).toContain(
      'git diff --name-only "$BEFORE" HEAD -- $launcher_inputs',
    );
    expect(gateInputs).toEqual([
      'apps/tracker/package.json',
      'apps/tracker/src',
      'apps/tracker/.env.production',
      'apps/tracker/.env.staging',
      'apps/tracker/.env.development',
      'apps/tracker/vite.config.ts',
      'apps/tracker/config',
      'apps/tracker/tsconfig.json',
      'apps/tracker/scripts/publish-cdn.sh',
      'packages/config/tsconfig.base.json',
      '.github/workflows/launcher.yml',
    ]);
  });
});
