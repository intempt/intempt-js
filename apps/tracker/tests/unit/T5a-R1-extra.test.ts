import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSession } from '../../src/modification/stream.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import { resetTargetingRuntime } from '../../src/modification/targetingRuntime.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import type { ClientSocket } from '../../src/modification/centrifugoClient.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const T0 = 1_000_000;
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

const reply = (n: number) => ({
  token: 'sess',
  expiresAt: new Date(T0 + 600_000).toISOString(),
  segments: [],
  assignments: [],
  stream: { url: URL0, token: `jwt-${n}` },
});
const flush = () => new Promise((r) => setTimeout(r, 0));

function kit(opts: { throwAfter?: number } = {}) {
  let clock = T0;
  const timers: Array<{
    id: number;
    cb: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let n = 1;
  const sockets: FS[] = [];
  const sses: Array<{ url: string; closed: boolean }> = [];
  const f = vi
    .fn()
    .mockImplementation(
      async () => new Response(JSON.stringify(reply(f.mock.calls.length))),
    );
  const store = createStore({ onWarn: () => {} });
  store.set('ids', { profileId: 'p', sessionId: 's' });
  const deps = {
    api: 'https://api.test',
    clientToken: SHORT,
    store,
    fetchImpl: f as unknown as typeof fetch,
    now: () => clock,
    random: () => 0.6,
    makeSocket: () => {
      if (opts.throwAfter !== undefined && sockets.length >= opts.throwAfter) {
        sockets.push(fakeSocket());
        throw new DOMException('blocked', 'SecurityError');
      }
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    makeStream: (url: string) => {
      const s = {
        url,
        closed: false,
        readyState: 1,
        close() {
          s.closed = true;
        },
        addEventListener() {},
        onerror: null,
      };
      sses.push(s);
      return s;
    },
    setTimer: (cb: () => void, ms: number) => {
      const id = n++;
      timers.push({ id, cb, ms, cleared: false });
      return id;
    },
    clearTimer: (id: unknown) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };
  const active = () => timers.filter((t) => !t.cleared && t.ms !== 5_000);
  const fireNext = () => {
    const t = [...active()].sort((a, b) => a.ms - b.ms)[0];
    if (!t) throw new Error('no timer');
    t.cleared = true;
    t.cb();
    return t.ms;
  };
  return {
    f,
    deps,
    sockets,
    sses,
    timers,
    active,
    fireNext,
    advance: (ms: number) => (clock += ms),
    store,
  };
}

async function up(k: ReturnType<typeof kit>) {
  const h = startSession(k.deps as never);
  await flush();
  k.sockets[0]!.open();
  k.sockets[0]!.emit({ id: 1, connect: {} });
  return h;
}

describe('T5a-R1 tester: refused reconnect -> SSE, no handshake per retry', () => {
  it('3 refused attempts (pre-ack close): SSE opened, 1 handshake total, delays 18000/600/1200, WS retry then ONE handshake', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      delays.push(k.fireNext());
      k.sockets.at(-1)!.closeWith(1006);
    }
    await flush();
    expect(delays).toEqual([18_000, 600, 1_200]);
    expect(k.sockets).toHaveLength(4);
    expect(k.f).toHaveBeenCalledTimes(1);
    expect(k.sses).toHaveLength(1);
    expect(k.sses[0]!.url).toBe('https://api.test/stream');
    const wsRetry = k.active();
    expect(wsRetry).toHaveLength(1);
    expect(wsRetry[0]!.ms).toBe(3_000);
    k.fireNext();
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.sockets).toHaveLength(5);
    expect(k.sses[0]!.closed).toBe(true);
    h.stop();
  });

  it('every refused retry reuses the stored url and the held token (frame on open), never /handshake', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    k.fireNext();
    k.sockets[1]!.open();
    expect(JSON.parse(k.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
    });
    k.sockets[1]!.closeWith(1006);
    k.fireNext();
    k.sockets[2]!.open();
    expect(JSON.parse(k.sockets[2]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
    });
    expect(k.f).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('refusal via onerror and via socket constructor throwing counts the same (3 -> SSE, 1 handshake)', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    k.fireNext();
    k.sockets[1]!.onerror?.(new Event('error'));
    k.fireNext();
    k.sockets[2]!.onerror?.(new Event('error'));
    k.fireNext();
    k.sockets[3]!.onerror?.(new Event('error'));
    await flush();
    expect(k.sses).toHaveLength(1);
    expect(k.f).toHaveBeenCalledTimes(1);
    h.stop();

    const t = kit({ throwAfter: 1 });
    const h2 = await up(t);
    t.sockets[0]!.closeWith(1006);
    t.fireNext();
    t.fireNext();
    t.fireNext();
    await flush();
    expect(t.sses).toHaveLength(1);
    expect(t.f).toHaveBeenCalledTimes(1);
    h2.stop();
  });

  it('30 s window: 2 refusals spanning 31 s fall back to SSE without a third attempt', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    k.advance(18_000);
    k.fireNext();
    k.sockets[1]!.closeWith(1006);
    k.advance(13_000);
    k.fireNext();
    await flush();
    expect(k.sockets).toHaveLength(2);
    expect(k.sses).toHaveLength(1);
    expect(k.f).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('a reconnect ack runs exactly ONE resync handshake, with in-band refresh not a new socket', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    k.fireNext();
    k.sockets[1]!.open();
    k.sockets[1]!.emit({ id: 1, connect: {} });
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.sockets).toHaveLength(2);
    expect(k.sses).toHaveLength(0);
    expect(
      k.sockets[1]!.sent.map((x) => JSON.parse(x)).some(
        (x) => x.refresh?.token === 'jwt-2',
      ),
    ).toBe(true);
    h.stop();
  });

  it('ack between refusals resets the counters: 2 refusals, ack, 2 refusals -> still no SSE', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(1006);
    k.fireNext();
    k.sockets[1]!.closeWith(1006);
    k.fireNext();
    k.sockets[2]!.open();
    k.sockets[2]!.emit({ id: 1, connect: {} });
    await flush();
    k.sockets[2]!.closeWith(1006);
    k.fireNext();
    k.sockets[3]!.closeWith(1006);
    k.fireNext();
    await flush();
    expect(k.sses).toHaveLength(0);
    expect(k.sockets).toHaveLength(5);
    h.stop();
  });
});

