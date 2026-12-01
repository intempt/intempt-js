import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProductViewTracker,
  publishIds,
  startExposureSender,
} from '../../src/intemptJs/modules/autoTracker/modificationBridge.ts';
import { dispatchExposure } from '../../src/shared/events.ts';
import { createStore } from '../../src/shared/store.ts';

describe('publishIds', () => {
  it('writes ids, keeps a known userId, and skips unchanged writes', () => {
    const store = createStore({ win: null });
    const set = vi.spyOn(store, 'set');
    publishIds(store, { profileId: 'p', sessionId: 's' });
    publishIds(store, { profileId: 'p', sessionId: 's' }, 'u');
    publishIds(store, { profileId: 'p', sessionId: 's' });
    publishIds(store, { profileId: 'p', sessionId: 's' }, 'u');
    expect(store.get('ids')).toEqual({
      profileId: 'p',
      sessionId: 's',
      userId: 'u',
    });
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('writes nothing without both ids', () => {
    const store = createStore({ win: null });
    publishIds(store, { profileId: 'p' });
    expect(store.get('ids')).toBeNull();
  });
});

describe('startExposureSender', () => {
  let stop: (() => void) | null = null;
  afterEach(() => stop?.());

  const setup = (opts: { handshake?: boolean; optedIn?: boolean } = {}) => {
    const store = createStore({ win: null });
    store.set('ids', { profileId: 'p', sessionId: 's' });
    if (opts.handshake !== false) {
      store.set('session', {
        token: 'sess',
        expiresAt: 'x',
        clientToken: 'a.b.c',
      });
    }
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    stop = startExposureSender({
      store,
      api: 'https://api.test',
      organization: 'o',
      project: 'pr',
      sourceId: 'src',
      isOptedIn: () => opts.optedIn !== false,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    return f;
  };

  it('posts the C-5.4 body with both headers', () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/o/projects/pr/optimization/expose');
    const h = init.headers as Record<string, string>;
    expect(h['X-Intempt-Session']).toBe('sess');
    expect(h.Authorization).toBe('Source a.b.c');
    expect(JSON.parse(init.body as string)).toMatchObject({
      sessionId: 's',
      experienceId: 'e1',
      variantId: 'v',
      variantKey: 'k',
      timestamp: 42,
    });
  });

  it('sends null variant fields for control', () => {
    const f = setup();
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'flag' });
    const body = JSON.parse(
      (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.variantId).toBeNull();
    expect(body.variantKey).toBeNull();
  });

  it('posts a served flag to flags/expose in the S12 body shape', () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'checkout',
      variantKey: 'on',
      source: 'flag',
      flag: { key: 'checkout', variationId: '17', variant: 'on' },
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/o/projects/pr/flags/expose');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      key: 'checkout',
      variationId: 17,
      sessionId: 's',
    });
    expect(typeof body.variationId).toBe('number');
    expect(body.identification.profileId).toBeDefined();
    for (const gone of ['flagKey', 'variant', 'timestamp', 'experienceId']) {
      expect(body).not.toHaveProperty(gone);
    }
  });

  it('does not send a flag whose variationId is not a number', () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'checkout',
      variantKey: null,
      source: 'flag',
      flag: { key: 'checkout', variationId: 'abc', variant: null },
    });
    expect(f).not.toHaveBeenCalled();
  });

  it('sends nothing before the handshake or after opt-out', () => {
    const noHandshake = setup({ handshake: false });
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    expect(noHandshake).not.toHaveBeenCalled();
    stop?.();
    const optedOut = setup({ optedIn: false });
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    expect(optedOut).not.toHaveBeenCalled();
  });
});

describe('createProductViewTracker', () => {
  const patterns = [
    {
      pattern: '^/products/[^/]+$',
      kind: 'product' as const,
      idFrom: 'path:id',
    },
  ];
  const mk = (path: string) => {
    const store = createStore({ win: null });
    const emit = vi.fn();
    let loc = { pathname: path, search: '' };
    const t = createProductViewTracker({
      store,
      emit,
      loc: () => loc,
      doc: () => ({ querySelector: () => null }),
    });
    return {
      store,
      emit,
      t,
      go: (p: string) => (loc = { pathname: p, search: '' }),
    };
  };

  it('emits once per page view when the pattern matches', () => {
    const { store, emit, t } = mk('/products/shoe-1');
    store.set('pagePatterns', patterns);
    t.onPage();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('shoe-1');
  });

  it('emits for patterns that arrive after the page loaded, and for a new page', () => {
    const { store, emit, t, go } = mk('/products/a');
    t.onNewPage();
    expect(emit).not.toHaveBeenCalled();
    store.set('pagePatterns', patterns);
    expect(emit).toHaveBeenCalledWith('a');
    go('/products/b');
    t.onNewPage();
    expect(emit).toHaveBeenLastCalledWith('b');
  });

  it('stays quiet on a non-product page', () => {
    const { store, emit, t } = mk('/about');
    store.set('pagePatterns', patterns);
    t.onNewPage();
    expect(emit).not.toHaveBeenCalled();
  });
});
