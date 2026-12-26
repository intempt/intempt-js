import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';
import { getLoadedPayload, init } from '../../src/entries/choose.ts';
import {
  readLauncherConfig,
  runLauncher,
  type LauncherConfig,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';
import { configIndexUrl } from '../../src/modification/shared/configUrl.ts';

// jsdom's origin is localhost, which the tracker now refuses (plan 111); localhostGuard.test.ts covers it.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const CDN_HOST = 'https://cdn.example.com/';
const PAYLOAD = {
  v: 1 as const,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe('tracker entry', () => {
  it('claims the tracker role once; a second claimant stands down', () => {
    expect(claimTrackerRole()).toBe(true);
    expect(getSharedStore().ownsRole('tracker')).toBe(true);
    resetSharedStore();
    expect(claimTrackerRole()).toBe(false);
  });
});

describe('modification init (C-6.3)', () => {
  it('fetches the config file by token when none is passed, and claims its role', async () => {
    claimTrackerRole();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => PAYLOAD,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
      `https://cdn.example.com/${TOKEN}/experiences/index.json`,
    );
    expect(getLoadedPayload()).toEqual(PAYLOAD);
    expect(getSharedStore().ownsRole('modification')).toBe(true);
  });

  it('fetches the index, then every listed experience file', async () => {
    claimTrackerRole();
    const experience = { id: 'e1', type: 'web', variants: [] };
    const fetchMock = vi.fn(async (url: string): Promise<unknown> => {
      const u = String(url);
      if (u.endsWith('/experiences/index.json')) {
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            v: 1,
            orgTimezone: 'UTC',
            experiences: [{ id: 'e1' }],
          }),
        };
      }
      if (u.includes('/experiences/e1.json')) {
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => experience,
        };
      }
      return { ok: false, json: async () => null };
    });
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect(getLoadedPayload()?.experiences).toEqual([experience]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses the payload the launcher already fetched and requests nothing', async () => {
    claimTrackerRole();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN, payload: PAYLOAD });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getLoadedPayload()).toEqual(PAYLOAD);
  });

  it('releases the role when the config file is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, json: async () => null })),
    );
    await init({ token: TOKEN });
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('refuses a value that is not a token, before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: 'not-a-token' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('refuses a missing token, before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: '' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('uses the runtime cdnHost for the config file', async () => {
    claimTrackerRole();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => PAYLOAD,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await init({
      token: TOKEN,
      cdnHost: 'https://cdn.staging.intempt.com/',
    });
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
      `https://cdn.staging.intempt.com/${TOKEN}/experiences/index.json`,
    );
    expect((fetchMock.mock.calls[0] as unknown[])[0]).not.toContain(
      'experiences.json',
    );
  });

  it('never throws when the payload request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    await expect(init({ token: TOKEN })).resolves.toBeUndefined();
  });
});

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const CFG: LauncherConfig = { token: SHORT };

