import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const crawler = vi.hoisted(() => ({ value: false }));

vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => crawler.value,
}));

const ctor = vi.fn();
vi.mock('../../src/intemptJs/intemptJs.ts', () => ({
  IntemptJs: class {
    constructor(config: unknown) {
      ctor(config);
    }
  },
}));
vi.mock('../../src/modification/shared/coreIds.ts', () => ({
  startIdsSync: vi.fn(),
}));

import { EnvConfig } from '../../src/shared/envConfig.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';
import {
  getLoadedPayload,
  init as initChoose,
} from '../../src/entries/choose.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const PAYLOAD = {
  v: 1 as const,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};

const at = (hostname: string) =>
  vi.stubGlobal('location', {
    hostname,
    href: `http://${hostname}:5173/`,
    pathname: '/',
    search: '',
  });

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
}

beforeEach(() => {
  EnvConfig.initFromValues({
    VITE_ENV: 'production',
    VITE_CDN_LINK: CDN_LINK,
  });
  crawler.value = false;
  ctor.mockClear();
  reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  EnvConfig.reset();
  reset();
});

describe('tracker starts on loopback hosts in a production-mode build', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'app.localhost'])(
    'init does not stand down on %s',
    async (host) => {
      at(host);
      const { init } = await import('../../src/entries/tracker.ts');
      expect(init({ token: TOKEN })).not.toBeNull();
      expect(ctor).toHaveBeenCalledTimes(1);
      expect(ctor.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ token: TOKEN }),
      );
    },
  );

  it('still stands down on localhost for a crawler', async () => {
    at('localhost');
    crawler.value = true;
    const { init } = await import('../../src/entries/tracker.ts');
    expect(init({ token: TOKEN })).toBeNull();
    expect(ctor).not.toHaveBeenCalled();
  });
});

describe('modification starts on localhost in a production-mode build', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'app.localhost'])(
    'init fetches the config and claims its role on %s',
    async (host) => {
      at(host);
      claimTrackerRole();
      const fetchMock = vi.fn(async () => ({
        ok: true,
        json: async () => PAYLOAD,
      }));
      vi.stubGlobal('fetch', fetchMock);
      await initChoose({ token: TOKEN });
      expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
        `https://cdn.example.com/${TOKEN}/experiences/index.json`,
      );
      expect(getLoadedPayload()).toEqual(PAYLOAD);
      expect(getSharedStore().ownsRole('modification')).toBe(true);
    },
  );

  it('still makes no network call on localhost for a crawler', async () => {
    at('localhost');
    crawler.value = true;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const fresh = await import('../../src/entries/choose.ts');
    const { getSharedStore: freshStore } =
      await import('../../src/modification/shared/store.ts');
    await fresh.init({ token: TOKEN });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fresh.getLoadedPayload()).toBeNull();
    expect(freshStore().hasRole('modification')).toBe(false);
  });
});
