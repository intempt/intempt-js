import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_BACKOFF_MAX_MS,
  AUTH_BACKOFF_START_MS,
  AUTH_FRESH_MS,
  AUTH_STRIKE_LIMIT,
  WS_RETRY_MAX_MS,
  WS_RETRY_START_MS,
  startSession,
} from '../../src/modification/stream.ts';
import { resetLogger } from '../../src/shared/logger/logger.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  isNotApplicable,
  reconcile,
  resetTargetingRuntime,
  setRuntimePayload,
} from '../../src/modification/targetingRuntime.ts';
import type { DomainPayload } from '../../src/modification/payload.types.ts';
import type { TabLeader } from '../../src/modification/tabLeader.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const NOW = 1_000_000;
const URL0 = 'wss://api.test/v1/connection/websocket';

const sessions: Array<{ stop(): void }> = [];
function start(deps: Parameters<typeof startSession>[0]) {
  const h = startSession(deps);
  sessions.push(h);
  return h;
}

afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
  resetLogger();
  resetTargetingRuntime();
  resetExposureDedupe();
  vi.useRealTimers();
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

const a = (id: string | number, key: string | null, vid: string | null) => ({
  experienceId: id,
  variantKey: key,
  variantId: vid,
  control: key === null,
  stored: false,
});

const expiresAt = (ms: number) => new Date(NOW + ms).toISOString();

