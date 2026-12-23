import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handshake, waitForIds } from '../../src/modification/handshake.ts';
import { productBodyFor } from '../../src/modification/productBody.ts';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import {
  createStore,
  flagsRequestError,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const SOURCE = '1936997015825154048';
const records: DiagnosticRecord[] = [];
const captureLogs = () => {
  records.length = 0;
  configureLogger({ sink: (r) => records.push(r) });
};
beforeEach(() => resetSharedStore());
afterEach(() => {
  resetLogger();
  resetSharedStore();
});

const ids = { profileId: 'p1', sessionId: 's1' };
const deps = (fetchImpl: typeof fetch, sourceId: string = SOURCE) => ({
  api: 'https://api.test',
  clientToken: SHORT,
  sourceId,
  store: createStore(),
  fetchImpl,
  now: () => 1000,
});
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('handshake', () => {
  it('has the session in the store before the answers are published (CJS-EXP1: a block released by the answer exposes with it)', async () => {
    const d = deps(
      reply(200, {
        token: 'sess',
        expiresAt: 1600,
        segments: [],
        assignments: [
          {
            experienceId: 'e1',
            variantId: 'v1',
            variantKey: 'k1',
            control: false,
            stored: false,
          },
        ],
      }),
    );
    let sessionAtAnswer: unknown = 'never';
    d.store.subscribe('answers', () => {
      sessionAtAnswer = d.store.get('session');
    });
    await handshake(d, ids);
    expect(sessionAtAnswer).toMatchObject({ token: 'sess' });
  });

  it('posts identity with the Source token and stores the session and assignments', async () => {
    const f = reply(200, {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      segments: [4],
      assignments: [
        {
          experienceId: 'e1',
          variantId: 'v1',
          variantKey: 'k1',
          control: false,
          stored: false,
        },
      ],
    });
    const d = deps(f as unknown as typeof fetch);
    const out = await handshake(d, { ...ids, userId: 'u1' });
    expect(out.status).toBe('ok');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/handshake');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Source ${SHORT}`,
    );
    const body = JSON.parse(init.body as string);
    expect(body.identification).toEqual({
      profileId: 'p1',
      userId: 'u1',
    });
    expect(body.sessionId).toBe('s1');
    expect(body.clientTargeting).toBe(true);
    expect(d.store.get('session')).toEqual({
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      clientToken: SHORT,
    });
  });

  it('stores nothing for a bot answer', async () => {
    const d = deps(
      reply(200, {
        token: null,
        expiresAt: 0,
        segments: [],
        assignments: [],
      }) as unknown as typeof fetch,
    );
    expect(await handshake(d, ids)).toEqual({ status: 'bot' });
    expect(d.store.get('session')).toBeNull();
    expect(d.store.get('answers')).toBeNull();
  });

  it('reports failure on 401, bad bodies and network errors', async () => {
    for (const f of [
      reply(401, {}),
      reply(200, { nope: true }),
      vi.fn(async () => {
        throw new Error('offline');
      }),
    ]) {
      const d = deps(f as unknown as typeof fetch);
      expect(await handshake(d, ids)).toEqual({ status: 'failed' });
      expect(d.store.get('session')).toBeNull();
    }
  });

  it('stores timezone, frequency, priority and body, and applies a later handshake live (plan 402)', async () => {
    const store = createStore({ onWarn: () => {} });
    const first = {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      segments: [1],
      timezone: 'Asia/Tbilisi',
      frequency: [{ displayableId: 'ed:e1', once: true }],
      assignments: [
        {
          experienceId: 'e1',
          variantId: 'v1',
          variantKey: 'k1',
          control: false,
          stored: false,
          priority: 2,
          selectorName: 'hero',
          body: { name: 'Maya' },
          productScoped: true,
        },
      ],
    };
    const second = {
      ...first,
      assignments: [
        {
          experienceId: 'e1',
          variantId: 'v1',
          variantKey: 'k1',
          control: false,
          stored: false,
          priority: 2,
        },
      ],
    };
    const third = {
      ...first,
      assignments: [
        {
          experienceId: 'e1',
          variantId: 'v2',
          variantKey: 'k2',
          control: false,
          stored: false,
          priority: 2,
        },
      ],
    };
    const f = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(first), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(second), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(third), { status: 200 }),
      );
    const d = {
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 1000,
    };
    await handshake(d, ids);
    expect(store.get('timezone')).toBe('Asia/Tbilisi');
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });
    expect(store.get('assignments')?.e1?.priority).toBe(2);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    await handshake(d, ids);
    // JS-97: a product body is held in this tab, not in the shared 'assignments' / 'variantBodies'.
    expect(store.get('assignments')?.e1?.body).toBeUndefined();
    expect(productBodyFor('e1', store.get('assignments')?.e1)).toEqual({
      name: 'Maya',
    });
    expect(store.get('assignments')?.e1?.selectorName).toBe('hero');
    expect(store.get('variantBodies')?.e1?.body).toBeNull();
    expect(store.get('variantBodies')?.e1?.selectorName).toBe('hero');
    expect(store.get('variantBodies')?.e1?.productScoped).toBe(true);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    await handshake(d, ids);
    // Plan 402: the resync handshake updates the open page live, not a staged pending state.
    expect(store.get('answers')?.e1?.variantKey).toBe('k2');
    expect(store.get('pendingAssignments')).toBeNull();
  });

  it('defensively drops non-object and over-cap assignment bodies while keeping the arm', async () => {
    const f = reply(200, {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      segments: [],
      assignments: [
        {
          experienceId: 'e1',
          variantId: 'v1',
          variantKey: 'k1',
          control: false,
          stored: false,
          selectorName: 'readonly',
          body: 'not-an-object',
        },
        {
          experienceId: 'e2',
          variantId: 'v2',
          variantKey: 'k2',
          control: false,
          stored: false,
          body: { text: 'x'.repeat(64 * 1024) },
        },
      ],
    });
    const d = deps(f as unknown as typeof fetch);
    await handshake(d, ids);
    expect(d.store.get('assignments')?.e1?.body).toBeUndefined();
    expect(d.store.get('assignments')?.e2?.body).toBeUndefined();
    expect(d.store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(d.store.get('variantBodies')?.e1?.body).toBeNull();
  });

  it('applies a first successful handshake after a failed attempt (stored answers already rendered)', async () => {
    const store = createStore({ onWarn: () => {} });
    store.set('answers', { e0: { variantKey: 'old', at: 1 } });
    let call = 0;
    const f = vi.fn(async () => {
      call += 1;
      if (call === 1) return new Response('', { status: 503 });
      return new Response(
        JSON.stringify({
          token: 'sess',
          expiresAt: '2030-01-01T00:00:00Z',
          segments: [],
          assignments: [
            {
              experienceId: 'e1',
              variantId: 'v1',
              variantKey: 'k1',
              control: false,
              stored: false,
            },
          ],
        }),
        { status: 200 },
      );
    });
    const d = {
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 1000,
    };
    expect((await handshake(d, ids)).status).toBe('failed');
    expect((await handshake(d, ids)).status).toBe('ok');
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });
});

