import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTabLeader,
  type BroadcastChannelLike,
  type RelayMessage,
  type TabRole,
} from '../../src/modification/tabLeader.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

interface FakeChannel extends BroadcastChannelLike {
  name: string;
  posted: unknown[];
  closed: boolean;
  deliver(data: unknown): void;
}

function makeChannels() {
  const groups = new Map<string, Set<FakeChannel>>();
  const names: string[] = [];
  const created: FakeChannel[] = [];
  const channelFactory = (name: string): BroadcastChannelLike => {
    names.push(name);
    const ch: FakeChannel = {
      name,
      posted: [],
      closed: false,
      onmessage: null,
      postMessage(data: unknown) {
        if (ch.closed) return;
        ch.posted.push(data);
        for (const other of groups.get(name) ?? []) {
          if (other === ch || other.closed) continue;
          other.onmessage?.({ data } as MessageEvent);
        }
      },
      close() {
        ch.closed = true;
        ch.onmessage = null;
        groups.get(name)?.delete(ch);
      },
      deliver(data: unknown) {
        ch.onmessage?.({ data } as MessageEvent);
      },
    };
    let group = groups.get(name);
    if (!group) {
      group = new Set();
      groups.set(name, group);
    }
    group.add(ch);
    created.push(ch);
    return ch;
  };
  return { channelFactory, names, created };
}

function makeLocks() {
  type Waiting = {
    name: string;
    cb: (lock?: unknown) => unknown;
    options: Record<string, unknown>;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  };
  let busy = false;
  const waiting: Waiting[] = [];
  const requests: Array<{ name: string; options: Record<string, unknown> }> =
    [];
  const start = (w: Waiting) => {
    busy = true;
    Promise.resolve()
      .then(() => w.cb({ name: w.name, mode: 'exclusive' }))
      .then(
        (v) => {
          busy = false;
          w.resolve(v);
          drain();
        },
        (e) => {
          busy = false;
          w.reject(e);
          drain();
        },
      );
  };
  const drain = () => {
    while (!busy && waiting.length > 0) {
      const w = waiting.shift()!;
      const signal = w.options.signal as AbortSignal | undefined;
      if (signal?.aborted) {
        w.reject(new DOMException('aborted', 'AbortError'));
        continue;
      }
      start(w);
      return;
    }
  };
  const request = (name: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    const options = (
      typeof optionsOrCb === 'function' ? {} : (optionsOrCb ?? {})
    ) as Record<string, unknown>;
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (
      lock?: unknown,
    ) => unknown;
    requests.push({ name, options });
    return new Promise((resolve, reject) => {
      const w: Waiting = { name, cb, options, resolve, reject };
      if (options.ifAvailable) {
        if (busy) {
          Promise.resolve().then(() => {
            w.cb(null);
            w.resolve(undefined);
          });
          return;
        }
        start(w);
        return;
      }
      const signal = options.signal as AbortSignal | undefined;
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => {
          const i = waiting.indexOf(w);
          if (i >= 0) {
            waiting.splice(i, 1);
            reject(new DOMException('aborted', 'AbortError'));
          }
        });
      }
      waiting.push(w);
      drain();
    });
  };
  return {
    locks: { request } as unknown as LockManager,
    requests,
    get busy() {
      return busy;
    },
  };
}

interface FakeWindow {
  listeners: Map<string, Set<(e: Event) => void>>;
  addEventListener(type: string, cb: (e: Event) => void): void;
  removeEventListener(type: string, cb: (e: Event) => void): void;
  dispatch(type: string, props?: Record<string, unknown>): void;
}

function makeWindow(): FakeWindow {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  return {
    listeners,
    addEventListener(type, cb) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type, props = {}) {
      const ev = { type, ...props } as unknown as Event;
      for (const cb of [...(listeners.get(type) ?? [])]) cb(ev);
    },
  };
}

function win(w: FakeWindow): Window {
  return w as unknown as Window;
}

