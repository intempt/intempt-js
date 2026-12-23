import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import type { FlagError } from '../../src/intemptJs/types/intemptJs.types.ts';

/**
 * A failed `/flags/all` load answers every read with its default and tells the caller why
 * (INT-7454), with the status mapping intempt-swift/-node use: 401/403 auth, 408 timeout,
 * 429/5xx server, other 4xx bad_request. Moved off choose-api by D20 and ruling 13.
 */

const reply = (status: number, json: () => Promise<unknown>) =>
  vi.fn(async () => ({
    ok: status < 400,
    status,
    headers: { get: () => null },
    body: null,
    json,
  }));

const sdk = () =>
  new IntemptJs({
    organization: 'acme',
    project: 'web',
    sourceId: '42',
    writeKey: 'pfx.sec',
  } as never);

beforeEach(() => {
  vi.stubGlobal('btoa', (s: string) =>
    Buffer.from(s, 'binary').toString('base64'),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('flag errors (INT-7454)', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [408, 'timeout'],
    [429, 'server'],
    [500, 'server'],
    [400, 'bad_request'],
    [404, 'bad_request'],
  ] as const)(
    'a %s load answers the default with kind %s',
    async (status, kind) => {
      vi.stubGlobal(
        'fetch',
        reply(status, async () => ({})),
      );
      const client = sdk();
      const errors: FlagError[] = [];
      client.onFlagError((e) => errors.push(e));

      await expect(client.variationDetail('k', 'd')).resolves.toEqual({
        value: 'd',
        reason: 'error',
        error: { key: 'k', kind, status },
      });
      expect(errors).toEqual([{ key: 'k', kind, status }]);
    },
  );

  it('classifies a thrown fetch as network and an unparseable body as parse', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const offline = sdk();
    await expect(offline.variationDetail('k', 1)).resolves.toMatchObject({
      value: 1,
      reason: 'error',
      error: { key: 'k', kind: 'network' },
    });

    vi.stubGlobal(
      'fetch',
      reply(200, async () => {
        throw new SyntaxError('bad json');
      }),
    );
    await expect(sdk().variationDetail('k', 1)).resolves.toMatchObject({
      error: { key: 'k', kind: 'parse' },
    });

    vi.stubGlobal(
      'fetch',
      reply(200, async () => ({ flags: 'nope' })),
    );
    await expect(sdk().variationDetail('k', 1)).resolves.toMatchObject({
      error: { key: 'k', kind: 'parse' },
    });
  });

  it('classifies the 2 s cut-off as timeout and aborts the request', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            signals.push(init.signal as AbortSignal);
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      ),
    );
    const client = sdk();
    const read = client.variationDetail('k', 'd');

    await vi.advanceTimersByTimeAsync(1999);
    expect(signals.some((s) => s?.aborted)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toMatchObject({
      value: 'd',
      error: { key: 'k', kind: 'timeout' },
    });
  });

  it('a failed load is asked again on the next read rather than kept for the page', async () => {
    let status = 500;
    const fetchMock = vi.fn(async () => ({
      ok: status < 400,
      status,
      headers: { get: () => null },
      body: null,
      json: async () => ({ flags: [{ key: 'k', value: 'v', variationId: 1 }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await expect(client.variation('k', 'd')).resolves.toBe('d');
    status = 200;
    await expect(client.variation('k', 'd')).resolves.toBe('v');
  });

  it('a hook that throws is swallowed and the default still answered', async () => {
    vi.stubGlobal(
      'fetch',
      reply(500, async () => ({})),
    );
    const client = sdk();
    client.onFlagError(() => {
      throw new Error('hook');
    });

    await expect(client.variation('k', 'd')).resolves.toBe('d');
  });

  it('allFlags reports a failed load with a null key and answers {}', async () => {
    vi.stubGlobal(
      'fetch',
      reply(503, async () => ({})),
    );
    const client = sdk();
    const errors: FlagError[] = [];
    client.onFlagError((e) => errors.push(e));

    await expect(client.allFlags()).resolves.toEqual({});
    expect(errors).toEqual([{ key: null, kind: 'server', status: 503 }]);
  });

  it('a context without any identifier answers TARGETING_KEY_MISSING with no request', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
      json: async () => ({ flags: [] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    vi.spyOn(
      (client as unknown as { _autoTracker: { getProfileId(): string } })
        ._autoTracker,
      'getProfileId',
    ).mockReturnValue('');
    fetchMock.mockClear();

    await expect(
      client.variationDetail('k', { profileId: '' }, 'd'),
    ).resolves.toMatchObject({
      value: 'd',
      reason: 'error',
      errorCode: 'TARGETING_KEY_MISSING',
    });
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/flags/all'),
      ),
    ).toHaveLength(0);
  });
});
