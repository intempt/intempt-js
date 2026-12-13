import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';

/**
 * Flags on the web (PLAN.md §7 ruling 13, 2026-11-30): on load the SDK fetches `/flags/all`
 * beside `choose-web`, reads answer from that map in memory, and the first read of each served
 * flag per page sends `/flags/expose`. These replace the choose-api flag tests: D20 takes flags
 * off choose-api, so asserting that route here would assert a path the platform removes.
 */

type Reply = { status?: number; body?: unknown; never?: boolean };
type Route = string;

const ok = (body: unknown): Reply => ({ status: 200, body });

/** A fetch that answers by route; every call is recorded with its parsed body. */
const router = (routes: Record<Route, Reply | (() => Reply)>) => {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const route = Object.keys(routes).find((r) => String(url).includes(r));
    const entry = route ? routes[route] : { status: 200, body: {} };
    const reply = typeof entry === 'function' ? entry() : entry;
    if (reply.never) {
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        ),
      );
    }
    const status = reply.status ?? 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      headers: { get: () => null },
      body: null,
      json: async () => reply.body,
    });
  });
  return fn;
};

const callsTo = (fetchMock: ReturnType<typeof router>, route: string) =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).includes(route))
    .map(([url, init]) => ({
      url: String(url),
      init: init as RequestInit,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }));

const SERVED = {
  flags: [
    { key: 'checkout_v2', value: true, variationId: 11, reason: 'targeted' },
    { key: 'banner', value: 'blue', variationId: 12, valueType: 'string' },
    { key: 'limits', value: { max: 3 }, variationId: 13 },
    { key: 'ratio', value: 0.5, variationId: 14 },
    { key: 'unvaried', value: 'x' },
    { key: 'off_flag', value: null, reason: 'off' },
  ],
};

const sdk = () =>
  new IntemptJs({
    organization: 'acme',
    project: 'web',
    sourceId: '42',
    writeKey: 'pfx.sec',
  } as never);

/** The ids the SDK already holds; IntemptJs has no public getter for them. */
const idsOf = (client: IntemptJs) => {
  const tracker = (
    client as unknown as {
      _autoTracker: { getProfileId(): string; getSessionId(): string };
    }
  )._autoTracker;
  return {
    profileId: tracker.getProfileId(),
    sessionId: tracker.getSessionId(),
  };
};

const flush = () => new Promise((r) => setTimeout(r, 0));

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

