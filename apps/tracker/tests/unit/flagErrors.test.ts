import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handshake } from '../../src/modification/handshake.ts';
import { applyFlags } from '../../src/modification/assignments.ts';
import {
  createStore,
  flagsPageState,
  flagsRequestError,
  getSharedStore,
  markFlagsWaitTimedOut,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import type { FlagError } from '../../src/intemptJs/types/intemptJs.types.ts';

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
  ) {}
}

vi.mock(
  '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts',
  () => ({
    AutoTrackerModule: MockAutoTracker,
  }),
);

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const SOURCE = '1936997015825154048';
const ids = { profileId: 'p1', sessionId: 's1' };
const served = (value: unknown, valueType: string) => ({
  value,
  valueType,
  variationId: 7,
  variant: 'on',
});
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));
const deps = (fetchImpl: typeof fetch, sourceId: string = SOURCE) => ({
  api: 'https://api.test',
  clientToken: SHORT,
  sourceId,
  store: createStore({ onWarn: () => {} }),
  fetchImpl,
  now: () => 1000,
});
const refuse = async (
  status = 401,
  fetchImpl?: typeof fetch,
): Promise<void> => {
  const d = deps(fetchImpl ?? (reply(status, {}) as unknown as typeof fetch));
  expect(await handshake(d, ids)).toEqual({ status: 'failed' });
};
const make = (extra: Record<string, unknown> = {}) =>
  new IntemptJs({
    token: SHORT,
    shopify: false,
    magento: false,
    ...extra,
  });

describe('flag errors on a refused handshake (INT-7454)', () => {
  beforeEach(() => {
    resetSharedStore();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetLogger();
    resetSharedStore();
  });

  it('answers reason error with the FlagError and calls onFlagError for detail and allFlags', async () => {
    vi.useFakeTimers();
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(401);
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });
    expect(consoleSpy).toHaveBeenCalledTimes(1);

    const errors: FlagError[] = [];
    const sdk = make({ onFlagError: (e: FlagError) => errors.push(e) });
    const pending = sdk.variationDetail('checkout', 'dflt');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toEqual({
      value: 'dflt',
      reason: 'error',
      error: { key: 'checkout', kind: 'auth', status: 401 },
    });
    await expect(sdk.variation('checkout', 'dflt')).resolves.toBe('dflt');
    await expect(sdk.allFlags()).resolves.toEqual({});
    expect(errors).toEqual([
      { key: 'checkout', kind: 'auth', status: 401 },
      { key: 'checkout', kind: 'auth', status: 401 },
      { key: null, kind: 'auth', status: 401 },
    ]);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it('reports to a listener registered through onFlagError after construction', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(403);
    markFlagsWaitTimedOut();
    const errors: unknown[] = [];
    const sdk = make();
    sdk.onFlagError((e: unknown) => errors.push(e));
    await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'error',
      error: { key: 'k', kind: 'auth', status: 403 },
    });
    expect(errors).toEqual([{ key: 'k', kind: 'auth', status: 403 }]);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it('returns off and never reports when the visitor opted out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(401);
    const errors: unknown[] = [];
    const sdk = make({ onFlagError: (e: unknown) => errors.push(e) });
    sdk.optOut();
    await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'off',
    });
    expect(errors).toEqual([]);
  });

  it.each([
    [400, 'bad_request'],
    [404, 'bad_request'],
    [500, 'server'],
    [503, 'server'],
  ] as const)(
    'classifies a %i refusal as %s without an auth console line',
    async (status, kind) => {
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      await refuse(status);
      expect(flagsRequestError()).toEqual({ kind, status });
      markFlagsWaitTimedOut();
      const errors: unknown[] = [];
      const sdk = make({ onFlagError: (e: unknown) => errors.push(e) });
      await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
        value: 1,
        reason: 'error',
        error: { key: 'k', kind, status },
      });
      expect(errors).toEqual([{ key: 'k', kind, status }]);
      expect(consoleSpy).not.toHaveBeenCalled();
    },
  );

  it('classifies a network failure and a parse failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(
      0,
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );
    expect(flagsRequestError()).toEqual({ kind: 'network' });
    markFlagsWaitTimedOut();
    const sdk = make();
    await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'error',
      error: { key: 'k', kind: 'network' },
    });

    resetSharedStore();
    await refuse(
      0,
      vi.fn(
        async () => new Response('{not json', { status: 200 }),
      ) as unknown as typeof fetch,
    );
    expect(flagsRequestError()).toEqual({ kind: 'parse' });
    markFlagsWaitTimedOut();
    const sdk2 = make();
    await expect(sdk2.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'error',
      error: { key: 'k', kind: 'parse' },
    });
  });

  it('clears the failure state when a later handshake succeeds or answers bot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(401);
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });

    const ok = {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      segments: [],
      assignments: [],
      flags: {},
    };
    const okD = deps(reply(200, ok) as unknown as typeof fetch);
    expect((await handshake(okD, ids)).status).toBe('ok');
    expect(flagsRequestError()).toBeNull();
    getSharedStore().set('flagDefs', { k: 'boolean' });
    markFlagsWaitTimedOut();
    const errors: FlagError[] = [];
    const sdk = make({ onFlagError: (e: FlagError) => errors.push(e) });
    await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'off',
    });
    expect(errors).toEqual([]);

    resetSharedStore();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(401);
    const botD = deps(reply(200, { token: null }) as unknown as typeof fetch);
    expect(await handshake(botD, ids)).toEqual({ status: 'bot' });
    expect(flagsRequestError()).toBeNull();
  });

  it('keeps serving already-served flags when a background handshake fails', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { k: 'boolean' });
    applyFlags(store, { k: served(true, 'boolean') });
    expect(flagsPageState()?.ready).toBe(true);

    const errors: unknown[] = [];
    const sdk = make({ onFlagError: (e: unknown) => errors.push(e) });
    await expect(sdk.variationDetail('k', false)).resolves.toMatchObject({
      value: true,
      reason: 'targeted',
    });

    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuse(401);
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });
    await expect(sdk.variationDetail('k', false)).resolves.toMatchObject({
      value: true,
      reason: 'targeted',
    });
    await expect(sdk.allFlags()).resolves.toEqual({ k: true });
    expect(errors).toEqual([]);
  });

  it('catches and logs a throwing onFlagError listener, still returning the default', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const records: DiagnosticRecord[] = [];
    configureLogger({ sink: (r) => records.push(r) });
    await refuse(401);
    markFlagsWaitTimedOut();
    const sdk = make({
      onFlagError: () => {
        throw new Error('boom');
      },
    });
    await expect(sdk.variationDetail('k', 1)).resolves.toEqual({
      value: 1,
      reason: 'error',
      error: { key: 'k', kind: 'auth', status: 401 },
    });
    expect(records.map((r) => r.message)).toContain(
      'onFlagError listener threw',
    );
  });
});
