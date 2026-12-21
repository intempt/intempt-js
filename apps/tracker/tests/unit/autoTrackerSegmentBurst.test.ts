import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import { SEGMENT_FLUSH_GAP_MS } from '../../src/intemptJs/modules/autoTracker/autoTracker.segmentFlush.ts';
import { IntemptEventListenerName } from '../../src/intemptJs/types/constants.types.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';
import { dispatchIntemptEvent } from '../../src/shared/shared.utils.ts';
import {
  resetSegmentGate,
  setSegmentGated,
} from '../../src/modification/shared/segmentGate.ts';

/**
 * Real module + real RequestBatcher/queue (localStorage fallback, no IDB event
 * loop under fake timers), with only fetch stubbed. Mirrors the observed case:
 * a burst of segmentation-relevant events on a gated page produced a 1-event
 * first request and an immediate second request inside the 500 ms gap.
 */

const CONFIG = { token: 'abcdefghjkmnpqrstvwxyz01' } as IntemptConfig;
const API = 'https://api.example.com/v1';

interface TrackRequest {
  at: number;
  names: string[];
}

let tracker: AutoTrackerModule | null = null;
let requests: TrackRequest[] = [];

function emit(name: string): void {
  dispatchIntemptEvent(IntemptEventListenerName.EVENT, {
    event: { type: 'track', name },
  });
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function trackNames(init?: RequestInit): string[] {
  const body = JSON.parse(String(init?.body ?? '{}')) as {
    track?: Array<{ name?: string }>;
  };
  return (body.track ?? []).map((e) => e.name ?? '');
}

/**
 * Starts the module and turns the gate on, then waits out the gate flush and
 * the module's own bootstrap page event so each burst starts from a quiet queue
 * with the last flush well over one gap ago.
 */
async function gateOn(): Promise<void> {
  tracker = new AutoTrackerModule(CONFIG, API);
  await advance(0);
  setSegmentGated(true);
  await advance(SEGMENT_FLUSH_GAP_MS * 2 + 50);
  requests = [];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // Keep the queue on the synchronous localStorage tier: fake-indexeddb uses
  // real setImmediate tasks, which are not driven by vi.advanceTimersByTimeAsync.
  vi.stubGlobal('indexedDB', undefined);
  localStorage.clear();
  resetSegmentGate();
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push({ at: Date.now(), names: trackNames(init) });
      return new Response('{}', { status: 200 });
    }),
  );
});

afterEach(() => {
  tracker?.dispose();
  tracker = null;
  resetSegmentGate();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AutoTrackerModule segment burst on a gated page', () => {
  it('10 synchronous relevant track() on a gated page -> <=1 request (or <=2 >=500 ms apart), 10 distinct events once in order', async () => {
    await gateOn();
    const names = Array.from({ length: 10 }, (_, i) => `Burst ${i}`);

    for (const name of names) emit(name);
    await advance(0);
    await advance(SEGMENT_FLUSH_GAP_MS);

    const own = requests.filter((r) =>
      r.names.some((n) => n.startsWith('Burst ')),
    );
    expect(own.length).toBeGreaterThanOrEqual(1);
    expect(own.length).toBeLessThanOrEqual(2);
    expect(
      own.flatMap((r) => r.names.filter((n) => n.startsWith('Burst '))),
    ).toEqual(names);
    for (let i = 1; i < own.length; i++) {
      expect(own[i]!.at - own[i - 1]!.at).toBeGreaterThanOrEqual(
        SEGMENT_FLUSH_GAP_MS,
      );
    }
  });

  it('a second burst within the gap goes on one trailing request, not immediately', async () => {
    await gateOn();

    for (let i = 0; i < 3; i++) emit(`First ${i}`);
    await advance(0);
    expect(requests).toHaveLength(1);
    const firstAt = requests[0]!.at;

    await advance(100);
    for (let i = 0; i < 3; i++) emit(`Second ${i}`);
    await advance(0);
    expect(requests).toHaveLength(1);

    await advance(SEGMENT_FLUSH_GAP_MS - 101);
    expect(requests).toHaveLength(1);

    await advance(1);
    expect(requests).toHaveLength(2);
    const trailing = requests[1]!;
    expect(trailing.names.filter((n) => n.startsWith('Second '))).toEqual([
      'Second 0',
      'Second 1',
      'Second 2',
    ]);
    expect(trailing.at - firstAt).toBeGreaterThanOrEqual(SEGMENT_FLUSH_GAP_MS);
  });
});
