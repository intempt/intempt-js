import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHandshake,
  type Assignment,
} from '../../src/modification/assignments.ts';
import {
  applyKill,
  applyRestore,
  applyState,
  type StateCursor,
} from '../../src/modification/streamState.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';
import {
  isNotApplicable,
  reconcile,
  resetTargetingRuntime,
  setRuntimePayload,
} from '../../src/modification/targetingRuntime.ts';
import type { DomainPayload } from '../../src/modification/payload.types.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  createStore,
  getSharedStore,
  resetSharedStore,
  type Store,
} from '../../src/modification/shared/store.ts';
import { TokenFlags } from '../../src/intemptJs/modules/flags/tokenFlags.ts';
import { startSession } from '../../src/modification/stream.ts';

const NOW = 1_000_000;
const SHORT = 'abcdefghjkmnpqrstvwxyz01';

const a = (
  id: string | number,
  key: string | null,
  vid: string | null,
): Assignment => ({
  experienceId: id,
  variantKey: key,
  variantId: vid,
  control: key === null,
  stored: false,
});

const handshake = (
  store: Store,
  assignments: Assignment[],
  over: Record<string, unknown> = {},
  now = 100,
) =>
  applyHandshake(
    store,
    {
      token: 't',
      expiresAt: 'x',
      segments: [],
      assignments,
      ...over,
    } as never,
    now,
  );

let stopListen: (() => void) | null = null;
let exposures: ExperienceExposureDetail[] = [];

function newStore(): Store {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  const store = createStore({ onWarn: () => {} });
  store.claimRole('tracker', '1.0.0');
  return store;
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  delete window.__intemptPreview;
  resetSharedStore();
  resetTargetingRuntime();
  resetExposureDedupe();
  exposures = [];
  stopListen = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
    exposures.push(d),
  );
});

afterEach(() => {
  stopListen?.();
  stopListen = null;
  resetExposureDedupe();
  resetTargetingRuntime();
  resetSharedStore();
  localStorage.clear();
});