const reply = (over: Record<string, unknown> = {}) => ({
  token: 'sess',
  expiresAt: expiresAt(600_000),
  segments: [],
  assignments: [],
  stream: { url: URL0, token: 'jwt-1' },
  ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function base(fetchImpl: typeof fetch, over: Record<string, unknown> = {}) {
  const store = createStore({ onWarn: () => {} });
  store.set('ids', { profileId: 'p', sessionId: 's' });
  const clock = { t: NOW };
  const sockets: FakeSocket[] = [];
  const timers: Array<{
    id: number;
    cb: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let nextId = 1;
  const productId = fakeProductId();
  const active = () => timers.filter((t) => !t.cleared);
  const fire = (ms: number) => {
    const t = active().find((x) => x.ms === ms);
    if (!t) throw new Error(`no active timer ${ms}`);
    t.cleared = true;
    t.cb();
    return t;
  };
  const deps = {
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
  };
  return { store, sockets, timers, productId, deps, active, fire, clock };
}

function connect(
  sock: FakeSocket,
  token = 'jwt-1',
  connectReply: Record<string, unknown> = {},
) {
  sock.open();
  expect(JSON.parse(sock.sent[0]!)).toEqual({
    id: 1,
    connect: { data: { sourceToken: SHORT, streamToken: token } },
  });
  sock.emit({ id: 1, connect: connectReply });
}

/** A state marker: the full set each push carries, so the store shows which push won. */
const mark = (n: number) => [
  {
    experienceId: `m${n}`,
    variantKey: 'k',
    variantId: `v${n}`,
    control: false,
    stored: false,
  },
];
const marked = (n: number, at: number) => ({
  [`m${n}`]: { variantKey: 'k', at },
});

describe('startSession with the Centrifugo stream', () => {
  it('opens the WebSocket from the handshake stream field and opens no SSE', async () => {
    const res = reply();
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(URL0);
    t.sockets[0]!.open();
    expect(JSON.parse(t.sockets[0]!.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-1' } },
    });
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.store.get('session')).toEqual({
      token: 'sess',
      expiresAt: String(res.expiresAt),
      clientToken: SHORT,
    });
    const session = t.store.get('session') as unknown as Record<
      string,
      unknown
    >;
    expect(Object.keys(session).sort()).toEqual([
      'clientToken',
      'expiresAt',
      'token',
    ]);
    expect(JSON.stringify(session)).not.toContain('wss://');
    expect(JSON.stringify(session)).not.toContain('jwt-1');
    h.stop();
  });

  it('handshake without stream opens no SSE; expiry still scheduled', async () => {
    const res = reply();
    delete (res as { stream?: unknown }).stream;
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.active().some((x) => x.ms === 570_000)).toBe(true);
    h.stop();
  });

  it.each([
    [
      'remote ws disallowed',
      { url: 'ws://api.test/v1/connection/websocket', token: 'j' },
    ],
    ['https url', { url: 'https://api.test/x', token: 'j' }],
    ['empty url', { url: '', token: 'j' }],
    ['non-string token', { url: 'wss://api.test/x', token: 123 }],
  ])('treats malformed stream as absent, no SSE: %s', async (_name, stream) => {
    const res = reply({ stream });
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.active().some((x) => x.ms === 570_000)).toBe(true);
    h.stop();
  });

  it('allows ws:// on localhost', async () => {
    const res = reply({
      stream: {
        url: 'ws://localhost:8000/v1/connection/websocket',
        token: 'j',
      },
    });
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(
      'ws://localhost:8000/v1/connection/websocket',
    );
    h.stop();
  });

  it('socket constructor throws SecurityError: no SSE, the WebSocket is retried on backoff', async () => {
    const makeSocket = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new DOMException('blocked', 'SecurityError');
      })
      .mockImplementation(() => fakeSocket());
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch, { makeSocket });
    const h = start(t.deps);
    await flush();
    expect(makeSocket).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(1);
    // First WS retry step: random 0.5 x 5 000 = 2 500.
    const retry = t.active().find((x) => x.ms !== 570_000);
    expect(retry?.ms).toBe(2_500);
    t.fire(2_500);
    await flush();
    expect(makeSocket).toHaveBeenCalledTimes(2);
    // The WS retry is a full handshake (scheduleWsRetry -> schedule -> cycle), so f counts two.
    expect(f).toHaveBeenCalledTimes(2);
    h.stop();
  });

  it('connect not acknowledged within 5 s closes the socket and retries the WebSocket, no SSE', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    sock.open();
    t.fire(5_000);
    await flush();
    expect(sock.closed).toBe(true);
    expect(t.sockets).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().some((x) => x.ms !== 570_000)).toBe(true);
    h.stop();
  });

  it('socket errors before the connect reply retry the WebSocket, no SSE', async () => {
    for (const mode of ['error', 'close'] as const) {
      const f = vi.fn(async () => new Response(JSON.stringify(reply())));
      const t = base(f as unknown as typeof fetch);
      const h = start(t.deps);
      await flush();
      const sock = t.sockets[0]!;
      sock.open();
      if (mode === 'error') sock.onerror?.(new Event('error'));
      sock.closeWith(1006);
      await flush();
      expect(t.sockets).toHaveLength(1);
      expect(f).toHaveBeenCalledTimes(1);
      expect(t.active().some((x) => x.ms !== 570_000)).toBe(true);
      h.stop();
    }
  });

  it('second handshake on a live socket stores the token and sends no frame', async () => {
    const first = reply({
      assignments: [a('e1', 'k1', 'v1')],
    });
    const second = reply({
      expiresAt: expiresAt(900_000),
      assignments: [a('e1', 'k2', 'v2')],
      stream: { url: URL0, token: 'jwt-2' },
      flags: { f: { value: true, valueType: 'boolean', experienceId: 7 } },
    });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k1');
    t.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(1);
    expect(sock.closed).toBe(false);
    expect(sock.sent).toHaveLength(1);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(t.store.get('flags')?.f?.value).toBe(true);
    expect(t.active().some((x) => x.ms === 870_000)).toBe(true);
    h.stop();
  });

  it('4401 refusal on a stale token re-handshakes and opens a socket with the new token', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(reply({ stream: { url: URL0, token: 'jwt-2' } })),
        ),
      );
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s1 = t.sockets[0]!;
    connect(s1);
    t.clock.t = NOW + AUTH_FRESH_MS + 1;
    s1.closeWith(4401);
    await flush();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    expect(JSON.parse(t.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-2' } },
    });
    h.stop();
  });

  it('repeated 4401 on fresh tokens: 3 strikes -> WS retry with a growing delay, no SSE', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const waits: number[] = [];
    for (let strike = 1; strike <= 3; strike++) {
      const sock = t.sockets.at(-1)!;
      if (strike === 1) connect(sock);
      else sock.open();
      sock.closeWith(4401);
      await flush();
      const wait = t.active().find((x) => x.ms !== 570_000);
      expect(wait).toBeDefined();
      waits.push(wait!.ms);
      t.fire(wait!.ms);
      await flush();
    }
    // random 0.5: strike 1 authDelay(0) = 2 500; strike 2 authDelay(1) = 5 000; strike 3 hits
    // AUTH_STRIKE_LIMIT and hands over to scheduleWsRetry at attempt 0 = 2 500 (not 5 000).
    expect(waits).toEqual([2_500, 5_000, 2_500]);
    expect(t.sockets).toHaveLength(4);
    // The WS retry raised its step to 5 000: a pre-ack 3503 on the retry socket waits 5 000.
    const retry = t.sockets[3]!;
    retry.open();
    retry.closeWith(3503);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    h.stop();
  });

  it('6 refusals in a row: the 4th to 6th go straight to the WS retry with a growing delay', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const waits: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const sock = t.sockets.at(-1)!;
      sock.open();
      sock.closeWith(4401);
      await flush();
      const active = t.active().map((x) => x.ms);
      expect(active).toHaveLength(1);
      waits.push(active[0]!);
      t.fire(active[0]!);
      await flush();
    }
    // random 0.5. Strikes 1-2: authDelay(0) 2 500, authDelay(1) 5 000. Strike 3 hands over to
    // the WS retry at attempt 0 (2 500). Strikes 4-6 stay past the limit: no reset, so the
    // WS retry attempts 1-3 wait 5 000, 10 000, 20 000 (caps 10 s, 20 s, 40 s).
    expect(waits).toEqual([2_500, 5_000, 2_500, 5_000, 10_000, 20_000]);
    expect(f).toHaveBeenCalledTimes(7);
    expect(t.sockets).toHaveLength(7);
    h.stop();
  });

  it('4501 refusal: next handshake opens no socket; session expiry still scheduled', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s1 = t.sockets[0]!;
    connect(s1);
    s1.emit({ disconnect: { code: 4501, reason: 'refused' } });
    expect(s1.closed).toBe(true);
    expect(t.active().some((x) => x.ms === 570_000)).toBe(true);
    t.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(1);
    expect(t.active().some((x) => x.ms === 570_000)).toBe(true);
    h.stop();
  });

  it('4403 on first connect: advance the timer, assert a second handshake and a second socket; the next refusal waits longer', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    t.sockets[0]!.closeWith(4403);
    await flush();
    const first = t.active().find((x) => x.ms !== 570_000)!;
    t.fire(first.ms);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.closeWith(4403);
    await flush();
    const second = t.active().find((x) => x.ms !== 570_000)!;
    expect(second.ms).toBeGreaterThan(first.ms);
    h.stop();
  });

  it('socket close after connect reconnects with the newest stream token (M1/M3)', async () => {
    const first = reply({ assignments: [a('e1', 'k1', 'v1')] });
    const second = reply({
      assignments: [a('e1', 'k2', 'v2')],
      stream: { url: 'wss://api.test/v2', token: 'jwt-2' },
    });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    expect(t.active().some((x) => x.ms === 15_000)).toBe(true);
    t.fire(15_000);
    await flush();
    // M1: no handshake on the retry, the held stream token is reused.
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(2);
    const sock2 = t.sockets[1]!;
    expect(sock2.url).toBe(URL0);
    sock2.open();
    expect(JSON.parse(sock2.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-1' } },
    });
    sock2.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    // The resync handshake applies the live page (plan 402) and stores jwt-2; no refresh frame goes out.
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(sock2.sent).toHaveLength(1);
    sock2.closeWith(1006);
    expect(t.active().some((x) => x.ms === 15_000)).toBe(true);
    t.fire(15_000);
    await flush();
    // The next reconnect builds its frame from the newest stored token.
    expect(t.sockets).toHaveLength(3);
    t.sockets[2]!.open();
    expect(JSON.parse(t.sockets[2]!.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-2' } },
    });
    h.stop();
  });

  it('reconnect resync recovers a lost restore and clears killedIds (M3)', async () => {
    resetExposureDedupe();
    const first = reply({ assignments: [a(1, 'k1', 'v1')] });
    const second = reply({ assignments: [a(1, 'k1', 'v1')] });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    t.store.claimRole('tracker', '1.0.0');
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    expect(t.store.get('answers')?.['1']?.variantKey).toBe('k1');
    sock.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: [1] } } },
      },
    });
    expect(t.store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(exposeRendered('1', 'block', t.store)).toBe(false);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    t.sockets[1]!.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(t.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(exposeRendered('1', 'block', t.store)).toBe(true);
    h.stop();
  });

  it('socket close retries the WebSocket with backoff after three failed reconnects, no SSE', async () => {
    const first = reply();
    const second = reply({
      token: 'sess2',
      stream: { url: URL0, token: 'jwt-2' },
    });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    // M1: retries reuse the held token, no handshake.
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 500)).toBe(true);
    t.fire(500);
    expect(t.sockets).toHaveLength(3);
    t.sockets[2]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 1_000)).toBe(true);
    t.fire(1_000);
    expect(t.sockets).toHaveLength(4);
    t.sockets[3]!.open();
    t.fire(5_000);
    await flush();
    // 3 consecutive pre-ack failures: the WS retry is scheduled with jittered backoff, no handshake yet.
    expect(t.sockets).toHaveLength(4);
    expect(t.sockets[1]!.closed).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(5);
    expect(t.sockets[4]!.url).toBe(URL0);
    h.stop();
  });

  it('after the browser is back online the socket returns within 2.5 s, not at the 60 s poll; stop removes the listener', async () => {
    const first = reply();
    const third = reply({
      token: 'sess3',
      stream: { url: URL0, token: 'jwt-3' },
    });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify(third)));
    const listener: { online?: () => void } = {};
    let offCalls = 0;
    const t = base(f as unknown as typeof fetch, {
      subscribeOnline: (cb: () => void) => {
        listener.online = cb;
        return () => {
          offCalls += 1;
        };
      },
    });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    t.sockets[1]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 500)).toBe(true);
    t.fire(500);
    expect(t.sockets).toHaveLength(3);
    t.sockets[2]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 1_000)).toBe(true);
    t.fire(1_000);
    expect(t.sockets).toHaveLength(4);
    t.sockets[3]!.open();
    t.fire(5_000);
    await flush();
    expect(t.sockets).toHaveLength(4);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(4);
    expect(t.active().some((x) => x.ms === 60_000)).toBe(true);
    expect(listener.online).toBeDefined();
    listener.online!();
    expect(t.active().some((x) => x.ms === 60_000)).toBe(false);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(5);
    expect(t.sockets[4]!.url).toBe(URL0);
    connect(t.sockets[4]!, 'jwt-3');
    h.stop();
    expect(offCalls).toBe(1);
  });

  it('online while the socket is live does nothing: no handshake, no timer change', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())));
    const listener: { online?: () => void } = {};
    const t = base(f as unknown as typeof fetch, {
      subscribeOnline: (cb: () => void) => {
        listener.online = cb;
        return () => {};
      },
    });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    const before = t
      .active()
      .map((x) => x.ms)
      .sort((x, y) => x - y);
    expect(listener.online).toBeDefined();
    listener.online!();
    await flush();
    expect(
      t
        .active()
        .map((x) => x.ms)
        .sort((x, y) => x - y),
    ).toEqual(before);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
    expect(sock.closed).toBe(false);
    h.stop();
  });

  it('failed WS retry keeps retrying the WebSocket with backoff once Centrifugo is back, no SSE', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    t.sockets[1]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 500)).toBe(true);
    t.fire(500);
    t.sockets[2]!.open();
    t.fire(5_000);
    expect(t.active().some((x) => x.ms === 1_000)).toBe(true);
    t.fire(1_000);
    t.sockets[3]!.open();
    t.fire(5_000);
    await flush();
    // 3 failed reconnect attempts -> WS retry timer (attempt 0: 0.5*5k).
    expect(t.sockets).toHaveLength(4);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    // First retry attempt fires while Centrifugo is still down; the fresh client fails
    // pre-ack -> cold-start onConnectFailed(false) must still keep the retry chain alive.
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(5);
    t.sockets[4]!.closeWith(1006);
    await flush();
    expect(t.active().some((x) => x.ms === 5_000)).toBe(true);
    // Next retry succeeds: the WS connects and no other socket or stream is opened.
    t.fire(5_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(6);
    connect(t.sockets[5]!);
    // 60 s = the client idle watchdog and 570 s = the session expiry: neither is a retry timer.
    expect(t.active().some((x) => x.ms < 60_000)).toBe(false);
    h.stop();
  });

  it('retry backoff doubles with full jitter up to the 300 s cap and resets once a socket stayed up 60 s', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    t.sockets[1]!.open();
    t.fire(5_000);
    t.fire(500);
    t.sockets[2]!.open();
    t.fire(5_000);
    t.fire(1_000);
    t.sockets[3]!.open();
    t.fire(5_000);
    await flush();
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    const seq = [
      2_500, 5_000, 10_000, 20_000, 40_000, 80_000, 150_000, 150_000,
    ];
    for (let i = 0; i < seq.length - 1; i += 1) {
      expect(t.active().some((x) => x.ms === seq[i])).toBe(true);
      t.fire(seq[i]!);
      await flush();
      t.sockets.at(-1)!.closeWith(1006);
      await flush();
    }
    expect(t.active().some((x) => x.ms === 150_000)).toBe(true);
    // A socket that stayed up WS_RETRY_STABLE_MS (60 s) resets the backoff: the next retry starts
    // again at the first step. A bare ack does not (see the 3503 test below).
    t.fire(150_000);
    await flush();
    connect(t.sockets.at(-1)!);
    t.clock.t += 60_000;
    t.sockets.at(-1)!.closeWith(1006);
    t.fire(15_000);
    await flush();
    t.sockets.at(-1)!.open();
    t.fire(5_000);
    t.fire(500);
    t.sockets.at(-1)!.open();
    t.fire(5_000);
    t.fire(1_000);
    t.sockets.at(-1)!.open();
    t.fire(5_000);
    await flush();
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    h.stop();
  });

  it('ack then terminal close 3503 repeated: the WS retry delay grows; a socket up 60 s starts again at the first step', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    // Each ack is immediately followed by 3503: a bare ack must not reset the WS retry step.
    for (const delay of [2_500, 5_000, 10_000]) {
      const sock = t.sockets.at(-1)!;
      connect(sock);
      sock.closeWith(3503);
      await flush();
      expect(t.active().map((x) => x.ms)).toEqual([delay]);
      t.fire(delay);
      await flush();
    }
    expect(t.sockets).toHaveLength(4);
    const stable = t.sockets.at(-1)!;
    connect(stable);
    t.clock.t += 60_000;
    stable.closeWith(3503);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    expect(t.sockets).toHaveLength(4);
    h.stop();
  });

  it('a retry requested while a shorter timer is armed still continues after that attempt fails', async () => {
    const nearExpiry = reply({ expiresAt: expiresAt(31_700) });
    const farExpiry = reply();
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(nearExpiry)))
      .mockImplementation(async () => new Response(JSON.stringify(farExpiry)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(15_000);
    await flush();
    t.sockets[1]!.open();
    t.fire(5_000);
    t.fire(500);
    t.sockets[2]!.open();
    t.fire(5_000);
    t.fire(1_000);
    t.sockets[3]!.open();
    t.fire(5_000);
    await flush();
    // The 1.7 s expiry timer is armed (< 2.5 s retry delay), so the retry timer is skipped.
    expect(t.active().some((x) => x.ms === 1_700)).toBe(true);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(false);
    // The shorter timer fires the retry attempt; it fails pre-ack and must still arm the next retry.
    t.fire(1_700);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    t.sockets.at(-1)!.closeWith(1006);
    await flush();
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    h.stop();
  });

  it('product change closes the socket, re-handshakes non-staged and opens the new stream url', async () => {
    const first = reply({ assignments: [a('1', 'k1', 'v1')] });
    const second = reply({
      assignments: [a('1', 'k2', 'v2')],
      stream: { url: 'wss://api.test/p2', token: 'jwt-p2' },
    });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    t.productId.set('p1');
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: ['1'] } } },
      },
    });
    expect(t.store.get('answers')?.['1']?.variantKey).toBeNull();
    t.productId.set('p2');
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    const body = JSON.parse(
      (f.mock.calls[1] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.productId).toBe('p2');
    expect(sock.closed).toBe(true);
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[1]!.url).toBe('wss://api.test/p2');
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(t.store.get('answers')?.['1']?.variantKey).toBe('k2');
    expect(isNotApplicable(t.store, '1')).toBe(false);
    reconcile(t.store, NOW);
    expect(t.store.get('answers')?.['1']?.variantKey).toBe('k2');
    t.sockets[1]!.open();
    expect(JSON.parse(t.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-p2' } },
    });
    h.stop();
  });

  it('new profileId reopens the socket; same profileId keeps it', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(reply({ stream: { url: URL0, token: 'jwt-2' } })),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(reply({ stream: { url: URL0, token: 'jwt-3' } })),
        ),
      );
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    // Same profileId: the live socket stays and the new token waits for the next connect.
    t.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(sock.closed).toBe(false);
    expect(sock.sent).toHaveLength(1);
    expect(t.sockets).toHaveLength(1);
    // New profileId: the socket closes and reopens with the newest stream token.
    t.store.set('ids', { profileId: 'p2', sessionId: 's' });
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(sock.closed).toBe(true);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    expect(JSON.parse(t.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: SHORT, streamToken: 'jwt-3' } },
    });
    h.stop();
  });

  it('stop closes the socket and clears timers', async () => {
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify(reply({ assignments: [a('1', 'k1', 'v1')] })),
        ),
    );
    const t = base(f as unknown as typeof fetch);
    t.store.claimRole('tracker', '1.0.0');
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: ['1'] } } },
      },
    });
    expect(exposeRendered('1', 'block', t.store)).toBe(false);
    h.stop();
    expect(sock.closed).toBe(true);
    expect(t.active()).toEqual([]);
    expect(f).toHaveBeenCalledTimes(1);
    reconcile(t.store, NOW);
    expect(exposeRendered('1', 'block', t.store)).toBe(true);
  });

  it('idle watchdog and terminal disconnects retry the WebSocket, no SSE (pinned, not optional)', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock, 'jwt-1', { ping: 25 });
    expect(t.active().some((x) => x.ms === 55_000)).toBe(true);
    const before = t.timers.length;
    sock.emit({
      push: {
        channel: 'sdk:1:p',
        pub: { data: { type: 'state', payload: { ts: NOW, segments: [1] } } },
      },
    });
    const reset = t.active().find((x) => x.ms === 55_000);
    expect(reset).toBeDefined();
    expect(reset!.id).toBeGreaterThan(before);
    t.fire(55_000);
    expect(sock.closed).toBe(true);
    expect(t.active().some((x) => x.ms === 15_000)).toBe(true);
    t.fire(15_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(2);
    const sock2 = t.sockets[1]!;
    sock2.open();
    sock2.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    h.stop();

    const idle = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hb = start(idle.deps);
    await flush();
    connect(idle.sockets[0]!);
    expect(idle.active().some((x) => x.ms === 60_000)).toBe(true);
    hb.stop();

    const terminal = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hc = start(terminal.deps);
    await flush();
    const st = terminal.sockets[0]!;
    connect(st);
    st.emit({ disconnect: { code: 3501 } });
    await flush();
    // D4: a post-ack permanent code is a WS retry, not a stop; the retry handshakes and opens a socket.
    const retry = terminal.active().find((x) => x.ms < 60_000);
    expect(retry).toBeDefined();
    terminal.fire(retry!.ms);
    await flush();
    expect(terminal.sockets).toHaveLength(2);
    expect(terminal.sockets[1]!.url).toBe(URL0);
    hc.stop();

    const terminalClose = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hd = start(terminalClose.deps);
    await flush();
    const sc = terminalClose.sockets[0]!;
    connect(sc);
    sc.closeWith(3503);
    await flush();
    const retryClose = terminalClose.active().find((x) => x.ms < 60_000);
    expect(retryClose).toBeDefined();
    terminalClose.fire(retryClose!.ms);
    await flush();
    expect(terminalClose.sockets).toHaveLength(2);
    hd.stop();
  });

  it('stale state older than the handshake is ignored (L3)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    const push = (payload: Record<string, unknown>) =>
      sock.emit({
        push: {
          channel: 'sdk:1:p',
          pub: { data: { type: 'state', payload } },
        },
      });
    push({
      ts: NOW - 30_001,
      assignments: mark(1),
      flags: { f: { value: true, experienceId: 7 } },
    });
    expect(t.store.get('answers')?.m1).toBeUndefined();
    expect(t.store.get('flags')?.['f']).toBeUndefined();
    push({ ts: NOW - 30_000, assignments: mark(2) });
    expect(t.store.get('answers')).toEqual(marked(2, NOW));
    push({ ts: NOW, assignments: mark(3) });
    expect(t.store.get('answers')).toEqual(marked(3, NOW));
    h.stop();
  });

  it('a state push triggers a CDN config refresh', async () => {
    const refreshConfig = vi.fn(async () => {});
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch, { refreshConfig });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.emit({
      push: {
        channel: 'sdk:1:p',
        pub: { data: { type: 'state', payload: { ts: NOW, segments: [1] } } },
      },
    });
    expect(refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('renewal expiry while the socket is down defers to the single resync on reconnect (L4)', async () => {
    const first = reply();
    const second = reply({ stream: { url: URL0, token: 'jwt-2' } });
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(first)))
      .mockResolvedValueOnce(new Response(JSON.stringify(second)));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    sock.closeWith(1006);
    t.fire(570_000);
    await flush();
    // No handshake while the socket is down and the token is still valid.
    expect(f).toHaveBeenCalledTimes(1);
    t.fire(15_000);
    await flush();
    expect(t.sockets).toHaveLength(2);
    expect(f).toHaveBeenCalledTimes(1);
    const sock2 = t.sockets[1]!;
    sock2.open();
    sock2.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    // Exactly one resync handshake, after ack; the new token is stored and no frame is sent.
    expect(f).toHaveBeenCalledTimes(2);
    expect(sock2.sent).toHaveLength(1);
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('a connect ack does not reset the strikes: the second fresh 4401 still waits 5 s (M2)', async () => {
    // Each handshake mints its own stream token, so the socket that follows handshake n carries jwt-n.
    let handshakes = 0;
    const f = vi.fn(async () => {
      handshakes += 1;
      return new Response(
        JSON.stringify(
          reply({ stream: { url: URL0, token: `jwt-${handshakes}` } }),
        ),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    expect(AUTH_FRESH_MS).toBe(30_000);
    expect(AUTH_STRIKE_LIMIT).toBe(3);
    expect(AUTH_BACKOFF_START_MS).toBe(5_000);
    expect(AUTH_BACKOFF_MAX_MS).toBe(300_000);
    expect(WS_RETRY_START_MS).toBe(5_000);
    expect(WS_RETRY_MAX_MS).toBe(300_000);
    const s0 = t.sockets[0]!;
    connect(s0);
    s0.closeWith(4401);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    const s1 = t.sockets[1]!;
    connect(s1, 'jwt-2');
    s1.closeWith(4401);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    h.stop();
  });

  it('pre-ack close 3500 is an auth strike: the handshake repeats after 2.5 s, no SSE', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(3500);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('pre-ack disconnect frame 3500 is an auth strike: the handshake repeats after 2.5 s, no SSE', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.emit({ disconnect: { code: 3500 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('three pre-ack 3500 auth strikes: 2.5 s, 5 s, then the strike limit retries the WebSocket at 2.5 s, no SSE', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    // Failure 1: 5 s start -> 2.5 s with fixed random 0.5.
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    // Failure 2: doubled -> 5 s delay.
    const s1 = t.sockets[1]!;
    s1.open();
    s1.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    t.fire(5_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    // Failure 3 is the third strike: AUTH_STRIKE_LIMIT hands over to the WS retry at its
    // first step (2 500 at random 0.5), not at the strike step (10 000 is never reached).
    const s2 = t.sockets[2]!;
    s2.open();
    s2.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(4);
    expect(t.sockets).toHaveLength(4);
    // A connect ack does not reset the strikes: the 4th refusal is past the limit and goes to
    // the WS retry at its second step (attempt 1 = 5 000), not at the auth step.
    const s3 = t.sockets[3]!;
    connect(s3, 'jwt-4');
    s3.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    h.stop();
  });

  it.each([101, 109, 110])(
    'pre-ack close %i classifies as an auth error',
    async (code) => {
      let n = 0;
      const f = vi.fn(async () => {
        n += 1;
        return new Response(
          JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
        );
      });
      const t = base(f as unknown as typeof fetch);
      const h = start(t.deps);
      await flush();
      const s0 = t.sockets[0]!;
      s0.open();
      s0.closeWith(code);
      await flush();
      expect(f).toHaveBeenCalledTimes(1);
      expect(t.active().map((x) => x.ms)).toEqual([2_500]);
      h.stop();
    },
  );

  it('pre-ack non-auth close retries the WebSocket after backoff, no SSE', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(1006);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('pre-ack non-auth disconnect frame retries the WebSocket after backoff, no SSE', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = start(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.emit({ disconnect: { code: 1006 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });
});

describe('startSession replays the last state from the connect reply (INT-7432)', () => {
  const b64url = (text: string) =>
    btoa(text).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const iatToken = (iatSeconds: number) =>
    `h.${b64url(JSON.stringify({ iat: iatSeconds }))}.s`;
  const replayed = (ts: number, assignments: ReturnType<typeof mark>) => ({
    sdk: {
      recoverable: true,
      epoch: 'e1',
      publications: [
        {
          data: { type: 'state', payload: { ts, assignments } },
          offset: 1,
        },
      ],
      recovered: true,
      positioned: true,
      was_recovering: true,
    },
  });
  const subsOf = (channel: string, sub: Record<string, unknown>) => ({
    subs: { [channel]: sub },
  });
  const stateRelays = (publish: ReturnType<typeof vi.fn>) =>
    publish.mock.calls.filter(
      (c) => (c[0] as { kind?: string }).kind === 'state',
    );
  const tabWith = () => {
    const publish = vi.fn();
    const leader: TabLeader = {
      start: async () => 'standalone',
      role: () => 'standalone',
      onRole: () => () => {},
      onMessage: () => () => {},
      publish,
      stop: () => {},
    };
    return { publish, tabLeader: () => leader };
  };
  const oneExperience = (id: string): DomainPayload => ({
    v: 1,
    sourceId: 's',
    orgTimezone: 'UTC',
    generatedAt: '2026-03-10T00:00:00Z',
    experiences: [
      {
        id,
        type: 'personalization',
        priority: null,
        exclusionGroup: null,
        segmentId: -1,
        device: 'all',
        dateRange: null,
        timeWindow: null,
        urlConditions: [],
        display: 'always',
        variants: [
          {
            id: `v-${id}`,
            key: 'k',
            split: 100,
            segmentId: -1,
            device: 'all',
            timeWindow: null,
            urlConditions: [],
          },
        ],
        control: { split: 50 },
      },
    ],
  });

  it('a replayed state reaches the store', async () => {
    const tab = tabWith();
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify(
            reply({ stream: { url: URL0, token: iatToken(NOW / 1000) } }),
          ),
        ),
    );
    const t = base(f as unknown as typeof fetch, { tabLeader: tab.tabLeader });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    sock.open();
    sock.emit({
      id: 1,
      connect: {
        ...subsOf('sdk:1:p', replayed(NOW, mark(1))['sdk']!),
      },
    });
    expect(t.store.get('answers')).toEqual(marked(1, NOW));
    h.stop();
  });

  it('a stale replayed state changes no store, relays nothing, refreshes nothing', async () => {
    const refreshConfig = vi.fn(async () => {});
    const tab = tabWith();
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify(
            reply({ stream: { url: URL0, token: iatToken(NOW / 1000) } }),
          ),
        ),
    );
    const t = base(f as unknown as typeof fetch, {
      refreshConfig,
      tabLeader: tab.tabLeader,
    });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    setRuntimePayload(t.store, oneExperience('m1'));
    sock.open();
    const before = t.store.get('answers');
    sock.emit({
      id: 1,
      connect: subsOf('sdk:1:p', replayed(NOW - 1, mark(1))['sdk']!),
    });
    expect(t.store.get('answers')).toEqual(before);
    expect(t.store.get('answers')?.m1).toBeUndefined();
    expect(stateRelays(tab.publish)).toHaveLength(0);
    expect(refreshConfig).not.toHaveBeenCalled();
    h.stop();
  });

  it('a replay listing only known ids triggers no config refresh', async () => {
    const refreshConfig = vi.fn(async () => {});
    const tab = tabWith();
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify(
            reply({
              assignments: mark(1),
              stream: { url: URL0, token: iatToken(NOW / 1000) },
            }),
          ),
        ),
    );
    const t = base(f as unknown as typeof fetch, {
      refreshConfig,
      tabLeader: tab.tabLeader,
    });
    setRuntimePayload(t.store, oneExperience('m1'));
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    sock.open();
    sock.emit({
      id: 1,
      connect: subsOf('sdk:1:p', replayed(NOW, mark(1))['sdk']!),
    });
    expect(t.store.get('answers')).toEqual(marked(1, NOW));
    expect(stateRelays(tab.publish)).toHaveLength(1);
    expect(refreshConfig).not.toHaveBeenCalled();
    h.stop();
  });

  it('a replay listing an unknown id triggers exactly one config refresh', async () => {
    const refreshConfig = vi.fn(async () => {});
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify(
            reply({
              assignments: mark(1),
              stream: { url: URL0, token: iatToken(NOW / 1000) },
            }),
          ),
        ),
    );
    const t = base(f as unknown as typeof fetch, { refreshConfig });
    const h = start(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    sock.open();
    sock.emit({
      id: 1,
      connect: subsOf('sdk:1:p', replayed(NOW, mark(2))['sdk']!),
    });
    expect(refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });
});
