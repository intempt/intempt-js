import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProductViewTracker,
  startExposureSender,
} from '../../src/modification/bridge.ts';
import { dispatchExposure } from '../../src/modification/shared/events.ts';
import { createStore } from '../../src/modification/shared/store.ts';

describe('startExposureSender', () => {
  let stop: (() => void) | null = null;
  afterEach(() => stop?.());

  const setup = (opts: { handshake?: boolean; optedIn?: boolean } = {}) => {
    const store = createStore();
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

  it('sends POST json keepalive, an uppercase device, and the userId when known', () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    const body = JSON.parse(init.body as string);
    expect(body.device).toBe('DESKTOP');
    expect(body.identification).toEqual({ sourceId: 'src', profileId: 'p' });
  });

  it('includes the userId once identified', () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    store.set('session', { token: 't', expiresAt: 'x', clientToken: 'a.b.c' });
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    stop = startExposureSender({
      store,
      api: 'https://api.test',
      organization: 'o',
      project: 'pr',
      sourceId: 'src',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
    });
    dispatchExposure({ experienceId: 'e', variantKey: null, source: 'block' });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).identification.userId).toBe('u1');
  });

  it('sends null variant fields for control', () => {
    const f = setup();
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    const body = JSON.parse(
      (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.variantId).toBeNull();
    expect(body.variantKey).toBeNull();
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
    const store = createStore();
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
