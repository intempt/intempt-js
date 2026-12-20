import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Node tier, not the jsdom unit tier: this suite only reads files through
// node:fs/node:path and never touches the DOM (it failed to load under jsdom
// with "No such built-in module: node:").

// K5 (FIX-PLAN-1216 row K5, plan.md 221): the dead `apps/tracker/frozen/` copy and
// its `core` build target are removed. The build must not emit `dist/intempt.min.js`
// any more, and no build script, vite config, size budget or release gate may still
// point at the frozen bundle. The live `v1/intempt.min.js` on the CDN is untouched
// (decision 224) — this pins only what this repo's build produces and checks.

const TRACKER = resolve(__dirname, '../../..');
const REPO = resolve(TRACKER, '../..');
const read = (p: string) => readFileSync(resolve(TRACKER, p), 'utf8');

describe('frozen/ removal (K5)', () => {
  it('the frozen/ source copy is gone', () => {
    expect(existsSync(join(TRACKER, 'frozen'))).toBe(false);
  });

  it('vite.config.ts has no core target and defaults to launcher', () => {
    const vite = read('vite.config.ts');
    expect(vite).not.toContain("'frozen/src/main.ts'");
    expect(vite).not.toContain("target === 'core'");
    expect(vite).toContain("?? 'launcher'");
  });

  it('no build script runs the bare core step', () => {
    const pkg = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>;
    };
    for (const name of [
      'build',
      'build:lsl',
      'build:staging',
      'build:prod',
      'build:dev',
    ]) {
      const script = pkg.scripts[name];
      expect(script, `${name} step`).toContain('BUILD_TARGET=launcher');
      expect(script, `${name} step`).toContain('BUILD_TARGET=lib');
      expect(script, `${name} step`).not.toMatch(
        /&& vite build --mode (?!.*BUILD_TARGET)/,
      );
      // Every vite step names its target: launcher, the lazy choose file (PLAN-NF-2-R3), lib.
      // A bare core step would show up as a step without BUILD_TARGET.
      const steps = script
        .split('&&')
        .filter((step) => step.includes('vite build'));
      expect(
        steps.map((step) => step.match(/BUILD_TARGET=(\w+)/)?.[1]),
        `${name} vite steps`,
      ).toEqual(['launcher', 'choose', 'lib']);
    }
  });

  it('package.json no longer advertises the frozen bundle', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
    expect(pkg.unpkg).toBeUndefined();
    expect(pkg.jsdelivr).toBeUndefined();
  });

  it('the size budget gates only the launcher bundle', () => {
    const sizeLimit = JSON.parse(read('.size-limit.json')) as {
      path: string;
    }[];
    expect(sizeLimit.some((e) => e.path === 'dist/intempt.min.js')).toBe(false);
    expect(
      sizeLimit.filter((e) => e.path === 'dist/intempt-launcher.js').length,
    ).toBeGreaterThan(0);
  });

  it('the release gate checks the launcher bundle that ships', () => {
    const release = readFileSync(
      join(REPO, '.github/workflows/release.yml'),
      'utf8',
    );
    expect(release).not.toContain('test -s dist/intempt.min.js');
    expect(release).toContain('test -s dist/intempt-launcher.js');
  });

  it('the build scripts and gate scripts no longer default to intempt.min.js', () => {
    expect(read('scripts/checkReservedWords.js')).not.toContain(
      "'intempt.min.js'",
    );
    expect(read('scripts/scanBundleSecrets.js')).not.toContain(
      "'dist/intempt.min.js'",
    );
  });

  it('no tool config still ignores the deleted frozen/ directory', () => {
    expect(read('.prettierignore')).not.toContain('\nfrozen');
    const eslintBase = readFileSync(
      join(REPO, 'packages/config/eslint.config.js'),
      'utf8',
    );
    expect(eslintBase).not.toContain("'frozen/**'");
  });
});
