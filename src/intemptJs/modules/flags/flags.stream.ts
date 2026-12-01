/**
 * Callbacks of one `/flags/stream` connection. Each fires at most once per connection except
 * `onMessage`; `onClose` is not called when the SDK closed the connection itself.
 */
export type StreamHandlers = {
  onOpen: () => void;
  onMessage: (event: string, data: string) => void;
  onClose: () => void;
};

export type StreamHandle = { close: () => void };

export type FlagStreamDeps = {
  open: (handlers: StreamHandlers) => StreamHandle;
  schedule: (ms: number, fn: () => void) => void;
  onChange: (keys: string[]) => void;
  onState: (connected: boolean) => void;
  /** An open that follows a drop the SDK did not ask for: events sent in between were missed. */
  onReconnect?: () => void;
  /** [0, 1); injected so tests are deterministic. */
  random?: () => number;
};

export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const CHANGED_EVENT = 'flags_changed';

/**
 * Same constant as intempt-swift `Network.streamIdleTimeout`: the server sends a heartbeat every
 * 15 s, so 45 s of silence means a dead connection a proxy never closed.
 */
export const STREAM_IDLE_MS = 45_000;

/**
 * The one SSE connection to `/flags/stream`, ported from intempt-swift `FlagStream.swift` (itself
 * from intempt-node `flag-stream.ts`): backoff 1 s doubling to 60 s, reset by a successful open.
 * `close()` is final; `pause()` is not, the next `start()` reconnects.
 */
export class FlagStream {
  private generation = 0;
  /**
   * The generation of the live connection. A callback from any other generation is ignored, so a
   * late close from a replaced connection cannot tear down its successor.
   */
  private active: number | null = null;
  private handle: StreamHandle | null = null;
  private timer: number | null = null;
  private delay = BACKOFF_START_MS;
  private connected = false;
  private closed = false;
  private lost = false;

  constructor(private readonly deps: FlagStreamDeps) {}

  start(): void {
    if (!this.closed && this.active === null && this.timer === null)
      this.connect();
  }

  close(): void {
    this.closed = true;
    this.disconnect();
  }

  pause(): void {
    this.disconnect();
  }

  private disconnect(): void {
    const handle = this.handle;
    const was = this.connected;
    this.handle = null;
    this.active = null;
    this.timer = null;
    this.connected = false;
    this.lost = false;
    handle?.close();
    if (was) this.deps.onState(false);
  }

  private connect(): void {
    const gen = ++this.generation;
    this.active = gen;
    const handle = this.deps.open({
      onOpen: () => this.opened(gen),
      onMessage: (event, data) => this.message(gen, event, data),
      onClose: () => this.ended(gen),
    });
    if (this.active === gen) this.handle = handle;
    else handle.close();
  }

  private opened(gen: number): void {
    if (this.active !== gen) return;
    this.delay = BACKOFF_START_MS;
    const changed = !this.connected;
    this.connected = true;
    if (changed) this.deps.onState(true);
    if (this.lost) {
      this.lost = false;
      this.deps.onReconnect?.();
    }
  }

  private message(gen: number, event: string, data: string): void {
    if (this.active !== gen || event !== CHANGED_EVENT) return;
    this.deps.onChange(changedKeys(data));
  }

  private ended(gen: number): void {
    if (this.active !== gen) return;
    const was = this.connected;
    this.active = null;
    this.handle = null;
    this.connected = false;
    if (was) this.deps.onState(false);
    if (this.closed) return;
    this.lost = true;
    const token = ++this.generation;
    this.timer = token;
    // Half to full delay: after a server restart every page would otherwise retry on the same second.
    const wait = Math.round(
      this.delay * (0.5 + (this.deps.random ?? Math.random)() / 2),
    );
    this.delay = Math.min(this.delay * 2, BACKOFF_MAX_MS);
    this.deps.schedule(wait, () => this.fire(token));
  }

  private fire(token: number): void {
    if (this.timer !== token || this.closed) return;
    this.timer = null;
    this.connect();
  }
}

/** `[]` means "reload every flag": a malformed event cannot be trusted to name its keys. */
export function changedKeys(data: string): string[] {
  try {
    const keys = (JSON.parse(data) as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys)) return [];
    return keys.every((k) => typeof k === 'string') ? (keys as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * Server-sent events framing (WHATWG §9.2), the subset `/flags/stream` uses: `event:` and `data:`
 * fields, a blank line dispatching, comment lines (the server's heartbeat) ignored. Decodes with
 * `stream: true` so a UTF-8 sequence split across two network chunks is not mangled.
 */
export class SSEParser {
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private event = '';
  private data: string[] = [];

  feed(chunk: Uint8Array): Array<{ event: string; data: string }> {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const out: Array<{ event: string; data: string }> = [];
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (this.data.length > 0) {
          out.push({
            event: this.event || 'message',
            data: this.data.join('\n'),
          });
        }
        this.event = '';
        this.data = [];
      } else if (line.startsWith('event:')) {
        this.event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const value = line.slice(5);
        this.data.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }
    return out;
  }
}

/**
 * `fetch` rather than `EventSource`: an EventSource cannot send the `Authorization` header the
 * route authenticates with, and the write key must not go into a URL that proxies log.
 */
export function openSse(
  url: string,
  authorization: string,
  handlers: StreamHandlers,
): StreamHandle {
  const abort = new AbortController();
  let finished = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const finish = (notify: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    abort.abort();
    if (notify) handlers.onClose();
  };
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => finish(true), STREAM_IDLE_MS);
  };

  void (async () => {
    try {
      arm();
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream', Authorization: authorization },
        cache: 'no-store',
        signal: abort.signal,
      });
      if (response?.status !== 200 || !response.body) return finish(true);
      handlers.onOpen();
      const reader = response.body.getReader();
      const parser = new SSEParser();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || finished) break;
        arm();
        for (const e of parser.feed(value)) handlers.onMessage(e.event, e.data);
      }
    } catch {
      // A network error or our own abort: both end the connection the same way.
    }
    finish(true);
  })();

  return { close: () => finish(false) };
}
