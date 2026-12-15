import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXPOSURE_EVENT,
  listen,
} from '../../src/modification/shared/events.ts';
import {
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  applyFlags,
  applyHandshake,
} from '../../src/modification/assignments.ts';

const autoTrackerInstances: MockAutoTracker[] = [];

class MockAutoTracker {
  doNotTrack = false;
  init = vi.fn();
  refresh = vi.fn();
  getProfileId = vi.fn(() => 'profile-1');
  getSessionId = vi.fn(() => 'session-1');
  touchSession = vi.fn();
  publishIds = vi.fn();
  getPageId = vi.fn(() => 'page-1');
  constructor(
    public config: unknown,
    public api: string,
  ) {
    autoTrackerInstances.push(this);
  }
}

vi.mock(
  '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts',
  () => ({
    AutoTrackerModule: MockAutoTracker,
  }),
);

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const served = (value: unknown, valueType: string) => ({
  value,
  valueType,
  variationId: 7,
  variant: 'on',
});
const make = () =>
  new IntemptJs({ token: SHORT, shopify: false, magento: false });

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe('flags wait for the first handshake flags map (plan.md item 196a)', () => {
  beforeEach(() => {
    autoTrackerInstances.length = 0;
    resetSharedStore();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSharedStore();
  });

  it('variation waits for the first handshake flags and resolves the served value', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    const sdk = make();
    const pending = sdk.boolVariation('new-nav', false);
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    await expect(pending).resolves.toBe(true);
  });

  it('variationDetail waits and returns the targeted detail', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    const sdk = make();
    const pending = sdk.variationDetail('new-nav', false);
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    await expect(pending).resolves.toMatchObject({
      value: true,
      reason: 'targeted',
      variationId: 7,
      valueType: 'boolean',
    });
  });

  it('allFlags waits for the first handshake flags map', async () => {
    const store = getSharedStore();
    const sdk = make();
    const pending = sdk.allFlags();
    applyFlags(store, { a: served(1, 'number') });
    expect({ ...(await pending) }).toEqual({ a: 1 });
  });

  it('waitForInitialization resolves on the first flags write, and immediately once ready', async () => {
    const store = getSharedStore();
    const sdk = make();
    let settled = false;
    const pending = sdk.waitForInitialization().then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    applyFlags(store, { k: served(true, 'boolean') });
    await pending;
    expect(settled).toBe(true);

    let second = false;
    const again = sdk.waitForInitialization().then(() => {
      second = true;
    });
    await flushMicrotasks();
    expect(second).toBe(true);
    await again;
  });

  it('detail waits at most 2 s when modification never loads, and remembers the timeout', async () => {
    vi.useFakeTimers();
    const sdk = make();
    let settled = false;
    const pending = sdk.variationDetail('new-nav', false);
    pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const detail = await pending;
    expect(settled).toBe(true);
    expect(detail).toEqual({
      value: false,
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });

    let second = false;
    const again = sdk.variationDetail('new-nav', false).then((d) => {
      second = true;
      return d;
    });
    await flushMicrotasks();
    expect(second).toBe(true);
    expect(await again).toEqual(detail);
  });

  it('waitForInitialization caps at 2 s and forwards a custom timeoutMs', async () => {
    vi.useFakeTimers();
    const sdk = make();
    let done = false;
    const wait = sdk.waitForInitialization().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(done).toBe(true);

    resetSharedStore();
    const sdk2 = make();
    let done2 = false;
    const wait2 = sdk2.waitForInitialization(500).then(() => {
      done2 = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(done2).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait2;
    expect(done2).toBe(true);

    // a short custom wait does not remember a page timeout: the standard cap still waits
    let still = false;
    const wait3 = sdk2.waitForInitialization().then(() => {
      still = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(still).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    await wait3;
    expect(still).toBe(true);
  });

  it('cached localStorage flags do not satisfy the wait before this page handshake', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { k: 'boolean' });
    store.set('flags', { k: served(false, 'boolean') });
    const sdk = make();
    let settled = false;
    const pending = sdk.boolVariation('k', false).then((v) => {
      settled = true;
      return v;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    applyFlags(store, { k: served(true, 'boolean') });
    await expect(pending).resolves.toBe(true);
  });

  it('concurrent reads before flags all resolve the served value and expose once', async () => {
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    const sdk = make();
    const pending = Promise.all([
      sdk.boolVariation('new-nav', false),
      sdk.variationDetail('new-nav', false),
      sdk.boolVariation('new-nav', false),
    ]);
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    const [first, detail, third] = await pending;
    off();
    expect([first, detail.value, third]).toEqual([true, true, true]);
    expect(seen).toEqual([
      { contract: 1, kind: 'flag', flagKey: 'new-nav', variationId: 7 },
    ]);
  });

  it('no exposure on timeout; disableExposure exposes nothing; a later read exposes once', async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const store = getSharedStore();
    store.set('flagDefs', { k: 'boolean' });
    const sdk = make();
    const pending = sdk.variationDetail('k', false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ value: false, reason: 'off' });
    expect(seen).toEqual([]);

    applyFlags(store, { k: served(true, 'boolean') });
    expect(
      await sdk.boolVariation('k', undefined, false, {
        disableExposure: true,
      }),
    ).toBe(true);
    expect(seen).toEqual([]);
    expect(await sdk.boolVariation('k', false)).toBe(true);
    expect(seen).toEqual([
      { contract: 1, kind: 'flag', flagKey: 'k', variationId: 7 },
    ]);
    await sdk.boolVariation('k', false);
    expect(seen).toHaveLength(1);
    off();
  });

  it('an opted-out visitor returns off immediately without waiting and records no exposure', async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const sdk = make();
    sdk.optOut();
    let settled = false;
    const pending = sdk.variationDetail('k', 'dflt').then((d) => {
      settled = true;
      return d;
    });
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await pending).toEqual({ value: 'dflt', reason: 'off' });
    expect(seen).toEqual([]);

    let readyDone = false;
    const wait = sdk.waitForInitialization().then(() => {
      readyDone = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(readyDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(readyDone).toBe(true);
    off();
  });

  it('reads a later SSE flags update after the first handshake', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    const sdk = make();
    applyHandshake(store, {
      token: 't',
      expiresAt: 'x',
      segments: [],
      assignments: [],
      flags: { 'new-nav': served(false, 'boolean') },
    } as never);
    await expect(sdk.boolVariation('new-nav', true)).resolves.toBe(false);
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    await expect(sdk.boolVariation('new-nav', false)).resolves.toBe(true);
    await expect(sdk.waitForInitialization()).resolves.toBeUndefined();
  });

  it('an answered handshake with no flags marks the page ready', async () => {
    vi.useFakeTimers();
    const store = getSharedStore();
    store.set('flagDefs', { k: 'boolean' });
    applyHandshake(store, {
      token: 't',
      expiresAt: 'x',
      segments: [],
      assignments: [],
    } as never);
    const sdk = make();
    let settled = false;
    const pending = sdk.variationDetail('k', false).then((d) => {
      settled = true;
      return d;
    });
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await pending).toEqual({ value: false, reason: 'off' });
  });

  it('after the cap, cached flags from an earlier page are served and exposed once', async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const store = getSharedStore();
    store.set('flagDefs', { k: 'boolean' });
    store.set('flags', { k: served(true, 'boolean') });
    const sdk = make();
    const pending = sdk.variationDetail('k', false);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toMatchObject({
      value: true,
      reason: 'targeted',
      variationId: 7,
    });
    expect(seen).toEqual([
      { contract: 1, kind: 'flag', flagKey: 'k', variationId: 7 },
    ]);
    await sdk.variationDetail('k', false);
    expect(seen).toHaveLength(1);
    off();
  });

  it('keeps declared-unserved and unknown-key semantics once flags are ready', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { limit: 'number' });
    applyFlags(store, {});
    const sdk = make();
    await expect(sdk.variationDetail('limit', 5)).resolves.toMatchObject({
      value: 5,
      reason: 'off',
    });
    await expect(sdk.variationDetail('nope', 'dflt')).resolves.toMatchObject({
      value: 'dflt',
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });
  });
});