describe('stream state apply', () => {
  it('state applies segments/assignments/frequency live and flags immediately with ts monotonic drop', () => {
    const store = newStore();
    const cursor: StateCursor = { lastTs: null };
    const applied = applyState(
      store,
      {
        ts: 100,
        segments: [1, 2],
        assignments: [a('e1', 'k1', 'v1')],
        frequency: [{ displayableId: 'ed:e1', once: true }],
        flags: {
          'new-nav': {
            value: true,
            valueType: 'boolean',
            variationId: 3,
            experienceId: 7,
          },
        },
      },
      NOW,
      undefined,
      cursor,
    );
    expect(applied).toBe(true);
    expect(store.get('segments')).toEqual({ ids: [1, 2], at: NOW });
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });
    expect(store.get('pendingSegments')).toBeNull();
    expect(store.get('pendingAssignments')).toBeNull();
    expect(store.get('pendingFrequency')).toBeNull();
    expect(store.get('flags')?.['new-nav']?.experienceId).toBe(7);

    const flags = {
      'new-nav': { value: false, valueType: 'boolean', experienceId: 7 },
    };
    expect(
      applyState(
        store,
        { ts: 100, segments: [9], assignments: [a('e2', 'k2', null)], flags },
        NOW,
        undefined,
        cursor,
      ),
    ).toBe(false);
    expect(
      applyState(
        store,
        { ts: 99, segments: [9], assignments: [a('e2', 'k2', null)], flags },
        NOW,
        undefined,
        cursor,
      ),
    ).toBe(false);
    expect(store.get('segments')).toEqual({ ids: [1, 2], at: NOW });
    expect(store.get('flags')?.['new-nav']?.value).toBe(true);

    expect(
      applyState(
        store,
        { ts: 101, segments: [3], assignments: [a('e2', 'k2', 'v2')] },
        NOW,
        undefined,
        cursor,
      ),
    ).toBe(true);
    expect(store.get('segments')).toEqual({ ids: [3], at: NOW });
    expect(store.get('answers')?.e2?.variantKey).toBe('k2');

    const before = store.get('flags');
    expect(
      applyState(store, { ts: 102, segments: [5] }, NOW, undefined, cursor),
    ).toBe(true);
    expect(store.get('flags')).toEqual(before);
    expect(store.get('segments')).toEqual({ ids: [5], at: NOW });
  });

  it('state flags replace the full map (absent key disappears)', async () => {
    const store = getSharedStore();
    store.claimRole('tracker', '1.0.0');
    store.set('flagDefs', { 'new-nav': 'boolean', other: 'boolean' });
    applyState(
      store,
      {
        ts: 1,
        flags: {
          'new-nav': { value: true, valueType: 'boolean', experienceId: 7 },
          other: { value: true, valueType: 'boolean', experienceId: 8 },
        },
      },
      NOW,
    );
    applyState(store, { ts: 2, flags: {} }, NOW);
    expect(store.get('flags')).toEqual({});
    const flags = new TokenFlags(() => true);
    const detail = await flags.detail('new-nav', undefined, false);
    expect(detail).toMatchObject({ value: false, reason: 'off' });
  });

  it('kill turns a served assignment into control at once and reconciles', () => {
    const store = newStore();
    handshake(store, [a(1, 'k1', 'v1')]);
    expect(store.get('answers')?.['1']?.variantKey).toBe('k1');
    const killedIds = new Set<string>();
    applyKill(store, ['1'], killedIds, NOW);
    expect(store.get('assignments')?.['1']?.variantKey).toBeNull();
    expect(store.get('assignments')?.['1']?.variantId).toBeNull();
    expect(store.get('assignments')?.['1']?.control).toBe(true);
    expect(store.get('answers')?.['1']?.variantKey).toBeNull();
    expect(store.get('arms')?.['1']).toBeUndefined();
    expect(isNotApplicable(store, '1')).toBe(true);
    expect(killedIds.has('1')).toBe(true);
  });

  it('kill drops the flag key whose entry matches experienceId', async () => {
    const store = getSharedStore();
    store.claimRole('tracker', '1.0.0');
    store.set('flagDefs', { 'new-nav': 'boolean', other: 'boolean' });
    applyState(
      store,
      {
        ts: 1,
        flags: {
          'new-nav': {
            value: true,
            valueType: 'boolean',
            variationId: 3,
            experienceId: 7,
          },
          other: { value: true, valueType: 'boolean', experienceId: 8 },
        },
      },
      NOW,
    );
    const killedIds = new Set<string>();
    applyKill(store, ['7'], killedIds, NOW);
    expect(store.get('flags')?.['new-nav']).toBeUndefined();
    expect(store.get('flags')?.other).toBeDefined();
    const flags = new TokenFlags(() => true);
    await flags.ready(0);
    const detail = await flags.detail('new-nav', undefined, false);
    expect(detail).toMatchObject({ value: false, reason: 'off' });
  });

  it('kill ignores unknown ids and empty array', () => {
    const store = newStore();
    handshake(store, [a('e1', 'k1', 'v1')]);
    const killedIds = new Set<string>();
    const before = JSON.stringify({
      assignments: store.get('assignments'),
      answers: store.get('answers'),
      flags: store.get('flags'),
    });
    applyKill(store, ['missing'], killedIds, NOW);
    applyKill(store, [], killedIds, NOW);
    expect(killedIds.size).toBe(0);
    expect(
      JSON.stringify({
        assignments: store.get('assignments'),
        answers: store.get('answers'),
        flags: store.get('flags'),
      }),
    ).toBe(before);
  });

  it('a stale state does not resurrect a killed id until restore', () => {
    const store = newStore();
    handshake(store, [a(7, 'k1', 'v1')]);
    const killedIds = new Set<string>();
    applyKill(store, ['7'], killedIds, NOW);
    const cursor: StateCursor = { lastTs: null };
    applyState(
      store,
      {
        ts: 1,
        assignments: [a(7, 'k1', 'v1')],
        flags: {
          'new-nav': { value: true, valueType: 'boolean', experienceId: 7 },
        },
      },
      NOW,
      killedIds,
      cursor,
    );
    expect(store.get('assignments')?.['7']?.variantKey).toBeNull();
    expect(store.get('assignments')?.['7']?.control).toBe(true);
    expect(store.get('pendingAssignments')).toBeNull();
    expect(store.get('flags')?.['new-nav']).toBeUndefined();
    expect(store.get('answers')?.['7']?.variantKey).toBeNull();
  });

  it('restore clears the kill override and the next state applies the served arm', () => {
    const store = newStore();
    handshake(store, [a('e1', 'k1', 'v1')]);
    const killedIds = new Set<string>();
    applyKill(store, ['e1'], killedIds, NOW);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();

    applyRestore(['unknown'], killedIds);
    expect(killedIds.has('e1')).toBe(true);
    applyRestore([], killedIds);
    expect(killedIds.has('e1')).toBe(true);

    applyRestore(['e1'], killedIds);
    expect(killedIds.has('e1')).toBe(false);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();

    const cursor: StateCursor = { lastTs: null };
    applyState(
      store,
      { ts: 10, assignments: [a('e1', 'k1', 'v1')] },
      NOW,
      killedIds,
      cursor,
    );
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('arms')?.e1).toBe('v1');
    expect(store.get('pendingAssignments')).toBeNull();
  });

  it('state ts baseline is per session (pinned)', async () => {
    const store = newStore();
    const first = await startHarness(store, 0);
    first.pushState({ ts: 200, segments: [200] });
    expect(store.get('segments')).toEqual({ ids: [200], at: 0 });
    first.pushState({ ts: 100, segments: [100] });
    expect(store.get('segments')).toEqual({ ids: [200], at: 0 });
    first.stop();

    const second = await startHarness(store, 0);
    second.pushState({ ts: 50, segments: [50] });
    expect(store.get('segments')).toEqual({ ids: [50], at: 0 });
    second.stop();

    const leak = await startHarness(store, 0);
    leak.pushState({ ts: 200, segments: [201] });
    expect(store.get('segments')).toEqual({ ids: [201], at: 0 });
    leak.stop();
  });

  it('kill suppresses exposure for an unexposed rendered block; already-exposed keeps one exposure (M2)', () => {
    const store = newStore();
    handshake(store, [a('e1', 'k1', 'v1'), a('e2', 'k2', 'v2')]);
    const killedIds = new Set<string>();
    applyKill(store, ['e1', 'e2'], killedIds, NOW);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(exposures).toHaveLength(0);

    resetExposureDedupe();
    const other = newStore();
    handshake(other, [a('e3', 'k3', 'v3')]);
    expect(exposeRendered('e3', 'block', other)).toBe(true);
    expect(exposures).toHaveLength(1);
    const moreKilled = new Set<string>();
    applyKill(other, ['e3'], moreKilled, NOW);
    expect(exposeRendered('e3', 'block', other)).toBe(false);
    expect(exposures).toHaveLength(1);

    resetExposureDedupe();
    exposures = [];
    const fresh = newStore();
    handshake(fresh, [a('e4', 'k4', 'v4')]);
    const killed = new Set<string>();
    applyKill(fresh, ['e4'], killed, NOW);
    expect(exposeRendered('e4', 'block', fresh)).toBe(false);
    applyRestore(['e4'], killed);
    applyState(
      fresh,
      { ts: 1, assignments: [a('e4', 'k4', 'v4')] },
      NOW,
      killed,
    );
    expect(exposeRendered('e4', 'block', fresh)).toBe(true);
    expect(exposures).toHaveLength(1);
  });

  it('applyHandshake/reconcile accept killedIds so a non-staged apply never releases the killed arm (M3b)', () => {
    const store = newStore();
    handshake(store, [a('e1', 'k1', 'v1')]);
    const killed = new Set<string>();
    applyKill(store, ['e1'], killed, NOW);
    applyHandshake(
      store,
      {
        token: 't2',
        expiresAt: 'x',
        segments: [],
        assignments: [a('e1', 'k1', 'v1')],
      },
      NOW,
      { killedIds: killed },
    );
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')?.e1).toBeUndefined();
    expect(isNotApplicable(store, 'e1')).toBe(true);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(store.get('assignments')?.e1?.variantKey).toBe('k1');

    killed.clear();
    expect(isNotApplicable(store, 'e1')).toBe(true);
    reconcile(store, NOW);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('arms')?.e1).toBe('v1');
    expect(isNotApplicable(store, 'e1')).toBe(false);
  });

  it('state older than the handshake is dropped by the skew baseline (L3)', async () => {
    const store = newStore();
    const h = await startHarness(store, NOW);
    h.pushState({
      ts: NOW - 30_001,
      segments: [1],
      flags: {
        'new-nav': { value: true, valueType: 'boolean', experienceId: 7 },
      },
    });
    expect(store.get('segments')?.ids).toEqual([]);
    expect(store.get('pendingSegments')).toBeNull();
    expect(store.get('flags')?.['new-nav']).toBeUndefined();
    h.pushState({ ts: NOW - 30_000, segments: [2] });
    expect(store.get('segments')).toEqual({ ids: [2], at: NOW });
    expect(store.get('pendingSegments')).toBeNull();
    h.stop();
  });
});

