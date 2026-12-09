import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/shared/coreIds.ts', () => ({
  startIdsSync: vi.fn(),
}));

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const JWT = 'aaa.eyJvcmciOiJvIn0.sig';
const WRITE_KEY = 'prefix.secret';

describe('npm init refuses everything but a short token (plan 110)', () => {
  beforeEach(() => {
    (window as unknown as { __intemptRoles?: unknown }).__intemptRoles = {};
  });

  it.each([
    ['a three-part JWT', JWT],
    ['a legacy write key', WRITE_KEY],
    ['a bare word that is not 24 base32 chars', 'tok'],
  ])('throws for %s', async (_name, token) => {
    const { init } = await import('../../src/entries/tracker.ts');
    expect(() => init({ token })).toThrow(/short .*token/i);
  });
});

describe('IntemptJs config guard', () => {
  it.each([
    ['a JWT', { token: JWT }],
    ['a write key', { token: WRITE_KEY }],
    [
      'the legacy org/project/source/writeKey fields without a token',
      {
        organization: 'o',
        project: 'p',
        sourceId: 's',
        writeKey: WRITE_KEY,
      },
    ],
  ])('rejects %s', async (_name, config) => {
    const { IntemptJsGuard } =
      await import('../../src/intemptJs/guards/intemptJs.guard.ts');
    expect(() => new IntemptJsGuard().isValidConfig(config)).toThrow();
  });

  it('accepts a short token', async () => {
    const { IntemptJsGuard } =
      await import('../../src/intemptJs/guards/intemptJs.guard.ts');
    expect(new IntemptJsGuard().isValidConfig({ token: SHORT })).toBe(true);
  });
});

describe('modification init refuses a JWT without throwing (C-6.3)', () => {
  it('warns, fetches nothing, leaves no role claimed', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { init } = await import('../../src/entries/modification.ts');
    await expect(init({ token: JWT })).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
