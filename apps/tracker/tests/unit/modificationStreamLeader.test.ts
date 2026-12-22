import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startSession,
  type StreamLike,
} from '../../src/modification/stream.ts';
import {
  createTabLeader,
  type BroadcastChannelLike,
  type RelayMessage,
  type TabLeader,
  type TabLeaderFactory,
  type TabRole,
} from '../../src/modification/tabLeader.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';
import {
  reconcile,
  resetTargetingRuntime,
} from '../../src/modification/targetingRuntime.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const NOW = 1_000_000;
const URL0 = 'wss://api.test/v1/connection/websocket';

afterEach(() => {
  resetTargetingRuntime();
  resetExposureDedupe();
  vi.useRealTimers();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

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

const reply = (n = 1, over: Record<string, unknown> = {}) => ({
  token: 'sess',
  expiresAt: expiresAt(600_000),
  segments: [],
  assignments: [],
  stream: { url: URL0, token: `jwt-${n}` },
  ...over,
});

function seqFetch(over: Record<number, Record<string, unknown>> = {}) {
  let i = 0;
  return vi.fn(async () => {
    const n = i + 1;
    const num = n;
    i++;
    const merged = { ...reply(num), ...(over[num - 1] ?? {}) };
    return new Response(JSON.stringify(merged));
  });
}

interface FakeTab {
  tab: TabLeader;
  role: TabRole;
  stopped: boolean;
  posted: RelayMessage[];
  messages: RelayMessage[];
  deliver(msg: RelayMessage): void;
  promote(): void;
  demote(): void;
}

function makeBus() {
  const tabs: FakeTab[] = [];
  const create = (initial: TabRole): FakeTab => {
    let stopped = false;
    let role = initial;
    const roleCbs = new Set<(r: TabRole) => void>();
    const msgCbs = new Set<(m: RelayMessage) => void>();
    const f = {} as FakeTab;
    f.role = initial;
    f.stopped = false;
    f.posted = [];
    f.messages = [];
    f.tab = {
      start: () => Promise.resolve(role),
      role: () => role,
      onRole(cb) {
        roleCbs.add(cb);
        return () => {
          roleCbs.delete(cb);
        };
      },
      onMessage(cb) {
        msgCbs.add(cb);
        return () => {
          msgCbs.delete(cb);
        };
      },
      publish(msg) {
        if (stopped || role !== 'leader') return;
        f.posted.push(msg);
        for (const other of tabs) {
          if (other !== f) other.deliver(msg);
        }
      },
      stop() {
        stopped = true;
        f.stopped = true;
        roleCbs.clear();
        msgCbs.clear();
      },
    };
    f.deliver = (msg) => {
      if (stopped) return;
      f.messages.push(msg);
      for (const cb of [...msgCbs]) cb(msg);
    };
    f.promote = () => {
      role = 'leader';
      f.role = 'leader';
      for (const cb of [...roleCbs]) cb('leader');
    };
    f.demote = () => {
      role = 'follower';
      f.role = 'follower';
      for (const cb of [...roleCbs]) cb('follower');
    };
    tabs.push(f);
    return f;
  };
  return { tabs, create };
}

function makeTab(
  ft: FakeTab | null,
  opts: {
    fetchImpl: typeof fetch;
    tabLeader?: TabLeaderFactory | null;
    productId?: ReturnType<typeof fakeProductId>;
    isOptedIn?: () => boolean;
    clock?: { now: number };
  },
) {
  const mem = new Map<string, string>();
  const storage = {
    get length() {
      return mem.size;
    },
    key: (i: number) => [...mem.keys()][i] ?? null,
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => mem.clear(),
  } as unknown as Storage;
  const store = createStore({ onWarn: () => {}, storage });
  store.set('ids', { profileId: 'p', sessionId: 's' });
  const sockets: FakeSocket[] = [];
  const streams: ReturnType<typeof fakeStream>[] = [];
  const timers: Array<{
    id: number;
    cb: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let nextId = 1;
  const productId = opts.productId ?? fakeProductId();
  const clock = opts.clock ?? { now: NOW };
  const active = () => timers.filter((t) => !t.cleared);
  const fire = (ms: number) => {
    const t = active().find((x) => x.ms === ms);
    if (!t) throw new Error(`no active timer ${ms}`);
    t.cleared = true;
    t.cb();
    return t;
  };
  const deps: Record<string, unknown> = {
    api: 'https://api.test',
    clientToken: SHORT,
    store,
    productId,
    fetchImpl: opts.fetchImpl,
    now: () => clock.now,
    random: () => 0.5,
    makeSocket: (url: string) => {
      const s = fakeSocket();
      s.url = url;
      sockets.push(s);
      return s;
    },
    makeStream: (url: string, o: { headers: Record<string, string> }) => {
      const s = fakeStream();
      s.url = url;
      s.headers = o?.headers;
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
  };
  if (opts.tabLeader !== undefined && opts.tabLeader !== null) {
    deps.tabLeader = opts.tabLeader;
  } else if (opts.tabLeader === undefined && ft) {
    deps.tabLeader = (() => ft.tab) as unknown as TabLeaderFactory;
  }
  if (opts.isOptedIn) deps.isOptedIn = opts.isOptedIn;
  return {
    store,
    sockets,
    streams,
    timers,
    active,
    fire,
    deps,
    productId,
    clock,
  };
}

function connect(
  sock: FakeSocket,
  token: string,
  connectReply: Record<string, unknown> = {},
) {
  sock.open();
  expect(JSON.parse(sock.sent[0]!)).toEqual({
    id: 1,
    connect: { token },
  });
  sock.emit({ id: 1, connect: connectReply });
}

const pushState = (sock: FakeSocket, payload: Record<string, unknown>) =>
  sock.emit({
    push: {
      channel: 'sdk:src1:p',
      pub: { data: { type: 'state', payload } },
    },
  });

const pushProject = (
  sock: FakeSocket,
  type: 'kill' | 'restore',
  payload: Record<string, unknown>,
) =>
  sock.emit({
    push: {
      channel: 'sdk-s:7',
      pub: { data: { type, payload } },
    },
  });

function makeCoordinatorEnv() {
  type Waiting = {
    name: string;
    cb: (lock?: unknown) => unknown;
    options: Record<string, unknown>;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  };
  let busy = false;
  const waiting: Waiting[] = [];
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
    if (busy || waiting.length === 0) return;
    const w = waiting.shift()!;
    const signal = w.options.signal as AbortSignal | undefined;
    if (signal?.aborted) {
      w.reject(new DOMException('aborted', 'AbortError'));
      drain();
      return;
    }
    start(w);
  };
  const locks = {
    request(name: string, optionsOrCb: unknown, maybeCb?: unknown) {
      const options = (
        typeof optionsOrCb === 'function' ? {} : (optionsOrCb ?? {})
      ) as Record<string, unknown>;
      const cb = (
        typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
      ) as (lock?: unknown) => unknown;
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
        waiting.push(w);
        drain();
      });
    },
  } as unknown as LockManager;

  interface Ch extends BroadcastChannelLike {
    posted: unknown[];
  }
  const groups = new Map<string, Set<Ch>>();
  const channelFactory = (name: string): BroadcastChannelLike => {
    const ch: Ch = {
      posted: [],
      onmessage: null,
      postMessage(data: unknown) {
        ch.posted.push(data);
        for (const other of groups.get(name) ?? []) {
          if (other === ch || other.onmessage === null) continue;
          {
            const o = other;
            setTimeout(() => o.onmessage?.({ data } as MessageEvent), 0);
          }
        }
      },
      close() {
        ch.onmessage = null;
        groups.get(name)?.delete(ch);
      },
    };
    let group = groups.get(name);
    if (!group) {
      group = new Set();
      groups.set(name, group);
    }
    group.add(ch);
    return ch;
  };
  return { locks, channelFactory };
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

describe('startSession leader tab', () => {
  it('only the leader opens the WebSocket; follower handshakes but opens no socket or SSE', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    expect(fl).toHaveBeenCalledTimes(1);
    expect(ff).toHaveBeenCalledTimes(1);
    expect(L.sockets).toHaveLength(1);
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(0);
    expect(L.streams).toHaveLength(0);
    const session = F.store.get('session') as Record<string, unknown>;
    expect(Object.keys(session).sort()).toEqual([
      'clientToken',
      'expiresAt',
      'token',
    ]);
    expect(JSON.stringify(session)).not.toContain('wss://');
    hL.stop();
    hF.stop();
  });

  it('leader relays state; follower applies flags/pending with its own cursor and ts drop', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    pushState(sock, {
      ts: NOW + 1000,
      assignments: [a('e1', 'k1', 'v1')],
      frequency: [{ displayableId: 'ed:e1', once: true }],
      flags: {
        'new-nav': { value: true, valueType: 'boolean', experienceId: 'e1' },
      },
    });
    expect(F.store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(F.store.get('display')?.['ed:e1']).toEqual({ once: true });
    expect(F.store.get('pendingAssignments')).toBeNull();
    expect(F.store.get('pendingFrequency')).toBeNull();
    expect(F.store.get('flags')?.['new-nav']?.experienceId).toBe('e1');
    expect(L.store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(leader.posted.some((m) => m.kind === 'state')).toBe(true);

    pushState(sock, { ts: NOW + 1000, assignments: mark(9) });
    expect(F.store.get('answers')?.m9).toBeUndefined();
    expect(L.store.get('answers')?.m9).toBeUndefined();

    const postedCount = leader.posted.length;
    sock.emit({
      push: {
        channel: 'sdk:src1:p',
        pub: {
          data: {
            type: 'other',
            payload: { ts: NOW + 2000, assignments: mark(7) },
          },
        },
      },
    });
    sock.emit({
      push: {
        channel: 'sdk:src1:p',
        pub: { data: { type: 'state', payload: 'bad' } },
      },
    });
    expect(leader.posted.length).toBe(postedCount);
    expect(F.store.get('answers')?.m7).toBeUndefined();
    hL.stop();
    hF.stop();
  });

  it('leader relays kill/restore; follower applies control, flag drop, silence and restore', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const flags = {
      'new-nav': { value: true, valueType: 'boolean', experienceId: '1' },
    };
    const fl = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const ff = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    L.store.claimRole('tracker', '1.0.0');
    F.store.claimRole('tracker', '1.0.0');
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    expect(F.store.get('answers')?.['1']?.variantKey).toBe('k1');
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');

    pushProject(sock, 'kill', { experienceIds: ['1'] });
    expect(L.store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(F.store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(L.store.get('flags')?.['new-nav']).toBeUndefined();
    expect(F.store.get('flags')?.['new-nav']).toBeUndefined();
    expect(exposeRendered('1', 'block', F.store)).toBe(false);
    expect(exposeRendered('1', 'block', L.store)).toBe(false);

    pushProject(sock, 'kill', { experienceIds: [] });
    pushProject(sock, 'kill', { experienceIds: ['unknown'] });
    expect(leader.posted.filter((m) => m.kind === 'source').length).toBe(2);

    pushProject(sock, 'restore', { experienceIds: ['1'] });
    pushState(sock, {
      ts: NOW + 2000,
      assignments: [a('1', 'k1', 'v1')],
      flags,
    });
    expect(L.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(F.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(L.store.get('flags')?.['new-nav']).toBeDefined();
    expect(F.store.get('flags')?.['new-nav']).toBeDefined();
    hL.stop();
    hF.stop();
  });

  it('hello reply sync switches mode only: follower keeps killed ids and cursor', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const flags = {
      'new-nav': { value: true, valueType: 'boolean', experienceId: '1' },
    };
    const fl = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const ff = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, {
      fetchImpl: ff as unknown as typeof fetch,
      clock: { now: NOW },
    });
    L.store.claimRole('tracker', '1.0.0');
    F.store.claimRole('tracker', '1.0.0');
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');

    pushProject(sock, 'kill', { experienceIds: ['1'] });
    expect(F.store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(exposeRendered('1', 'block', F.store)).toBe(false);
    const callsBefore = ff.mock.calls.length;

    F.clock.now = NOW + 60_000;
    follower.deliver({ kind: 'sync', mode: 'ws', reply: true });
    expect(F.store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(exposeRendered('1', 'block', F.store)).toBe(false);
    expect(ff.mock.calls.length).toBe(callsBefore);

    pushState(sock, { ts: NOW, assignments: mark(5) });
    expect(F.store.get('answers')).toEqual(marked(5, NOW + 60_000));
    hL.stop();
    hF.stop();
  });

  it('restored leader demoted to follower closes its socket', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const L = makeTab(leader, {
      fetchImpl: seqFetch() as unknown as typeof fetch,
    });
    const F = makeTab(follower, {
      fetchImpl: seqFetch() as unknown as typeof fetch,
    });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    expect(L.sockets).toHaveLength(1);
    leader.demote();
    expect(L.sockets[0]!.closed).toBe(true);
    hL.stop();
    hF.stop();
  });

  it('follower per-tab state is independent', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch();
    const L = makeTab(leader, {
      fetchImpl: fl as unknown as typeof fetch,
      clock: { now: NOW },
    });
    const F = makeTab(follower, {
      fetchImpl: ff as unknown as typeof fetch,
      clock: { now: NOW + 10_000 },
    });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');

    pushState(sock, { ts: NOW - 25_000, assignments: mark(9) });
    expect(L.store.get('answers')).toEqual(marked(9, NOW));
    expect(F.store.get('answers')?.m9).toBeUndefined();

    pushState(sock, { ts: NOW + 5000, assignments: mark(10) });
    expect(L.store.get('answers')).toEqual(marked(10, NOW));
    expect(F.store.get('answers')).toEqual(marked(10, NOW + 10_000));

    const late = bus.create('follower');
    const C = makeTab(late, {
      fetchImpl: seqFetch() as unknown as typeof fetch,
      clock: { now: NOW },
    });
    const hC = startSession(C.deps as never);
    await flush();
    pushState(sock, { ts: NOW + 1000, assignments: mark(11) });
    expect(L.store.get('answers')).toEqual(marked(10, NOW));
    expect(C.store.get('answers')).toEqual(marked(11, NOW));
    hL.stop();
    hF.stop();
    hC.stop();
  });

  it('leader promotes after lock release', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const flags = {
      'new-nav': { value: true, valueType: 'boolean', experienceId: '1' },
    };
    const fl = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const ff = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
      1: {
        assignments: [a('1', 'k1', 'v1')],
        flags,
        stream: { url: URL0, token: 'jwt-2' },
      },
    });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    pushProject(sock, 'kill', { experienceIds: ['1'] });
    expect(F.store.get('flags')?.['new-nav']).toBeUndefined();

    hL.stop();
    follower.promote();
    await flush();
    expect(ff).toHaveBeenCalledTimes(2);
    expect(F.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(F.store.get('pendingAssignments')).toBeNull();
    expect(F.store.get('flags')?.['new-nav']).toBeUndefined();
    expect(F.sockets).toHaveLength(1);
    expect(F.sockets[0]!.url).toBe(URL0);
    F.sockets[0]!.open();
    expect(JSON.parse(F.sockets[0]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-2' },
    });
    expect(F.active().some((t) => t.ms === 570_000)).toBe(true);
    expect(
      follower.posted.some((m) => m.kind === 'sync' && m.mode === 'ws'),
    ).toBe(true);
    hF.stop();
  });

  it('promotion handshake without stream opens SSE and announces fallback', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch({ 1: { stream: undefined } });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    connect(L.sockets[0]!, 'jwt-1');
    hL.stop();
    follower.promote();
    await flush();
    expect(ff).toHaveBeenCalledTimes(2);
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(1);
    expect(F.streams[0]!.url).toBe('https://api.test/stream');
    expect(F.streams[0]!.headers).toEqual({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
    expect(follower.posted.some((m) => m.kind === 'fallback')).toBe(true);
    hF.stop();
  });

  it('leader resync broadcasts sync once after ack; followers see no updates during the reconnect window', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const flags = {
      'new-nav': { value: true, valueType: 'boolean', experienceId: '1' },
    };
    const fl = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
      1: {
        assignments: [a('1', 'k1', 'v1')],
        flags,
        stream: { url: URL0, token: 'jwt-2' },
      },
    });
    const ff = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')], flags },
    });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    pushProject(sock, 'kill', { experienceIds: ['1'] });
    expect(F.store.get('answers')?.['1']?.variantKey).toBeNull();
    const syncBefore = leader.posted.filter((m) => m.kind === 'sync').length;

    sock.closeWith(1006);
    L.fire(15_000);
    await flush();
    expect(fl).toHaveBeenCalledTimes(1);
    expect(L.sockets).toHaveLength(2);
    const sock2 = L.sockets[1]!;
    sock2.open();
    expect(JSON.parse(sock2.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-1' },
    });
    expect(leader.posted.filter((m) => m.kind === 'sync').length).toBe(
      syncBefore,
    );
    expect(F.store.get('answers')?.['1']?.variantKey).toBeNull();

    sock2.emit({ id: 1, connect: {} });
    await flush();
    expect(fl).toHaveBeenCalledTimes(2);
    expect(L.store.get('pendingAssignments')).toBeNull();
    expect(L.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(JSON.parse(sock2.sent.at(-1)!)).toEqual({
      id: 2,
      refresh: { token: 'jwt-2' },
    });
    expect(leader.posted.filter((m) => m.kind === 'sync').length).toBe(
      syncBefore + 1,
    );

    pushState(sock2, {
      ts: NOW + 3000,
      assignments: [a('1', 'k1', 'v1')],
      flags,
    });
    expect(F.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(F.store.get('pendingAssignments')).toBeNull();
    expect(F.store.get('flags')?.['new-nav']).toBeDefined();

    follower.deliver({ kind: 'sync', mode: 'sse' });
    expect(F.streams).toHaveLength(1);
    expect(F.streams[0]!.url).toBe('https://api.test/stream');
    hL.stop();
    hF.stop();
  });

  it('leader SSE fallback broadcasts fallback once and followers open own SSE', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch({
      1: { stream: { url: URL0, token: 'jwt-2' } },
    });
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');

    sock.closeWith(1006);
    L.fire(15_000);
    await flush();
    L.sockets[1]!.closeWith(1006);
    await flush();
    L.fire(500);
    await flush();
    L.sockets[2]!.closeWith(1006);
    await flush();
    L.fire(1_000);
    await flush();
    L.sockets[3]!.closeWith(1006);
    await flush();

    expect(L.sockets).toHaveLength(4);
    expect(L.streams).toHaveLength(1);
    expect(L.streams[0]!.url).toBe('https://api.test/stream');
    expect(leader.posted.filter((m) => m.kind === 'fallback').length).toBe(1);
    expect(F.streams).toHaveLength(1);
    expect(F.streams[0]!.url).toBe('https://api.test/stream');
    expect(F.streams[0]!.headers).toEqual({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });

    L.fire(2_500);
    await flush();
    expect(fl).toHaveBeenCalledTimes(2);
    expect(L.sockets).toHaveLength(5);
    expect(F.streams[0]!.closed).toBe(true);
    hL.stop();
    hF.stop();
  });

  it('terminal close 3503 falls back to SSE once', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    sock.closeWith(3503);
    await flush();
    expect(leader.posted.filter((m) => m.kind === 'fallback').length).toBe(1);
    expect(L.streams).toHaveLength(1);
    expect(F.streams).toHaveLength(1);
    expect(F.streams[0]!.closed).toBe(false);
    expect(L.active().some((t) => t.ms === 2_500)).toBe(false);
    hL.stop();
    hF.stop();
  });

  it('three fresh-token auth errors fall back to SSE', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch({
      1: { stream: { url: URL0, token: 'jwt-2' } },
      2: { stream: { url: URL0, token: 'jwt-3' } },
    });
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock0 = L.sockets[0]!;
    connect(sock0, 'jwt-1');
    sock0.closeWith(110);
    await flush();
    expect(L.active().some((t) => t.ms === 2_500)).toBe(true);

    L.fire(2_500);
    await flush();
    expect(fl).toHaveBeenCalledTimes(2);
    const s1 = L.sockets[1]!;
    s1.open();
    s1.emit({ id: 1, error: { code: 110 } });
    await flush();
    expect(L.active().some((t) => t.ms === 5_000)).toBe(true);

    L.fire(5_000);
    await flush();
    expect(fl).toHaveBeenCalledTimes(3);
    const s2 = L.sockets[2]!;
    s2.open();
    s2.emit({ id: 1, error: { code: 110 } });
    await flush();
    expect(L.streams).toHaveLength(1);
    expect(leader.posted.filter((m) => m.kind === 'fallback').length).toBe(1);
    expect(F.streams).toHaveLength(1);
    expect(L.active().some((t) => t.ms === 2_500)).toBe(true);
    hL.stop();
    hF.stop();
  });

  it('stream absent in handshake on all tabs keeps legacy per-tab SSE', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch({ 0: { stream: undefined } });
    const ff = seqFetch({ 0: { stream: undefined } });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    expect(L.sockets).toHaveLength(0);
    expect(F.sockets).toHaveLength(0);
    expect(L.streams).toHaveLength(1);
    expect(F.streams).toHaveLength(1);
    expect(L.streams[0]!.url).toBe('https://api.test/stream');
    expect(F.streams[0]!.url).toBe('https://api.test/stream');
    hL.stop();
    hF.stop();
  });

  it('missing locks/BroadcastChannel keeps T5a per-tab sockets', async () => {
    const locksDesc = Object.getOwnPropertyDescriptor(navigator, 'locks');
    const channelDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'BroadcastChannel',
    );
    Object.defineProperty(navigator, 'locks', {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: undefined,
      configurable: true,
    });
    try {
      const fl = seqFetch();
      const ff = seqFetch();
      const A = makeTab(null, { fetchImpl: fl as unknown as typeof fetch });
      const B = makeTab(null, { fetchImpl: ff as unknown as typeof fetch });
      const hA = startSession(A.deps as never);
      const hB = startSession(B.deps as never);
      await flush();
      expect(A.sockets).toHaveLength(1);
      expect(B.sockets).toHaveLength(1);
      expect(A.streams).toHaveLength(0);
      expect(B.streams).toHaveLength(0);
      hA.stop();
      hB.stop();
    } finally {
      if (locksDesc) Object.defineProperty(navigator, 'locks', locksDesc);
      else delete (navigator as unknown as Record<string, unknown>).locks;
      if (channelDesc)
        Object.defineProperty(globalThis, 'BroadcastChannel', channelDesc);
      else
        delete (globalThis as unknown as Record<string, unknown>)
          .BroadcastChannel;
    }
  });

  it('product change in the leader keeps the lock and reopens its socket; follower does nothing to the lock', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const productId = fakeProductId('p1');
    const fl = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')] },
      1: {
        assignments: [a('1', 'k2', 'v2')],
        stream: { url: URL0, token: 'jwt-2' },
      },
    });
    const ff = seqFetch({
      0: { assignments: [a('1', 'k1', 'v1')] },
      1: {
        assignments: [a('1', 'k2', 'v2')],
        stream: { url: URL0, token: 'jwt-2' },
      },
    });
    const L = makeTab(leader, {
      fetchImpl: fl as unknown as typeof fetch,
      productId,
    });
    const F = makeTab(follower, {
      fetchImpl: ff as unknown as typeof fetch,
      productId,
    });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    connect(L.sockets[0]!, 'jwt-1');

    productId.set('p2');
    await flush();
    expect(fl).toHaveBeenCalledTimes(2);
    expect(ff).toHaveBeenCalledTimes(2);
    const bodyL = JSON.parse(
      (fl.mock.calls[1] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(bodyL.productId).toBe('p2');
    expect(L.sockets).toHaveLength(2);
    expect(L.sockets[0]!.closed).toBe(true);
    expect(L.sockets[1]!.url).toBe(URL0);
    L.sockets[1]!.open();
    expect(JSON.parse(L.sockets[1]!.sent[0]!)).toEqual({
      id: 1,
      connect: { token: 'jwt-2' },
    });
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(0);
    expect(leader.role).toBe('leader');
    expect(follower.role).toBe('follower');
    expect(leader.stopped).toBe(false);
    expect(follower.stopped).toBe(false);
    hL.stop();
    hF.stop();
  });

  it('no stream credentials on the wire', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch();
    const ff = seqFetch();
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    pushState(sock, { ts: NOW + 1000, assignments: mark(1) });
    pushProject(sock, 'kill', { experienceIds: ['1'] });
    pushProject(sock, 'restore', { experienceIds: ['1'] });
    sock.closeWith(3503);
    await flush();
    expect(leader.posted.some((m) => m.kind === 'sync')).toBe(true);
    expect(leader.posted.some((m) => m.kind === 'fallback')).toBe(true);
    expect(leader.posted.some((m) => m.kind === 'state')).toBe(true);
    expect(leader.posted.some((m) => m.kind === 'source')).toBe(true);
    const wire = JSON.stringify(leader.posted);
    expect(wire).not.toContain('jwt-');
    expect(wire).not.toContain('sess');
    expect(wire).not.toContain('wss://');
    expect(wire).not.toContain('Authorization');
    expect(wire).not.toContain('token');
    hL.stop();
    hF.stop();
  });

  it('late-joining follower asks hello and opens SSE when the leader is in fallback (C1)', async () => {
    const env = makeCoordinatorEnv();
    const factory: TabLeaderFactory = (deps) =>
      createTabLeader({
        clientToken: deps.clientToken,
        locks: env.locks,
        channelFactory: env.channelFactory,
      });
    const fl = seqFetch();
    const L = makeTab(null, {
      fetchImpl: fl as unknown as typeof fetch,
      tabLeader: factory,
    });
    const hL = startSession(L.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    sock.closeWith(3503);
    await flush();
    expect(L.streams).toHaveLength(1);

    const ff = seqFetch();
    const F = makeTab(null, {
      fetchImpl: ff as unknown as typeof fetch,
      tabLeader: factory,
    });
    const hF = startSession(F.deps as never);
    await flush();
    await new Promise((r) => setTimeout(r, 20));
    await flush();
    expect(ff).toHaveBeenCalledTimes(1);
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(1);
    expect(F.streams[0]!.url).toBe('https://api.test/stream');
    hL.stop();
    hF.stop();
  });

  it('follower retry after a failed first handshake uses cycle; not-opted-in follower makes no handshake (C2)', async () => {
    const bus = makeBus();
    const follower = bus.create('follower');
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      if (n === 1) return new Response('nope', { status: 500 });
      return new Response(
        JSON.stringify(reply(1, { assignments: [a('1', 'k1', 'v1')] })),
      );
    });
    const F = makeTab(follower, { fetchImpl: f as unknown as typeof fetch });
    const h = startSession(F.deps as never);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(F.store.get('answers')).toBeNull();
    expect(F.active().some((t) => t.ms === 60_000)).toBe(true);
    F.fire(60_000);
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
    expect(F.store.get('answers')?.['1']?.variantKey).toBe('k1');
    expect(F.store.get('pendingAssignments')).toBeNull();
    h.stop();

    const notOpted = bus.create('follower');
    const f2 = vi.fn(async () => new Response(JSON.stringify(reply())));
    const N = makeTab(notOpted, {
      fetchImpl: f2 as unknown as typeof fetch,
      isOptedIn: () => false,
    });
    const hN = startSession(N.deps as never);
    await flush();
    expect(f2).not.toHaveBeenCalled();
    expect(N.active().some((t) => t.ms === 60_000)).toBe(true);
    N.fire(60_000);
    await flush();
    expect(f2).not.toHaveBeenCalled();
    hN.stop();
  });

  it('stop releases coordinator and stops all timers/callbacks', async () => {
    const bus = makeBus();
    const leader = bus.create('leader');
    const follower = bus.create('follower');
    const fl = seqFetch({ 0: { assignments: [a('1', 'k1', 'v1')] } });
    const ff = seqFetch({ 0: { assignments: [a('1', 'k1', 'v1')] } });
    const L = makeTab(leader, { fetchImpl: fl as unknown as typeof fetch });
    const F = makeTab(follower, { fetchImpl: ff as unknown as typeof fetch });
    L.store.claimRole('tracker', '1.0.0');
    F.store.claimRole('tracker', '1.0.0');
    const hL = startSession(L.deps as never);
    const hF = startSession(F.deps as never);
    await flush();
    const sock = L.sockets[0]!;
    connect(sock, 'jwt-1');
    pushProject(sock, 'kill', { experienceIds: ['1'] });
    expect(exposeRendered('1', 'block', L.store)).toBe(false);

    hL.stop();
    await flush();
    expect(leader.stopped).toBe(true);
    expect(sock.closed).toBe(true);
    expect(L.active()).toEqual([]);
    expect(fl).toHaveBeenCalledTimes(1);
    reconcile(L.store, NOW);
    expect(exposeRendered('1', 'block', L.store)).toBe(true);

    hF.stop();
    await flush();
    expect(follower.stopped).toBe(true);
    expect(F.active()).toEqual([]);
    const fMsgs = follower.messages.length;
    const fPosted = follower.posted.length;
    follower.deliver({ kind: 'state', payload: { ts: NOW + 9000 } });
    expect(follower.messages.length).toBe(fMsgs);
    expect(follower.posted.length).toBe(fPosted);
  });
});

