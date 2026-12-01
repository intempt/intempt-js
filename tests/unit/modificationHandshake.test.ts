import { describe, expect, it, vi } from 'vitest';
import { handshake, waitForIds } from '../../src/modification/handshake.ts';
import { createStore } from '../../src/shared/store.ts';

const ids = { profileId: 'p1', sessionId: 's1' };
const deps = (fetchImpl: typeof fetch) => ({
  api: 'https://api.test',
  organization: 'org',
  project: 'proj',
  sourceId: 'src1',
  clientToken: 'a.b.c',
  store: createStore({ win: null }),
  fetchImpl,
  now: () => 1000,
});
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('handshake', () => {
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
    expect(url).toBe(
      'https://api.test/org/projects/proj/optimization/handshake',
    );
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Source a.b.c',
    );
    const body = JSON.parse(init.body as string);
    expect(body.identification).toEqual({
      sourceId: 'src1',
      profileId: 'p1',
      userId: 'u1',
    });
    expect(body.sessionId).toBe('s1');
    expect(d.store.get('session')).toEqual({
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      clientToken: 'a.b.c',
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
});

describe('waitForIds', () => {
  it('resolves when the tracker publishes later, and null on timeout', async () => {
    const store = createStore({ win: null });
    const pending = waitForIds(store, 50);
    store.set('ids', ids);
    expect(await pending).toEqual(ids);
    expect(await waitForIds(createStore({ win: null }), 5)).toBeNull();
  });
});
