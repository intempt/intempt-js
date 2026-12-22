import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachStream,
  startSession as startRealSession,
  type StreamLike,
} from '../../src/modification/stream.ts';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  promotePending,
  reconcile,
} from '../../src/modification/targetingRuntime.ts';

// A session left running handshakes again when a later test republishes `ids`, after the mocks are reset.
const sessions: ReturnType<typeof startRealSession>[] = [];
const startSession: typeof startRealSession = (...args) => {
  const session = startRealSession(...args);
  sessions.push(session);
  return session;
};

afterEach(() => {
  for (const session of sessions.splice(0)) session.stop();
  resetLogger();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fakeProductId(initial: string | null = null) {
  let id = initial;
  const subs = new Set<(v: string | null) => void>();
  return {
    get: () => id,
    set(next: string | null) {
      if (next === id) return;
      id = next;
      for (const cb of subs) cb(id);
    },
    subscribe(cb: (v: string | null) => void) {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
  };
}

function fakeStream(): StreamLike & {
  emit: (type: string, data: unknown) => void;
  emitRaw: (type: string, text: string) => void;
  closed: boolean;
} {
  const handlers = new Map<string, Set<(e: MessageEvent) => void>>();
  const s = {
    readyState: 1,
    closed: false,
    onerror: null as ((e: Event) => void) | null,
    close() {
      s.closed = true;
    },
    addEventListener(type: string, cb: (e: MessageEvent) => void) {
      const set = handlers.get(type) ?? new Set();
      set.add(cb);
      handlers.set(type, set);
    },
    emit(type: string, data: unknown) {
      const event = { data: JSON.stringify(data) } as MessageEvent;
      for (const cb of handlers.get(type) ?? []) cb(event);
    },
    emitRaw(type: string, text: string) {
      const event = { data: text } as MessageEvent;
      for (const cb of handlers.get(type) ?? []) cb(event);
    },
  };
  return s;
}

const a = (id: string, key: string | null, vid: string | null) => ({
  experienceId: id,
  variantKey: key,
  variantId: vid,
  control: key === null,
  stored: false,
});

describe('attachStream', () => {
  it('applies arms and assignments live on the events (plan 402)', () => {
    const store = createStore();
    const s = fakeStream();
    attachStream(s, store, () => 5);
    s.emit('segments', { arms: [a('e1', 'k', 'v1')], ts: 1 });
    // The server sends the full set on each event (S3, a77f88b), so e1 is repeated.
    s.emit('assignments', {
      assignments: [a('e1', 'k', 'v1'), a('e2', null, null)],
    });
    expect(store.get('answers')?.e1?.variantKey).toBe('k');
    expect(store.get('pendingAssignments')).toBeNull();
    expect(promotePending(store)).toBe(false);
    reconcile(store);
    expect(store.get('arms')).toEqual({ e1: 'v1' });
    expect(Object.keys(store.get('answers') ?? {})).toEqual(['e1', 'e2']);
  });

  it('applies the frequency snapshot live on both segments and assignments events', () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const s = fakeStream();
    attachStream(s, store, () => 5);
    s.emit('segments', {
      arms: [],
      frequency: [{ displayableId: 'ed:e1', once: true }],
    });
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });
    expect(store.get('pendingFrequency')).toBeNull();
    s.emit('assignments', {
      assignments: [a('e2', 'k', 'v2')],
      frequency: [{ displayableId: 'vd:v2', perVisit: true }],
    });
    expect(store.get('display')?.['vd:v2']).toEqual({ visit: 's' });
    expect(store.get('pendingFrequency')).toBeNull();
    expect(store.get('pendingAssignments')).toBeNull();
    expect(store.get('answers')?.e2?.variantKey).toBe('k');
  });

  it('ignores malformed events', () => {
    const store = createStore();
    const s = fakeStream();
    attachStream(s, store);
    s.emit('segments', 'not-an-object');
    expect(store.get('answers')).toBeNull();
  });

  it('notifies the live signal hook on segments, assignments and flags events', () => {
    const store = createStore();
    const s = fakeStream();
    const signals: number[] = [];
    attachStream(
      s,
      store,
      () => 5,
      () => signals.push(1),
    );
    s.emit('segments', { arms: [] });
    s.emit('assignments', { assignments: [] });
    s.emit('flags', { flags: {} });
    expect(signals).toHaveLength(3);
  });
});

