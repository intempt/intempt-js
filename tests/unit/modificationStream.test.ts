import { describe, expect, it, vi } from 'vitest';
import {
  attachStream,
  startSession,
  type StreamLike,
} from '../../src/modification/stream.ts';
import { createStore } from '../../src/shared/store.ts';

function fakeStream(): StreamLike & {
  emit: (type: string, data: unknown) => void;
  closed: boolean;
} {
  const handlers = new Map<string, (e: MessageEvent) => void>();
  const s = {
    readyState: 1,
    closed: false,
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

const a = (id: string, key: string | null, vid: string | null) => ({
  experienceId: id,
  variantKey: key,
  variantId: vid,
  control: key === null,
  stored: false,
});

describe('attachStream', () => {
  it('applies segments with arms, then merges assignments', () => {
    const store = createStore({ win: null });
    const s = fakeStream();
    attachStream(s, store, () => 5);
    s.emit('segments', { segments: [1], arms: [a('e1', 'k', 'v1')], ts: 1 });
    s.emit('assignments', { assignments: [a('e2', null, null)] });
    expect(store.get('segments')).toEqual({ ids: [1], at: 5 });
    expect(store.get('arms')).toEqual({ e1: 'v1' });
    expect(Object.keys(store.get('answers') ?? {})).toEqual(['e1', 'e2']);
  });

  it('replaces the flag set on a flags event', () => {
    const s = fakeStream();
    const store = createStore({ storage: window.localStorage });
    attachStream(s, store);
    const f = (value: boolean) => ({
      value,
      valueType: 'boolean',
      variationId: 'v',
      variant: null,
    });
    s.emit('flags', { flags: { a: f(true), b: f(false) } });
    s.emit('flags', { flags: { b: f(true) } });
    expect(Object.keys(store.get('flags') ?? {})).toEqual(['b']);
    s.emit('flags', { flags: {} });
    expect(store.get('flags')).toEqual({});
  });

  it('ignores malformed events', () => {
    const store = createStore({ win: null });
    const s = fakeStream();
    attachStream(s, store);
    s.emit('segments', 'not-an-object');
    expect(store.get('segments')).toBeNull();
  });
});

describe('startSession', () => {
  const ok = {
    token: 'sess',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    segments: [],
    assignments: [],
  };
  const base = (fetchImpl: typeof fetch, over = {}) => {
    const store = createStore({ win: null });
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const streams: ReturnType<typeof fakeStream>[] = [];
    const timers: Array<{ cb: () => void; ms: number }> = [];
    return {
      streams,
      timers,
      store,
      deps: {
        api: 'https://api.test',
        organization: 'o',
        project: 'p',
        sourceId: 'x',
        clientToken: 'a.b.c',
        store,
        fetchImpl,
        makeStream: (url: string) => {
          const s = fakeStream();
          (s as { url?: string }).url = url;
          streams.push(s);
          return s;
        },
        setTimer: (cb: () => void, ms: number) => timers.push({ cb, ms }),
        clearTimer: () => {},
        ...over,
      },
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('opens the stream with the session token after the handshake', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect((t.streams[0] as unknown as { url: string }).url).toBe(
      'https://api.test/o/projects/p/experiences/stream?token=sess',
    );
  });

  it('re-handshakes after the stream closes on an error', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    const s = t.streams[0]!;
    s.readyState = 2;
    s.onerror?.(new Event('error'));
    expect(s.closed).toBe(true);
    t.timers.at(-1)!.cb();
    await flush();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('opens no stream and stops for a bot', async () => {
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: null,
            expiresAt: 0,
            segments: [],
            assignments: [],
          }),
        ),
    );
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(0);
    expect(t.timers).toHaveLength(0);
  });

  it('polls again when the handshake fails', async () => {
    const f = vi.fn(async () => new Response('', { status: 503 }));
    const t = base(f as unknown as typeof fetch);
    startSession(t.deps);
    await flush();
    expect(t.streams).toHaveLength(0);
    expect(t.timers).toHaveLength(1);
  });

  it('stop closes the stream', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(ok)));
    const t = base(f as unknown as typeof fetch);
    const h = startSession(t.deps);
    await flush();
    h.stop();
    expect(t.streams[0]!.closed).toBe(true);
  });
});
