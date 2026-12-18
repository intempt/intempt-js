import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSession } from '../../src/modification/stream.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import { resetTargetingRuntime } from '../../src/modification/targetingRuntime.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import {
  createCentrifugoClient,
  type ClientSocket,
} from '../../src/modification/centrifugoClient.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const NOW = 1_000_000;
const URL0 = 'wss://api.test/v1/connection/websocket';
afterEach(() => {
  resetTargetingRuntime();
  resetExposureDedupe();
});

interface FS extends ClientSocket {
  sent: string[];
  closed: boolean;
  open(): void;
  emit(d: unknown): void;
  closeWith(code: number, reason?: string): void;
}
function fakeSocket(): FS {
  const s: FS = {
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
    emit(d: unknown) {
      s.onmessage?.({
        data: typeof d === 'string' ? d : JSON.stringify(d),
      } as MessageEvent);
    },
    closeWith(code: number, reason?: string) {
      s.readyState = 3;
      s.onclose?.({ code, reason } as CloseEvent);
    },
  };
  return s;
}

function timersKit() {
  const timers: Array<{
    id: number;
    cb: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let n = 1;
  return {
    timers,
    setTimer: (cb: () => void, ms: number) => {
      const id = n++;
      timers.push({ id, cb, ms, cleared: false });
      return id;
    },
    clearTimer: (id: unknown) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    active: () => timers.filter((t) => !t.cleared),
    fire(ms: number) {
      const t = timers.find((x) => !x.cleared && x.ms === ms);
      if (!t) throw new Error(`no active timer ${ms}`);
      t.cleared = true;
      t.cb();
    },
  };
}

function clientSetup() {
  const k = timersKit();
  const sockets: FS[] = [];
  const handlers = {
    onState: vi.fn(),
    onProject: vi.fn(),
    onAuthError: vi.fn(),
    onConnectFailed: vi.fn(),
    onReconnect: vi.fn(),
  };
  const client = createCentrifugoClient({
    handlers,
    makeSocket: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    setTimer: k.setTimer,
    clearTimer: k.clearTimer,
    random: () => 0.5,
  });
  const ack = (connect: Record<string, unknown> = {}) => {
    client.connect(URL0, 'jwt');
    const s = sockets.at(-1)!;
    s.open();
    s.emit({ id: 1, connect });
    return s;
  };
  return { client, sockets, handlers, k, ack };
}

describe('T5a tester edge: client close codes after ack', () => {
  const table: Array<
    [number, string | undefined, 'reconnect' | 'fail' | 'auth']
  > = [
    [1000, undefined, 'reconnect'],
    [1006, undefined, 'reconnect'],
    [1015, undefined, 'reconnect'],
    [1016, undefined, 'fail'],
    [999, undefined, 'fail'],
    [2999, undefined, 'fail'],
    [3000, undefined, 'reconnect'],
    [3499, undefined, 'reconnect'],
    [3500, undefined, 'auth'],
    [3501, undefined, 'fail'],
    [3999, undefined, 'fail'],
    [4000, undefined, 'reconnect'],
    [4499, undefined, 'reconnect'],
    [4500, undefined, 'fail'],
    [0, undefined, 'fail'],
    [3000, '{"reconnect":false}', 'fail'],
    [3501, '{"reconnect":true}', 'reconnect'],
    [3000, 'not json', 'reconnect'],
    [3000, '{"reconnect":"no"}', 'reconnect'],
    [3501, '{"reconnect":"no"}', 'fail'],
    [3000, '[]', 'reconnect'],
    [109, undefined, 'auth'],
    [101, '{"reconnect":true}', 'auth'],
  ];
  for (const [code, reason, want] of table) {
    it(`close ${code} reason=${reason ?? '-'} -> ${want}`, () => {
      const t = clientSetup();
      const s = t.ack({ ping: 25 });
      s.closeWith(code, reason);
      expect(t.handlers.onAuthError).toHaveBeenCalledTimes(
        want === 'auth' ? 1 : 0,
      );
      expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(
        want === 'fail' ? 1 : 0,
      );
      const pending = t.k.active().filter((x) => x.ms === 15_000).length;
      expect(pending).toBe(want === 'reconnect' ? 1 : 0);
      expect(t.handlers.onReconnect).not.toHaveBeenCalled();
      t.client.close();
    });
  }
  it('disconnect frame {} (no code) is terminal, pre-ack disconnect fails once', () => {
    const t = clientSetup();
    const s = t.ack();
    s.emit({ disconnect: {} });
    expect(t.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    const u = clientSetup();
    u.client.connect(URL0, 'jwt');
    u.sockets[0]!.open();
    u.sockets[0]!.emit({ disconnect: { code: 3000 } });
    expect(u.handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(u.k.active().filter((x) => x.ms === 15_000)).toHaveLength(0);
  });
});

describe('T5a tester edge: client lifecycle', () => {
  it('close() while the reconnect jitter is pending: onReconnect never fires', () => {
    const t = clientSetup();
    const s = t.ack();
    s.closeWith(1006);
    expect(t.k.active()).toHaveLength(1);
    t.client.close();
    expect(t.k.active()).toHaveLength(0);
    expect(t.handlers.onReconnect).not.toHaveBeenCalled();
  });

  it('close() before ack: late open/ack/close from the old socket are inert, no handler fires', () => {
    const t = clientSetup();
    t.client.connect(URL0, 'jwt');
    const s = t.sockets[0]!;
    t.client.close();
    s.open();
    s.emit({ id: 1, connect: {} });
    s.closeWith(1006);
    expect(s.sent).toEqual([]);
    for (const h of Object.values(t.handlers)) expect(h).not.toHaveBeenCalled();
    expect(t.k.active()).toHaveLength(0);
  });

  it('connect() after close() is a no-op (client is one-shot)', () => {
    const t = clientSetup();
    t.client.close();
    t.client.connect(URL0, 'jwt');
    expect(t.sockets).toHaveLength(0);
  });

  it('re-connect() supersedes the old socket: its late frames and close are ignored', () => {
    const t = clientSetup();
    const s1 = t.ack();
    t.client.connect(URL0, 'jwt-2');
    const s2 = t.sockets[1]!;
    expect(s1.closed).toBe(true);
    s1.emit({
      push: {
        channel: 'sdk:x',
        pub: { data: { type: 'state', payload: { ts: 1 } } },
      },
    });
    s1.closeWith(1006);
    expect(t.handlers.onState).not.toHaveBeenCalled();
    expect(t.k.active().filter((x) => x.ms === 15_000)).toHaveLength(0);
    s2.open();
    expect(JSON.parse(s2.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-2' },
    });
  });

  it('idle timeout then a stale socket close does not double-schedule the reconnect', () => {
    const t = clientSetup();
    const s = t.ack({ ping: 25 });
    t.k.fire(55_000);
    expect(t.k.active().filter((x) => x.ms === 15_000)).toHaveLength(1);
    s.closeWith(1006);
    expect(t.k.active().filter((x) => x.ms === 15_000)).toHaveLength(1);
  });

  it('connect timeout is cleared by the ack (5 s later nothing fails)', () => {
    const t = clientSetup();
    t.ack();
    expect(t.k.active().some((x) => x.ms === 5_000)).toBe(false);
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
  });

  it('second connect ack is ignored (idle timer not re-armed with another ping)', () => {
    const t = clientSetup();
    const s = t.ack({ ping: 25 });
    s.emit({ id: 1, connect: { ping: 1 } });
    expect(t.k.active().some((x) => x.ms === 7_000)).toBe(false);
    expect(t.k.active().some((x) => x.ms === 55_000)).toBe(true);
  });

  it('frame batch stops at a disconnect: later frames of the same message are not applied', () => {
    const t = clientSetup();
    const s = t.ack();
    const push = JSON.stringify({
      push: {
        channel: 'sdk:x',
        pub: { data: { type: 'state', payload: { ts: 2 } } },
      },
    });
    s.emit(`${JSON.stringify({ disconnect: { code: 3500 } })}\n${push}`);
    expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
    expect(t.handlers.onState).not.toHaveBeenCalled();
  });

  it('push shape guards: array payload, non-string type, unknown channel, missing data are dropped', () => {
    const t = clientSetup();
    const s = t.ack();
    const p = (channel: unknown, data: unknown) =>
      s.emit({ push: { channel, pub: { data } } });
    p('sdk:x', { type: 'state', payload: [] });
    p('sdk:x', { type: 1, payload: {} });
    p('other:x', { type: 'state', payload: {} });
    p('sdk:x', null);
    p('sdk:x', 'str');
    s.emit({ push: { channel: 'sdk:x' } });
    s.emit({ push: { pub: { data: { type: 'state', payload: {} } } } });
    expect(t.handlers.onState).not.toHaveBeenCalled();
    expect(t.handlers.onProject).not.toHaveBeenCalled();
    p('sdk-p:x', { type: 'kill', payload: { experienceIds: [1] } });
    p('sdk:x', { type: 'state', payload: { ts: 1 } });
    expect(t.handlers.onProject).toHaveBeenCalledTimes(1);
    expect(t.handlers.onState).toHaveBeenCalledTimes(1);
  });

  it('binary / non-JSON / non-object frames do not throw and do not count as activity-breaking', () => {
    const t = clientSetup();
    const s = t.ack();
    expect(() => {
      s.onmessage?.({ data: new ArrayBuffer(4) } as MessageEvent);
      s.emit('not json');
      s.emit('[]');
      s.emit('42');
      s.emit('null');
      s.emit('\n\n');
    }).not.toThrow();
    expect(t.handlers.onConnectFailed).not.toHaveBeenCalled();
  });

  it('refresh while disconnected sends nothing but keeps the new token; refresh error id mismatch ignored', () => {
    const t = clientSetup();
    const s = t.ack();
    s.closeWith(1006);
    t.client.refresh('jwt-new');
    expect(t.client.token).toBe('jwt-new');
    expect(s.sent).toHaveLength(1);
  });

  it('OBS two overlapping refreshes: an error reply for the FIRST is ignored (only the latest id is tracked)', () => {
    const t = clientSetup();
    const s = t.ack();
    t.client.refresh('a');
    t.client.refresh('b');
    s.emit({ id: 2, error: { code: 109 } });
    expect(t.handlers.onAuthError).toHaveBeenCalledTimes(0);
    s.emit({ id: 3, error: { code: 109 } });
    expect(t.handlers.onAuthError).toHaveBeenCalledTimes(1);
  });

  it('bounded reconnect: first retry cap 1 s, 3 consecutive pre-ack failures call onConnectFailed(true)', () => {
    const k = timersKit();
    const sockets: FS[] = [];
    const delays: number[] = [];
    const handlers = {
      onState: vi.fn(),
      onProject: vi.fn(),
      onAuthError: vi.fn(),
      onConnectFailed: vi.fn(),
      onReconnect: vi.fn(),
    };
    const client = createCentrifugoClient({
      handlers,
      makeSocket: () => {
        const s = fakeSocket();
        sockets.push(s);
        return s;
      },
      setTimer: (cb, ms) => {
        delays.push(ms);
        return k.setTimer(cb, ms);
      },
      clearTimer: k.clearTimer,
      random: () => 0.999999,
    });
    client.connect(URL0, 'j');
    sockets[0]!.open();
    sockets[0]!.emit({ id: 1, connect: {} });
    sockets[0]!.closeWith(1006);
    for (let i = 0; i < 10; i++) {
      const t = k.timers.find((x) => !x.cleared && x.ms !== 5_000);
      if (!t) break;
      t.cleared = true;
      t.cb();
      sockets.at(-1)!.open();
      sockets.at(-1)!.closeWith(1006);
    }
    const reconnectDelays = delays.filter((d) => d !== 5_000);
    // first jitter cap 0-30 s, then retry caps 1 s and 2 s (full jitter)
    expect(reconnectDelays).toHaveLength(3);
    expect(reconnectDelays[0]).toBeLessThanOrEqual(30_000);
    expect(reconnectDelays[1]).toBeLessThanOrEqual(1_000);
    expect(reconnectDelays[2]).toBeLessThanOrEqual(2_000);
    expect(handlers.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(handlers.onConnectFailed).toHaveBeenCalledWith(true);
    expect(handlers.onReconnect).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(4);
  });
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

function streamBase(fetchImpl: typeof fetch) {
  const store = createStore({ onWarn: () => {} });
  store.set('ids', { profileId: 'p', sessionId: 's' });
  const k = timersKit();
  const sockets: FS[] = [];
  const streams: unknown[] = [];
  const deps = {
    api: 'https://api.test',
    clientToken: SHORT,
    store,
    fetchImpl,
    now: () => NOW,
    random: () => 0.5,
    makeSocket: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    makeStream: (url: string) => {
      streams.push(url);
      return {
        readyState: 1,
        close() {},
        addEventListener() {},
        onerror: null,
      };
    },
    setTimer: k.setTimer,
    clearTimer: k.clearTimer,
  };
  return { store, sockets, streams, k, deps };
}

describe('T5a tester edge: stream with a WebSocket', () => {
  it('stop() while the reconnect jitter is pending: no resync handshake, no new socket', async () => {
    const f = vi.fn().mockResolvedValue(new Response(JSON.stringify(reply())));
    const t = streamBase(f as unknown as typeof fetch);
    const h = startSession(t.deps as never);
    await flush();
    t.sockets[0]!.open();
    t.sockets[0]!.emit({ id: 1, connect: {} });
    t.sockets[0]!.closeWith(1006);
    h.stop();
    expect(t.k.active()).toHaveLength(0);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
  });

  it('expiry renewal fires while the socket is down (jitter pending): the single resync happens after reconnect ack', async () => {
    const f = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              reply({
                stream: { url: URL0, token: `jwt-${f.mock.calls.length}` },
              }),
            ),
          ),
        ),
      );
    const t = streamBase(f as unknown as typeof fetch);
    const h = startSession(t.deps as never);
    await flush();
    t.sockets[0]!.open();
    t.sockets[0]!.emit({ id: 1, connect: {} });
    t.sockets[0]!.closeWith(1006);
    t.k.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
    t.k.fire(15_000);
    await flush();
    // M1/L4: no handshake until the socket is back; token reused.
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    expect(JSON.parse(t.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
    });
    t.sockets[1]!.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    // exactly one resync handshake after ack
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    expect(JSON.parse(t.sockets[1]!.sent.at(-1)!)).toMatchObject({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    h.stop();
  });

  it('expiry renewal still in flight when the jitter fires: socket still reconnects', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const f = vi.fn().mockImplementation(async () => {
      n += 1;
      if (n === 2) await gate;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = streamBase(f as unknown as typeof fetch);
    const h = startSession(t.deps as never);
    await flush();
    const s0 = t.sockets[0]!;
    s0.open();
    s0.emit({ id: 1, connect: {} });
    // renewal starts while connected and stalls in flight
    t.k.fire(570_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    // socket drops while the renewal is in flight
    s0.closeWith(1006);
    t.k.fire(15_000);
    await flush();
    expect(t.sockets).toHaveLength(2);
    const s1 = t.sockets[1]!;
    s1.open();
    s1.emit({ id: 1, connect: {} });
    await flush();
    // the reconnect ack triggers a fresh resync (n = 3, answers at once)
    expect(f).toHaveBeenCalledTimes(3);
    release();
    await flush();
    await flush();
    expect(t.sockets).toHaveLength(2);
    h.stop();
  });

  it('resync handshake failure while reconnecting: falls to polling, socket closed, no SSE', async () => {
    let n = 0;
    const f = vi.fn().mockImplementation(async () => {
      n += 1;
      if (n === 1) return new Response(JSON.stringify(reply()));
      throw new Error('net');
    });
    const t = streamBase(f as unknown as typeof fetch);
    const h = startSession(t.deps as never);
    await flush();
    t.sockets[0]!.open();
    t.sockets[0]!.emit({ id: 1, connect: {} });
    t.sockets[0]!.closeWith(1006);
    t.k.fire(15_000);
    await flush();
    expect(t.sockets).toHaveLength(2);
    const s1 = t.sockets[1]!;
    s1.open();
    s1.emit({ id: 1, connect: {} });
    await flush();
    await flush();
    expect(t.sockets).toHaveLength(2);
    expect(s1.closed).toBe(true);
    expect(t.k.active().some((x) => x.ms === 60_000)).toBe(true);
    expect(t.streams).toHaveLength(0);
    h.stop();
  });

  it('auth close (3500) after ack on a fresh token backs off, then retries with a new handshake and socket', async () => {
    let n = 0;
    const f = vi.fn().mockImplementation(async () => {
      n += 1;
      return new Response(
        JSON.stringify(reply({ stream: { url: URL0, token: `jwt-${n}` } })),
      );
    });
    const t = streamBase(f as unknown as typeof fetch);
    const h = startSession(t.deps as never);
    await flush();
    t.sockets[0]!.open();
    t.sockets[0]!.emit({ id: 1, connect: {} });
    t.sockets[0]!.closeWith(3500);
    await flush();
    // M2: fresh-token auth error -> jittered backoff (5 s start -> 2_500 at random 0.5)
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.k.active().map((x) => x.ms)).toEqual([2_500]);
    t.k.fire(2_500);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1]!.open();
    expect(JSON.parse(t.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-2' },
    });
    h.stop();
  });
});
