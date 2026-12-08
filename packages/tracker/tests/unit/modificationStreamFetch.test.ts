import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFetchStream } from '../../src/modification/fetchStream.ts';
import { startSession } from '../../src/modification/stream.ts';
import { createStore } from '../../src/modification/shared/store.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const enc = new TextEncoder();
const body = (chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      chunks.forEach((x) => c.enqueue(enc.encode(x)));
      c.close();
    },
  });
const sse = (chunks: string[], status = 200) =>
  vi.fn(async () => new Response(body(chunks), { status }));
const opts = {
  headers: { Authorization: `Source ${SHORT}`, 'X-Intempt-Session': 'sess' },
};

describe('createFetchStream (plan.md Decisions 8 Dec item 87a)', () => {
  it('POSTs with the source token and session headers, no token in the URL', async () => {
    const f = sse([]);
    createFetchStream(
      'https://api.test/v1/stream',
      opts,
      f as unknown as typeof fetch,
    );
    await vi.waitFor(() => expect(f).toHaveBeenCalled());
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/stream');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject(opts.headers);
  });

  it('parses named SSE events split across chunks and ignores keepalive comments', async () => {
    const got: string[] = [];
    const s = createFetchStream(
      'u',
      opts,
      sse([
        ':keepalive\n\nevent: segme',
        'nts\ndata: {"segments":[1]}\n\nevent: assignments\ndata: {"a":',
        '1}\n\n',
      ]) as unknown as typeof fetch,
    );
    s.addEventListener('segments', (e) => got.push(`s:${e.data}`));
    s.addEventListener('assignments', (e) => got.push(`a:${e.data}`));
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got).toEqual(['s:{"segments":[1]}', 'a:{"a":1}']);
  });

  it('reports a non-2xx answer as a closed stream through onerror', async () => {
    const s = createFetchStream(
      'u',
      opts,
      sse([], 401) as unknown as typeof fetch,
    );
    const err = vi.fn();
    s.onerror = err;
    await vi.waitFor(() => expect(err).toHaveBeenCalled());
    expect(s.readyState).toBe(2);
  });

  it('close() aborts the request', async () => {
    let signal: AbortSignal | undefined;
    const f = vi.fn(async (_u: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Response(new ReadableStream(), { status: 200 });
    });
    const s = createFetchStream('u', opts, f as unknown as typeof fetch);
    await vi.waitFor(() => expect(signal).toBeDefined());
    s.close();
    expect(signal?.aborted).toBe(true);
  });
});

describe('session on the short-token path', () => {
  afterEach(() => vi.useRealTimers());
  const ok = {
    token: 'sess',
    expiresAt: '2030-01-01T00:00:00Z',
    segments: [],
    assignments: [],
  };
  const base = () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    return {
      api: 'https://api.test/v1',
      organization: '',
      project: '',
      sourceId: '',
      clientToken: SHORT,
      store,
      fetchImpl: vi.fn(
        async () => new Response(JSON.stringify(ok), { status: 200 }),
      ) as unknown as typeof fetch,
      now: () => 1000,
    };
  };

  it('opens /v1/stream as a POST with Source and X-Intempt-Session, no EventSource', async () => {
    const makeStream = vi.fn(() => ({
      readyState: 1,
      close() {},
      addEventListener() {},
      onerror: null,
    }));
    const h = startSession({ ...base(), makeStream, setTimer: () => 0 });
    await vi.waitFor(() => expect(makeStream).toHaveBeenCalled());
    h.stop();
    const [url, o] = makeStream.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe('https://api.test/v1/stream');
    expect(o.headers).toMatchObject({
      Authorization: `Source ${SHORT}`,
      'X-Intempt-Session': 'sess',
    });
  });

  it('reconnects with a doubling backoff after a closed stream', async () => {
    const streams: { onerror: (() => void) | null; readyState: number }[] = [];
    const makeStream = vi.fn(() => {
      const s = {
        readyState: 1,
        close() {},
        addEventListener() {},
        onerror: null as (() => void) | null,
      };
      streams.push(s);
      return s;
    });
    const delays: number[] = [];
    const cbs: (() => void)[] = [];
    const h = startSession({
      ...base(),
      makeStream,
      setTimer: (cb: () => void, ms: number) => {
        delays.push(ms);
        cbs.push(cb);
        return delays.length;
      },
    });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    for (let i = 0; i < 2; i++) {
      streams[i].readyState = 2;
      streams[i].onerror?.();
      cbs[cbs.length - 1]();
      await vi.waitFor(() => expect(streams).toHaveLength(i + 2));
    }
    h.stop();
    expect(delays.filter((d) => d <= 60_000)).toEqual([1000, 2000]);
  });
});
