import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSession } from '../../src/modification/stream.ts';
import { resetLogger } from '../../src/shared/logger/logger.ts';
import { createStore } from '../../src/modification/shared/store.ts';

const sessions: Array<{ stop(): void }> = [];
function start(deps: Parameters<typeof startSession>[0]) {
  const h = startSession(deps);
  sessions.push(h);
  return h;
}

afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
  resetLogger();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const URL0 = 'wss://api.test/v1/connection/websocket';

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

interface FakeSocket {
  url: string;
  sent: string[];
  closed: boolean;
  readyState: number;
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  send(d: string): void;
  close(): void;
  open(): void;
  emit(data: unknown): void;
  closeWith(code: number, reason?: string): void;
}

function fakeSocket(): FakeSocket {
  const sent: string[] = [];
  const s: FakeSocket = {
    url: '',
    sent,
    closed: false,
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(d: string) {
      sent.push(d);
    },
    close() {
      s.closed = true;
      s.readyState = 3;
    },
    open() {
      s.readyState = 1;
      s.onopen?.(new Event('open'));
    },
    emit(data: unknown) {
      s.onmessage?.({
        data: typeof data === 'string' ? data : JSON.stringify(data),
      } as MessageEvent);
    },
    closeWith(code: number, reason?: string) {
      s.readyState = 3;
      s.onclose?.({ code, reason } as CloseEvent);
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

function connect(sock: FakeSocket, token = 'jwt-1') {
  sock.open();
  expect(JSON.parse(sock.sent[0]!)).toEqual({
    id: 1,
    connect: { data: { sourceToken: SHORT, streamToken: token } },
  });
  sock.emit({ id: 1, connect: {} });
}

describe('startSession', () => {
  const ok = {
    token: 'sess',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    segments: [],
    assignments: [],
    stream: { url: URL0, token: 'jwt-1' },
  };
  const base = (
    fetchImpl: typeof fetch,
    over: Record<string, unknown> = {},
  ) => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const sockets: FakeSocket[] = [];
    const timers: Array<{
      id: number;
      cb: () => void;
      ms: number;
      cleared: boolean;
    }> = [];
    const clock = { t: Date.now() };
    let nextId = 1;
    const productId = fakeProductId();
    return {
      sockets,
      timers,
      store,
      productId,
      clock,
      active: () => timers.filter((t) => !t.cleared),
      deps: {
        api: 'https://api.test',
        clientToken: SHORT,
        store,
        productId,
        fetchImpl,
        now: () => clock.t,
        random: () => 0.5,
        makeSocket: (url: string) => {
          const s = fakeSocket();
          s.url = url;
          sockets.push(s);
          return s;
        },
        setTimer: (cb: () => void, ms: number) => {
          const id = nextId++;
          timers.push({ id, cb, ms, cleared: false });
          return id;
        },
        clearTimer: (id: unknown) => {
          const t = timers.find((x) => x.id === id);
          if (t) t.cleared = true;
        },
        ...over,
      },
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('opens the WebSocket from the handshake stream field and no /stream request', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(URL0);
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as unknown as [string])[0]).not.toMatch(
      /\/stream$/,
    );
  });

  it('re-handshakes at once when a 4401 arrives on a token older than 30 s', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    start(t.deps);
    await flush();
    t.clock.t += 31_000;
    t.sockets[0]!.closeWith(4401);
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
    start(t.deps);
    await flush();
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k1');
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.timers.at(-1)!.cb();
    await flush();
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    t.sockets[1]!.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
  });

  it('opens no socket and stops for a bot', async () => {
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
    start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.timers).toHaveLength(0);
  });

  it('polls again when the handshake fails', async () => {
    const f = vi.fn(async () => new Response('', { status: 503 }));
    const t = base(f as unknown as typeof fetch);
    start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.timers).toHaveLength(1);
  });

  it('stop closes the socket', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    h.stop();
    expect(t.sockets[0]!.closed).toBe(true);
  });

  it('a socket close after stop schedules nothing', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    const before = t.timers.length;
    h.stop();
    sock.closeWith(1006);
    expect(t.timers).toHaveLength(before);
  });

  it('stop before the ids arrive makes no request', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    start(t.deps).stop();
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(t.sockets).toHaveLength(0);
  });

  it('stop while the handshake is in flight opens no socket', async () => {
    let release: (r: Response) => void = () => {};
    const f = vi.fn(() => new Promise<Response>((r) => (release = r)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    h.stop();
    release(new Response(JSON.stringify(ok)));
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.timers).toHaveLength(0);
  });

  it('clears the pending timer on stop, and only when there is one', async () => {
    const cleared: unknown[] = [];
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      clearTimer: (id: unknown) => cleared.push(id),
    });
    const h = start(t.deps);
    await flush();
    h.stop();
    // The socket's 5 s connect timer and the pending expiry timer are both live at stop.
    const connectTimer = t.timers.find((x) => x.ms === 5_000)!;
    const expiry = t.timers.find((x) => x.ms !== 5_000)!;
    expect(new Set(cleared)).toEqual(new Set([connectTimer.id, expiry.id]));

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
    const hb = start(b.deps);
    await flush();
    hb.stop();
    expect(none).toEqual([]);
  });

  it('a 4401 refusal clears the socket connect timer and cancels the pending expiry timer', async () => {
    const cleared: unknown[] = [];
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, {
      clearTimer: (id: unknown) => cleared.push(id),
    });
    start(t.deps);
    await flush();
    const connectTimer = t.timers.find((x) => x.ms === 5_000)!;
    const expiry = t.timers.find((x) => x.ms !== 5_000)!;
    t.sockets[0]!.closeWith(4401);
    expect(new Set(cleared)).toEqual(new Set([connectTimer.id, expiry.id]));
  });

  it('sends no handshake until the visitor is opted in, then handshakes on the next poll', async () => {
    let optedIn = false;
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, { isOptedIn: () => optedIn });
    start(t.deps);
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(t.sockets).toHaveLength(0);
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
    start(t.deps);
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
    const h = start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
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
    start(t.deps);
    await flush();
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).productId).toBe('p1');
  });

  it('re-handshakes only when the page productId changes, and applies that answer now', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    start(t.deps);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);

    t.productId.set('p1');
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets[0]!.closed).toBe(false);

    t.productId.set('p2');
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    // The product change closes the p1 socket and opens one new socket for p2 (cycle: closeWs, then openWs).
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.sockets[1]!.closed).toBe(false);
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
    start(t.deps);
    t.productId.set('p2');
    await new Promise((r) => setTimeout(r, 30));
    // The p1 cycle is superseded, so one socket exists: the p2 one, open and not closed.
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.closed).toBe(false);
    expect(JSON.parse(bodies.at(-1)!).productId).toBe('p2');
    // Live timers only (t.timers keeps cleared ones): the WS connect timer armed in openSocket
    // (5 000) and the expiry armed by openWs. No timer from the superseded cycle.
    expect(t.active()).toHaveLength(2);
    expect(t.active().some((x) => x.ms === 5_000)).toBe(true);
  });

  it('another tab writing productId to the shared store does not re-handshake this page', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    start(t.deps);
    await flush();
    const key = 'intempt:v1:productId';
    const value = JSON.stringify('p2');
    window.localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
    window.localStorage.removeItem(key);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets[0]!.closed).toBe(false);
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
    start(t.deps);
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
    start(t.deps);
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
    start(t.deps);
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
    start(t.deps);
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
    start(t.deps);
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
    start(t.deps);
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
    start(t.deps);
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

  it('refetches the CDN config on kill and restore pushes, coalescing overlapping refreshes', async () => {
    let release: (() => void) | null = null;
    const refreshConfig = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch, { refreshConfig });
    start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);

    sock.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: [1] } } },
      },
    });
    expect(refreshConfig).toHaveBeenCalledTimes(1);
    sock.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'restore', payload: { experienceIds: [1] } } },
      },
    });
    expect(refreshConfig).toHaveBeenCalledTimes(1);

    release!();
    await flush();
    expect(refreshConfig).toHaveBeenCalledTimes(2);
    release!();
    await flush();
  });
});