describe('handshake request and failure logging', () => {
  const okBody = {
    token: 'sess',
    expiresAt: '2030-01-01T00:00:00Z',
    segments: [],
    assignments: [],
  };

  it('sends a JSON POST with an upper-case device', async () => {
    const f = reply(200, okBody);
    await handshake(deps(f as unknown as typeof fetch), ids);
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    expect(JSON.parse(init.body as string).device).toBe('DESKTOP');
    expect(JSON.parse(init.body as string).clientTargeting).toBe(true);
  });

  it('logs and records an auth refusal once per page naming the source, never the token', async () => {
    captureLogs();
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps(reply(401, okBody) as unknown as typeof fetch);
    expect(await handshake(d, ids)).toEqual({ status: 'failed' });
    expect(d.store.get('session')).toBeNull();
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });
    expect(records).toEqual([]);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const line = String(consoleSpy.mock.calls[0][0]);
    expect(line).toContain(SOURCE);
    expect(line).toContain('401');
    expect(line).not.toContain(SHORT);

    expect(await handshake(d, ids)).toEqual({ status: 'failed' });
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it('redacts the token when the source id is absent or empty', async () => {
    for (const sourceId of ['', '   ']) {
      resetSharedStore();
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const d = deps(reply(403, okBody) as unknown as typeof fetch, sourceId);
      expect(await handshake(d, ids)).toEqual({ status: 'failed' });
      expect(flagsRequestError()).toEqual({ kind: 'auth', status: 403 });
      const line = String(consoleSpy.mock.calls[0]?.[0]);
      expect(line).toContain(`****${SHORT.slice(-4)}`);
      expect(line).not.toContain(SHORT);
      consoleSpy.mockRestore();
    }
  });

  it.each([
    [400, 'bad_request'],
    [404, 'bad_request'],
    [500, 'server'],
    [503, 'server'],
  ] as const)(
    'records a %i refusal as %s without the auth log',
    async (status, kind) => {
      captureLogs();
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const d = deps(reply(status, okBody) as unknown as typeof fetch);
      expect(await handshake(d, ids)).toEqual({ status: 'failed' });
      expect(flagsRequestError()).toEqual({ kind, status });
      expect(consoleSpy).not.toHaveBeenCalled();
      expect(records.map((r) => r.message)).toEqual([
        `handshake answered ${status}`,
      ]);
    },
  );

  it('logs a network failure with its error and records the network kind', async () => {
    captureLogs();
    const boom = new Error('offline');
    const d = deps(
      vi.fn(async () => {
        throw boom;
      }) as unknown as typeof fetch,
    );
    expect(await handshake(d, ids)).toEqual({ status: 'failed' });
    expect(flagsRequestError()).toEqual({ kind: 'network' });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      message: 'handshake failed',
      detail: boom,
    });
  });

  it('clears the failure state on a successful handshake and on a bot answer', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = deps(reply(401, okBody) as unknown as typeof fetch);
    await handshake(refused, ids);
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });

    const ok = deps(reply(200, okBody) as unknown as typeof fetch);
    expect((await handshake(ok, ids)).status).toBe('ok');
    expect(flagsRequestError()).toBeNull();

    await handshake(refused, ids);
    expect(flagsRequestError()).toEqual({ kind: 'auth', status: 401 });
    const bot = deps(reply(200, { token: null }) as unknown as typeof fetch);
    expect(await handshake(bot, ids)).toEqual({ status: 'bot' });
    expect(flagsRequestError()).toBeNull();
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it('applies an answer without a segments field', async () => {
    const d = deps(
      reply(200, {
        token: 't',
        expiresAt: 'x',
        assignments: [],
      }) as unknown as typeof fetch,
    );
    expect((await handshake(d, ids)).status).toBe('ok');
  });

  it.each([
    ['a null body', null],
    ['a numeric token', { ...okBody, token: 5 }],
    ['a missing token', { segments: [], assignments: [] }],
    ['assignments that are not a list', { ...okBody, assignments: {} }],
  ])('rejects %s as failed without logging or storing', async (_n, body) => {
    captureLogs();
    const d = deps(reply(200, body) as unknown as typeof fetch);
    expect(await handshake(d, ids)).toEqual({ status: 'failed' });
    expect(d.store.get('session')).toBeNull();
    expect(flagsRequestError()).toEqual({ kind: 'parse' });
    expect(records).toEqual([]);
  });
});

