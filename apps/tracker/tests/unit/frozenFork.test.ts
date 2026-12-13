import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../frozen/src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('frozen build fork (plan.md item 84)', () => {
  it('imports nothing from outside frozen/src, so token-path work cannot reach intempt.min.js', () => {
    const escapes: string[] = [];
    for (const file of walk(ROOT)) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/from\s+'(\.[^']*)'/g)) {
        if (!resolve(dirname(file), m[1]).startsWith(ROOT)) {
          escapes.push(`${file}: ${m[1]}`);
        }
      }
    }
    expect(escapes).toEqual([]);
  });
});
