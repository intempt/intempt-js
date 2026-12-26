import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import type { IntemptInstance } from '../../types/index.d.ts';

/**
 * `types/index.d.ts` is written by hand, and it once lacked half of the documented calls (`group`,
 * `hasOptedOut`, the product calls, `recommendation`, the flag reads). A public method of the class
 * is declared there, or listed here with the reason why not.
 */
const NOT_DECLARED: Record<string, string> = {
  getDiagnostics: 'support tool, its shape may change',
  variant: 'experiences, see types/choose.d.ts',
  experienceBody: 'experiences, see types/choose.d.ts',
  applyVariant: 'experiences, see types/choose.d.ts',
};

/** Checked by `tsc`: the real instance fits its public typing. */
export const typed = (real: IntemptJs): IntemptInstance => real;

const typings = readFileSync('types/index.d.ts', 'utf8');
const instance = typings.slice(typings.indexOf('interface IntemptInstance'));
const declared = new Set(
  [...instance.matchAll(/^ {2}(\w+)(?:<[^>]*>+)?\(/gm)].map((m) => m[1]),
);
const real = Object.getOwnPropertyNames(IntemptJs.prototype).filter(
  (name) => name !== 'constructor' && !name.startsWith('_'),
);

describe('types/index.d.ts', () => {
  it('declares every public method of the instance, and no other', () => {
    const missing = real.filter((name) => !(name in NOT_DECLARED));
    expect([...declared].sort()).toEqual(missing.sort());
  });
});
