import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeliveryFailure,
  RequestBatcher,
} from '../../src/shared/queue/requestBatcher.ts';
import { QueueStorage } from '../../src/shared/storage/queueStorage.ts';

// INT-9298: a batch refused with 503/429 is kept and sent again with backoff
// for 1 h from the first refusal.

const KEY = '__unit_refused_retry__';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OK = { httpStatusCode: 200, ok: true };

function event(eventId: string) {
  return { name: 'Test Event', payload: [{ eventId }] };
}

describe('refused batch retry (INT-9298)', () => {
  let sent: string[][];
  let answer: () => any;
  let failures: DeliveryFailure[];
  let batcher: RequestBatcher;
  let now: number;

  function makeBatcher(batchAutostart = false) {
    return new RequestBatcher({
      storageKey: KEY,
      libConfig: {
        batchSize: 10,
        batchFlushIntervalMs: 1000,
        batchRequestTimeoutMs: 5000,
        batchAutostart,
      },
      sendRequestFunc: async (data: any[]) => {
        sent.push(data.map((d) => d.payload[0].eventId));
        return answer();
      },
      onDeliveryFailure: (f) => failures.push(f),
      usePersistence: true,
      queueStorage: new QueueStorage(),
    });
  }

  const refuse =
    (status = 503, retryAfter?: string) =>
    () => ({
      httpStatusCode: status,
      ok: false,
      retryAfter,
    });
  const after = async (ms: number) => {
    now += ms;
    await batcher.flush();
  };

  beforeEach(() => {
    localStorage.clear();
    sent = [];
    failures = [];
    answer = () => OK;
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    batcher = makeBatcher();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([503, 429])(
    'keeps a %i-refused batch and delivers it once the server is back, in order',
    async (status) => {
      answer = refuse(status, '1');
      await batcher.enqueue(event('e1'));
      await batcher.flush();
      await after(MINUTE);
      await batcher.enqueue(event('e2'));
      await after(MINUTE);
      await after(MINUTE);
      answer = () => OK;
      await after(MINUTE);
      await after(MINUTE);

      expect(sent).toEqual([
        ['e1'],
        ['e1'],
        ['e1', 'e2'],
        ['e1', 'e2'],
        ['e1', 'e2'],
      ]);
      expect(failures).toEqual([]);
    },
  );

  it('doubles the wait between tries, up to 60 s', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    for (const wait of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const tries = sent.length;
      await after(wait * 1000 - 10);
      expect(sent).toHaveLength(tries);
      await after(20);
      expect(sent).toHaveLength(tries + 1);
    }
  });

  it('gives up 1 h after the first refusal, with one terminal report', async () => {
    answer = refuse(503, '1');
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    await after(HOUR - MINUTE);
    expect(failures).toEqual([]);
    await batcher.enqueue(event('e2'));
    await after(2 * MINUTE);

    expect(failures).toEqual([
      {
        kind: 'terminal',
        status: 503,
        retryAfter: 1,
        eventCount: 1,
        eventIds: ['e1'],
        terminal: true,
      },
    ]);
    answer = () => OK;
    await after(MINUTE);
    expect(sent.at(-1)).toEqual(['e2']);
  });

  it('counts the hour from the first refusal, across a reload', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    now += HOUR + MINUTE;
    batcher = makeBatcher();
    await batcher.flush();
    answer = () => OK;
    await after(MINUTE);

    expect(sent).toEqual([['e1'], ['e1']]);
    expect(failures.map((f) => f.eventIds)).toEqual([['e1']]);
  });

  it('delivers the kept batch before newer events after a reload', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    now += MINUTE;
    batcher = makeBatcher();
    await batcher.flush();
    await batcher.enqueue(event('e2'));
    answer = () => OK;
    await after(MINUTE);

    expect(sent.at(-1)).toEqual(['e1', 'e2']);
  });

  it('an opt-out deletes a refused batch that waits', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    await batcher.clear();
    answer = () => OK;
    await after(MINUTE);

    expect(sent).toEqual([['e1']]);
  });

  it('backs off after a network error and keeps the events past 1 h', async () => {
    answer = () => null;
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    await after(990);
    expect(sent).toHaveLength(1);
    await after(20);
    expect(sent).toHaveLength(2);
    await after(1_990);
    expect(sent).toHaveLength(2);
    await after(2 * HOUR);
    answer = () => OK;
    await after(MINUTE);

    expect(sent).toEqual([['e1'], ['e1'], ['e1'], ['e1']]);
    expect(failures.map((f) => f.kind)).toEqual(['transport']);
  });

  async function loseNetworkFor(sends: number) {
    answer = () => null;
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    while (sent.length < sends) await after(MINUTE);
    answer = () => OK;
    sent = [];
  }

  it('sends what waits when the page is hidden after a network error', async () => {
    await loseNetworkFor(7);
    now += 10_000;
    await batcher.flush({ unloading: true });

    expect(sent).toEqual([['e1']]);
  });

  it('keeps the Retry-After wait for a hidden page, and after the browser comes online', async () => {
    batcher = makeBatcher(true);
    answer = refuse(503, '60');
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    await batcher.flush({ unloading: true });
    await batcher.online();

    expect(sent).toEqual([['e1']]);
  });

  it('sends at once when the browser is back online', async () => {
    batcher = makeBatcher(true);
    await loseNetworkFor(7);
    now += 10_000;
    await batcher.online();

    expect(sent).toEqual([['e1']]);
  });

  it('keeps the longer Retry-After wait when a second send is refused without one', async () => {
    const answers: ((response: unknown) => void)[] = [];
    answer = () => new Promise((resolve) => answers.push(resolve));
    await batcher.enqueue(event('e1'));
    const first = batcher.flush();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await batcher.enqueue(event('e2'));
    const second = batcher.flush({ unloading: true });
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    answers[0](refuse(503, '60')());
    await first;
    answers[1](refuse()());
    await second;
    answer = () => OK;
    now += 10_000;
    await batcher.flush({ unloading: true });

    expect(sent).toEqual([['e1'], ['e2']]);
  });

  const terminalIds = () =>
    failures.filter((f) => f.kind === 'terminal').map((f) => f.eventIds);

  it('keeps an event that was already old when it was first refused', async () => {
    answer = () => null;
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    answer = refuse();
    await after(2 * HOUR);
    expect(terminalIds()).toEqual([]);
    answer = () => OK;
    await after(MINUTE);

    expect(sent).toEqual([['e1'], ['e1'], ['e1']]);
  });

  it('gives an old event a full hour from its first refusal, also after a reload', async () => {
    await batcher.enqueue(event('e1'));
    now += 2 * HOUR;
    answer = refuse();
    await batcher.flush();
    batcher = makeBatcher();
    await after(HOUR - MINUTE);
    expect(terminalIds()).toEqual([]);
    await after(2 * MINUTE);

    expect(terminalIds()).toEqual([['e1']]);
  });

  it('an opt-out deletes the stored refusal times', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    expect(localStorage.getItem(`${KEY}_refused_since`)).not.toBeNull();
    await batcher.clear();

    expect(localStorage.getItem(`${KEY}_refused_since`)).toBeNull();
  });

  const neverSettles = () => new Promise(() => {});

  it('keeps refused events when the page leaves while the server still refuses', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    now += MINUTE;
    answer = neverSettles;
    void batcher.flush({ unloading: true, terminal: true });

    now += MINUTE;
    batcher = makeBatcher();
    answer = () => OK;
    await batcher.flush();

    expect(sent).toEqual([['e1'], ['e1'], ['e1']]);
  });

  it('keeps refused events when the next page leaves before its send is answered', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();

    now += MINUTE;
    batcher = makeBatcher();
    answer = neverSettles;
    void batcher.flush();
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    now += MINUTE;
    batcher = makeBatcher();
    answer = () => OK;
    await batcher.flush();

    expect(sent).toEqual([['e1'], ['e1'], ['e1']]);
  });

  it('marks events as sent before the request again once a send succeeds', async () => {
    answer = refuse();
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    answer = () => OK;
    await after(MINUTE);

    await batcher.enqueue(event('e2'));
    answer = neverSettles;
    void batcher.flush({ unloading: true, terminal: true });
    now += MINUTE;
    batcher = makeBatcher();
    answer = () => OK;
    await batcher.flush();

    expect(sent).toEqual([['e1'], ['e1'], ['e2']]);
  });

  it('holds back other sends while expired events are being removed', async () => {
    answer = refuse(503, '30');
    await batcher.enqueue(event('e1'));
    await batcher.flush();
    now += HOUR;

    const queue = (batcher as any).queue;
    const remove = queue.removeItemsByID.bind(queue);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    vi.spyOn(queue, 'removeItemsByID').mockImplementation(async (ids) => {
      await gate;
      return remove(ids);
    });

    const refused = batcher.flush();
    await vi.waitFor(() => expect(queue.removeItemsByID).toHaveBeenCalled());
    await batcher.enqueue(event('e2'));
    await batcher.flush();
    expect(sent).toEqual([['e1'], ['e1']]);

    finish();
    await refused;
  });
});