describe('T5a-R1 tester: auth error within 30 s of a fresh token', () => {
  it('3 fresh auth closes: backoff (no immediate handshake) x2, then SSE + WS retry; handshakes = 3', async () => {
    const k = kit();
    const h = await up(k);
    k.advance(10_000);
    k.sockets[0]!.closeWith(3500);
    await flush();
    expect(k.f).toHaveBeenCalledTimes(1);
    expect(k.active().map((t) => t.ms)).toEqual([3_000]);
    k.fireNext();
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.sockets).toHaveLength(2);
    k.sockets[1]!.open();
    k.sockets[1]!.emit({ id: 1, error: { code: 109 } });
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.active().map((t) => t.ms)).toEqual([6_000]);
    k.fireNext();
    await flush();
    expect(k.f).toHaveBeenCalledTimes(3);
    k.sockets[2]!.open();
    k.sockets[2]!.emit({ id: 1, error: { code: 109 } });
    await flush();
    expect(k.sses).toHaveLength(1);
    expect(k.f).toHaveBeenCalledTimes(3);
    expect(k.active().length).toBe(1);
    h.stop();
  });

  it('auth after the 30 s fresh window: immediate re-handshake, no backoff, no SSE', async () => {
    const k = kit();
    const h = await up(k);
    k.advance(31_000);
    k.sockets[0]!.closeWith(3500);
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.sockets).toHaveLength(2);
    expect(k.sses).toHaveLength(0);
    h.stop();
  });

  it('an ack between auth failures resets the strikes (auth, ack, auth, auth -> no SSE)', async () => {
    const k = kit();
    const h = await up(k);
    k.sockets[0]!.closeWith(3500);
    k.fireNext();
    await flush();
    k.sockets[1]!.open();
    k.sockets[1]!.emit({ id: 1, connect: {} });
    k.sockets[1]!.closeWith(3500);
    k.fireNext();
    await flush();
    k.sockets[2]!.open();
    k.sockets[2]!.emit({ id: 1, error: { code: 109 } });
    await flush();
    expect(k.sses).toHaveLength(0);
    h.stop();
  });

  it('auth error during a reconnect attempt (expired held token) re-handshakes once and opens a new socket with the fresh token', async () => {
    const k = kit();
    const h = await up(k);
    k.advance(120_000);
    k.sockets[0]!.closeWith(1006);
    k.fireNext();
    k.sockets[1]!.open();
    k.sockets[1]!.emit({ id: 1, error: { code: 109 } });
    await flush();
    expect(k.f).toHaveBeenCalledTimes(2);
    expect(k.sockets).toHaveLength(3);
    k.sockets[2]!.open();
    expect(JSON.parse(k.sockets[2]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-2' },
    });
    expect(k.sses).toHaveLength(0);
    h.stop();
  });

  it('stop() during auth backoff and during the WS-retry wait leaves no timers and no handshake', async () => {
    const k = kit();
    const h = await up(k);
    k.advance(1_000);
    k.sockets[0]!.closeWith(3500);
    h.stop();
    expect(k.active()).toHaveLength(0);
    await flush();
    expect(k.f).toHaveBeenCalledTimes(1);
  });
});
