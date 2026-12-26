import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoTrackerEventPool } from '../../src/intemptJs/modules/autoTracker/autoTracker.eventPool.ts';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import { AutoTrackerTransport } from '../../src/intemptJs/modules/autoTracker/autoTracker.transport.ts';
import { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';
import { RequestBatcher } from '../../src/shared/queue/requestBatcher.ts';
import { RequestQueue } from '../../src/shared/queue/requestQueue.ts';

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

/**
 * `optOut()` discards the events that wait in the queue, as the Node, Python and Java SDKs do. It
 * used to stop new events only: the ones collected in the seconds before it went out on the next
 * flush, also after a failed request.
 */

const CONFIG = {
  token: 'abcdefghjkmnpqrstvwxyz01',
  shopify: false,
  magento: false,
} as IntemptConfig;
const TITLES = ['Queued 1', 'Queued 2', 'After'];
const FLUSH_MS = 8000;

let bodies: string[];
let answer: () => Promise<unknown>;

const ok = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({}),
});
const offline = async () => {
  throw new TypeError('Failed to fetch');
};

/** The titles above that were in any request, in order. */
const sent = () =>
  bodies.flatMap((body) => TITLES.filter((title) => body.includes(title)));

class FakeXhr {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  timeout = 0;
  open() {}
  setRequestHeader() {}
  send(body: string) {
    bodies.push(body);
    setTimeout(() => this.onerror?.(), 0);
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  bodies = [];
  answer = ok;
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    bodies.push(String(init?.body ?? ''));
    return answer();
  });
});