// The choose entry's init: the per-call mock the assertions below read.
let startChoose = vi.fn(async () => {});
function deps(over: Partial<LauncherDeps> = {}) {
  startChoose = vi.fn(async () => {});
  const d: LauncherDeps = {
    cdnHost: CDN_HOST,
    fetchConfig: vi.fn(async () => PAYLOAD),
    startTracker: vi.fn(() => true),
    loadChoose: async () => ({
      version: 1,
      init: startChoose,
      release: () => {},
    }),
    ...over,
  };
  return { d };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('launcher (plan.md item 110: short token only, tracker bundled)', () => {
  it('starts the tracker with the token alone, then fetches the config file by token', async () => {
    const order: string[] = [];
    const { d } = deps({
      startTracker: vi.fn(() => (order.push('tracker'), true)),
      fetchConfig: vi.fn(async () => (order.push('fetch'), null)),
    });
    runLauncher({ token: SHORT, shopify: true }, d);
    await settle();
    expect(order).toEqual(['tracker', 'fetch']);
    expect(d.startTracker).toHaveBeenCalledWith({
      token: SHORT,
      shopify: true,
    });
    expect(d.fetchConfig).toHaveBeenCalledWith(configIndexUrl(SHORT, CDN_HOST));
  });

  it('loads no second script file and no URL it touches carries org, project, source or key', async () => {
    const { d } = deps();
    runLauncher(CFG, d);
    await settle();
    const urls = (d.fetchConfig as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as string,
    );
    expect(urls).toEqual([configIndexUrl(SHORT, CDN_HOST)]);
    for (const u of urls) {
      expect(u).not.toMatch(
        /projects\/|sources\/|[?&](organization|project|source|key)=/,
      );
    }
  });

  it('puts the config url in one place: CDN host, token folder, index', () => {
    expect(configIndexUrl(TOKEN, CDN_HOST)).toBe(
      `https://cdn.example.com/${TOKEN}/experiences/index.json`,
    );
  });

  it('stands down when the tracker does not start', async () => {
    const { d } = deps({ startTracker: () => false });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).not.toHaveBeenCalled();
    expect(d.fetchConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['no file', null],
    ['not v1', { ...PAYLOAD, v: 2 }],
    ['no experiences array', { v: 1 }],
  ])('starts no choose when the config file is %s', async (_n, body) => {
    const { d } = deps({ fetchConfig: async () => body });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('starts no choose when the config fetch rejects', async () => {
    const { d } = deps({
      fetchConfig: async () => {
        throw new Error('offline');
      },
    });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('starts no choose when the loaded payload has no experiences and no flags (K1)', async () => {
    const { d } = deps();
    runLauncher(CFG, d);
    await settle();
    expect(d.startTracker).toHaveBeenCalled();
    expect(d.fetchConfig).toHaveBeenCalled();
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('starts choose with the token, shopify and the fetched payload', async () => {
    const withFlag = {
      ...PAYLOAD,
      flags: [
        { kind: 'flag' as const, key: 'checkout_copy', valueType: 'string' },
      ],
    };
    const { d } = deps({ fetchConfig: vi.fn(async () => withFlag) });
    runLauncher({ token: SHORT, shopify: true }, d);
    await settle();
    expect(startChoose).toHaveBeenCalledWith({
      token: SHORT,
      shopify: true,
      payload: withFlag,
    });
  });

  it('passes shopify false by default', async () => {
    const withFlag = {
      ...PAYLOAD,
      flags: [
        { kind: 'flag' as const, key: 'checkout_copy', valueType: 'string' },
      ],
    };
    const { d } = deps({ fetchConfig: vi.fn(async () => withFlag) });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).toHaveBeenCalledWith({
      token: SHORT,
      shopify: false,
      payload: withFlag,
    });
  });

  it('warns and starts no choose when the config payload is missing, invalid or the fetch fails (F2)', async () => {
    const records: DiagnosticRecord[] = [];
    configureLogger({ sink: (r) => records.push(r), sinkLevel: 'debug' });
    try {
      for (const fetchConfig of [
        async () => null,
        async () => ({ v: 2, experiences: [] }),
        async () => {
          throw new Error('offline');
        },
      ]) {
        records.length = 0;
        const { d } = deps({ fetchConfig });
        runLauncher(CFG, d);
        await settle();
        expect(startChoose).not.toHaveBeenCalled();
        expect(
          records.some(
            (r) =>
              r.level === 'warn' &&
              r.scope === 'Launcher' &&
              r.message.includes('config file missing'),
          ),
        ).toBe(true);
      }
    } finally {
      resetLogger();
    }
  });

  describe('readLauncherConfig', () => {
    it('prefers __INTEMPT_TOKEN__, then the script URL, then the older __intemptSource token', () => {
      const src = `https://cdn.example.com/v1/${SHORT}`;
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: SHORT }, null)?.token,
      ).toBe(SHORT);
      expect(readLauncherConfig({}, src)?.token).toBe(SHORT);
      expect(
        readLauncherConfig(
          { __intemptSource: { token: SHORT, extra: { shopify: 'true' } } },
          'https://cdn.example.com/v1/intempt-launcher.js',
        ),
      ).toEqual({ token: SHORT, shopify: true });
    });

    it('ignores every id field of the older object and anything that is not a short token', () => {
      expect(
        readLauncherConfig(
          {
            __intemptSource: {
              token: 'a.b.c',
              organization: 'o',
              writeKey: 'k',
            } as never,
          },
          'https://cdn.example.com/v1/intempt-launcher.js',
        ),
      ).toBeNull();
      expect(readLauncherConfig({}, null)).toBeNull();
    });

    it('ignores a query string and a trailing slash on its own script URL', () => {
      expect(
        readLauncherConfig({}, `https://cdn.example.com/v1/${SHORT}/?x=1`)
          ?.token,
      ).toBe(SHORT);
    });

    it('reads shopify from its own script URL with the shared boolean rules (staging #308)', () => {
      const cfg = (qs: string) =>
        readLauncherConfig({}, `https://cdn.example.com/v1/${SHORT}${qs}`);
      expect(cfg('?shopify=true')?.shopify).toBe(true);
      expect(cfg('?shopify')?.shopify).toBe(true);
      expect(cfg('?shopify=1')?.shopify).toBe(true);
      expect(cfg('?shopify=yes')?.shopify).toBe(true);
      expect(cfg('')?.shopify).toBe(false);
      expect(cfg('?shopify=false&x=1')?.shopify).toBe(false);
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: SHORT }, null)?.shopify,
      ).toBe(false);
      expect(
        readLauncherConfig(
          { __INTEMPT_TOKEN__: SHORT },
          'not a url?shopify=true',
        )?.shopify,
      ).toBe(false);
    });

    it('lets the script URL shopify value win over the older object, which still applies without one', () => {
      const legacy = {
        __intemptSource: { token: SHORT, extra: { shopify: true } },
      };
      expect(
        readLauncherConfig(
          legacy,
          `https://cdn.example.com/v1/${SHORT}?shopify=false`,
        ),
      ).toEqual({ token: SHORT, shopify: false });
      expect(
        readLauncherConfig(legacy, `https://cdn.example.com/v1/${SHORT}`),
      ).toEqual({ token: SHORT, shopify: true });
    });

    it('reads every switch of the older file from its own script URL (RT-0205)', () => {
      expect(
        readLauncherConfig(
          {},
          `https://cdn.example.com/v1/${SHORT}?pii_scrubbing=1&ignore_dnt=false&magento=1&autocapture=click&use_ip_for_geolocation=false&api_host=https%3A%2F%2Feu.example.com%2Fv1&allow_bots=1`,
        ),
      ).toEqual({
        token: SHORT,
        shopify: false,
        magento: true,
        ignoreDnt: false,
        piiScrubbing: true,
        autocapture: ['click'],
        useIpAddressForGeolocation: false,
        apiHost: 'https://eu.example.com/v1',
        allowBots: true,
      });
    });

    it('prefers an injected token over the script URL', () => {
      const other = 'a'.repeat(24);
      expect(
        readLauncherConfig(
          { __INTEMPT_TOKEN__: other },
          `https://cdn.example.com/v1/${SHORT}`,
        )?.token,
      ).toBe(other);
    });

    it('never reads the frozen /v1/intempt.min.js or a non-short injected value as a token', () => {
      expect(
        readLauncherConfig(
          {},
          'https://cdn.example.com/v1/intempt.min.js?key=x',
        ),
      ).toBeNull();
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: 'not a token' }, null),
      ).toBeNull();
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: 'a.b.c' }, null),
      ).toBeNull();
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: 'a'.repeat(23) }, null),
      ).toBeNull();
      expect(
        readLauncherConfig({ __INTEMPT_TOKEN__: 'i'.repeat(24) }, null),
      ).toBeNull();
    });
  });
});

