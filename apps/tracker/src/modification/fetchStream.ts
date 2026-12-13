import type { StreamLike } from './stream.ts';

/**
 * EventSource cannot POST or set `Authorization`, and a short token must not travel in a URL
 * (plan.md Decisions 8 Dec item 87a), so the stream is a fetch POST whose SSE body is parsed here.
 */
export function createFetchStream(
  url: string,
  opts: { headers: Record<string, string> },
  fetchImpl: typeof fetch = (...a) => fetch(...a),
): StreamLike {
  const listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  const ctrl = new AbortController();
  const stream: StreamLike = {
    readyState: 0,
    close() {
      stream.readyState = 2;
      ctrl.abort();
    },
    addEventListener(type, cb) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb]);
    },
    onerror: null,
  };

  const fail = () => {
    if (ctrl.signal.aborted) return;
    stream.readyState = 2;
    stream.onerror?.(new Event('error'));
  };

  const dispatch = (block: string) => {
    let type = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:'))
        data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length === 0) return;
    const e = { data: data.join('\n') } as MessageEvent;
    for (const cb of listeners.get(type) ?? []) cb(e);
  };

  void (async () => {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'text/event-stream', ...opts.headers },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) return fail();
      stream.readyState = 1;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          dispatch(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      }
      fail();
    } catch {
      fail();
    }
  })();

  return stream;
}