describe('TESTER T5b extras (real coordinator, async channel)', () => {
  const wait = async () => {
    await flush();
    await new Promise((r) => setTimeout(r, 15));
    await flush();
  };
  const mk = (env: ReturnType<typeof makeCoordinatorEnv>, seq = seqFetch()) => {
    const factory: TabLeaderFactory = (deps) =>
      createTabLeader({
        clientToken: deps.clientToken,
        locks: env.locks,
        channelFactory: env.channelFactory,
      });
    return makeTab(null, {
      fetchImpl: seq as unknown as typeof fetch,
      tabLeader: factory,
    });
  };

  it('3 tabs -> one socket; each follower handshakes once, no SSE', async () => {
    const env = makeCoordinatorEnv();
    const tabs = [mk(env), mk(env), mk(env)];
    const hs = tabs.map((t) => startSession(t.deps as never));
    await wait();
    expect(tabs.map((t) => t.sockets.length).sort()).toEqual([0, 0, 1]);
    expect(tabs.map((t) => t.streams.length)).toEqual([0, 0, 0]);
    hs.forEach((h) => h.stop());
  });

  it('aBusyIfAvailableLockNullCallbackMakesTheSecondTabAFollowerWithNoSocket', async () => {
    const env = makeCoordinatorEnv();
    const L = mk(env);
    const F = mk(env);
    const hL = startSession(L.deps as never);
    await wait();
    const hF = startSession(F.deps as never);
    await wait();
    expect(L.sockets).toHaveLength(1);
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(0);
    hL.stop();
    hF.stop();
  });

  it('leader stop -> exactly one follower takes over and opens the socket', async () => {
    const env = makeCoordinatorEnv();
    const tabs = [mk(env), mk(env), mk(env)];
    const hs = tabs.map((t) => startSession(t.deps as never));
    await wait();
    const li = tabs.findIndex((t) => t.sockets.length === 1);
    connect(tabs[li]!.sockets[0]!, 'jwt-1');
    hs[li]!.stop();
    await wait();
    const others = tabs.filter((_, i) => i !== li);
    expect(others.map((t) => t.sockets.length).sort()).toEqual([0, 1]);
    expect(tabs[li]!.sockets[0]!.closed).toBe(true);
    hs.forEach((h) => h.stop());
  });

  it('late joiner while leader is on WS: no socket/SSE, no extra state, keeps killed ids', async () => {
    const env = makeCoordinatorEnv();
    const L = mk(env);
    const hL = startSession(L.deps as never);
    await wait();
    connect(L.sockets[0]!, 'jwt-1');
    const F = mk(env);
    const hF = startSession(F.deps as never);
    await wait();
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(0);
    pushProject(L.sockets[0]!, 'kill', { experienceIds: ['1'] });
    await wait();
    pushState(L.sockets[0]!, { ts: NOW + 1000, assignments: mark(4) });
    await wait();
    expect(Object.keys(F.store.get('answers') ?? {})).toEqual(['m4']);
    hL.stop();
    hF.stop();
  });

  it('late joiner while leader is in SSE fallback (async channel) opens own SSE once', async () => {
    const env = makeCoordinatorEnv();
    const L = mk(env);
    const hL = startSession(L.deps as never);
    await wait();
    connect(L.sockets[0]!, 'jwt-1');
    L.sockets[0]!.closeWith(3503);
    await wait();
    const F = mk(env);
    const hF = startSession(F.deps as never);
    await wait();
    expect(F.sockets).toHaveLength(0);
    expect(F.streams).toHaveLength(1);
    hL.stop();
    hF.stop();
  });
});
