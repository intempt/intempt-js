import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import { SEGMENT_FLUSH_GAP_MS } from '../../src/intemptJs/modules/autoTracker/autoTracker.segmentFlush.ts';
import { IntemptEventListenerName } from '../../src/intemptJs/types/constants.types.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';
import { RequestBatcher } from '../../src/shared/queue/requestBatcher.ts';
import { dispatchIntemptEvent } from '../../src/shared/shared.utils.ts';
import {
  resetSegmentGate,
  setSegmentGated,
} from '../../src/modification/shared/segmentGate.ts';

/**
 * The event path of the real module: `_onPooledEvent` -> `_onTrackData` ->
 * batcher enqueue -> SegmentFlush. Only the batcher's enqueue and flush are
 * observed, so the order of calls is what the test pins.
 */

const CONFIG = { token: 'abcdefghjkmnpqrstvwxyz01' } as IntemptConfig;
const API = 'https://api.example.com/v1';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tracker: AutoTrackerModule | null = null;
let order: string[] = [];

function emit(name: string): void {
  dispatchIntemptEvent(IntemptEventListenerName.EVENT, {
    event: { type: 'track', name },
  });
}

/** Lets the queue writes and the SegmentFlush promise chain settle. */
async function settle(): Promise<void> {
  await sleep(20);
}

/**
 * Turns the gate on and waits out two gaps: the gate flip sends the queued
 * head, and the module's own View Page lands after the flip and arms a
 * trailing flush one gap later, which must finish before the test emits.
 */
async function gateOn(): Promise<void> {
  setSegmentGated(true);
  await sleep(2 * SEGMENT_FLUSH_GAP_MS + 40);
  order = [];
}

beforeEach(() => {
  order = [];
  resetSegmentGate();
  const realEnqueue = RequestBatcher.prototype.enqueue;
  vi.spyOn(RequestBatcher.prototype, 'enqueue').mockImplementation(
    async function (this: RequestBatcher, item: unknown) {
      const queued = await realEnqueue.call(this, item);
      order.push(`enqueue:${(item as { name: string }).name}`);
      return queued;
    },
  );
  vi.spyOn(RequestBatcher.prototype, 'flush').mockImplementation(
    async (options = {}) => {
      order.push(options.unloading ? 'flush:unloading' : 'flush');
    },
  );
  tracker = new AutoTrackerModule(CONFIG, API);
});

afterEach(() => {
  tracker?.dispose();
  tracker = null;
  resetSegmentGate();
});

describe('AutoTrackerModule segment-gated flush (event path)', () => {
  it('flushes a relevant event at once, after its enqueue, on a gated page', async () => {
    await gateOn();

    emit('View Page');
    await settle();

    expect(order).toEqual(['enqueue:View Page', 'flush']);
  });

  it('does not flush a Click On at once, even on a gated page', async () => {
    await gateOn();

    emit('Click On');
    await settle();

    expect(order).toEqual(['enqueue:Click On']);
  });

  it('does not flush a relevant event at once on an ungated page', async () => {
    await settle();
    order = [];

    emit('View Page');
    await settle();

    expect(order).toEqual(['enqueue:View Page']);
  });

  it('keeps Leave Page on its own unloading flush, with no segment flush', async () => {
    await gateOn();

    emit('Leave Page');
    await settle();

    expect(order.filter((o) => o.startsWith('flush'))).toEqual([
      'flush:unloading',
    ]);
  });
});
