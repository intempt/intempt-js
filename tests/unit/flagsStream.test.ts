import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FlagStream,
  SSEParser,
  StreamHandlers,
  changedKeys,
} from '../../src/intemptJs/modules/flags/flags.stream.ts';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

describe('SSEParser (the /flags/stream subset of WHATWG SSE)', () => {
  it('dispatches on a blank line, ignores comment heartbeats, joins data lines', () => {
    const p = new SSEParser();
    expect(
      p.feed(
        bytes(
          ':keepalive\n\nevent: flags_changed\ndata: {"keys":\ndata: ["a"]}\n\n',
        ),
      ),
    ).toEqual([{ event: 'flags_changed', data: '{"keys":\n["a"]}' }]);
  });

  it('keeps a line and a UTF-8 sequence split across chunks, and accepts CRLF', () => {
    const p = new SSEParser();
    const all = bytes('event:flags_changed\r\ndata:{"keys":["é"]}\r\n\r\n');
    const cut = all.indexOf(0xc3) + 1;
    expect(p.feed(all.slice(0, cut))).toEqual([]);
    expect(p.feed(all.slice(cut))).toEqual([
      { event: 'flags_changed', data: '{"keys":["é"]}' },
    ]);
  });

  it('names an event without an event field "message" and drops an event with no data', () => {
    const p = new SSEParser();
    expect(p.feed(bytes('event: x\n\ndata: d\n\n'))).toEqual([
      { event: 'message', data: 'd' },
    ]);
  });
});

describe('changedKeys', () => {
  it('reads the keys, and answers [] (drop everything) for anything it cannot trust', () => {
    expect(changedKeys('{"reason":"kill","keys":["a","b"]}')).toEqual([
      'a',
      'b',
    ]);
    expect(changedKeys('{"keys":[]}')).toEqual([]);
    expect(changedKeys('not json')).toEqual([]);
    expect(changedKeys('{"keys":["a",1]}')).toEqual([]);
    expect(changedKeys('{"keys":"a"}')).toEqual([]);
    expect(changedKeys('null')).toEqual([]);
  });
});

describe('FlagStream (port of intempt-swift FlagStream.swift)', () => {
  const harness = () => {
    const opened: StreamHandlers[] = [];
    const closed: number[] = [];
    const waits: number[] = [];
    const timers: Array<() => void> = [];
    const changes: string[][] = [];
    const states: boolean[] = [];
    const stream = new FlagStream({
      open: (h) => {
        const n = opened.push(h) - 1;
        return { close: () => closed.push(n) };
      },
      schedule: (ms, fn) => {
        waits.push(ms);
        timers.push(fn);
      },
      onChange: (keys) => changes.push(keys),
      onState: (connected) => states.push(connected),
      random: () => 1,
    });
    return { stream, opened, closed, waits, timers, changes, states };
  };

  it('reconnects with a backoff of 1 s doubling to 60 s, reset by a successful open', () => {
    const h = harness();
    h.stream.start();
    for (let i = 0; i < 8; i++) {
      h.opened[i].onClose();
      h.timers[i]();
    }
    expect(h.waits).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000,
    ]);

    h.opened[8].onOpen();
    h.opened[8].onClose();
    expect(h.waits.at(-1)).toBe(1000);
    expect(h.states).toEqual([true, false]);
  });

  it('waits between half and the full backoff, chosen at random', () => {
    const waits: number[] = [];
    const opened: StreamHandlers[] = [];
    const stream = new FlagStream({
      open: (h) => {
        opened.push(h);
        return { close: () => undefined };
      },
      schedule: (ms) => waits.push(ms),
      onChange: () => undefined,
      onState: () => undefined,
      random: () => 0,
    });
    stream.start();
    opened[0].onClose();
    expect(waits).toEqual([500]);
  });

  it('start is idempotent while connected or waiting', () => {
    const h = harness();
    h.stream.start();
    h.stream.start();
    expect(h.opened).toHaveLength(1);
    h.opened[0].onClose();
    h.stream.start();
    expect(h.opened).toHaveLength(1);
  });

  it('pause closes the connection and cancels the pending reconnect; start opens again', () => {
    const h = harness();
    h.stream.start();
    h.opened[0].onOpen();
    h.stream.pause();
    expect(h.closed).toEqual([0]);
    expect(h.states).toEqual([true, false]);

    h.stream.start();
    h.opened[1].onClose();
    h.stream.pause();
    h.timers[0]();
    expect(h.opened).toHaveLength(2);
    h.stream.start();
    expect(h.opened).toHaveLength(3);
  });

  it('close is final', () => {
    const h = harness();
    h.stream.start();
    h.stream.close();
    h.stream.start();
    h.opened[0].onClose();
    expect(h.opened).toHaveLength(1);
    expect(h.waits).toEqual([]);
  });

  it('forwards flags_changed keys only, and ignores a replaced connection', () => {
    const h = harness();
    h.stream.start();
    const first = h.opened[0];
    first.onMessage('message', '{"keys":["x"]}');
    first.onMessage('flags_changed', '{"keys":["a"]}');
    h.stream.pause();
    h.stream.start();
    first.onMessage('flags_changed', '{"keys":["stale"]}');
    first.onClose();
    expect(h.changes).toEqual([['a']]);
    expect(h.waits).toEqual([]);
  });
});

