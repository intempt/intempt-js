import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLauncher, browserDeps } from '../../src/entries/launcher.ts';
import {
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/shared/coreIds.ts', () => ({
  startIdsSync: vi.fn(),
}));
const ctor = vi.fn();
vi.mock('../../src/intemptJs/intemptJs.ts', () => ({
  IntemptJs: class {
    constructor(config: unknown) {
      ctor(config);
    }
  },
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const at = (hostname: string) =>
  vi.stubGlobal('location', { hostname, href: `https://${hostname}/` });

beforeEach(() => {
  ctor.mockClear();
  resetSharedStore();
  (window as unknown as { __intemptRoles?: unknown }).__intemptRoles = {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSharedStore();
});

describe('isLocalHost', () => {
  it.each(['localhost', 'LOCALHOST', '127.0.0.1', 'shop.localhost', '[::1]'])(
    'is true for %s',
    async (host) => {
      const { isLocalHost } =
        await import('../../src/shared/localhostGuard.ts');
      expect(isLocalHost(host)).toBe(true);
    },
  );

  it.each(['example.com', 'mylocalhost.com', 'localhost.example.com', ''])(
    'is false for %s',
    async (host) => {
      const { isLocalHost } =
        await import('../../src/shared/localhostGuard.ts');
      expect(isLocalHost(host)).toBe(false);
    },
  );
});

describe('the new tracker refuses a localhost origin, like the old core', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'app.localhost'])(
    'npm init does not start the tracker on %s',
    async (host) => {
      at(host);
      const { init } = await import('../../src/entries/tracker.ts');
      expect(init({ token: TOKEN })).toBeNull();
      expect(ctor).not.toHaveBeenCalled();
    },
  );

  it('starts on a real host', async () => {
    at('besikgugushvili.com');
    const { init } = await import('../../src/entries/tracker.ts');
    expect(init({ token: TOKEN })).not.toBeNull();
  });

  it('modification init stands down on localhost: no fetch, no role claimed', async () => {
    at('localhost');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { init } = await import('../../src/entries/choose.ts');
    await expect(init({ token: TOKEN })).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('the published tracker launcher entry stands down on localhost', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'app.localhost'])(
    'runLauncher starts nothing on %s',
    (host) => {
      at(host);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      runLauncher({ token: TOKEN }, browserDeps());

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(ctor).not.toHaveBeenCalled();
      expect(getSharedStore().hasRole('tracker')).toBe(false);
      expect(getSharedStore().hasRole('modification')).toBe(false);
    },
  );
});