describe('waitForIds', () => {
  it('ignores an empty ids value and waits for a real one', async () => {
    const store = createStore();
    const pending = waitForIds(store, 200);
    store.set('ids', null as never);
    store.set('ids', ids);
    expect(await pending).toEqual(ids);
  });

  it('resolves when the tracker publishes later, and null on timeout', async () => {
    const store = createStore();
    const pending = waitForIds(store, 50);
    store.set('ids', ids);
    expect(await pending).toEqual(ids);
    expect(await waitForIds(createStore({ win: null }), 5)).toBeNull();
  });
});

describe('handshake productId (plan 236: the product on the page reaches rendering)', () => {
  const ok = () =>
    reply(200, {
      token: 'sess',
      expiresAt: 1600,
      segments: [],
      assignments: [],
    });
  const bodyOf = (f: ReturnType<typeof reply>) =>
    JSON.parse(
      (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );

  it('sends the productId of the page on the handshake', async () => {
    const f = ok();
    await handshake(deps(f as unknown as typeof fetch), ids, {
      productId: 'p-42',
    });
    expect(bodyOf(f).productId).toBe('p-42');
  });

  it('sends no productId key when the page has no product', async () => {
    const f = ok();
    await handshake(deps(f as unknown as typeof fetch), ids, {
      productId: null,
    });
    expect('productId' in bodyOf(f)).toBe(false);
  });
});