describe('the page stream (ruling 13: live while visible)', () => {
  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  type Pipe = { push: (s: string) => void; end: () => void };
  const pipes: Pipe[] = [];
  const streamAborts: AbortSignal[] = [];
  let flagsAnswer: unknown;

  const fetchMock = vi.fn((url: string, init: RequestInit) => {
    if (String(url).includes('/flags/stream')) {
      if (!mine(url)) return new Promise(() => undefined);
      streamAborts.push(init.signal as AbortSignal);
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
        },
      });
      init.signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('aborted', 'AbortError'));
        } catch {
          // already closed
        }
      });
      pipes.push({
        push: (s) => controller.enqueue(bytes(s)),
        end: () => controller.close(),
      });
      return Promise.resolve({ ok: true, status: 200, body });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
      json: async () => flagsAnswer,
    });
  });

  const loads = () =>
    fetchMock.mock.calls
      .filter(([u]) => mine(u) && String(u).includes('/flags/all'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  const streams = () =>
    fetchMock.mock.calls.filter(
      ([u]) => mine(u) && String(u).includes('/flags/stream'),
    );

  // Every instance listens on the one jsdom document, so an earlier test's client answers this
  // test's visibility changes too; each test counts only its own project's requests.
  let project = 0;
  const mine = (url: unknown) =>
    String(url).includes(`/projects/web${project}/`);
  const sdk = () =>
    new IntemptJs({
      organization: 'acme',
      project: `web${project}`,
      sourceId: '42',
      writeKey: 'pfx.sec',
    } as never);

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    visibility = 'visible';
    project++;
    pipes.length = 0;
    streamAborts.length = 0;
    fetchMock.mockClear();
    flagsAnswer = {
      flags: [
        { key: 'a', value: 'a1', variationId: 1 },
        { key: 'b', value: 'b1', variationId: 2 },
      ],
    };
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(
      () => visibility,
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens GET /flags/stream with the write key once the load answered', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(streams()).toHaveLength(1));

    const [url, init] = streams()[0] as [string, RequestInit];
    expect(url).toMatch(/\/acme\/projects\/web\d+\/flags\/stream$/);
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({
      Accept: 'text/event-stream',
      Authorization: `Basic ${Buffer.from('pfx:sec').toString('base64')}`,
    });
  });

  it('flags_changed reloads only the named keys and keeps their old value until the reload answers', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(pipes).toHaveLength(1));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fetchMock.mockImplementationOnce(async () => {
      await gate;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: null,
        json: async () => ({
          flags: [{ key: 'a', value: 'a2', variationId: 3 }],
        }),
      };
    });

    pipes[0].push(
      'event: flags_changed\ndata: {"reason":"kill","keys":["a"]}\n\n',
    );
    await vi.waitFor(() => expect(loads()).toHaveLength(2));
    await expect(client.variation('a', 'dflt')).resolves.toBe('a1');
    await expect(client.variation('b', 'dflt')).resolves.toBe('b1');
    expect(loads()[1].keys).toEqual(['a']);

    release();
    await vi.waitFor(async () =>
      expect(await client.variation('a', 'dflt')).toBe('a2'),
    );
    await expect(client.variation('b', 'dflt')).resolves.toBe('b1');
  });

  it('a flags_changed that arrives while an earlier reload is in flight is not lost when that reload answers', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(pipes).toHaveLength(1));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = fetchMock.getMockImplementation()!;
    let held = false;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const body = String(init?.body ?? '');
      if (held || !mine(url) || !body.includes('"keys":["a"]'))
        return original(url, init);
      held = true;
      await gate;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: null,
        json: async () => ({
          flags: [{ key: 'a', value: 'a2', variationId: 3 }],
        }),
      };
    });

    pipes[0].push('event: flags_changed\ndata: {"keys":["a"]}\n\n');
    await vi.waitFor(() => expect(loads()).toHaveLength(2));

    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    pipes[0].push('event: flags_changed\ndata: {"keys":["c"]}\n\n');
    await new Promise((r) => setTimeout(r, 50));
    release();

    await vi.waitFor(() => expect(loads()).toHaveLength(3), { timeout: 3000 });
    expect(loads()[2].keys).toContain('c');
    fetchMock.mockImplementation(original);
  });

  it('flags_changed with no keys reloads every flag', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(pipes).toHaveLength(1));
    flagsAnswer = { flags: [{ key: 'b', value: 'b2', variationId: 4 }] };

    pipes[0].push(
      'event: flags_changed\ndata: {"reason":"change","keys":[]}\n\n',
    );
    await vi.waitFor(() => expect(loads()).toHaveLength(2));
    expect(loads()[1].keys).toBeUndefined();
    await vi.waitFor(async () =>
      expect(await client.variation('b', 'dflt')).toBe('b2'),
    );
    await expect(client.variation('a', 'dflt')).resolves.toBe('dflt');
  });

  it('closes on hidden; on visible reconnects and reloads what it may have missed', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(streams()).toHaveLength(1));

    setVisibility('hidden');
    expect(streamAborts[0].aborted).toBe(true);
    expect(streams()).toHaveLength(1);

    setVisibility('visible');
    await vi.waitFor(() => expect(streams()).toHaveLength(2));
    await vi.waitFor(() => expect(loads()).toHaveLength(2));
  });

  it('reloads every flag after the stream drops and reconnects while the page stays visible', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(streams()).toHaveLength(1));
    expect(loads()).toHaveLength(1);

    pipes[0].end();

    await vi.waitFor(() => expect(streams()).toHaveLength(2));
    await vi.waitFor(() => expect(loads()).toHaveLength(2));
    expect(loads()[1].keys).toBeUndefined();
  });

  it('does not reload on the first open', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(streams()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));

    expect(loads()).toHaveLength(1);
  });

  it('a visitor who starts opted out and opts in gets the stream paused while hidden', async () => {
    const optedOut = vi
      .spyOn(IntemptJs.prototype, 'isUserOptIn')
      .mockReturnValue(false);
    const client = sdk();
    optedOut.mockRestore();
    expect(loads()).toHaveLength(0);

    client.optIn();
    await client.variation('a', 'x');
    await vi.waitFor(() => expect(streams()).toHaveLength(1));

    setVisibility('hidden');
    expect(streamAborts[0].aborted).toBe(true);
    setVisibility('visible');
    await vi.waitFor(() => expect(streams()).toHaveLength(2));
  });

  it('does not open while the page loads hidden, and opens when it becomes visible', async () => {
    visibility = 'hidden';
    const client = sdk();
    await client.waitForInitialization();
    await new Promise((r) => setTimeout(r, 0));
    expect(streams()).toHaveLength(0);

    setVisibility('visible');
    await vi.waitFor(() => expect(streams()).toHaveLength(1));
  });

  it('optOut closes the stream and visibility does not reopen it', async () => {
    const client = sdk();
    await client.waitForInitialization();
    await vi.waitFor(() => expect(streams()).toHaveLength(1));

    client.optOut();
    expect(streamAborts[0].aborted).toBe(true);
    setVisibility('hidden');
    setVisibility('visible');
    await new Promise((r) => setTimeout(r, 0));
    expect(streams()).toHaveLength(1);
  });
});
