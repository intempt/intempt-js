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
  coreUrl,
  isSourceConfig,
  runLauncher,
  type LauncherDeps,
  type SourceConfig,
} from '../../src/entries/launcher.ts';

const b64 = (v: unknown) =>
  btoa(JSON.stringify(v))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'ES256' })}.${b64({ org: 'acme', project: 'shop', source: '1841503112918048768' })}.sig`;
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const PAYLOAD = {
  v: 1,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};

function addLink(): void {
  const l = document.createElement('link');
  l.rel = 'preload';
  l.setAttribute('as', 'fetch');
  l.href = `https://cdn.example.com/experiences/${TOKEN}.json`;
  document.head.appendChild(l);
}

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
  it('loads the payload from the link tag and claims its role', async () => {
    claimTrackerRole();
    addLink();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => PAYLOAD })),
    );
    await init({ token: TOKEN });
    expect(getLoadedPayload()).toEqual(PAYLOAD);
    expect(getSharedStore().ownsRole('modification')).toBe(true);
  });

  it('does nothing without a link tag, and releases the role', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('refuses a value that is not a token, before any request', async () => {
    addLink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: 'not-a-token' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('never throws when the payload request fails', async () => {
    addLink();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    await expect(init({ token: TOKEN })).resolves.toBeUndefined();
  });
});

const CFG: SourceConfig = {
  v: 1,
  organization: 'acme',
  project: 'shop',
  sourceId: '1841503112918048768',
  writeKey: 'pk.secret',
  token: TOKEN,
};

function deps(over: Partial<LauncherDeps> = {}) {
  const injected: string[] = [];
  const loads: Array<(() => void) | undefined> = [];
  const d: LauncherDeps = {
    cdnLink: CDN_LINK,
    hasExperienceLink: () => false,
    claimTracker: () => true,
    syncIds: vi.fn(),
    inject: (src, onLoad) => {
      injected.push(src);
      loads.push(onLoad);
    },
    modification: () => undefined,
    ...over,
  };
  return { d, injected, loads };
}

describe('launcher (C-6.3: link tag is the only switch)', () => {
  it('builds the legacy core url with `source` (not sourceId) and extras', () => {
    const url = new URL(
      coreUrl({ ...CFG, extra: { shopify: 'true' } }, CDN_LINK),
    );
    expect(url.origin + url.pathname).toBe(CDN_LINK);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      organization: 'acme',
      project: 'shop',
      source: '1841503112918048768',
      key: 'pk.secret',
      shopify: 'true',
    });
  });

  it('claims the tracker role, syncs ids, then injects core only without a link tag', () => {
    const order: string[] = [];
    const { d, injected } = deps({
      claimTracker: () => (order.push('claim'), true),
      syncIds: () => void order.push('sync'),
      inject: (src) => (order.push('inject'), void injected.push(src)),
    });
    runLauncher(CFG, d);
    expect(order).toEqual(['claim', 'sync', 'inject']);
    expect(injected).toEqual([coreUrl(CFG, CDN_LINK)]);
  });

  it('stands down when another tracker owns the page', () => {
    const { d, injected } = deps({ claimTracker: () => false });
    runLauncher(CFG, d);
    expect(injected).toEqual([]);
    expect(d.syncIds).not.toHaveBeenCalled();
  });

  it('injects the sibling modification bundle when the link tag exists', () => {
    const { d, injected } = deps({ hasExperienceLink: () => true });
    runLauncher(CFG, d);
    expect(injected).toEqual([
      coreUrl(CFG, CDN_LINK),
      'https://cdn.example.com/v1/modification.min.js',
    ]);
  });

  it('calls modification init with the token once the bundle loads', () => {
    const init = vi.fn(async () => {});
    const { d, loads } = deps({
      hasExperienceLink: () => true,
      modification: () => ({ init }),
    });
    runLauncher({ ...CFG, extra: { shopify: 'true' } }, d);
    loads[1]?.();
    expect(init).toHaveBeenCalledWith({ token: TOKEN, shopify: true });
  });

  it('passes shopify false when the source is not a Shopify embed', () => {
    const init = vi.fn(async () => {});
    const { d, loads } = deps({
      hasExperienceLink: () => true,
      modification: () => ({ init }),
    });
    runLauncher(CFG, d);
    loads[1]?.();
    expect(init).toHaveBeenCalledWith({ token: TOKEN, shopify: false });
  });

  it('validates the per-source config shape (C-7.4)', () => {
    expect(isSourceConfig(CFG)).toBe(true);
    expect(isSourceConfig(null)).toBe(false);
    expect(isSourceConfig({ ...CFG, v: 2 })).toBe(false);
    for (const k of [
      'organization',
      'project',
      'sourceId',
      'writeKey',
      'token',
    ]) {
      expect(isSourceConfig({ ...CFG, [k]: '' })).toBe(false);
    }
  });
});

describe('modification init wiring', () => {
  const pageEvent = (eventName: string) =>
    document.dispatchEvent(
      new CustomEvent('intempt:page', { detail: { eventName } }),
    );

  async function start(shopify: boolean) {
    claimTrackerRole();
    addLink();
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
    addLink();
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

    it('warns for a non-token, a missing link and a missing tracker', async () => {
      await init({ token: 'nope' });
      expect(msgs()).toContain('per-source client token');
      records.length = 0;
      await init({ token: TOKEN });
      expect(msgs()).toContain('no tracker on this page');
      expect(msgs()).toContain('no experience link tag');
    });

    it('does not warn about a tracker when one owns the page', async () => {
      await start(false);
      expect(msgs()).not.toContain('no tracker on this page');
    });

    it('warns on a payload that is not v1 and sets no patterns without any', async () => {
      claimTrackerRole();
      addLink();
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
