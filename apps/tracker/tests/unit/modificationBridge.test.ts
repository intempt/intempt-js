import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProductViewTracker,
  startExposureSender,
} from '../../src/modification/bridge.ts';
import {
  dispatchExposure,
  dispatchOptOut,
} from '../../src/modification/shared/events.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  promotePending,
  reconcile,
} from '../../src/modification/targetingRuntime.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';

describe('startExposureSender', () => {
  let stop: (() => void) | null = null;
  let setupStore: ReturnType<typeof createStore>;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  const setup = (
    opts: { handshake?: boolean; optedIn?: boolean; userId?: string } = {},
  ) => {
    const store = createStore();
    setupStore = store;
    store.set('ids', {
      profileId: 'p',
      sessionId: 's',
      ...(opts.userId ? { userId: opts.userId } : {}),
    });
    if (opts.handshake !== false) {
      store.set('session', {
        token: 'sess',
        expiresAt: 'x',
        clientToken: SHORT,
      });
    }
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => opts.optedIn !== false,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    return f;
  };
  const sent = async (f: ReturnType<typeof setup>) => {
    await vi.advanceTimersByTimeAsync(100);
    return f.mock.calls[0] as unknown as [string, RequestInit];
  };

  it.each([true, false])(
    'drops the exposures that wait when the visitor opts out (handshake: %s)',
    async (handshake) => {
      const f = setup({ handshake });
      dispatchExposure({ kind: 'flag', flagKey: 'f', variationId: 1 });
      dispatchOptOut();
      await vi.advanceTimersByTimeAsync(100);
      setupStore.set('session', {
        token: 'sess',
        expiresAt: 'x',
        clientToken: SHORT,
      });
      await vi.advanceTimersByTimeAsync(10000);
      expect(f).not.toHaveBeenCalled();
    },
  );

  it('posts to the short /v1/expose with the Source token and the session header', async () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    const [url, init] = await sent(f);
    expect(url).toBe('https://api.test/v1/expose');
    const h = init.headers as Record<string, string>;
    expect(h['X-Intempt-Session']).toBe('sess');
    expect(h.Authorization).toBe(`Source ${SHORT}`);
    expect(JSON.parse(init.body as string)).toMatchObject({
      sessionId: 's',
      clientTargeting: true,
      exposures: [
        expect.objectContaining({
          experienceId: 'e1',
          variantId: 'v',
          variantKey: 'k',
        }),
      ],
    });
  });

  it('sends POST json keepalive, an uppercase device, and no source id', async () => {
    const f = setup();
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    const [, init] = await sent(f);
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    const body = JSON.parse(init.body as string);
    expect(body.device).toBe('DESKTOP');
    expect(body.identification).toEqual({ profileId: 'p' });
  });

  it('includes the userId once identified', async () => {
    const f = setup({ userId: 'u1' });
    dispatchExposure({ experienceId: 'e', variantKey: null, source: 'block' });
    const [, init] = await sent(f);
    expect(JSON.parse(init.body as string).identification.userId).toBe('u1');
  });

  it('sends null variant fields for control', async () => {
    const f = setup();
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    const [, init] = await sent(f);
    const [item] = JSON.parse(init.body as string).exposures;
    expect(item.variantId ?? null).toBeNull();
    expect(item.variantKey).toBeNull();
  });

  it('holds an exposure raised before the handshake and sends it once the session is stored (CJS-EXPOSE2)', async () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('answers', { e1: { variantKey: 'k', at: 0 } });
    store.set('arms', { e1: 'v' });
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k',
      variantId: 'v',
      source: 'block',
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).not.toHaveBeenCalled();
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.exposures).toHaveLength(1);
    expect(body.exposures[0].experienceId).toBe('e1');
  });

  // A block released from stored answers (arm A) is held until the handshake stores the session.
  const heldArmA = () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('answers', { e1: { variantKey: 'A', at: 0 } });
    store.set('arms', { e1: 'a' });
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'A',
      variantId: 'a',
      source: 'block',
    });
    return { store, f };
  };
  const exposuresSent = (f: { mock: { calls: unknown[] } }) =>
    f.mock.calls.flatMap(
      (c) =>
        JSON.parse((c as [string, RequestInit])[1].body as string)
          .exposures as { experienceId: string; variantKey: string | null }[],
    );

  it('does not send a held arm the handshake replaced in the same block (FIX-EXP-1347)', async () => {
    const { store, f } = heldArmA();
    await vi.advanceTimersByTimeAsync(100);
    expect(f).not.toHaveBeenCalled();
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    store.set('answers', { e1: { variantKey: 'B', at: 1 } });
    store.set('arms', { e1: 'b' });
    await vi.advanceTimersByTimeAsync(100);
    expect(exposuresSent(f)).toEqual([]);
  });

  it('sends a held arm once when the handshake keeps the same arm (FIX-EXP-1347)', async () => {
    const { store, f } = heldArmA();
    await vi.advanceTimersByTimeAsync(100);
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    store.set('answers', { e1: { variantKey: 'A', at: 1 } });
    store.set('arms', { e1: 'a' });
    await vi.advanceTimersByTimeAsync(100);
    expect(exposuresSent(f)).toEqual([
      expect.objectContaining({ experienceId: 'e1', variantKey: 'A' }),
    ]);
  });

  // Written by another store instance, as a previous view would have left it.
  const leftByPreviousView = () => {
    createStore().set('session', {
      token: 'T0',
      expiresAt: 'x',
      clientToken: SHORT,
    });
    const f = setup({ handshake: false });
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    return f;
  };
  const tokenOf = (f: ReturnType<typeof setup>) =>
    (f.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<
      string,
      string
    >;

  it("exposure waits for this load's token", async () => {
    localStorage.clear();
    const f = leftByPreviousView();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f).not.toHaveBeenCalled();
    createStore().set('session', {
      token: 'T1',
      expiresAt: 'x',
      clientToken: SHORT,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    expect(tokenOf(f)['X-Intempt-Session']).toBe('T1');
  });

  it('timeout falls back to the stored session', async () => {
    localStorage.clear();
    const f = leftByPreviousView();
    await vi.advanceTimersByTimeAsync(4999);
    expect(f).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    expect(tokenOf(f)['X-Intempt-Session']).toBe('T0');
  });

  it('sends nothing after opt-out, even once the session exists', async () => {
    const f = setup({ optedIn: false });
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).not.toHaveBeenCalled();
  });

  it('stages an adopted deduped arm for the next navigation instead of swapping answers', async () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    store.set('assignments', {
      e1: {
        experienceId: 'e1',
        variantId: 'v1',
        variantKey: 'k1',
        control: false,
        stored: false,
        priority: null,
        at: 1,
      },
    });
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                index: 0,
                status: 'deduped',
                arm: { variantId: 'v2', variantKey: 'k2' },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k1',
      variantId: 'v1',
      source: 'block',
    });
    await vi.advanceTimersByTimeAsync(150);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('pendingAssignments')?.e1?.variantKey).toBe('k2');
    promotePending(store);
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k2');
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

describe('startExposureSender after logOut (P16)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("drops the old visitor's held exposures", async () => {
    localStorage.clear();
    const store = createStore();
    store.set('ids', { profileId: 'old', sessionId: 's' });
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    const stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
    });
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });

    store.remove('ids');
    store.set('ids', { profileId: 'new', sessionId: 's2' });
    store.set('session', { token: 't', expiresAt: 'x', clientToken: SHORT });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(f).not.toHaveBeenCalled();
    stop();
  });
});