describe('flags load (ruling 13)', () => {
  it('posts /flags/all on load with the visitor identification, the device and the write key', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    const [all] = callsTo(fetchMock, '/flags/all');
    expect(all.url).toMatch(/\/acme\/projects\/web\/flags\/all$/);
    expect(all.init.method).toBe('POST');
    expect((all.init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('pfx:sec').toString('base64')}`,
    );
    expect(all.body).toEqual({
      identification: { sourceId: '42', profileId: idsOf(client).profileId },
      device: 'desktop',
    });
  });

  it('does not wait for choose-web: both requests leave in the same tick', () => {
    const fetchMock = router({
      '/optimization/choose-web': { never: true },
      '/flags/all': ok(SERVED),
    });
    vi.stubGlobal('fetch', fetchMock);
    sdk();

    expect(callsTo(fetchMock, '/optimization/choose-web')).toHaveLength(1);
    expect(callsTo(fetchMock, '/flags/all')).toHaveLength(1);
  });

  it('never reads flags from choose-api (D20)', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    await client.variation('checkout_v2', false);
    await client.allFlags();

    expect(callsTo(fetchMock, '/optimization/choose-api')).toHaveLength(0);
  });

  it('makes no flag request for an opted-out visitor and answers the default', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    client.optOut();
    fetchMock.mockClear();

    await expect(client.variation('checkout_v2', false)).resolves.toBe(false);
    await expect(
      client.variation('banner', { userId: 'u-2' }, 'red'),
    ).resolves.toBe('red');
    await expect(client.allFlags()).resolves.toEqual({});
    await flush();
    expect(callsTo(fetchMock, '/flags/')).toHaveLength(0);
  });
});

describe('variation reads from memory', () => {
  it('answers the served value from the load, with no request of its own', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await expect(client.variation('checkout_v2', false)).resolves.toBe(true);
    await expect(client.variation('banner', 'red')).resolves.toBe('blue');
    expect(callsTo(fetchMock, '/flags/all')).toHaveLength(1);
  });

  it('a read before the load answered waits for that same request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/flags/all')) await gate;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: null,
        json: async () => SERVED,
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    const pending = client.variation('checkout_v2', false);
    release();
    await expect(pending).resolves.toBe(true);
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/flags/all')),
    ).toHaveLength(1);
  });

  it('answers the default for an unknown key and for a key served null', async () => {
    vi.stubGlobal('fetch', router({ '/flags/all': ok(SERVED) }));
    const client = sdk();

    await expect(client.variation('nope', 'dflt')).resolves.toBe('dflt');
    await expect(client.variation('off_flag', 'dflt')).resolves.toBe('dflt');
    await expect(client.variationDetail('nope', 'dflt')).resolves.toEqual({
      value: 'dflt',
      reason: 'off',
    });
  });

  it('accepts the cross-SDK form (key, context, default, options) as well as (key, default)', async () => {
    vi.stubGlobal('fetch', router({ '/flags/all': ok(SERVED) }));
    const client = sdk();

    await expect(
      client.variation('banner', undefined, 'red', { disableExposure: true }),
    ).resolves.toBe('blue');
    await expect(client.variation('banner', 'red')).resolves.toBe('blue');
  });

  it('variationDetail carries the served variation, reason, rule and variant', async () => {
    vi.stubGlobal(
      'fetch',
      router({
        '/flags/all': ok({
          flags: [
            {
              key: 'k',
              value: 'v',
              variationId: 7,
              valueType: 'string',
              reason: 'targeted',
              rule: 2,
              variant: 'B',
            },
          ],
        }),
      }),
    );
    const client = sdk();

    await expect(client.variationDetail('k', 'd')).resolves.toEqual({
      value: 'v',
      reason: 'targeted',
      variationId: 7,
      valueType: 'string',
      rule: 2,
      variant: 'B',
    });
  });

  it('a value of another type than the default answers the default with TYPE_MISMATCH', async () => {
    vi.stubGlobal('fetch', router({ '/flags/all': ok(SERVED) }));
    const client = sdk();

    await expect(client.variationDetail('banner', false)).resolves.toEqual({
      value: false,
      reason: 'error',
      errorCode: 'TYPE_MISMATCH',
    });
    await expect(client.boolVariation('banner', false)).resolves.toBe(false);
    await expect(client.stringVariation('banner', 'red')).resolves.toBe('blue');
    await expect(client.numberVariation('ratio', 1)).resolves.toBe(0.5);
    await expect(client.numberVariation('banner', 1)).resolves.toBe(1);
    await expect(client.jsonVariation('limits', {})).resolves.toEqual({
      max: 3,
    });
    await expect(client.jsonVariation('limits', [])).resolves.toEqual({
      max: 3,
    });
    await expect(client.jsonVariation('banner', {})).resolves.toEqual({});
    await expect(client.jsonVariation('banner', null)).resolves.toBe('blue');
  });

  it('never throws for a bad key: default, FLAG_NOT_FOUND, no request (PLAN §3 S11)', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await expect(client.variation('', 'd')).resolves.toBe('d');
    await expect(client.variationDetail('bad key!', 'd')).resolves.toEqual({
      value: 'd',
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });
    expect(callsTo(fetchMock, '/flags/all')).toHaveLength(1);
  });

  it('a context naming another person loads that person once, with their userId', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await client.variation('banner', { userId: 'u-9' }, 'red');
    await client.variation('ratio', { userId: 'u-9' }, 1);

    const loads = callsTo(fetchMock, '/flags/all');
    expect(loads).toHaveLength(2);
    expect(loads[1].body.identification).toEqual({
      sourceId: '42',
      profileId: idsOf(client).profileId,
      userId: 'u-9',
    });
  });

  it('waitForInitialization resolves once the load answered', async () => {
    vi.stubGlobal('fetch', router({ '/flags/all': { never: true } }));
    vi.useFakeTimers();
    const client = sdk();
    let done = false;
    void client.waitForInitialization(500).then(() => (done = true));

    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});

describe('exposure: first read of each flag per page (ruling 13)', () => {
  it('sends /flags/expose once per flag with the identification, device, variation and session', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await client.variation('checkout_v2', false);
    await client.variation('checkout_v2', false);
    await client.boolVariation('checkout_v2', false);
    await flush();

    const exposes = callsTo(fetchMock, '/flags/expose');
    expect(exposes).toHaveLength(1);
    expect(exposes[0].url).toMatch(/\/acme\/projects\/web\/flags\/expose$/);
    expect(exposes[0].init.method).toBe('POST');
    expect(exposes[0].body).toEqual({
      identification: { sourceId: '42', profileId: idsOf(client).profileId },
      device: 'desktop',
      key: 'checkout_v2',
      variationId: 11,
      sessionId: idsOf(client).sessionId,
    });
  });

  it('SITE-DEANON-010 stamps noEnrich on the exposure only when the page opted out', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    const page = globalThis as { __intemptNoEnrich?: unknown };

    try {
      await client.variation('banner', 'red');
      await flush();
      page.__intemptNoEnrich = true;
      await client.variation('checkout_v2', false);
      await flush();
    } finally {
      delete page.__intemptNoEnrich;
    }

    const exposes = callsTo(fetchMock, '/flags/expose');
    expect(exposes.map((e) => [e.body.key, e.body.noEnrich])).toEqual([
      ['banner', undefined],
      ['checkout_v2', true],
    ]);
  });

  it('sends nothing for disableExposure, an unserved key, a served key without a variation, or a type mismatch', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    await client.variation('banner', undefined, 'red', {
      disableExposure: true,
    });
    await client.variation('nope', 'd');
    await client.variation('off_flag', 'd');
    await client.variation('unvaried', 'd');
    await client.variation('ratio', 'not a number');
    await flush();

    expect(callsTo(fetchMock, '/flags/expose')).toHaveLength(0);
  });

  it('allFlags records nothing until a key is read, then that key once', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    const flags = await client.allFlags();
    expect(Object.keys(flags).sort()).toEqual([
      'banner',
      'checkout_v2',
      'limits',
      'ratio',
      'unvaried',
    ]);
    expect('banner' in flags).toBe(true);
    await flush();
    expect(callsTo(fetchMock, '/flags/expose')).toHaveLength(0);

    expect(flags.banner).toBe('blue');
    expect(flags.banner).toBe('blue');
    await client.variation('banner', 'red');
    await flush();
    const exposes = callsTo(fetchMock, '/flags/expose');
    expect(exposes.map((e) => e.body.key)).toEqual(['banner']);
  });

  it('a failed expose is not retried and never reaches the read', async () => {
    const fetchMock = router({
      '/flags/all': ok(SERVED),
      '/flags/expose': { status: 500, body: {} },
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    const errors = vi.fn();
    client.onFlagError(errors);

    await expect(client.variation('checkout_v2', false)).resolves.toBe(true);
    await client.variation('checkout_v2', false);
    await flush();

    expect(callsTo(fetchMock, '/flags/expose')).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('review fixes (desktop/web-editor/intempt-js batch round 1)', () => {
  type Internals = { _flags: { changed(keys: string[]): void } };
  const changed = (c: IntemptJs, keys: string[]) =>
    (c as unknown as Internals)._flags.changed(keys);

  it('keeps the served value when the reload after flags_changed fails', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      router({
        '/flags/all': () => (calls++ === 0 ? ok(SERVED) : { status: 500 }),
      }),
    );
    const client = sdk();
    await client.variation('banner', 'red');

    changed(client, ['banner']);
    await flush();
    await flush();

    expect(calls).toBeGreaterThan(1);
    await expect(client.variation('banner', 'red')).resolves.toBe('blue');
  });

  describe('a failed reload after flags_changed', () => {
    const reload = (answers: Array<() => Reply>) => {
      let calls = 0;
      const fetchMock = router({
        '/flags/all': () => (calls++ === 0 ? ok(SERVED) : answers[calls - 2]()),
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };
    const GREEN = () => ok({ flags: [{ key: 'banner', value: 'green' }] });

    beforeEach(() => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    it.each([
      ['a 500', () => ({ status: 500 }), 100],
      ['a 429', () => ({ status: 429 }), 100],
      ['a 401', () => ({ status: 401 }), 100],
      ['a timeout', () => ({ never: true }), 2_100],
    ])('retries the stale keys after %s', async (_name, failure, failedBy) => {
      const fetchMock = reload([failure as () => Reply, GREEN]);
      const client = sdk();
      await vi.advanceTimersByTimeAsync(0);
      await client.variation('banner', 'red');

      changed(client, ['banner']);
      await vi.advanceTimersByTimeAsync(failedBy);
      await expect(client.variation('banner', 'red')).resolves.toBe('blue');

      await vi.advanceTimersByTimeAsync(1_000);
      const loads = callsTo(fetchMock, '/flags/all');
      expect(loads).toHaveLength(3);
      expect(loads[2].body.keys).toEqual(['banner']);
      await expect(client.variation('banner', 'red')).resolves.toBe('green');
    });

    it('gives up after a bounded number of attempts instead of looping', async () => {
      const fetchMock = router({
        '/flags/all': (() => {
          let n = 0;
          return () => (n++ === 0 ? ok(SERVED) : { status: 500 });
        })(),
      });
      vi.stubGlobal('fetch', fetchMock);
      const client = sdk();
      await vi.advanceTimersByTimeAsync(0);
      await client.variation('banner', 'red');

      changed(client, ['banner']);
      await vi.advanceTimersByTimeAsync(60 * 60_000);

      const count = callsTo(fetchMock, '/flags/all').length;
      expect(count).toBeGreaterThan(2);
      expect(count).toBeLessThanOrEqual(10);
    });

    it('stops retrying once the visitor opts out', async () => {
      const fetchMock = reload([() => ({ status: 500 }), GREEN]);
      const client = sdk();
      await vi.advanceTimersByTimeAsync(0);
      await client.variation('banner', 'red');

      changed(client, ['banner']);
      await vi.advanceTimersByTimeAsync(100);
      client.optOut();
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(callsTo(fetchMock, '/flags/all')).toHaveLength(2);
    });
  });

  it('records a new exposure when a live change serves another variation', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let calls = 0;
    const fetchMock = router({
      '/flags/all': () =>
        calls++ === 0
          ? ok(SERVED)
          : ok({ flags: [{ key: 'banner', value: 'green', variationId: 99 }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    await client.variation('banner', 'red');

    changed(client, ['banner']);
    await flush();
    await flush();
    await client.variation('banner', 'red');
    await flush();

    expect(
      callsTo(fetchMock, '/flags/expose').map((c) => c.body.variationId),
    ).toEqual([12, 99]);
  });

  it('sends no exposure when the visitor opts out while the read is in flight', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();

    const pending = client.variation('checkout_v2', false);
    client.optOut();
    await pending;
    await flush();

    expect(callsTo(fetchMock, '/flags/expose')).toHaveLength(0);
  });

  it('derives mobile from a mobile user agent', async () => {
    const fetchMock = router({ '/flags/all': ok(SERVED) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    });
    sdk();

    expect(callsTo(fetchMock, '/flags/all')[0].body.device).toBe('mobile');
  });

  it('resolves to the default rather than throwing when the write key cannot be base64-encoded', async () => {
    vi.stubGlobal('btoa', () => {
      throw new DOMException('bad char', 'InvalidCharacterError');
    });
    vi.stubGlobal('fetch', router({ '/flags/all': ok(SERVED) }));

    await expect(sdk().variation('banner', 'safe')).resolves.toBe('safe');
  });
});
