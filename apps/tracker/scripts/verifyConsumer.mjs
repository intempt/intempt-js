// Packs the package, installs the tarball in a scratch dir and loads it as ESM and CJS in plain Node
// (no window): proves `exports` resolve and that init() is a safe no-op on the server.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
const scratch = mkdtempSync(join(tmpdir(), 'intemptjs-consumer-'));
run('npm', ['pack', '--pack-destination', scratch], process.cwd());
const tgz = readdirSync(scratch).find((f) => f.endsWith('.tgz'));
writeFileSync(
  join(scratch, 'package.json'),
  '{"name":"c","version":"1.0.0","private":true}',
);
run(
  'npm',
  [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    join(scratch, tgz),
  ],
  scratch,
);
writeFileSync(
  join(scratch, 'esm.mjs'),
  "import { init } from 'intemptjs';\nif (init({ token: 'x'.repeat(24) }) !== null) throw new Error('esm: expected null');\nconsole.log('esm ok');\n",
);
writeFileSync(
  join(scratch, 'cjs.cjs'),
  "const { init } = require('intemptjs');\nif (init({ token: 'x'.repeat(24) }) !== null) throw new Error('cjs: expected null');\nconsole.log('cjs ok');\n",
);
console.log(run('node', ['esm.mjs'], scratch).trim());
console.log(run('node', ['cjs.cjs'], scratch).trim());