describe('session harness', () => {
  it('a state push uses the per-session ts cursor and drops older states', async () => {
    const store = newStore();
    const h = await startHarness(store, 0);
    h.pushState({ ts: 10, segments: [10] });
    h.pushState({ ts: 10, segments: [11] });
    h.pushState({ ts: 9, segments: [12] });
    expect(store.get('segments')).toEqual({ ids: [10], at: 0 });
    expect(store.get('pendingSegments')).toBeNull();
    h.stop();
  });
});

function fakeSocket() {
  const sent: string[] = [];
  const s = {
    url: '',
    sent,
    closed: false,
    readyState: 0,
    onopen: null as ((e: Event) => void) | null,
    onmessage: null as ((e: MessageEvent) => void) | null,
    onclose: null as ((e: CloseEvent) => void) | null,
    onerror: null as ((e: Event) => void) | null,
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
  };
  return s;
}

interface Harness {
  stop(): void;
  pushState(payload: Record<string, unknown>): void;
}

async function startHarness(store: Store, now: number): Promise<Harness> {
  if (!store.get('ids')) {
    store.set('ids', { profileId: 'p', sessionId: 's' });
  }
  const sockets: Array<ReturnType<typeof fakeSocket>> = [];
  const timers: Array<{ cb: () => void; ms: number }> = [];
  const response = {
    token: 'sess',
    expiresAt: new Date(now + 600_000).toISOString(),
    segments: [],
    assignments: [],
    stream: { url: 'wss://api.test/v1/connection/websocket', token: 'jwt-1' },
  };
  const f = vi.fn(async () => new Response(JSON.stringify(response)));
  const handle = startSession({
    api: 'https://api.test',
    clientToken: SHORT,
    store,
    fetchImpl: f as unknown as typeof fetch,
    now: () => now,
    makeSocket: (url: string) => {
      const s = fakeSocket();
      s.url = url;
      sockets.push(s);
      return s;
    },
    makeStream: () => {
      throw new Error('unexpected SSE');
    },
    setTimer: (cb, ms) => {
      timers.push({ cb, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  await new Promise((r) => setTimeout(r, 0));
  const sock = sockets.at(-1)!;
  sock.open();
  sock.emit({ id: 1, connect: {} });
  return {
    stop: () => handle.stop(),
    pushState: (payload) => {
      sock.emit({
        push: {
          channel: 'sdk:1:p',
          pub: { data: { type: 'state', payload } },
        },
      });
    },
  };
}

describe('CDN payload guard on live state (plan 400)', () => {
  const payloadOf = (
    experiences: DomainPayload['experiences'],
  ): DomainPayload => ({
    v: 1,
    sourceId: 's',
    orgTimezone: 'UTC',
    generatedAt: 'g',
    experiences,
  });
  const expOf = (id: string): DomainPayload['experiences'][number] => ({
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
        key: 'k1',
        split: 100,
        segmentId: -1,
        device: 'all',
        timeWindow: null,
        urlConditions: [],
      },
    ],
    control: { split: 0 },
  });

  it('drops a state assignment for an experience absent from the loaded payload live', () => {
    const store = newStore();
    setRuntimePayload(store, payloadOf([expOf('e1')]));
    const cursor: StateCursor = { lastTs: null };

    applyState(
      store,
      { ts: 1, assignments: [a('e1', 'k1', 'v-e1'), a('e2', 'k1', 'v-e2')] },
      NOW,
      undefined,
      cursor,
    );

    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('answers')?.e2).toBeUndefined();
    expect(store.get('assignments')?.e2).toBeUndefined();
  });

  it('filters state flags not listed in the loaded payload and keeps listed ones', async () => {
    const store = getSharedStore();
    store.claimRole('tracker', '1.0.0');
    store.set('flagDefs', { listed: 'boolean', gone: 'boolean' });
    setRuntimePayload(
      store,
      payloadOf([
        {
          id: 'f1',
          type: 'flag',
          priority: null,
          exclusionGroup: null,
          segmentId: -1,
          device: 'all',
          dateRange: null,
          timeWindow: null,
          urlConditions: [],
          display: 'always',
          variants: [],
          control: { split: 0 },
          key: 'listed',
          valueType: 'boolean',
        },
      ]),
    );

    applyState(
      store,
      {
        ts: 1,
        flags: {
          listed: { value: true, valueType: 'boolean', experienceId: 7 },
          gone: { value: true, valueType: 'boolean', experienceId: 8 },
        },
      },
      NOW,
    );

    const flags = new TokenFlags(() => true);
    await flags.ready(0);
    expect(await flags.detail('listed', undefined, false)).toMatchObject({
      value: true,
      reason: 'targeted',
    });
    expect(await flags.detail('gone', undefined, false)).toMatchObject({
      value: false,
      reason: 'off',
    });
    expect({ ...(await flags.all()) }).toEqual({ listed: true });
  });
});

describe('the connect burst does not refetch the config (P4)', () => {
  const loaded: DomainPayload = {
    v: 1,
    sourceId: 's',
    orgTimezone: 'UTC',
    generatedAt: 'g',
    experiences: [
      {
        id: 'e1',
        type: 'personalization',
        priority: null,
        exclusionGroup: null,
        segmentId: -1,
        device: 'all',
        dateRange: null,
        timeWindow: null,
        urlConditions: [],
        display: 'always',
        variants: [],
        control: { split: 100 },
      },
    ],
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function start(transport: 'ws' | 'sse') {
    let clock = NOW;
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    setRuntimePayload(store, loaded);
    const refreshConfig = vi.fn();
    const sock = fakeSocket();
    const listeners: Record<string, (e: MessageEvent) => void> = {};
    const handle = startSession({
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            token: 'sess',
            expiresAt: new Date(NOW + 600_000).toISOString(),
            segments: [],
            assignments: [],
            ...(transport === 'ws'
              ? { stream: { url: 'wss://api.test/ws', token: 'jwt' } }
              : {}),
          }),
        )) as unknown as typeof fetch,
      now: () => clock,
      makeSocket: () => sock,
      makeStream: () => ({
        readyState: 1,
        close: () => {},
        onerror: null,
        addEventListener: (type, cb) => {
          const previous = listeners[type];
          listeners[type] = previous
            ? (e) => {
                previous(e);
                cb(e);
              }
            : cb;
        },
      }),
      setTimer: () => 1,
      clearTimer: () => {},
      refreshConfig,
    });
    await tick();
    if (transport === 'ws') {
      sock.open();
      sock.emit({ id: 1, connect: {} });
    }
    let ts = NOW;
    return {
      refreshConfig,
      stop: () => handle.stop(),
      later: (ms: number) => {
        clock += ms;
      },
      dropWs: () => sock.emit({ disconnect: { code: 3501 } }),
      state: (payload: Record<string, unknown>) =>
        sock.emit({
          push: {
            channel: 'sdk:1:p',
            pub: {
              data: { type: 'state', payload: { ts: ++ts, ...payload } },
            },
          },
        }),
      event: (type: string, data: unknown) =>
        listeners[type]!({ data: JSON.stringify(data) } as MessageEvent),
    };
  }

  it('WS: the first state push does not refetch, the next one does', async () => {
    const h = await start('ws');
    h.state({ assignments: [a('e1', null, null)] });
    await tick();
    expect(h.refreshConfig).not.toHaveBeenCalled();
    h.state({ assignments: [a('e1', null, null)] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('WS: a first push naming an unlisted experience refetches', async () => {
    const h = await start('ws');
    h.state({ assignments: [a('e2', 'k1', 'v1')] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('WS: a first push long after the connect is a change and refetches', async () => {
    const h = await start('ws');
    h.later(60_000);
    h.state({ assignments: [a('e1', null, null)] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('a silent WS that falls back to SSE later refetches', async () => {
    const h = await start('ws');
    h.later(60_000);
    h.dropWs();
    h.event('segments', { segments: [], arms: [a('e1', null, null)] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('SSE: one event of each kind does not refetch, a third one does', async () => {
    const h = await start('sse');
    h.event('segments', { segments: [1], arms: [a('e1', null, null)] });
    h.event('flags', { flags: {} });
    await tick();
    expect(h.refreshConfig).not.toHaveBeenCalled();
    h.event('assignments', { assignments: [a('e1', null, null)] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('SSE: a first push naming an unlisted experience refetches', async () => {
    const h = await start('sse');
    h.event('segments', { segments: [], arms: [a('e2', 'k1', 'v1')] });
    await tick();
    expect(h.refreshConfig).toHaveBeenCalledTimes(1);
    h.stop();
  });
});

describe('dropped ids restart the session (P16)', () => {
  it('closes the old socket and handshakes with the new profile', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'old', sessionId: 's' });
    const sockets: Array<ReturnType<typeof fakeSocket>> = [];
    const profiles: string[] = [];
    const handle = startSession({
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        profiles.push(
          JSON.parse(String(init.body)).identification.profileId as string,
        );
        return new Response(
          JSON.stringify({
            token: 'sess',
            expiresAt: new Date(NOW + 600_000).toISOString(),
            segments: [],
            assignments: [],
            stream: { url: 'wss://api.test/ws', token: 'jwt' },
          }),
        );
      }) as unknown as typeof fetch,
      now: () => NOW,
      makeSocket: () => {
        const socket = fakeSocket();
        sockets.push(socket);
        return socket;
      },
      setTimer: () => 1,
      clearTimer: () => {},
    });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    await tick();

    store.remove('ids');
    expect(sockets[0]!.closed).toBe(true);
    store.set('ids', { profileId: 'new', sessionId: 's2' });
    await tick();

    expect(profiles).toEqual(['old', 'new']);
    expect(sockets).toHaveLength(2);
    handle.stop();
  });
});

describe('a handshake in flight at logOut (P16)', () => {
  it('writes nothing of the old visitor when it resolves', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'old', sessionId: 's' });
    let answer!: (response: Response) => void;
    const handle = startSession({
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: (() =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })) as unknown as typeof fetch,
      now: () => NOW,
      makeSocket: () => fakeSocket(),
      setTimer: () => 1,
      clearTimer: () => {},
    });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    await tick();

    store.remove('ids');
    answer(
      new Response(
        JSON.stringify({
          token: 'sess',
          expiresAt: new Date(NOW + 600_000).toISOString(),
          segments: [],
          assignments: [a('e1', 'k1', 'v1')],
        }),
      ),
    );
    await tick();

    expect(store.get('session')).toBeNull();
    expect(store.get('assignments')).toBeNull();
    expect(store.get('answers')).toBeNull();
    handle.stop();
  });
});

describe('exposure dedupe across logOut (P16)', () => {
  it("counts the next visitor's exposure on the same page view", () => {
    const store = newStore();
    store.set('ids', { profileId: 'old', sessionId: 's' });
    handshake(store, [a('e1', 'k1', 'v1')]);
    expect(exposeRendered('e1', 'block', store)).toBe(true);
    expect(exposeRendered('e1', 'block', store)).toBe(false);

    store.set('ids', { profileId: 'new', sessionId: 's2' });
    expect(exposeRendered('e1', 'block', store)).toBe(true);
  });
});
