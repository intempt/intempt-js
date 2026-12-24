import { describe, expect, it, vi } from 'vitest';
import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  RECONNECT_FAIL_LIMIT,
  RECONNECT_RESYNC_JITTER_MS,
  RECONNECT_WINDOW_MS,
  WS_CONNECT_TIMEOUT_MS,
  WS_IDLE_TIMEOUT_MS,
  WS_PONG_TIMEOUT_MS,
  createCentrifugoClient,
  isAuthErrorCode,
  isReconnectCode,
  type ClientSocket,
} from '../../src/modification/centrifugoClient.ts';

interface FakeSocket extends ClientSocket {
  url?: string;
  sent: string[];
  closed: boolean;
  open(): void;
  emit(data: unknown): void;
  closeWith(code: number, reason?: string): void;
}

function fakeSocket(): FakeSocket {
  const s: FakeSocket = {
    url: undefined,
    sent: [],
    closed: false,
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(d: string) {
      s.sent.push(d);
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

const URL = 'wss://api.test/v1/connection/websocket';

function setup(
  over: Partial<{
    random: () => number;
    makeSocket: (url: string) => ClientSocket;
    now: () => number;
  }> = {},
) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{
    id: number;
    cb: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let nextId = 1;
  const handlers = {
    onState: vi.fn(),
    onSource: vi.fn(),
    onAuthError: vi.fn(),
    onConnectFailed: vi.fn(),
    onRefused: vi.fn(),
    onConnected: vi.fn(),
    onReconnect: vi.fn(),
  };
  const client = createCentrifugoClient({
    handlers,
    makeSocket:
      over.makeSocket ??
      ((url: string) => {
        const s = fakeSocket();
        s.url = url;
        sockets.push(s);
        return s;
      }),
    setTimer: (cb: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ id, cb, ms, cleared: false });
      return id;
    },
    clearTimer: (id: unknown) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    random: over.random ?? (() => 0.5),
    now: over.now ?? (() => Date.now()),
  });
  const active = () => timers.filter((t) => !t.cleared);
  const fire = (ms: number) => {
    const t = active().find((x) => x.ms === ms);
    if (!t) throw new Error(`no active timer ${ms}`);
    t.cleared = true;
    t.cb();
    return t;
  };
  const connectAndAck = (
    token = 'jwt-1',
    connect: Record<string, unknown> = {},
  ): FakeSocket => {
    client.connect(URL, token, 'src-1');
    const s = sockets.at(-1)!;
    s.open();
    s.emit({ id: 1, connect });
    return s;
  };
  return { client, sockets, timers, handlers, active, fire, connectAndAck };
}

describe('centrifugoClient', () => {
  it('connect frame is data-only: sourceToken and streamToken, no token key, nothing in the url', () => {
    const t = setup();
    t.client.connect(URL, 'jwt-1', 'src-1');
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.url).toBe(URL);
    expect(t.sockets[0]!.url).not.toContain('jwt-1');
    expect(t.sockets[0]!.sent).toEqual([]);
    t.sockets[0]!.open();
    expect(t.sockets[0]!.sent.map((x) => JSON.parse(x))).toEqual([
      {
        id: 1,
        connect: { data: { sourceToken: 'src-1', streamToken: 'jwt-1' } },
      },
    ]);
  });

  it('never sends a subscribe frame', () => {
    const t = setup();
    const s = t.connectAndAck();
    s.emit({
      push: {
        channel: 'sdk:1:p',
        pub: { data: { type: 'state', payload: { ts: 1 } } },
      },
    });
    s.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: [5] } } },
      },
    });
    t.client.setStreamToken('jwt-2');
    s.closeWith(1006);
    expect(t.active().find((x) => x.ms === 15_000)).toBeDefined();
    t.fire(15_000);
    t.client.connect(URL, 'jwt-3', 'src-1');
    const s2 = t.sockets.at(-1)!;
    s2.open();
    s2.emit({ id: 1, connect: {} });
    for (const sock of t.sockets) {
      for (const frame of sock.sent) {
        expect(frame).not.toContain('subscribe');
        expect(frame).not.toContain('refresh');
      }
    }
  });

  it('parses newline-separated frames and ignores malformed frames', () => {
    const t = setup();
    const s = t.connectAndAck();
    const payload =
      '{"push":{"channel":"sdk:1:p","pub":{"data":{"type":"state","payload":{"ts":5}}}}}\n{"push":{"channel":"sdk-s:7","pub":{"data":{"type":"restore","payload":{"experienceIds":[5]}}}}}\nnot-json\n';
    expect(() => s.emit(payload)).not.toThrow();
    expect(t.handlers.onState).toHaveBeenCalledWith('state', { ts: 5 });
    expect(t.handlers.onSource).toHaveBeenCalledWith('restore', {
      experienceIds: [5],
    });
  });

  it('replies {} to a ping frame {}', () => {
    const t = setup();
    const s = t.connectAndAck();
    const before = s.sent.length;
    s.emit('{}');
    expect(s.sent.length).toBe(before + 1);
    expect(JSON.parse(s.sent.at(-1)!)).toEqual({});
  });

  it('connect ack marks connected; connect error does not', () => {
    const t = setup();
    t.client.connect(URL, 'jwt-1', 'src-1');
    expect(t.client.connected).toBe(false);
    t.sockets[0]!.open();
    t.sockets[0]!.emit({ id: 1, connect: {} });
    expect(t.client.connected).toBe(true);

    for (const [code, handler] of [
      [109, 'onAuthError'],
      [101, 'onAuthError'],
      [103, 'onConnectFailed'],
      [107, 'onConnectFailed'],
    ] as const) {
      const u = setup();
      u.client.connect(URL, 'jwt-1', 'src-1');
      u.sockets[0]!.open();
      u.sockets[0]!.emit({ id: 1, error: { code } });
      expect(u.client.connected).toBe(false);
      expect(u.handlers[handler]).toHaveBeenCalledTimes(1);
      expect(u.sockets[0]!.closed).toBe(true);
    }
  });

  it('push on sdk:<sourceId>:<profileId> delivers state and push on sdk-s:<sourceId> delivers kill/restore', () => {
    const t = setup();
    const s = t.connectAndAck();
    s.emit({
      push: {
        channel: 'sdk:11:p-1',
        pub: { data: { type: 'state', payload: { ts: 9, segments: [1] } } },
      },
    });
    expect(t.handlers.onState).toHaveBeenCalledWith('state', {
      ts: 9,
      segments: [1],
    });
    s.emit({
      push: {
        channel: 'sdk-s:7',
        pub: { data: { type: 'kill', payload: { experienceIds: [5] } } },
      },
    });
    expect(t.handlers.onSource).toHaveBeenCalledWith('kill', {
      experienceIds: [5],
    });
    s.emit({
      push: {
        channel: 'sdk:11:p-1',
        pub: { data: { type: 'state', ts: 9 } },
      },
    });
    s.emit({
      push: {
        channel: 'sdk:11:p-1',
        pub: { data: { payload: { ts: 1 } } },
      },
    });
    s.emit({
      push: {
        channel: 'other:1',
        pub: { data: { type: 'state', payload: { ts: 1 } } },
      },
    });
    expect(t.handlers.onState).toHaveBeenCalledTimes(1);
    expect(t.handlers.onSource).toHaveBeenCalledTimes(1);
  });

  it('setStreamToken writes no frame and keeps the socket open', () => {
    const t = setup();
    const s = t.connectAndAck();
    const before = s.sent.length;
    t.client.setStreamToken('jwt-2');
    expect(s.sent.length).toBe(before);
    expect(t.client.streamToken).toBe('jwt-2');
    expect(s.closed).toBe(false);
    expect(t.client.connected).toBe(true);
  });

  it('reconnect builds the frame from the newest stored streamToken', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck('jwt-1');
    t.client.setStreamToken('jwt-2');
    s.closeWith(1006);
    expect(t.active().find((x) => x.ms === 15_000)).toBeDefined();
    t.fire(15_000);
    const s2 = t.sockets.at(-1)!;
    expect(s2.url).toBe(URL);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    s2.open();
    expect(JSON.parse(s2.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: 'src-1', streamToken: 'jwt-2' } },
    });
    s2.emit({ id: 1, connect: {} });
    expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
    expect(t.client.streamToken).toBe('jwt-2');
  });

  it('disconnect 3014 reconnects', () => {
    const t = setup();
    const s = t.connectAndAck();
    s.emit({ disconnect: { code: 3014 } });
    expect(s.closed).toBe(true);
    expect(t.active().find((x) => x.ms === 15_000)).toBeDefined();
    t.fire(15_000);
    const r = t.sockets.at(-1)!;
    r.open();
    r.emit({ id: 1, connect: {} });
    expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
  });

  it('3005 disconnect reconnects; connect then gives the real code', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.emit({ disconnect: { code: 3005 } });
    expect(s.closed).toBe(true);
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
    t.fire(15_000);
    const r = t.sockets.at(-1)!;
    r.open();
    r.emit({ id: 1, error: { code: 4401 } });
    expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
  });

  it('4000 disconnect reconnects', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.emit({ disconnect: { code: 4000 } });
    expect(s.closed).toBe(true);
    t.fire(15_000);
    const r = t.sockets.at(-1)!;
    r.open();
    r.emit({ id: 1, connect: {} });
    expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
  });

  it('post-ack close reconnects with the held token after 0-30 s jitter; ack resets and fires onReconnect', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck('jwt-1');
    s.closeWith(1006);
    const first = t.active().find((x) => x.ms <= RECONNECT_RESYNC_JITTER_MS);
    expect(first).toBeDefined();
    expect(first!.ms).toBe(15_000);
    expect(first!.ms).toBeGreaterThanOrEqual(0);
    t.fire(15_000);
    // M1: retry reuses the held token; no reconnect callback until ack.
    expect(t.sockets).toHaveLength(2);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    const next = t.sockets[1]!;
    expect(next.url).toBe(URL);
    t.client.setStreamToken('jwt-refreshed');
    next.open();
    expect(JSON.parse(next.sent[0]!)).toEqual({
      id: 1,
      connect: { data: { sourceToken: 'src-1', streamToken: 'jwt-refreshed' } },
    });
    next.emit({ id: 1, connect: {} });
    expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
    // The ack resets the backoff: a new drop waits the 0-30 s jitter again.
    next.closeWith(1006);
    const reset = t.active().find((x) => x.ms <= RECONNECT_RESYNC_JITTER_MS);
    expect(reset).toBeDefined();
    expect(reset!.ms).toBe(15_000);
  });

  it('reconnect retries use 1-60 s full-jitter backoff (first retry cap 1 s); 3 pre-ack failures call onConnectFailed', () => {
    expect(RECONNECT_FAIL_LIMIT).toBe(3);
    expect(BACKOFF_START_MS).toBe(1_000);
    expect(BACKOFF_MAX_MS).toBe(60_000);
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(1006);
    t.fire(15_000);

    let expected = 1_000;
    for (let fail = 1; fail <= RECONNECT_FAIL_LIMIT; fail++) {
      const next = t.sockets.at(-1)!;
      next.open();
      next.closeWith(1006);
      if (fail < RECONNECT_FAIL_LIMIT) {
        const timer = t.active().find((x) => x.ms <= BACKOFF_MAX_MS);
        expect(timer).toBeDefined();
        expect(timer!.ms).toBe(Math.floor(0.5 * expected));
        expect(timer!.ms).toBe(
          Math.floor(0.5 * Math.min(BACKOFF_MAX_MS, expected)),
        );
        t.fire(timer!.ms);
        expected = Math.min(BACKOFF_MAX_MS, expected * 2);
      }
    }
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(t.handlers.onConnectFailed).toHaveBeenCalledWith();
    expect(t.sockets).toHaveLength(1 + RECONNECT_FAIL_LIMIT);
    expect(t.active()).toEqual([]);
  });

  it('reconnect gives up after 30 s without ack and reports the WS retry fallback', () => {
    expect(RECONNECT_WINDOW_MS).toBe(30_000);
    let nowMs = 1_000;
    const t = setup({ random: () => 0.5, now: () => nowMs });
    const s = t.connectAndAck();
    s.closeWith(1006);
    nowMs += RECONNECT_WINDOW_MS;
    t.fire(15_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(t.handlers.onConnectFailed).toHaveBeenCalledWith();
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
  });

  it('pre-ack connect error reply in reconnect mode counts as a failed attempt', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(1006);
    t.fire(15_000);
    const next = t.sockets.at(-1)!;
    next.open();
    next.emit({ id: 1, error: { code: 103 } });
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
    expect(t.active().some((x) => x.ms === 500)).toBe(true);
  });

  it('auth close before ack on a reconnect attempt reports onAuthError (expired/invalid token)', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(1006);
    t.fire(15_000);
    const next = t.sockets.at(-1)!;
    next.open();
    next.closeWith(3500);
    expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
    expect(t.sockets).toHaveLength(2);
  });

  it('connect failure cases call onConnectFailed once', () => {
    const thrown = setup({
      makeSocket: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    thrown.client.connect(URL, 'jwt-1', 'src-1');
    expect(thrown.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    thrown.client.close();
    expect(thrown.handlers.onConnectFailed).toHaveBeenCalledTimes(1);

    // Pre-ack auth close reports onAuthError (PLAN-F-B5); non-auth keeps fallback.
    {
      const t = setup();
      t.client.connect(URL, 'jwt-1', 'src-1');
      const s = t.sockets[0]!;
      s.open();
      s.closeWith(3500);
      expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
      expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
      expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    }
    for (const code of [1006]) {
      const t = setup();
      t.client.connect(URL, 'jwt-1', 'src-1');
      const s = t.sockets[0]!;
      s.open();
      s.closeWith(code);
      expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
      expect(t.handlers.onAuthError).not.toHaveBeenCalled();
      expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    }

    const errored = setup();
    errored.client.connect(URL, 'jwt-1', 'src-1');
    const se = errored.sockets[0]!;
    se.open();
    se.onerror?.(new Event('error'));
    expect(errored.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    se.closeWith(1006);
    expect(errored.handlers.onConnectFailed).toHaveBeenCalledTimes(1);

    const timed = setup();
    timed.client.connect(URL, 'jwt-1', 'src-1');
    const st = timed.sockets[0]!;
    st.open();
    expect(
      timed.active().find((x) => x.ms === WS_CONNECT_TIMEOUT_MS),
    ).toBeDefined();
    timed.fire(WS_CONNECT_TIMEOUT_MS);
    expect(timed.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(st.closed).toBe(true);
    expect(timed.active()).toEqual([]);
    timed.client.close();
    expect(timed.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
  });

  it('documented Centrifugo codes classify auth / reconnect / fallback', () => {
    for (const c of [101, 109, 110, 3500, 4401]) {
      expect(isAuthErrorCode(c)).toBe(true);
    }
    for (const c of [100, 102, 103, 107, 3000, 3501, 4403, 4501]) {
      expect(isAuthErrorCode(c)).toBe(false);
    }
    for (const c of [
      1000, 1006, 1015, 3000, 3001, 3012, 3014, 3499, 4000, 4001, 4499,
    ]) {
      expect(isReconnectCode(c)).toBe(true);
    }
    for (const c of [3500, 3501, 3509, 3999, 4500, 4999, 0, 999, 1016, 5000]) {
      expect(isReconnectCode(c)).toBe(false);
    }

    const auth = setup();
    auth.connectAndAck().closeWith(3500);
    expect(auth.handlers.onAuthError).toHaveBeenCalledTimes(1);

    for (const code of [3501, 3503, 3504]) {
      const u = setup();
      u.connectAndAck().closeWith(code);
      expect(u.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    }

    for (const code of [3012, 1006, 4001]) {
      const u = setup();
      u.connectAndAck().closeWith(code);
      expect(u.active().find((x) => x.ms === 15_000)).toBeDefined();
      u.fire(15_000);
      const rs = u.sockets.at(-1)!;
      rs.open();
      rs.emit({ id: 1, connect: {} });
      expect(u.handlers.onReconnect).toHaveBeenCalledTimes(1);
    }

    const adviceFalse = setup();
    adviceFalse.connectAndAck().closeWith(1006, '{"reconnect":false}');
    expect(adviceFalse.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(adviceFalse.handlers.onReconnect).not.toHaveBeenCalled();

    const adviceAuth = setup();
    adviceAuth.connectAndAck().closeWith(3500, '{"reconnect":true}');
    expect(adviceAuth.handlers.onAuthError).toHaveBeenCalledTimes(1);

    const adviceTrue = setup();
    adviceTrue.connectAndAck().closeWith(3501, '{"reconnect":true}');
    expect(adviceTrue.active().find((x) => x.ms === 15_000)).toBeDefined();
    adviceTrue.fire(15_000);
    const at = adviceTrue.sockets.at(-1)!;
    at.open();
    at.emit({ id: 1, connect: {} });
    expect(adviceTrue.handlers.onReconnect).toHaveBeenCalledTimes(1);
  });

  it('CloseEvent codes after connect and before connect are classified (M1)', () => {
    for (const [code, handler] of [
      [3500, 'onAuthError'],
      [3501, 'onConnectFailed'],
      [3503, 'onConnectFailed'],
      [3504, 'onConnectFailed'],
      [3012, 'reconnect'],
      [1006, 'reconnect'],
      [4001, 'reconnect'],
    ] as const) {
      const t = setup();
      const s = t.connectAndAck();
      s.closeWith(code);
      if (handler === 'reconnect') {
        expect(t.handlers.onReconnect).not.toHaveBeenCalled();
        expect(t.active().find((x) => x.ms === 15_000)).toBeDefined();
        t.fire(15_000);
        const cs = t.sockets.at(-1)!;
        cs.open();
        cs.emit({ id: 1, connect: {} });
        expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
      } else {
        expect(t.handlers[handler]).toHaveBeenCalledTimes(1);
      }
    }
    // Pre-ack auth close reports onAuthError (PLAN-F-B5); other codes keep fallback.
    {
      const t = setup();
      t.client.connect(URL, 'jwt-1', 'src-1');
      const s = t.sockets[0]!;
      s.open();
      s.closeWith(3500);
      expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
      expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
      expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    }
    for (const code of [3501, 3503, 3012, 1006, 4001]) {
      const t = setup();
      t.client.connect(URL, 'jwt-1', 'src-1');
      const s = t.sockets[0]!;
      s.open();
      s.closeWith(code);
      expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
      expect(t.handlers.onAuthError).not.toHaveBeenCalled();
      expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    }
  });

  it('4501 pre-ack (first connect or reconnect): no failAttempt, no new socket, onRefused once', () => {
    const first = setup({ random: () => 0.5 });
    first.client.connect(URL, 'jwt-1', 'src-1');
    first.sockets[0]!.open();
    first.sockets[0]!.closeWith(4501);
    expect(first.handlers.onRefused).toHaveBeenCalledTimes(1);
    expect(first.handlers.onConnectFailed).not.toHaveBeenCalled();
    expect(first.sockets).toHaveLength(1);
    expect(first.active()).toEqual([]);

    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(1006);
    t.fire(15_000);
    const next = t.sockets.at(-1)!;
    next.open();
    next.closeWith(4501);
    expect(t.handlers.onRefused).toHaveBeenCalledTimes(1);
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
    expect(t.sockets).toHaveLength(2);
    expect(t.active()).toEqual([]);
  });

  it('4501 as disconnect frame and as connect reply error: onRefused, no retry', () => {
    const d = setup({ random: () => 0.5 });
    const ds = d.connectAndAck();
    ds.emit({ disconnect: { code: 4501 } });
    expect(d.handlers.onRefused).toHaveBeenCalledTimes(1);
    expect(ds.closed).toBe(true);
    expect(d.active()).toEqual([]);
    expect(d.sockets).toHaveLength(1);

    const r = setup({ random: () => 0.5 });
    r.client.connect(URL, 'jwt-1', 'src-1');
    const rs = r.sockets[0]!;
    rs.open();
    rs.emit({ id: 1, error: { code: 4501 } });
    expect(r.handlers.onRefused).toHaveBeenCalledTimes(1);
    expect(rs.closed).toBe(true);
    expect(r.active()).toEqual([]);
    expect(r.sockets).toHaveLength(1);
    expect(r.handlers.onConnectFailed).not.toHaveBeenCalled();
  });

  it('4403 pre-ack calls onConnectFailed once, not failAttempt', () => {
    const first = setup({ random: () => 0.5 });
    first.client.connect(URL, 'jwt-1', 'src-1');
    const fs = first.sockets[0]!;
    fs.open();
    fs.emit({ id: 1, error: { code: 4403 } });
    expect(first.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(fs.closed).toBe(true);
    expect(first.active()).toEqual([]);

    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(1006);
    t.fire(15_000);
    const next = t.sockets.at(-1)!;
    next.open();
    next.emit({ id: 1, error: { code: 4403 } });
    expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    expect(t.active().some((x) => x.ms === 500)).toBe(false);
    expect(t.sockets).toHaveLength(2);
  });

  it('4403 disconnect reports onConnectFailed once (stream.ts retries)', () => {
    const t = setup({ random: () => 0.5 });
    const s = t.connectAndAck();
    s.closeWith(4403);
    expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    expect(t.active()).toEqual([]);
  });

  it('idle watchdog uses connect.ping: 2 x ping + pong timeout, fallback 60 s, resets on any frame', () => {
    expect(WS_PONG_TIMEOUT_MS).toBe(5_000);
    const t = setup();
    const s = t.connectAndAck('jwt-1', { ping: 25 });
    const idle = t.active().find((x) => x.ms === 55_000);
    expect(idle).toBeDefined();
    expect(idle!.ms).toBe(2 * 25_000 + WS_PONG_TIMEOUT_MS);
    const beforeId = t.timers.length;
    s.emit({
      push: {
        channel: 'sdk:1:p',
        pub: { data: { type: 'state', payload: { ts: 1 } } },
      },
    });
    const reset = t.active().find((x) => x.ms === 55_000);
    expect(reset).toBeDefined();
    expect(reset!.id).toBeGreaterThan(beforeId);
    t.fire(55_000);
    expect(s.closed).toBe(true);
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
    expect(t.active().find((x) => x.ms === 15_000)).toBeDefined();
    t.fire(15_000);
    const idleNext = t.sockets.at(-1)!;
    idleNext.open();
    idleNext.emit({ id: 1, connect: {} });
    expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);

    const fallback = setup();
    const sf = fallback.connectAndAck();
    expect(
      fallback.active().find((x) => x.ms === WS_IDLE_TIMEOUT_MS),
    ).toBeDefined();
    fallback.client.close();
    expect(sf.closed).toBe(true);
    expect(
      fallback.active().find((x) => x.ms === WS_IDLE_TIMEOUT_MS),
    ).toBeUndefined();
  });

  describe('last-state replay on the first connect ack (INT-7432)', () => {
    const b64url = (text: string) =>
      btoa(text).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const jwt = (claims: Record<string, unknown>) =>
      `h.${b64url(JSON.stringify(claims))}.s`;
    const IAT = 1_000;
    const token = jwt({ iat: IAT });
    const pub = (ts: number, extra: Record<string, unknown> = {}) => ({
      data: { type: 'state', payload: { ts, segments: [1] } },
      offset: 2,
      ...extra,
    });
    const subs = (publications: unknown[], channel = 'sdk:11:p-1') => ({
      [channel]: {
        recoverable: true,
        epoch: 'sLJZOCaB',
        publications,
        recovered: true,
        positioned: true,
        was_recovering: true,
      },
    });

    it('replays the held state once, after onConnected', () => {
      const t = setup();
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({
        id: 1,
        connect: { ping: 25, subs: subs([pub(IAT * 1000 + 5)]) },
      });
      expect(t.handlers.onState).toHaveBeenCalledTimes(1);
      expect(t.handlers.onState).toHaveBeenCalledWith('state', {
        ts: IAT * 1000 + 5,
        segments: [1],
      });
      expect(
        t.handlers.onConnected.mock.invocationCallOrder[0]! <
          t.handlers.onState.mock.invocationCallOrder[0]!,
      ).toBe(true);
    });

    it('drops a replayed state older than the token iat, with no onState', () => {
      const t = setup();
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({
        id: 1,
        connect: { subs: subs([pub(IAT * 1000 - 1)]) },
      });
      expect(t.handlers.onState).not.toHaveBeenCalled();
      expect(t.handlers.onConnected).toHaveBeenCalledTimes(1);
    });

    it('accepts a replayed state stamped exactly at iat * 1000', () => {
      const t = setup();
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000)]) } });
      expect(t.handlers.onState).toHaveBeenCalledTimes(1);
    });

    it('skips the replay when the token has no readable iat', () => {
      const cases = ['jwt-1', jwt({}), jwt({ iat: '1000' }), 'h.@@@.s', 'h..s'];
      for (const bad of cases) {
        const t = setup();
        t.client.connect(URL, bad, 'src-1');
        const s = t.sockets.at(-1)!;
        s.open();
        s.emit({ id: 1, connect: { subs: subs([pub(9_999_999)]) } });
        expect(t.handlers.onState, bad).not.toHaveBeenCalled();
        expect(t.handlers.onConnected, bad).toHaveBeenCalledTimes(1);
      }
    });

    it('a token payload in unpadded base64url with - or _ still gives its iat', () => {
      const claims = { iat: IAT, pad: '\u00fb\u00fb\u00fb\u00fb' };
      const encoded = b64url(JSON.stringify(claims));
      expect(/[-_]/.test(encoded)).toBe(true);
      const t = setup();
      t.client.connect(URL, `h.${encoded}.s`, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000 - 1)]) } });
      expect(t.handlers.onState).not.toHaveBeenCalled();
      const t2 = setup();
      t2.client.connect(URL, `h.${encoded}.s`, 'src-1');
      const s2 = t2.sockets.at(-1)!;
      s2.open();
      s2.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000)]) } });
      expect(t2.handlers.onState).toHaveBeenCalledTimes(1);
    });

    it('no subs or no publications: nothing replayed', () => {
      const t = setup();
      t.connectAndAck(token);
      expect(t.handlers.onState).not.toHaveBeenCalled();
      const u = setup();
      u.client.connect(URL, token, 'src-1');
      const s = u.sockets.at(-1)!;
      s.open();
      s.emit({ id: 1, connect: { subs: subs([]) } });
      expect(u.handlers.onState).not.toHaveBeenCalled();
      expect(u.handlers.onConnected).toHaveBeenCalledTimes(1);
    });

    it('malformed publications are ignored and the connection stays up', () => {
      const t = setup();
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({
        id: 1,
        connect: {
          subs: subs([
            null,
            { data: 'x', offset: 1 },
            { data: { type: 'state' }, offset: 1 },
            { data: { type: 'state', payload: { ts: '5' } }, offset: 1 },
            pub(IAT * 1000 + 1),
          ]),
        },
      });
      expect(t.handlers.onState).toHaveBeenCalledTimes(1);
      expect(t.handlers.onState).toHaveBeenCalledWith('state', {
        ts: IAT * 1000 + 1,
        segments: [1],
      });
      expect(s.closed).toBe(false);
      s.emit({
        push: {
          channel: 'sdk:11:p-1',
          pub: { data: { type: 'state', payload: { ts: IAT * 1000 + 2 } } },
        },
      });
      expect(t.handlers.onState).toHaveBeenCalledTimes(2);
    });

    it('a socket closed inside onConnected gets no replay', () => {
      const t = setup();
      t.handlers.onConnected.mockImplementation(() => t.client.close());
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000 + 1)]) } });
      expect(t.handlers.onState).not.toHaveBeenCalled();
    });

    it('a socket replaced inside onConnected gets no replay from the old one', () => {
      const t = setup();
      let replaced = false;
      t.handlers.onConnected.mockImplementation(() => {
        if (replaced) return;
        replaced = true;
        t.client.connect(URL, token, 'src-1');
      });
      t.client.connect(URL, token, 'src-1');
      const old = t.sockets[0]!;
      old.open();
      old.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000 + 1)]) } });
      expect(t.sockets).toHaveLength(2);
      expect(t.handlers.onState).not.toHaveBeenCalled();
    });

    it('reconnect ack carrying publications: no replay, onReconnect once', () => {
      const t = setup({ random: () => 0.5 });
      t.connectAndAck(token);
      const s = t.sockets[0]!;
      s.closeWith(1006);
      t.fire(15_000);
      const next = t.sockets[1]!;
      next.open();
      next.emit({ id: 1, connect: { subs: subs([pub(IAT * 1000 + 1)]) } });
      expect(t.handlers.onState).not.toHaveBeenCalled();
      expect(t.handlers.onReconnect).toHaveBeenCalledTimes(1);
    });

    it('publications under sdk-s: are not replayed as state or source', () => {
      const t = setup();
      t.client.connect(URL, token, 'src-1');
      const s = t.sockets.at(-1)!;
      s.open();
      s.emit({
        id: 1,
        connect: {
          subs: subs(
            [
              {
                data: { type: 'kill', payload: { experienceIds: [5] } },
                offset: 1,
              },
            ],
            'sdk-s:7',
          ),
        },
      });
      expect(t.handlers.onState).not.toHaveBeenCalled();
      expect(t.handlers.onSource).not.toHaveBeenCalled();
    });
  });
});
