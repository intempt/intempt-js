import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchExposure } from '../../src/modification/shared/events.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';

vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
// A block released from stored answers raises its exposure synchronously while startRelease runs.
vi.mock('../../src/modification/variant.ts', () => ({
  variant: vi.fn(),
  startRelease: () => {
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    return () => {};
  },
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const PAYLOAD = {
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'x',
  experiences: [],
};

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
});

describe('choose init wiring order (CJS-EXPOSE3)', () => {
  it('has the exposure sender listening before stored answers release a block', async () => {
    EnvConfig.initFromValues({
      VITE_CDN_LINK: 'https://cdn.example.com/v1/intempt.min.js',
    });
    claimTrackerRole();
    const store = getSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: TOKEN });
    (window as unknown as { intempt: unknown }).intempt = {
      isUserOptIn: () => true,
    };
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith('/expose')
        ? new Response(JSON.stringify({ results: [] }), { status: 200 })
        : new Response(JSON.stringify(PAYLOAD), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { init } = await import('../../src/entries/choose.ts');
    await init({ token: TOKEN });
    await new Promise((r) => setTimeout(r, 150));
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/expose')),
    ).toHaveLength(1);
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).intempt;
  });
});