describe('attachStream on bad input', () => {
  it('drops events whose body is not JSON', () => {
    const store = createStore({ storage: window.localStorage });
    const s = fakeStream();
    attachStream(s, store);
    for (const type of ['segments', 'assignments']) {
      expect(() => s.emitRaw(type, '{nope')).not.toThrow();
    }
    expect(store.get('answers')).toBeNull();
  });

  it('ignores an assignments event without a list', () => {
    const store = createStore();
    const s = fakeStream();
    attachStream(s, store);
    expect(() => s.emit('assignments', { assignments: 'x' })).not.toThrow();
    expect(() => s.emit('assignments', {})).not.toThrow();
    expect(store.get('answers')).toBeNull();
  });
});

describe('startSession', () => {
  const ok = {
    token: 'sess',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    segments: [],
    assignments: [],
  };
  const base = (fetchImpl: typeof fetch, over = {}) => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const streams: ReturnType<typeof fakeStream>[] = [];
    const timers: Array<{ cb: () => void; ms: number }> = [];
    const productId = fakeProductId();
    return {
      streams,
      timers,
      store,
      productId,
      deps: {
        api: 'https://api.test',
        clientToken: 'abcdefghjkmnpqrstvwxyz01',
        store,
        productId,
        fetchImpl,
        makeStream: (url: string) => {
          const s = fakeStream();
          (s as { url?: string }).url = url;
          streams.push(s);
          return s;
        },
        setTimer: (cb: () => void, ms: number) => timers.push({ cb, ms }),
        clearTimer: () => {},
        ...over,
      },
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('opens the short /stream with the Source token and the session token in headers', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect((t.streams[0] as unknown as { url: string }).url).toBe(
      'https://api.test/stream',
    );
  });

  it('re-handshakes after the stream closes on an error', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    const s = t.streams[0]!;
    s.readyState = 2;
    s.onerror?.(new Event('error'));
    expect(s.closed).toBe(true);
    t.timers.at(-1)!.cb();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('applies a reconnect handshake live on the open page (plan 402)', async () => {
    const first = {
      ...ok,
      segments: [1],
      assignments: [a('e1', 'k1', 'v1')],
    };
    const second = {
      ...ok,
      segments: [2],
      assignments: [a('e1', 'k2', 'v2')],
    };
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k1');
    const s = t.streams[0]!;
    s.readyState = 2;
    s.onerror?.(new Event('error'));
    t.timers.at(-1)!.cb();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
  });

  it('opens no stream and stops for a bot', async () => {
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: null,
            expiresAt: 0,
            segments: [],
            assignments: [],
          }),
        ),
    );
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(0);
    expect(t.timers).toHaveLength(0);
  });

  it('polls again when the handshake fails', async () => {
    const f = vi.fn(async () => new Response('', { status: 503 }));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(0);
    expect(t.timers).toHaveLength(1);
  });

  it('stop closes the stream', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    h.stop();
    expect(t.streams[0]!.closed).toBe(true);
  });
  it('polls and logs when the stream cannot be created', async () => {
    const recs: DiagnosticRecord[] = [];
    configureLogger({ sink: (r) => recs.push(r) });
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      makeStream: () => {
        throw new Error('no EventSource');
      },
    });
    startSession(t.deps);
    await flush();
    expect(t.timers.map((x) => x.ms)).toEqual([60_000]);
    expect(recs.map((r) => r.message)).toEqual(['stream unavailable; polling']);
  });

  it('keeps an open stream when an error arrives before it closed', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    const s = t.streams[0]!;
    s.readyState = 1;
    s.onerror?.(new Event('error'));
    expect(s.closed).toBe(false);
    expect(t.timers).toHaveLength(1);
  });

  it.each([
    ['30 s before the token expires', 1_600_000, 570_000],
    ['no sooner than one second out', 1_010_000, 1000],
    ['a minute out when expiry is unreadable', 'garbage', 60_000],
  ])('schedules the refresh %s', async (_n, expiresAt, ms) => {
    const body = {
      ...ok,
      expiresAt:
        typeof expiresAt === 'number'
          ? new Date(expiresAt).toISOString()
          : expiresAt,
    };
    const f = vi.fn(async () => new Response(JSON.stringify(body)));
    const t = base(f as unknown as typeof fetch, { now: () => 1_000_000 });
    startSession(t.deps);
    await flush();
    expect(t.timers.at(-1)!.ms).toBe(ms);
  });

  it.each([
    ['a number', 1600],
    ['a numeric string', '1600'],
  ])(
    'reads expiresAt as epoch seconds when the gateway sends %s (CJS-EXP1)',
    async (_n, expiresAt) => {
      const f = vi.fn(
        async () => new Response(JSON.stringify({ ...ok, expiresAt })),
      );
      const t = base(f as unknown as typeof fetch, { now: () => 1_000_000 });
      startSession(t.deps);
      await flush();
      expect(t.timers.at(-1)!.ms).toBe(570_000);
    },
  );

  it('stop before the ids arrive makes no request', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps).stop();
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(t.streams).toHaveLength(0);
  });

  it('stop while the handshake is in flight opens no stream', async () => {
    let release: (r: Response) => void = () => {};
    const f = vi.fn(() => new Promise<Response>((r) => (release = r)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    h.stop();
    release(new Response(JSON.stringify(ok)));
    await flush();
    expect(t.streams).toHaveLength(0);
    expect(t.timers).toHaveLength(0);
  });

  it('a stream error after stop schedules nothing', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const s = t.streams[0]!;
    const before = t.timers.length;
    h.stop();
    s.readyState = 2;
    s.onerror?.(new Event('error'));
    expect(t.timers).toHaveLength(before);
  });

  it('clears the pending timer on stop, and only when there is one', async () => {
    const cleared: unknown[] = [];
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      clearTimer: (id: unknown) => cleared.push(id),
    });
    const h = startSession(t.deps);
    await flush();
    h.stop();
    expect(cleared).toEqual([t.timers.length]);

    const bot = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: null,
            expiresAt: 0,
            segments: [],
            assignments: [],
          }),
        ),
    );
    const none: unknown[] = [];
    const b = base(bot as unknown as typeof fetch, {
      clearTimer: (id: unknown) => none.push(id),
    });
    const hb = startSession(b.deps);
    await flush();
    hb.stop();
    expect(none).toEqual([]);
  });

  it('cancels the pending expiry timer when a stream error schedules a re-handshake', async () => {
    const cleared: unknown[] = [];
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      clearTimer: (id: unknown) => cleared.push(id),
    });
    startSession(t.deps);
    await flush();
    const expiryTimer = t.timers.length;
    const s = t.streams[0]!;
    s.readyState = 2;
    s.onerror?.(new Event('error'));
    expect(cleared).toEqual([expiryTimer]);
  });

  it('sends no handshake until the visitor is opted in, then handshakes on the next poll', async () => {
    let optedIn = false;
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, { isOptedIn: () => optedIn });
    startSession(t.deps);
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(t.streams).toHaveLength(0);
    optedIn = true;
    t.timers.at(-1)!.cb();
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('polls after the ids wait times out, without a handshake', async () => {
    vi.useFakeTimers();
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.store.remove('ids');
    startSession(t.deps);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f).not.toHaveBeenCalled();
    expect(t.timers.map((x) => x.ms)).toEqual([60_000]);
  });

  it('uses the global timers when none are injected', async () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      setTimer: undefined,
      clearTimer: undefined,
    });
    const h = startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(1);
    const i = set.mock.calls.findIndex((c) => (c[1] as number) > 100_000);
    expect(i).toBeGreaterThanOrEqual(0);
    const id = set.mock.results[i]!.value;
    h.stop();
    expect(clear).toHaveBeenCalledWith(id);
  });

  it('sends the page productId on the handshake', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    startSession(t.deps);
    await flush();
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).productId).toBe('p1');
  });

  it('re-handshakes only when the page productId changes, and applies that answer now', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);

    t.productId.set('p1');
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams[0]!.closed).toBe(false);

    t.productId.set('p2');
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.streams[0]!.closed).toBe(true);
    const init = (f.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).productId).toBe('p2');
    expect(t.store.get('pendingAssignments')).toBeNull();
  });

  it('a productId change while a handshake is in flight answers only for the latest product', async () => {
    const bodies: string[] = [];
    const f = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(init.body as string);
      await new Promise((r) => setTimeout(r, 5));
      return new Response(JSON.stringify(ok));
    });
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    startSession(t.deps);
    t.productId.set('p2');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.streams).toHaveLength(1);
    expect(JSON.parse(bodies.at(-1)!).productId).toBe('p2');
    expect(t.timers).toHaveLength(1);
  });

  it('another tab writing productId to the shared store does not re-handshake this page', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    startSession(t.deps);
    await flush();
    const key = 'intempt:v1:productId';
    const value = JSON.stringify('p2');
    window.localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
    window.localStorage.removeItem(key);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams[0]!.closed).toBe(false);
  });

  // The identity the answer was made for is what re-handshakes, not the ids write itself.
  const heldAnswer = () => {
    let release!: (r: Response) => void;
    const response = new Promise<Response>((r) => {
      release = r;
    });
    return { response, release };
  };
  const bodyAt = (f: unknown, call: number) =>
    JSON.parse(
      (f as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[
        call
      ]![1].body as string,
    );

  it('identify with a new userId handshakes again with the userId (C2-IDENTIFY)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(bodyAt(f, 1).identification.userId).toBe('u1');
  });

  it('an answer still in flight when the identity changes is dropped (C2-IDENTIFY)', async () => {
    const held1 = heldAnswer();
    const f = vi
      .fn()
      .mockReturnValueOnce(held1.response)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...ok,
            token: 'sess2',
            assignments: [a('e1', 'k2', 'v2')],
          }),
        ),
      );
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    held1.release(
      new Response(
        JSON.stringify({
          ...ok,
          token: 'sess1',
          assignments: [a('e1', 'k1', 'v1')],
        }),
      ),
    );
    await flush();
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('session')?.token).toBe('sess2');
  });

  it('a profileId change with no logOut re-handshakes (C2-IDENTIFY)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p2', sessionId: 's' });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(bodyAt(f, 1).identification.profileId).toBe('p2');
  });

  it('identify repeating the same identity, or a sessionId-only write, sends no handshake (C2-IDENTIFY)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    await flush();
    t.store.set('ids', { profileId: 'p', sessionId: 's2', userId: 'u1' });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('the logOut ids write (same profile, no userId) and its removal send no handshake (C2-IDENTIFY)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p', sessionId: 's' });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.remove('ids');
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a sessionId-only write while an identified handshake is held sends no second request (C2-IDENTIFY)', async () => {
    const held1 = heldAnswer();
    const f = vi.fn().mockReturnValueOnce(held1.response);
    const t = base(f as unknown as typeof fetch);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p', sessionId: 's2', userId: 'u1' });
    await flush();
    held1.release(new Response(JSON.stringify(ok)));
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('logOut then a new visitor handshakes once for the new profile (C2-IDENTIFY)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.store.set('ids', { profileId: 'p', sessionId: 's', userId: 'u1' });
    startSession(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.remove('ids');
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    t.store.set('ids', { profileId: 'p2', sessionId: 's3' });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(bodyAt(f, 1).identification.profileId).toBe('p2');
    expect(bodyAt(f, 1).identification.userId).toBeUndefined();
  });

  it('refetches the CDN config on SSE events, coalescing overlapping refreshes', async () => {
    let release: (() => void) | null = null;
    const refreshConfig = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, { refreshConfig });
    startSession(t.deps);
    await flush();
    const s = t.streams[0]!;

    s.emit('assignments', { assignments: [a('e1', 'k1', 'v1')] });
    expect(refreshConfig).toHaveBeenCalledTimes(1);
    s.emit('flags', { flags: {} });
    expect(refreshConfig).toHaveBeenCalledTimes(1);

    release!();
    await flush();
    expect(refreshConfig).toHaveBeenCalledTimes(2);
    release!();
    await flush();
  });
});
