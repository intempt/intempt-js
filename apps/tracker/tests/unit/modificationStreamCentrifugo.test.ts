import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_BACKOFF_MAX_MS,
  AUTH_BACKOFF_START_MS,
  AUTH_FRESH_MS,
  AUTH_STRIKE_LIMIT,
  WS_RETRY_MAX_MS,
  WS_RETRY_START_MS,
  startSession,
  type StreamLike,
} from '../../src/modification/stream.ts';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  isNotApplicable,
  reconcile,
  resetTargetingRuntime,
} from '../../src/modification/targetingRuntime.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const NOW = 1_000_000;
const URL0 = 'wss://api.test/v1/connection/websocket';

afterEach(() => {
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

function fakeStream(): StreamLike & {
  emit: (type: string, data: unknown) => void;
  url?: string;
  headers?: Record<string, string>;
  closed: boolean;
} {
  const handlers = new Map<string, (e: MessageEvent) => void>();
  const s = {
    readyState: 1,
    closed: false,
    url: undefined as string | undefined,
    headers: undefined as Record<string, string> | undefined,
    onerror: null as ((e: Event) => void) | null,
    close() {
      s.closed = true;
    },
    addEventListener(type: string, cb: (e: MessageEvent) => void) {
      handlers.set(type, cb);
    },
    emit(type: string, data: unknown) {
      handlers.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
    },
  };
  return s;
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
  const streams: ReturnType<typeof fakeStream>[] = [];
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
    now: () => NOW,
    random: () => 0.5,
    makeSocket: (url: string) => {
      const s = fakeSocket();
      s.url = url;
      sockets.push(s);
      return s;
    },
    makeStream: (url: string, opts: { headers: Record<string, string> }) => {
      const s = fakeStream();
      s.url = url;
      s.headers = opts?.headers;
      streams.push(s);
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
  return { store, streams, sockets, timers, productId, deps, active, fire };
}

function connect(
  sock: FakeSocket,
  token = 'jwt-1',
  connectReply: Record<string, unknown> = {},
) {
  sock.open();
  expect(JSON.parse(sock.sent[0]!)).toEqual({
    id: 1,
    connect: { token },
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
  it('opens the WebSocket from the handshake stream field and does not open the legacy SSE stream', async () => {
    const res = reply();
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(URL0);
    expect(t.streams).toHaveLength(0);
    t.sockets[0]!.open();
    expect(JSON.parse(t.sockets[0]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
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

  it('keeps the legacy /stream path when stream is absent', async () => {
    const res = reply();
    delete (res as { stream?: unknown }).stream;
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.streams[0]!.headers).toEqual({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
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
  ])('treats malformed stream as legacy: %s', async (_name, stream) => {
    const res = reply({ stream });
    const f = vi.fn(async () => new Response(JSON.stringify(res)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.streams).toHaveLength(1);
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
    const h = startSession(t.deps);
    await flush();
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(
      'ws://localhost:8000/v1/connection/websocket',
    );
    expect(t.streams).toHaveLength(0);
    h.stop();
  });

  it('falls back to /v1/stream when the socket constructor throws a SecurityError', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch, {
      makeSocket: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    const h = startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.streams[0]!.headers).toEqual({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
    expect(f).toHaveBeenCalledTimes(1);
    t.streams[0]!.emit('flags', {
      flags: { a: { value: true, valueType: 'boolean', experienceId: 1 } },
    });
    expect(t.store.get('flags')?.a?.value).toBe(true);
    h.stop();
  });

  it('falls back to /v1/stream when connect is not acknowledged within 5 s', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    sock.open();
    t.fire(5_000);
    await flush();
    expect(sock.closed).toBe(true);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.streams[0]!.headers).toMatchObject({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
    expect(t.sockets).toHaveLength(1);
    h.stop();
  });

  it('falls back to /v1/stream when the socket errors before the connect reply', async () => {
    for (const mode of ['error', 'close'] as const) {
      const f = vi.fn(async () => new Response(JSON.stringify(reply())));
      const t = base(f as unknown as typeof fetch);
      const h = startSession(t.deps);
      await flush();
      const sock = t.sockets[0]!;
      sock.open();
      if (mode === 'error') sock.onerror?.(new Event('error'));
      else sock.closeWith(1006);
      await flush();
      expect(t.streams).toHaveLength(1);
      expect(t.streams[0]!.url).toBe('https://api.test/stream');
      expect(t.active().some((x) => x.ms === 15_000)).toBe(false);
      h.stop();
    }
  });

  it('renewal handshake refreshes in-band without reopening the socket', async () => {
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
    const h = startSession(t.deps);
    await flush();
    const sock = t.sockets[0]!;
    connect(sock);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k1');
    t.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(1);
    expect(t.streams).toHaveLength(0);
    expect(sock.closed).toBe(false);
    const frames = sock.sent.map((x) => JSON.parse(x));
    expect(frames).toContainEqual({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(t.store.get('flags')?.f?.value).toBe(true);
    sock.emit({ id: 2, refresh: {} });
    expect(sock.closed).toBe(false);
    expect(t.active().some((x) => x.ms === 870_000)).toBe(true);
    h.stop();
  });

  it('refresh failure follows documented codes', async () => {
    const auth = base(
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify(reply({ assignments: [a('e1', 'k1', 'v1')] })),
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify(
              reply({
                assignments: [a('e1', 'k3', 'v3')],
                stream: { url: URL0, token: 'jwt-auth' },
              }),
            ),
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify(
              reply({
                assignments: [a('e1', 'k3', 'v3')],
                stream: { url: URL0, token: 'jwt-auth' },
              }),
            ),
          ),
        ) as unknown as typeof fetch,
    );
    const ha = startSession(auth.deps);
    await flush();
    const sa = auth.sockets[0]!;
    connect(sa);
    auth.fire(570_000);
    await flush();
    sa.emit({ id: 2, error: { code: 109 } });
    await flush();
    expect(sa.closed).toBe(true);
    // M2: auth error on a fresh token backs off instead of re-handshaking now.
    expect(auth.sockets).toHaveLength(1);
    expect(auth.streams).toHaveLength(0);
    expect(auth.active().map((x) => x.ms)).toEqual([2_500]);
    auth.fire(2_500);
    await flush();
    expect(auth.sockets).toHaveLength(2);
    auth.sockets[1]!.open();
    expect(JSON.parse(auth.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-auth' },
    });
    expect(auth.streams).toHaveLength(0);
    ha.stop();

    const fallback = base(
      vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
        .mockResolvedValueOnce(
          new Response(JSON.stringify(reply())),
        ) as unknown as typeof fetch,
    );
    const hb = startSession(fallback.deps);
    await flush();
    const sb = fallback.sockets[0]!;
    connect(sb);
    fallback.fire(570_000);
    await flush();
    sb.emit({ id: 2, error: { code: 103 } });
    await flush();
    expect(sb.closed).toBe(true);
    expect(fallback.streams).toHaveLength(1);
    expect(fallback.streams[0]!.url).toBe('https://api.test/stream');
    hb.stop();

    const resyncFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(reply({ stream: { url: URL0, token: 'jwt-2' } })),
        ),
      ) as unknown as typeof fetch;
    const resync = base(resyncFetch);
    const hc = startSession(resync.deps);
    await flush();
    const sc = resync.sockets[0]!;
    connect(sc);
    sc.emit({ disconnect: { code: 3014 } });
    expect(sc.closed).toBe(true);
    expect(resync.active().some((x) => x.ms === 15_000)).toBe(true);
    resync.fire(15_000);
    await flush();
    // M1: the retry reuses the held stream token; no handshake yet.
    expect(resyncFetch).toHaveBeenCalledTimes(1);
    expect(resync.sockets).toHaveLength(2);
    const sr = resync.sockets[1]!;
    expect(sr.sent).toEqual([]);
    sr.open();
    expect(JSON.parse(sr.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
    });
    sr.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    // One resync handshake after ack refreshes the token in-band.
    expect(resyncFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sr.sent.at(-1)!)).toEqual({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    expect(resync.sockets).toHaveLength(2);
    expect(resync.streams).toHaveLength(0);
    hc.stop();
  });

  it('socket close after connect reconnects with the held token after 0-30 s jitter, then one resync refreshes in-band (M1/M3)', async () => {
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
    const h = startSession(t.deps);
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
      connect: { token: 'jwt-1' },
    });
    sock2.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    // One resync handshake after ack: live apply (plan 402) + in-band refresh.
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(t.store.get('pendingAssignments')).toBeNull();
    expect(JSON.parse(sock2.sent.at(-1)!)).toEqual({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    expect(t.sockets).toHaveLength(2);
    expect(t.streams).toHaveLength(0);
    sock2.closeWith(1006);
    expect(t.active().some((x) => x.ms === 15_000)).toBe(true);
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
    const h = startSession(t.deps);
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

  it('socket close triggers SSE fallback after three failed reconnect attempts, and retries WS later with backoff', async () => {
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
    const h = startSession(t.deps);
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
    // 3 consecutive pre-ack failures -> legacy SSE with the current session token.
    expect(t.sockets).toHaveLength(4);
    expect(t.sockets[1]!.closed).toBe(true);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.streams[0]!.headers).toEqual({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
    expect(f).toHaveBeenCalledTimes(1);
    // The WS retry is scheduled later with jittered backoff (cap 5 min).
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(5);
    expect(t.sockets[4]!.url).toBe(URL0);
    h.stop();
  });

  it('failed WS retry keeps retrying and attaches WS closing SSE once Centrifugo is back', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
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
    // 3 failed reconnect attempts -> SSE fallback with retry timer (attempt 0: 0.5*5k).
    expect(t.sockets).toHaveLength(4);
    expect(t.streams).toHaveLength(1);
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
    expect(t.streams.filter((s) => !s.closed)).toHaveLength(1);
    // Next retry succeeds: WS attaches and the fallback SSE closes.
    t.fire(5_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(6);
    connect(t.sockets[5]!);
    expect(t.streams.every((s) => s.closed)).toBe(true);
    // 60 s = the client idle watchdog and 570 s = the session expiry: neither is a retry timer.
    expect(t.active().some((x) => x.ms < 60_000)).toBe(false);
    h.stop();
  });

  it('retry backoff doubles with full jitter up to the 300 s cap and resets after connect', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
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
      expect(t.streams.filter((s) => !s.closed)).toHaveLength(1);
    }
    expect(t.active().some((x) => x.ms === 150_000)).toBe(true);
    // A successful attach resets the backoff: the next fallback starts again at cap 5 s.
    t.fire(150_000);
    await flush();
    connect(t.sockets.at(-1)!);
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

  it('a retry requested while a shorter timer is armed still continues after that attempt fails', async () => {
    const nearExpiry = reply({ expiresAt: expiresAt(31_700) });
    const farExpiry = reply();
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(nearExpiry)))
      .mockImplementation(async () => new Response(JSON.stringify(farExpiry)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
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
    // Fallback armed the 1.7 s expiry timer (< 2.5 s retry delay), so the retry timer was skipped.
    expect(t.active().some((x) => x.ms === 1_700)).toBe(true);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(false);
    // The shorter timer fires the retry attempt; it fails pre-ack and must still arm the next retry.
    t.fire(1_700);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    t.sockets.at(-1)!.closeWith(1006);
    await flush();
    expect(t.active().some((x) => x.ms === 2_500)).toBe(true);
    expect(t.streams.filter((s) => !s.closed)).toHaveLength(1);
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
    const h = startSession(t.deps);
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
      connect: { token: 'jwt-p2' },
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
    const h = startSession(t.deps);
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

  it('idle watchdog and terminal disconnect fallback/reconnect (pinned, not optional)', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())))
      .mockResolvedValueOnce(new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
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
    expect(t.streams).toHaveLength(0);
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
    expect(t.streams).toHaveLength(0);
    h.stop();

    const fallback = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hb = startSession(fallback.deps);
    await flush();
    connect(fallback.sockets[0]!);
    expect(fallback.active().some((x) => x.ms === 60_000)).toBe(true);
    hb.stop();

    const terminal = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hc = startSession(terminal.deps);
    await flush();
    const st = terminal.sockets[0]!;
    connect(st);
    st.emit({ disconnect: { code: 3501 } });
    await flush();
    expect(terminal.streams).toHaveLength(1);
    expect(terminal.streams[0]!.url).toBe('https://api.test/stream');
    hc.stop();

    const terminalClose = base(
      vi.fn(
        async () => new Response(JSON.stringify(reply())),
      ) as unknown as typeof fetch,
    );
    const hd = startSession(terminalClose.deps);
    await flush();
    const sc = terminalClose.sockets[0]!;
    connect(sc);
    sc.closeWith(3503);
    await flush();
    expect(terminalClose.streams).toHaveLength(1);
    hd.stop();
  });

  it('stale state older than the handshake is ignored (L3)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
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
    const h = startSession(t.deps);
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
    const h = startSession(t.deps);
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
    // Exactly one resync handshake, after ack, refreshing in-band.
    expect(f).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sock2.sent.at(-1)!)).toEqual({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('M2: auth errors on a fresh token back off (5 s start, cap 5 min); 3 in a row fall back to SSE and retry WS later', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    expect(AUTH_FRESH_MS).toBe(30_000);
    expect(AUTH_STRIKE_LIMIT).toBe(3);
    expect(AUTH_BACKOFF_START_MS).toBe(5_000);
    expect(AUTH_BACKOFF_MAX_MS).toBe(300_000);
    expect(WS_RETRY_START_MS).toBe(5_000);
    expect(WS_RETRY_MAX_MS).toBe(300_000);
    // Strike 1: connect error 109 right after the handshake minted the token.
    const s1 = t.sockets[0]!;
    s1.open();
    s1.emit({ id: 1, error: { code: 109 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
    expect(t.streams).toHaveLength(0);
    expect(t.active().map((x) => x.ms)).toContain(2_500);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    // Strike 2: 5 s start doubled -> 10 s full-jitter cap (5 s delay).
    const s2 = t.sockets[1]!;
    s2.open();
    s2.emit({ id: 1, error: { code: 101 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    t.fire(5_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(3);
    // Strike 3: fall back to legacy SSE, no fourth handshake yet.
    const s3 = t.sockets[2]!;
    s3.open();
    s3.emit({ id: 1, error: { code: 110 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(3);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    // WS retried later with jittered backoff (cap 5 min).
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(4);
    expect(t.sockets).toHaveLength(4);
    expect(t.sockets[3]!.url).toBe(URL0);
    h.stop();
  });

  it('M2: auth error after the 30 s fresh window resyncs immediately; connect ack resets strikes', async () => {
    let nowMs = NOW;
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch, { now: () => nowMs });
    const h = startSession(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    connect(s0);
    // Fresh auth error -> backoff, not immediate.
    s0.closeWith(3500);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    const s1 = t.sockets[1]!;
    connect(s1, 'jwt-2');
    // Token is now exactly 30 s old: no longer fresh -> immediate resync.
    nowMs = NOW + AUTH_FRESH_MS;
    s1.closeWith(3500);
    await flush();
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    expect(t.sockets).toHaveLength(3);
    expect(t.active().some((x) => x.ms === 2_500)).toBe(false);
    const s2 = t.sockets[2]!;
    connect(s2, 'jwt-3');
    // s2's ack reset the strike counter, so the next fresh auth error uses 5 s start.
    s2.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    h.stop();
  });

  it('pre-ack close 3500 on a fresh token backs off (no SSE, WS retry after 0-5 s)', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(3500);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams).toHaveLength(0);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    expect(t.streams).toHaveLength(0);
    h.stop();
  });

  it('pre-ack disconnect frame 3500 on a fresh token backs off the same way', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.emit({ disconnect: { code: 3500 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams).toHaveLength(0);
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    expect(t.streams).toHaveLength(0);
    h.stop();
  });

  it('three pre-ack 3500 failures fall back to SSE and keep retrying WS with backoff up to 5 min', async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    // Strike 1: 5 s start -> 2.5 s with fixed random 0.5, no SSE.
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    // Strike 2: 5 s start doubled -> 10 s cap, 5 s delay.
    const s1 = t.sockets[1]!;
    s1.open();
    s1.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([5_000]);
    t.fire(5_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
    // Strike 3: legacy SSE fallback + WS retry later with jittered backoff (cap 5 min).
    const s2 = t.sockets[2]!;
    s2.open();
    s2.closeWith(3500);
    await flush();
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
    t.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(4);
    expect(t.sockets).toHaveLength(4);
    // A connect ack resets the strikes for the next fresh-token auth error.
    const s3 = t.sockets[3]!;
    connect(s3, 'jwt-4');
    s3.closeWith(3500);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([2_500]);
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
      const h = startSession(t.deps);
      await flush();
      const s0 = t.sockets[0]!;
      s0.open();
      s0.closeWith(code);
      await flush();
      expect(f).toHaveBeenCalledTimes(1);
      expect(t.streams).toHaveLength(0);
      expect(t.active().map((x) => x.ms)).toEqual([2_500]);
      h.stop();
    },
  );

  it('pre-ack non-auth close keeps the existing fail-to-SSE fallback', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.closeWith(1006);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.active().some((x) => x.ms === 2_500)).toBe(false);
    h.stop();
  });

  it('pre-ack non-auth disconnect frame keeps the existing fail-to-SSE fallback', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.emit({ disconnect: { code: 1006 } });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.streams).toHaveLength(1);
    expect(t.streams[0]!.url).toBe('https://api.test/stream');
    expect(t.active().some((x) => x.ms === 2_500)).toBe(false);
    h.stop();
  });

  it('logs stream unavailable when the fallback SSE cannot be created', async () => {
    const recs: DiagnosticRecord[] = [];
    configureLogger({ sink: (r) => recs.push(r) });
    const f = vi.fn(async () => new Response(JSON.stringify(reply())));
    const t = base(f as unknown as typeof fetch, {
      makeSocket: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      makeStream: () => {
        throw new Error('no stream');
      },
    });
    const h = startSession(t.deps);
    await flush();
    expect(t.active().map((x) => x.ms)).toEqual([60_000]);
    expect(recs.map((r) => r.message)).toEqual(['stream unavailable; polling']);
    h.stop();
  });
});
