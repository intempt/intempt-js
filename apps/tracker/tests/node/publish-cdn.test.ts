import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const script = fileURLToPath(
  new URL('../../scripts/publish-cdn.sh', import.meta.url),
);

let root: string;
let calls: string;
let expectedChecksum: string;

const fakeAws = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$AWS_CALLS"
if [ "$1 $2" = "s3api head-object" ]; then
  printf '%s\\n' "$FAKE_CHECKSUM"
else
  printf 'version-id\\n'
fi
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'publish-cdn-'));
  calls = join(root, 'aws-calls.txt');
  await mkdir(join(root, 'apps/tracker/scripts'), { recursive: true });
  await mkdir(join(root, 'apps/tracker/dist'), { recursive: true });
  await copyFile(script, join(root, 'apps/tracker/scripts/publish-cdn.sh'));

  const body = 'console.log("launcher fixture");\n';
  await writeFile(join(root, 'apps/tracker/dist/intempt-launcher.js'), body);
  await writeFile(
    join(root, 'apps/tracker/dist/intempt-js-choose.js'),
    'console.log("choose fixture");\n',
  );
  await writeFile(
    join(root, 'apps/tracker/package.json'),
    '{"version":"1.2.3"}\n',
  );
  expectedChecksum = createHash('sha256').update(body).digest('base64');

  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'aws'), fakeAws);
  await chmod(join(bin, 'aws'), 0o755);
  await writeFile(calls, '');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (overrides: Record<string, string> = {}) =>
  execFileAsync('bash', ['scripts/publish-cdn.sh', 'test-bucket'], {
    cwd: join(root, 'apps/tracker'),
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
      AWS_CALLS: calls,
      FAKE_CHECKSUM: expectedChecksum,
      GITHUB_STEP_SUMMARY: join(root, 'summary.md'),
      ...overrides,
    },
  });

const runChoose = (overrides: Record<string, string> = {}) =>
  execFileAsync('bash', ['scripts/publish-cdn.sh', 'test-bucket', 'choose'], {
    cwd: join(root, 'apps/tracker'),
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
      AWS_CALLS: calls,
      FAKE_CHECKSUM: expectedChecksum,
      GITHUB_STEP_SUMMARY: join(root, 'summary.md'),
      ...overrides,
    },
  });

const callLines = async () =>
  (await readFile(calls, 'utf8')).split('\n').filter(Boolean);

describe('publish-cdn.sh (apps/tracker launcher)', () => {
  it('uploads dist/intempt-launcher.js as v1/intempt-js-launcher.js with a 60 s Cache-Control and a no-cache manifest', async () => {
    await run();
    const lines = await callLines();

    const launcherUpload = lines.find(
      (line) =>
        line.includes('s3api put-object') &&
        line.includes('--key v1/intempt-js-launcher.js '),
    );
    expect(launcherUpload).toBeDefined();
    expect(launcherUpload).toContain('--body dist/intempt-launcher.js');
    expect(launcherUpload).toContain('--content-type application/javascript');
    expect(launcherUpload).toContain('--cache-control public, max-age=60');

    const manifestUpload = lines.find(
      (line) =>
        line.includes('s3api put-object') &&
        line.includes('--key v1/intempt-js-launcher.js.manifest.json '),
    );
    expect(manifestUpload).toBeDefined();
    expect(manifestUpload).toContain('--cache-control no-cache');

    expect(
      lines.some(
        (line) =>
          line.includes('s3api head-object') &&
          line.includes('--checksum-mode ENABLED'),
      ),
    ).toBe(true);
  });

  it('records the tracker package version in the manifest summary', async () => {
    await run();
    const summary = await readFile(join(root, 'summary.md'), 'utf8');
    expect(summary).toContain('"trackerVersion": "1.2.3"');
    expect(summary).toContain('"file": "intempt-js-launcher.js"');
  });

  it('publishes dist/intempt-js-choose.js as v1/intempt-js-choose.js with its own manifest', async () => {
    expectedChecksum = createHash('sha256')
      .update('console.log("choose fixture");\n')
      .digest('base64');
    await runChoose({ FAKE_CHECKSUM: expectedChecksum });
    const lines = await callLines();

    const chooseUpload = lines.find(
      (line) =>
        line.includes('s3api put-object') &&
        line.includes('--key v1/intempt-js-choose.js '),
    );
    expect(chooseUpload).toContain('--body dist/intempt-js-choose.js');
    expect(chooseUpload).toContain('--cache-control public, max-age=60');
    expect(
      lines.some((line) =>
        line.includes('--key v1/intempt-js-choose.js.manifest.json '),
      ),
    ).toBe(true);
    expect(
      lines.some((line) => line.includes('v1/intempt-js-launcher.js')),
    ).toBe(false);

    const summary = await readFile(join(root, 'summary.md'), 'utf8');
    expect(summary).toContain('"file": "intempt-js-choose.js"');
    const manifest = await readFile(
      join(
        root,
        'apps/tracker/dist-manifest/intempt-js-choose.js.manifest.json',
      ),
      'utf8',
    );
    expect(JSON.parse(manifest).file).toBe('intempt-js-choose.js');
  });

  it('rejects an unknown file argument before any upload', async () => {
    const failure = await execFileAsync(
      'bash',
      ['scripts/publish-cdn.sh', 'test-bucket', 'nope'],
      {
        cwd: join(root, 'apps/tracker'),
        env: {
          ...process.env,
          PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
          AWS_CALLS: calls,
        },
      },
    ).then(
      () => null,
      (error: unknown) => error as { stderr?: string },
    );
    expect(failure?.stderr).toContain('unknown file: nope');
    expect(await callLines()).toEqual([]);
  });

  it('fails when the stored checksum does not match the uploaded body', async () => {
    const failure = await run({ FAKE_CHECKSUM: 'not-the-checksum' }).then(
      () => null,
      (error: unknown) => error as { stderr?: string },
    );

    expect(failure?.stderr).toContain('has checksum');
  });

  it('fails before any upload when dist/intempt-launcher.js is missing', async () => {
    await rm(join(root, 'apps/tracker/dist/intempt-launcher.js'));
    const failure = await run().then(
      () => null,
      (error: unknown) => error as { stderr?: string },
    );

    expect(failure).not.toBeNull();
    expect(failure?.stderr).toContain('dist/intempt-launcher.js');
    expect(await callLines()).toEqual([]);
  });
});
