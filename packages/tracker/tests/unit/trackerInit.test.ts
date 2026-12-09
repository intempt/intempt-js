import { beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the tracker now refuses (plan 111); localhostGuard.test.ts covers it.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

const ctor = vi.fn();
vi.mock('../../src/intemptJs/intemptJs.ts', () => ({
  IntemptJs: class {
    constructor(config: unknown) {
      ctor(config);
    }
  },
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/shared/coreIds.ts', () => ({
  startIdsSync: vi.fn(),
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';

describe('init({ token, ...options })', () => {
  beforeEach(() => {
    ctor.mockClear();
    (window as unknown as { __intemptRoles?: unknown }).__intemptRoles = {};
  });

  it('passes the short token and no org/project/source/key', async () => {
    const { init } = await import('../../src/entries/tracker.ts');
    expect(init({ token: TOKEN })).not.toBeNull();
    expect(ctor).toHaveBeenCalledWith(
      expect.objectContaining({ token: TOKEN, shopify: false, magento: false }),
    );
    const config = ctor.mock.calls[0]![0] as Record<string, unknown>;
    for (const key of ['organization', 'project', 'sourceId', 'writeKey']) {
      expect(config).not.toHaveProperty(key);
    }
  });

  it('maps every former snippet query parameter to a typed option', async () => {
    const { init } = await import('../../src/entries/tracker.ts');
    init({
      token: TOKEN,
      shopify: true,
      magento: true,
      ignoreDnt: true,
      piiScrubbing: true,
      autocapture: false,
      useIpAddressForGeolocation: false,
      apiHost: 'https://api.example.test',
      allowBots: true,
    });
    expect(ctor).toHaveBeenCalledWith(
      expect.objectContaining({
        shopify: true,
        magento: true,
        ignore_dnt: true,
        piiScrubbing: true,
        autocapture: false,
        useIpAddressForGeolocation: false,
        apiHost: 'https://api.example.test',
        allowBots: true,
      }),
    );
  });

  it('rejects an empty token instead of building a keyless tracker', async () => {
    const { init } = await import('../../src/entries/tracker.ts');
    expect(() => init({ token: '' })).toThrow(/token/);
  });
});