describe('modification init wiring', () => {
  const pageEvent = (eventName: string) =>
    document.dispatchEvent(
      new CustomEvent('intempt:page', { detail: { eventName } }),
    );

  async function start(shopify: boolean) {
    claimTrackerRole();
    const productView = vi.fn();
    (window as unknown as Record<string, unknown>).intempt = {
      isUserOptIn: () => true,
      productView,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          ...PAYLOAD,
          pagePatterns: [
            {
              pattern: '^/products/[^/]+$',
              kind: 'product',
              idFrom: 'path:id',
            },
          ],
        }),
      })),
    );
    await init(shopify ? { token: TOKEN, shopify } : { token: TOKEN });
    return productView;
  }

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).intempt;
  });

  it('sends one product view from the patterns, again on a new page, not on Leave Page', async () => {
    history.pushState({}, '', '/products/abc');
    const productView = await start(false);
    expect(productView).toHaveBeenCalledTimes(1);
    expect(productView).toHaveBeenCalledWith('abc');
    pageEvent('Leave Page');
    expect(productView).toHaveBeenCalledTimes(1);
    pageEvent('View Page');
    expect(productView).toHaveBeenCalledTimes(2);
  });

  it('reports the core opt-in to the exposure sender', async () => {
    history.pushState({}, '', '/x');
    await start(false);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const store = getSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', { token: 't', expiresAt: 'x', clientToken: TOKEN });
    // The short-token route batches exposures for ~50 ms before it posts.
    const expose = async () => {
      document.dispatchEvent(
        new CustomEvent('intempt:exposure', {
          detail: { contract: 1, experienceId: 'e', variantKey: null },
        }),
      );
      await new Promise((r) => setTimeout(r, 120));
    };
    const exposures = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/expose'));
    await expose();
    expect(exposures()).toHaveLength(1);
    (window as unknown as { intempt: { isUserOptIn: () => boolean } }).intempt =
      { isUserOptIn: () => false };
    await expose();
    expect(exposures()).toHaveLength(1);
    delete (window as unknown as Record<string, unknown>).intempt;
    await expose();
    expect(exposures()).toHaveLength(1);
  });

  it('fetches the payload without credentials', async () => {
    history.pushState({}, '', '/x');
    await start(false);
    const call = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1]).toEqual({ credentials: 'omit' });
  });

  it('stays idle on a payload that is not v1 with an experiences list', async () => {
    claimTrackerRole();
    for (const bad of [null, { v: 2, experiences: [] }, { v: 1 }, 'x']) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => bad,
        })),
      );
      await init({ token: TOKEN });
      expect(getLoadedPayload()).not.toEqual(bad);
    }
  });

  it('does not track product views on a Shopify source', async () => {
    history.pushState({}, '', '/products/abc');
    const productView = await start(true);
    pageEvent('View Page');
    expect(productView).not.toHaveBeenCalled();
  });

  it('applies page patterns and product views on a patterns-only payload with no session', async () => {
    claimTrackerRole();
    history.pushState({}, '', '/products/abc');
    getSharedStore().set('ids', { profileId: 'p', sessionId: 's' });
    const productView = vi.fn();
    (window as unknown as Record<string, unknown>).intempt = {
      isUserOptIn: () => true,
      productView,
    };
    const fetchMock = vi.fn(
      async (_url: string) => new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const pagePatterns = [
      {
        pattern: '^/products/[^/]+$',
        kind: 'product' as const,
        idFrom: 'path:id',
      },
    ];
    await init({ token: TOKEN, payload: { ...PAYLOAD, pagePatterns } });
    await new Promise((r) => setTimeout(r, 0));
    expect(getSharedStore().get('pagePatterns')).toEqual(pagePatterns);
    expect(productView).toHaveBeenCalledWith('abc');
    expect(
      fetchMock.mock.calls.filter((c) =>
        /\/(handshake|stream)$/.test(String(c[0])),
      ),
    ).toEqual([]);
  });

  describe('diagnostics and missing core api', () => {
    let records: DiagnosticRecord[];
    beforeEach(() => {
      records = [];
      configureLogger({ sink: (r) => records.push(r), sinkLevel: 'debug' });
    });
    afterEach(() => resetLogger());
    const msgs = () => records.map((r) => r.message).join('|');

    it('warns for a non-token, a missing config file and a missing tracker', async () => {
      await init({ token: 'nope' });
      expect(msgs()).toContain('per-source client token');
      records.length = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, json: async () => null })),
      );
      await init({ token: TOKEN });
      expect(msgs()).toContain('no tracker on this page');
      expect(msgs()).toContain('config file missing or not v1');
    });

    it('does not warn about a tracker when one owns the page', async () => {
      await start(false);
      expect(msgs()).not.toContain('no tracker on this page');
    });

    it('warns on a payload that is not v1 and sets no patterns without any', async () => {
      claimTrackerRole();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => PAYLOAD,
        })),
      );
      await init({ token: TOKEN });
      expect(getSharedStore().get('pagePatterns')).toBeNull();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ v: 2 }),
        })),
      );
      await init({ token: TOKEN });
      expect(msgs()).toContain('not v1');
    });

    it('a Shopify init and re-init never throws into the log', async () => {
      await start(true);
      await start(true);
      expect(records.filter((r) => r.level === 'error')).toEqual([]);
    });

    it('survives a core without isUserOptIn or productView', async () => {
      history.pushState({}, '', '/products/abc');
      await start(false);
      (window as unknown as Record<string, unknown>).intempt = {};
      const store = getSharedStore();
      store.set('ids', { profileId: 'p', sessionId: 's' });
      store.set('session', { token: 't', expiresAt: 'x', clientToken: TOKEN });
      document.dispatchEvent(
        new CustomEvent('intempt:exposure', {
          detail: { contract: 1, experienceId: 'e', variantKey: null },
        }),
      );
      pageEvent('View Page');
      expect(records.filter((r) => r.level === 'error')).toEqual([]);
      delete (window as unknown as Record<string, unknown>).intempt;
      pageEvent('View Page');
      expect(records.filter((r) => r.level === 'error')).toEqual([]);
    });
  });
});

describe('modification init exposes variant() on the launcher path (CJS-VAR1)', () => {
  type Win = { intempt?: Record<string, unknown> };
  const win = () => window as unknown as Win;
  const run = async () => {
    claimTrackerRole();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => PAYLOAD })),
    );
    await init({ token: TOKEN, payload: PAYLOAD });
  };
  afterEach(() => {
    delete win().intempt;
    delete (globalThis as Record<string, unknown>).__intemptVariantRelease;
  });

  it('adds variant to the core window.intempt that lacks it, and a registered block runs on the answer', async () => {
    win().intempt = { isUserOptIn: () => true };
    await run();
    const block = vi.fn();
    (win().intempt!.variant as (...a: unknown[]) => void)('e1', 'B', block);
    getSharedStore().set('answers', { e1: { variantKey: 'B', at: 1 } });
    expect(block).toHaveBeenCalledTimes(1);
  });

  it('keeps a variant the npm IntemptJs already has', async () => {
    const own = vi.fn();
    win().intempt = { variant: own };
    await run();
    expect(win().intempt!.variant).toBe(own);
  });

  it('does not create window.intempt when core never set it', async () => {
    await run();
    expect(win().intempt).toBeUndefined();
  });
});
