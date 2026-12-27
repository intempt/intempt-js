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

export function olderCalls(intempt: IntemptInstance): void {
  const loose: Record<string, unknown> = { eventTitle: 'Signed up' };
  intempt.identify(loose);
  intempt.track(loose);
  intempt.record(loose);
  intempt.consent(loose);

  intempt.track({ eventTitle: 'Signed up', data: { plan: 'pro' }, extra: 1 });
  intempt.record({ eventTitle: 'Signed up', extra: 1 });
  intempt.identify({ userId: 42 });
  const user: { id?: string } = {};
  intempt.identify({ userId: user.id });

  const cc = { action: 'accept', validUntil: 1, category: 'analytics' };
  intempt.consent(cc);

  interface OwnTrack {
    eventTitle: string;
    data: { plan: string };
  }
  const own: OwnTrack = { eventTitle: 'Signed up', data: { plan: 'pro' } };
  intempt.track({ ...own });

  const send = (method: 'track' | 'record', p: Record<string, unknown>) =>
    intempt[method](p);
  send('track', loose);
  const wrapped: {
    track: (p: Record<string, unknown>) => boolean;
    consent: (p: Record<string, unknown>) => void;
  } = intempt;
  wrapped.track(loose);
}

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
