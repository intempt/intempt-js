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
import { getLoadedPayload, init } from '../../src/entries/modification.ts';
import {
  configUrl,
  readLauncherConfig,
  runLauncher,
  type LauncherConfig,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';

const b64 = (v: unknown) =>
  btoa(JSON.stringify(v))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'ES256' })}.${b64({ org: 'acme', project: 'shop', source: '1841503112918048768' })}.sig`;
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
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
  delete (window as unknown as Record<string, unknown>).IntemptModification;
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
      json: async () => PAYLOAD,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
      `https://cdn.example.com/experiences/${TOKEN}.json`,
    );
    expect(getLoadedPayload()).toEqual(PAYLOAD);
    expect(getSharedStore().ownsRole('modification')).toBe(true);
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

function deps(over: Partial<LauncherDeps> = {}) {
  const injected: string[] = [];
  const loads: Array<(() => void) | undefined> = [];
  const d: LauncherDeps = {
    cdnLink: CDN_LINK,
    fetchConfig: vi.fn(async () => PAYLOAD),
    startTracker: vi.fn(() => true),
    inject: (src, onLoad) => {
      injected.push(src);
      loads.push(onLoad);
    },
    modification: () => undefined,
    ...over,
  };
  return { d, injected, loads };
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
    expect(d.fetchConfig).toHaveBeenCalledWith(configUrl(SHORT, CDN_LINK));
  });

  it('never injects a core script and no URL it touches carries org, project, source or key', async () => {
    const { d, injected } = deps();
    runLauncher(CFG, d);
    await settle();
    const urls = [
      ...injected,
      ...(d.fetchConfig as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => c[0] as string,
      ),
    ];
    expect(injected).toEqual([
      'https://cdn.example.com/v1/modification.min.js',
    ]);
    for (const u of urls) {
      expect(u).not.toMatch(
        /projects\/|sources\/|[?&](organization|project|source|key)=/,
      );
    }
  });

  it('puts the config url in one place: the CDN root experiences folder, by token', () => {
    expect(configUrl(TOKEN, CDN_LINK)).toBe(
      `https://cdn.example.com/experiences/${TOKEN}.json`,
    );
  });

  it('stands down when the tracker does not start', async () => {
    const { d, injected } = deps({ startTracker: () => false });
    runLauncher(CFG, d);
    await settle();
    expect(injected).toEqual([]);
    expect(d.fetchConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['no file', null],
    ['not v1', { ...PAYLOAD, v: 2 }],
    ['no experiences array', { v: 1 }],
  ])('loads no modification when the config file is %s', async (_n, body) => {
    const { d, injected } = deps({ fetchConfig: async () => body });
    runLauncher(CFG, d);
    await settle();
    expect(injected).toEqual([]);
  });

  it('loads no modification when the config fetch rejects', async () => {
    const { d, injected } = deps({
      fetchConfig: async () => {
        throw new Error('offline');
      },
    });
    runLauncher(CFG, d);
    await settle();
    expect(injected).toEqual([]);
  });

  it('calls modification init with the token, shopify and the fetched payload once the bundle loads', async () => {
    const init = vi.fn(async () => {});
    const { d, loads } = deps({ modification: () => ({ init }) });
    runLauncher({ token: SHORT, shopify: true }, d);
    await settle();
    loads[0]?.();
    expect(init).toHaveBeenCalledWith({
      token: SHORT,
      shopify: true,
      payload: PAYLOAD,
    });
  });

  it('passes shopify false by default', async () => {
    const init = vi.fn(async () => {});
    const { d, loads } = deps({ modification: () => ({ init }) });
    runLauncher(CFG, d);
    await settle();
    loads[0]?.();
    expect(init).toHaveBeenCalledWith({
      token: SHORT,
      shopify: false,
      payload: PAYLOAD,
    });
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
          'https://cdn.example.com/v1/intemptjs.min.js',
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
          'https://cdn.example.com/v1/intemptjs.min.js',
        ),
      ).toBeNull();
      expect(readLauncherConfig({}, null)).toBeNull();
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
    const expose = () =>
      document.dispatchEvent(
        new CustomEvent('intempt:exposure', {
          detail: { contract: 1, experienceId: 'e', variantKey: null },
        }),
      );
    const exposures = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/expose'));
    expose();
    expect(exposures()).toHaveLength(1);
    (window as unknown as { intempt: { isUserOptIn: () => boolean } }).intempt =
      { isUserOptIn: () => false };
    expose();
    expect(exposures()).toHaveLength(1);
    delete (window as unknown as Record<string, unknown>).intempt;
    expose();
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
        vi.fn(async () => ({ ok: true, json: async () => bad })),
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
        vi.fn(async () => ({ ok: true, json: async () => PAYLOAD })),
      );
      await init({ token: TOKEN });
      expect(getSharedStore().get('pagePatterns')).toBeNull();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => ({ v: 2 }) })),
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
