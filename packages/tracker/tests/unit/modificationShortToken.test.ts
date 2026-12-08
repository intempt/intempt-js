import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handshake } from '../../src/modification/handshake.ts';
import { startSession } from '../../src/modification/stream.ts';
import { startExposureSender } from '../../src/modification/bridge.ts';
import { dispatchExposure } from '../../src/modification/shared/events.ts';
import { createStore } from '../../src/modification/shared/store.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const ids = { profileId: 'p1', sessionId: 's1', userId: 'u1' };
const ok = {
  token: 'sess',
  expiresAt: '2030-01-01T00:00:00Z',
  segments: [1],
  assignments: [],
};
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));
const deps = (fetchImpl: unknown, clientToken: string) => ({
  api: 'https://api.test/v1',
  organization: '',
  project: '',
  sourceId: '',
  clientToken,
  store: createStore(),
  fetchImpl: fetchImpl as typeof fetch,
  now: () => 1000,
});

describe('handshake with a short source token (C-7.2b, C-5.7)', () => {
  it('posts to the short /v1/handshake with no org, project or sourceId', async () => {
    const f = reply(200, ok);
    const out = await handshake(deps(f, SHORT), ids);
    expect(out.status).toBe('ok');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/handshake');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Source ${SHORT}`,
    );
    const body = JSON.parse(init.body as string);
    expect(body.identification).toEqual({ profileId: 'p1', userId: 'u1' });
    expect(body.sessionId).toBe('s1');
  });

  it('keeps the long route for a three-part token', async () => {
    const f = reply(200, ok);
    await handshake(
      { ...deps(f, 'a.b.c'), organization: 'o', project: 'p' },
      ids,
    );
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.test/v1/o/projects/p/optimization/handshake',
    );
  });
});

describe('session with a short token', () => {
  it('opens no stream (decision 5 is open) and refreshes at expiry', async () => {
    const makeStream = vi.fn();
    const timers: number[] = [];
    const d = deps(reply(200, ok), SHORT);
    d.store.set('ids', ids);
    const h = startSession({
      ...d,
      makeStream,
      setTimer: (_cb, ms) => timers.push(ms),
    });
    await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0));
    h.stop();
    expect(makeStream).not.toHaveBeenCalled();
  });
});

describe('batched expose with a short token (C-5.7)', () => {
  let stop: (() => void) | null = null;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  const setup = () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    const f = vi.fn(
      async () =>
        new Response(JSON.stringify({ results: [] }), { status: 200 }),
    );
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      organization: '',
      project: '',
      sourceId: '',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    return f;
  };
  const expose = (id: string, key: string | null = 'k') =>
    dispatchExposure({
      experienceId: id,
      variantKey: key,
      variantId: key ? `v-${id}` : undefined,
      source: 'block',
    });

  it('sends exposures raised together as ONE POST /v1/expose', async () => {
    const f = setup();
    expose('e1');
    expose('e2', null);
    expect(f).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/expose');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Source ${SHORT}`,
    );
    const body = JSON.parse(init.body as string);
    expect(body.identification).toEqual({ profileId: 'p' });
    expect(body.exposures).toEqual([
      { experienceId: 'e1', variantId: 'v-e1', variantKey: 'k', at: 42 },
      { experienceId: 'e2', variantId: null, variantKey: null, at: 42 },
    ]);
  });

  it('splits more than 100 exposures into batches of at most 100', async () => {
    const f = setup();
    for (let i = 0; i < 101; i++) expose(`e${i}`);
    await vi.advanceTimersByTimeAsync(100);
    const sizes = f.mock.calls.map(
      (c) =>
        JSON.parse((c as unknown as [string, RequestInit])[1].body as string)
          .exposures.length,
    );
    expect(sizes).toEqual([100, 1]);
  });
});

describe('expose on the short path: session header and arm adoption (C-5.7 ARM RULE)', () => {
  let stop: (() => void) | null = null;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  const setup = (results: unknown[]) => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', { token: 'sess', expiresAt: 'x', clientToken: SHORT });
    const f = vi.fn(
      async () => new Response(JSON.stringify({ results }), { status: 200 }),
    );
    stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      organization: '',
      project: '',
      sourceId: '',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'mine',
      variantId: 'v-mine',
      source: 'block',
    });
    return { store, f };
  };

  it('sends the handshake session token in X-Intempt-Session', async () => {
    const { f } = setup([]);
    await vi.advanceTimersByTimeAsync(100);
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)['X-Intempt-Session']).toBe(
      'sess',
    );
  });

  it('adopts the stored arm of a deduped item, for the next navigation', async () => {
    const { store } = setup([
      {
        index: 0,
        status: 'deduped',
        arm: { variantId: 'v-stored', variantKey: 'stored' },
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(store.get('answers')?.e1?.variantKey).toBe('stored');
    expect(store.get('arms')?.e1).toBe('v-stored');
  });

  it('drops rejected and noop items without retry or change', async () => {
    const { store, f } = setup([{ index: 0, status: 'rejected', reason: 'x' }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f).toHaveBeenCalledTimes(1);
    expect(store.get('answers')?.e1).toBeUndefined();
  });
});