afterEach(() => {
  (
    AutoTrackerModule as unknown as {
      _activeInstance: AutoTrackerModule | null;
    }
  )._activeInstance?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const track = (sdk: InstanceType<typeof IntemptJs>, eventTitle: string) =>
  sdk.track({ eventTitle, data: { a: 1 } });

async function startedSdk() {
  const sdk = new IntemptJs({ ...CONFIG });
  await vi.advanceTimersByTimeAsync(FLUSH_MS);
  return sdk;
}

describe('optOut() and the events that wait', () => {
  it('sends none of them, and sends again after an opt-in', async () => {
    const sdk = await startedSdk();
    track(sdk, 'Queued 1');
    track(sdk, 'Queued 2');
    await vi.advanceTimersByTimeAsync(50);
    sdk.optOut();
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual([]);

    sdk.optIn();
    track(sdk, 'After');
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual(['After']);
  });

  it('sends none of them when the opt-in and a new event follow at once', async () => {
    const sdk = await startedSdk();
    track(sdk, 'Queued 1');
    await vi.advanceTimersByTimeAsync(50);
    track(sdk, 'Queued 2');
    sdk.optOut();
    sdk.optIn();
    track(sdk, 'After');
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual(['After']);
  });

  it('does not send them again after a request that failed', async () => {
    const sdk = await startedSdk();
    answer = offline;
    track(sdk, 'Queued 1');
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toContain('Queued 1');
    bodies = [];
    sdk.optOut();
    answer = ok;
    await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual([]);
  });

  it('still sends the record of a refusal', async () => {
    const sdk = await startedSdk();
    sdk.consent({ action: 'reject', validUntil: Date.now() + 1000 });
    sdk.optOut();
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(bodies.filter((body) => body.includes('"reject"'))).toHaveLength(1);
  });

  it('drops what an earlier page left behind when the visitor is opted out', async () => {
    const sdk = await startedSdk();
    answer = offline;
    track(sdk, 'Queued 1');
    await vi.advanceTimersByTimeAsync(50);
    localStorage.setItem('intempt_do_not_track', 'true');
    document.cookie = 'intempt_do_not_track=1; path=/';
    answer = ok;
    const next = await startedSdk();
    expect(next.hasOptedOut()).toBe(true);
    next.optIn();
    await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
    expect(sent()).toEqual([]);
  });
});

describe('optOut() in another tab', () => {
  async function twoTabs() {
    const here = await startedSdk();
    vi.resetModules();
    const other = await import('../../src/intemptJs/intemptJs.ts');
    const there = new other.IntemptJs({ ...CONFIG });
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    const module =
      await import('../../src/intemptJs/modules/autoTracker/autoTracker.module.ts');
    const active = module.AutoTrackerModule as unknown as {
      _activeInstance: AutoTrackerModule;
    };
    active._activeInstance.dispose();
    const tell = (key = 'intempt_do_not_track') =>
      window.dispatchEvent(new StorageEvent('storage', { key }));
    return { here, there, tell };
  }

  it('discards what waits here and stops tracking, until the opt-in there', async () => {
    const { here, there, tell } = await twoTabs();
    track(here, 'Queued 1');
    await vi.advanceTimersByTimeAsync(50);
    there.optOut();
    tell();
    expect(here.hasOptedOut()).toBe(true);
    track(here, 'Queued 2');
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual([]);

    there.optIn();
    tell();
    expect(here.hasOptedOut()).toBe(false);
    track(here, 'After');
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(sent()).toEqual(['After']);
  });

  it('is followed when the page comes back from the bfcache', async () => {
    const { here, there } = await twoTabs();
    there.optOut();
    const back = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(back, 'persisted', { value: true });
    window.dispatchEvent(back);
    expect(here.hasOptedOut()).toBe(true);
  });

  it('ignores another key and a cleared decision', async () => {
    const { here, there, tell } = await twoTabs();
    there.optOut();
    tell('something_else');
    expect(here.hasOptedOut()).toBe(false);
    tell();
    there.clearConsent();
    tell();
    expect(here.hasOptedOut()).toBe(true);
  });
});

describe('RequestBatcher.clear()', () => {
  const stored = (delay: () => Promise<void>) => {
    const items = new Map<string, unknown>();
    return {
      items,
      init: async () => {},
      getItem: async (key: string) => items.get(key) ?? null,
      setItem: async (key: string, value: unknown) =>
        void items.set(key, value),
      removeItem: async (key: string) => void items.delete(key),
      removeItems: async (keys: string[]) => {
        await delay();
        keys.forEach((key) => items.delete(key));
      },
      keys: async (prefix: string) => {
        await delay();
        return [...items.keys()].filter((key) => key.startsWith(prefix));
      },
      entries: async (prefix: string) => {
        const found = [...items]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
        await delay();
        return found;
      },
    };
  };
  const slow = () => new Promise<void>((done) => setTimeout(done, 20));

  it('stops a flush that is still reading the queue', async () => {
    const storage = stored(slow);
    const first = new RequestQueue('q', { queueStorage: storage as never });
    void first.enqueue({ name: 'old' }, 5000);
    await vi.advanceTimersByTimeAsync(200);
    expect(storage.items.size).toBe(1);
    const sendRequestFunc = vi.fn().mockResolvedValue({ httpStatusCode: 200 });
    const batcher = new RequestBatcher({
      storageKey: 'q',
      libConfig: {
        batchSize: 50,
        batchFlushIntervalMs: 5000,
        batchRequestTimeoutMs: 90000,
        batchAutostart: true,
      },
      sendRequestFunc,
      queueStorage: storage as never,
    });
    void batcher.start();
    await vi.advanceTimersByTimeAsync(5);
    void batcher.clear();
    await vi.advanceTimersByTimeAsync(20000);
    expect(sendRequestFunc).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
    batcher.stop();
  });

  it('keeps an event that was queued after it', async () => {
    const storage = stored(slow);
    const queue = new RequestQueue('q', { queueStorage: storage as never });
    void queue.enqueue({ name: 'old' }, 5000);
    await vi.advanceTimersByTimeAsync(200);
    const clearing = queue.clear();
    void queue.enqueue({ name: 'new' }, 5000);
    const reading = queue.fillBatch(50);
    await vi.advanceTimersByTimeAsync(200);
    await clearing;
    expect((await reading).map((item) => item.payload)).toEqual([
      { name: 'new' },
    ]);
    expect(storage.items.size).toBe(1);
  });
});

describe('the other senders', () => {
  it('does not try XHR for a request that failed after the opt-out', async () => {
    const transport = new AutoTrackerTransport(
      CONFIG,
      'https://api.example/v1',
    );
    transport.initialize();
    let fail!: () => void;
    answer = () =>
      new Promise((_resolve, reject) => {
        fail = () => reject(new TypeError('Failed to fetch'));
      });
    void transport.batcher!.enqueue({ name: 'Queued 1' });
    await vi.advanceTimersByTimeAsync(50);
    void transport.batcher!.flush();
    await vi.advanceTimersByTimeAsync(50);
    expect(sent()).toEqual(['Queued 1']);
    void transport.discardQueued();
    fail();
    await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
    expect(sent()).toEqual(['Queued 1']);
    transport.dispose();
  });

  it('empties the fallback pool, also between two chunks', async () => {
    const pool = new AutoTrackerEventPool(CONFIG, 'https://api.example/v1');
    const big = 'x'.repeat(40 * 1024);
    let finish!: (value: unknown) => void;
    answer = () => new Promise((resolve) => (finish = resolve));
    pool.push({ name: 'Queued 1', big });
    pool.push({ name: 'Queued 2', big });
    await vi.advanceTimersByTimeAsync(1100);
    expect(sent()).toEqual(['Queued 1']);
    pool.clear();
    finish({ ok: false, status: 503 });
    await vi.advanceTimersByTimeAsync(70000);
    expect(sent()).toEqual(['Queued 1']);
    expect(pool.size).toBe(0);
  });
});