describe('tabLeader', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('standalone when Web Locks or BroadcastChannel is missing', async () => {
    const net = makeChannels();
    const roles: TabRole[] = [];
    const noLocks = createTabLeader({
      clientToken: SHORT,
      locks: null,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    noLocks.onRole((r) => roles.push(r));
    expect(await noLocks.start()).toBe('standalone');
    expect(noLocks.role()).toBe('standalone');
    expect(roles).toEqual(['standalone']);
    expect(net.names).toEqual([]);
    expect(() =>
      noLocks.publish({ kind: 'state', payload: { ts: 1 } }),
    ).not.toThrow();
    noLocks.stop();

    const locks = makeLocks();
    const noChannel = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: () => null,
      win: win(makeWindow()),
    });
    expect(await noChannel.start()).toBe('standalone');
    expect(locks.requests).toEqual([]);
    noChannel.publish({ kind: 'sync' });
    noChannel.stop();

    const throwing = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: () => {
        throw new Error('blocked');
      },
      win: win(makeWindow()),
    });
    expect(await throwing.start()).toBe('standalone');
    expect(locks.requests).toEqual([]);
    throwing.stop();

    const rejecting = {
      request: () =>
        Promise.reject(new DOMException('denied', 'SecurityError')),
    } as unknown as LockManager;
    const rejected = createTabLeader({
      clientToken: SHORT,
      locks: rejecting,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    expect(await rejected.start()).toBe('standalone');
    expect(net.created.at(-1)!.closed).toBe(true);
    rejected.stop();
  });

  it('lock and channel name scoped by source token only', async () => {
    const locksA = makeLocks();
    const locksB = makeLocks();
    const netA = makeChannels();
    const netB = makeChannels();
    const a = createTabLeader({
      clientToken: 'src1',
      locks: locksA.locks,
      channelFactory: netA.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: 'src2',
      locks: locksB.locks,
      channelFactory: netB.channelFactory,
      win: win(makeWindow()),
    });
    await a.start();
    await b.start();
    expect(locksA.requests[0]!.name).toBe('intempt:stream:v2:src1');
    expect(locksB.requests[0]!.name).toBe('intempt:stream:v2:src2');
    expect(netA.names).toEqual(['intempt:stream:v2:src1']);
    expect(netB.names).toEqual(['intempt:stream:v2:src2']);

    a.publish({ kind: 'state', payload: { ts: 1, segments: [1] } });
    a.publish({
      kind: 'source',
      type: 'kill',
      payload: { experienceIds: ['e1'] },
    });
    a.publish({ kind: 'sync' });
    const wire = JSON.stringify(netA.created.flatMap((c) => c.posted));
    expect(wire).not.toContain('jwt-');
    expect(wire).not.toContain('sess');
    expect(wire).not.toContain('wss://');
    expect(wire).not.toContain('Authorization');
    expect(wire).not.toContain('product');
    a.stop();
    b.stop();
  });

  it('ifAvailableNullCallbackStaysFollower', async () => {
    const net = makeChannels();
    const pending: Array<() => void> = [];
    const locks = {
      request(name: string, optionsOrCb: unknown, maybeCb?: unknown) {
        void name;
        const options = (
          typeof optionsOrCb === 'function' ? {} : (optionsOrCb ?? {})
        ) as Record<string, unknown>;
        const cb = (
          typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
        ) as (lock: unknown) => unknown;
        if (options.ifAvailable) {
          return Promise.resolve().then(() => {
            cb(null);
          });
        }
        pending.push(() => cb({ name: 'lock', mode: 'exclusive' }));
        return new Promise<void>(() => {});
      },
    } as unknown as LockManager;
    const roles: TabRole[] = [];
    const leader = createTabLeader({
      clientToken: SHORT,
      locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    leader.onRole((r) => roles.push(r));

    expect(await leader.start()).toBe('follower');
    expect(leader.role()).toBe('follower');
    expect(roles).toEqual(['follower']);
    expect(net.created).toHaveLength(1);
    const ch = net.created[0]!;
    expect(ch.posted).toContainEqual({ v: 1, k: 'hello' });
    const before = ch.posted.length;
    leader.publish({ kind: 'state', payload: { ts: 1 } });
    expect(ch.posted).toHaveLength(before);
    expect(pending).toHaveLength(1);
    leader.stop();
  });

  it('first tab becomes leader, second follower; only leader publishes', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const aRoles: TabRole[] = [];
    const bRoles: TabRole[] = [];
    a.onRole((r) => aRoles.push(r));
    b.onRole((r) => bRoles.push(r));
    expect(await a.start()).toBe('leader');
    expect(await b.start()).toBe('follower');
    expect(aRoles).toEqual(['leader']);
    expect(bRoles).toEqual(['follower']);
    expect(a.role()).toBe('leader');
    expect(b.role()).toBe('follower');

    const bMsgs: RelayMessage[] = [];
    b.onMessage((m) => bMsgs.push(m));
    const aChannel = net.created.at(0)!;
    const bChannel = net.created.at(1)!;
    const bCount = bChannel.posted.length;
    b.publish({ kind: 'sync' });
    expect(bChannel.posted.length).toBe(bCount);

    a.publish({ kind: 'state', payload: { ts: 5 } });
    expect(bMsgs).toEqual([{ kind: 'state', payload: { ts: 5 } }]);
    expect(
      aChannel.posted.find((m) => (m as { k?: string }).k === 'state'),
    ).toEqual({ v: 1, k: 'state', p: { ts: 5 } });
    a.stop();
    b.stop();
  });

  it('follower receives relayed state/source and ignores invalid messages', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    await a.start();
    await b.start();
    const bMsgs: RelayMessage[] = [];
    b.onMessage((m) => bMsgs.push(m));

    a.publish({ kind: 'state', payload: { ts: 1 } });
    a.publish({
      kind: 'source',
      type: 'kill',
      payload: { experienceIds: ['e1'] },
    });
    expect(bMsgs).toEqual([
      { kind: 'state', payload: { ts: 1 } },
      { kind: 'source', type: 'kill', payload: { experienceIds: ['e1'] } },
    ]);

    const bChannel = net.created.at(1)!;
    const before = bMsgs.length;
    bChannel.deliver('{not json');
    bChannel.deliver({ v: 2, k: 'state', p: { ts: 1 } });
    bChannel.deliver({ v: 1, k: 'nope', p: {} });
    bChannel.deliver({ v: 1, k: 'state' });
    bChannel.deliver({ v: 1, k: 'state', p: 'bad' });
    bChannel.deliver({
      v: 1,
      k: 'source',
      t: 'bogus',
      p: { experienceIds: ['e1'] },
    });
    bChannel.deliver({ v: 1, k: 'source', t: 'kill' });
    bChannel.deliver({ v: 1, k: 'source', t: 'kill', p: 'bad' });
    bChannel.deliver({ v: 1, k: 'sync', r: 'x' });
    expect(bMsgs.length).toBe(before);

    const other = net.channelFactory('intempt:stream:other');
    other.postMessage({ v: 1, k: 'state', p: { ts: 99 } });
    expect(bMsgs.length).toBe(before);
    other.close();
    a.stop();
    b.stop();
  });

  it('leader stop/release promotes exactly one queued follower', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const c = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    expect(await a.start()).toBe('leader');
    expect(await b.start()).toBe('follower');
    expect(await c.start()).toBe('follower');
    const bRoles: TabRole[] = [];
    const cRoles: TabRole[] = [];
    b.onRole((r) => bRoles.push(r));
    c.onRole((r) => cRoles.push(r));
    const aChannel = net.created.at(0)!;

    a.stop();
    await flush();
    expect(b.role()).toBe('leader');
    expect(c.role()).toBe('follower');
    expect(bRoles).toEqual(['leader']);
    expect(cRoles).toEqual([]);
    const posted = aChannel.posted.length;
    a.publish({ kind: 'state', payload: { ts: 2 } });
    expect(aChannel.posted.length).toBe(posted);

    const cMsgs: RelayMessage[] = [];
    c.onMessage((m) => cMsgs.push(m));
    b.publish({ kind: 'sync' });
    expect(cMsgs).toEqual([{ kind: 'sync' }]);
    b.stop();
    c.stop();
  });

  it('pagehide releases leadership and pageshow re-elects', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const winA = makeWindow();
    const winB = makeWindow();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(winA),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(winB),
    });
    expect(await a.start()).toBe('leader');
    expect(await b.start()).toBe('follower');
    const aChannel = net.created.at(0)!;

    winA.dispatch('pagehide');
    await flush();
    expect(aChannel.closed).toBe(true);
    expect(b.role()).toBe('leader');

    const aRoles: TabRole[] = [];
    a.onRole((r) => aRoles.push(r));
    winA.dispatch('pageshow', { persisted: true });
    await flush();
    expect(a.role()).toBe('follower');
    expect(aRoles).toContain('follower');

    b.stop();
    await flush();
    expect(a.role()).toBe('leader');
    expect(aRoles).toContain('leader');
    a.stop();
  });

  it('hello reply is marked as a reply', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const mk = () =>
      createTabLeader({
        clientToken: SHORT,
        locks: shared.locks,
        channelFactory: net.channelFactory,
        win: win(makeWindow()),
      });
    const a = mk();
    const b = mk();
    const c = mk();
    await a.start();
    await b.start();
    a.publish({ kind: 'sync' });
    const bMsgs: RelayMessage[] = [];
    const cMsgs: RelayMessage[] = [];
    b.onMessage((m) => bMsgs.push(m));
    c.onMessage((m) => cMsgs.push(m));
    await c.start();
    const aChannel = net.created.at(0)!;
    expect(aChannel.posted.at(-1)).toEqual({
      v: 1,
      k: 'sync',
      r: 1,
    });
    expect(bMsgs).toEqual([{ kind: 'sync', reply: true }]);
    expect(cMsgs).toEqual([{ kind: 'sync', reply: true }]);
    a.stop();
    b.stop();
    c.stop();
  });

  it('sync carries no mode', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    await a.start();
    a.publish({ kind: 'sync' });
    const wire = net.created.at(0)!.posted.at(-1) as Record<string, unknown>;
    expect(wire).toEqual({ v: 1, k: 'sync' });
    expect(wire).not.toHaveProperty('md');
    expect(wire).not.toHaveProperty('mode');
    a.stop();
  });

  it('stop before the lock grant releases the lock and reports no role', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const roles: TabRole[] = [];
    a.onRole((r) => roles.push(r));
    const started = a.start();
    a.stop();
    await flush();
    expect(shared.busy).toBe(false);
    expect(roles).toEqual([]);
    expect(await b.start()).toBe('leader');
    await started;
    b.stop();
  });

  it('pagehide before the lock grant releases the lock and reports no role', async () => {
    const shared = makeLocks();
    const net = makeChannels();
    const winA = makeWindow();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(winA),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: shared.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const roles: TabRole[] = [];
    a.onRole((r) => roles.push(r));
    const started = a.start();
    winA.dispatch('pagehide');
    await flush();
    expect(shared.busy).toBe(false);
    expect(roles).toEqual([]);
    expect(await b.start()).toBe('leader');
    await started;
    b.stop();
  });

  it('no liveness machinery: no timers, no steal, no heartbeat/term/ping on the channel', async () => {
    vi.useFakeTimers();
    const locks = makeLocks();
    const net = makeChannels();
    const before = vi.getTimerCount();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    await a.start();
    await b.start();
    a.publish({ kind: 'state', payload: { ts: 1 } });
    expect(vi.getTimerCount()).toBe(before);
    for (const req of locks.requests) {
      expect(req.options.mode).toBe('exclusive');
      expect(req.options).not.toHaveProperty('steal');
    }
    for (const msg of net.created.flatMap((c) => c.posted)) {
      const keys = Object.keys(msg as Record<string, unknown>);
      for (const bad of [
        'heartbeat',
        'leader',
        'ping',
        'pong',
        'term',
        'leaderId',
      ]) {
        expect(keys).not.toContain(bad);
        expect(JSON.stringify(msg)).not.toContain(bad);
      }
    }
    a.stop();
    b.stop();
  });

  it('stop clears listeners, lock and channel and never fires callbacks', async () => {
    vi.useFakeTimers();
    const locks = makeLocks();
    const net = makeChannels();
    const winA = makeWindow();
    const a = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: net.channelFactory,
      win: win(winA),
    });
    const b = createTabLeader({
      clientToken: SHORT,
      locks: locks.locks,
      channelFactory: net.channelFactory,
      win: win(makeWindow()),
    });
    await a.start();
    await b.start();
    const aRoles: TabRole[] = [];
    const aMsgs: RelayMessage[] = [];
    a.onRole((r) => aRoles.push(r));
    a.onMessage((m) => aMsgs.push(m));
    const aChannel = net.created.at(0)!;
    const bChannel = net.created.at(1)!;

    b.stop();
    await flush();
    const queued = locks.requests.find((r) => !r.options.ifAvailable);
    expect((queued!.options.signal as AbortSignal).aborted).toBe(true);
    expect(bChannel.closed).toBe(true);
    expect(locks.busy).toBe(true);

    a.stop();
    await flush();
    expect(aChannel.closed).toBe(true);
    expect(locks.busy).toBe(false);
    const aPosted = aChannel.posted.length;
    a.publish({ kind: 'sync' });
    expect(aChannel.posted.length).toBe(aPosted);
    const roleCount = aRoles.length;
    const bPosted = bChannel.posted.length;
    aChannel.deliver({ v: 1, k: 'state', p: { ts: 1 } });
    bChannel.deliver({ v: 1, k: 'state', p: { ts: 1 } });
    winA.dispatch('pagehide');
    winA.dispatch('pageshow', { persisted: true });
    vi.advanceTimersByTime(120_000);
    expect(aRoles.length).toBe(roleCount);
    expect(aMsgs).toEqual([]);
    expect(bChannel.posted.length).toBe(bPosted);
    vi.useRealTimers();
  });
});
