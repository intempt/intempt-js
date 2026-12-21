import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SEGMENT_FLUSH_GAP_MS,
  SegmentFlush,
  isSegmentRelevant,
} from '../../src/intemptJs/modules/autoTracker/autoTracker.segmentFlush.ts';
import {
  resetSegmentGate,
  setSegmentGated,
} from '../../src/modification/shared/segmentGate.ts';

beforeEach(() => {
  vi.useFakeTimers();
  resetSegmentGate();
});

afterEach(() => {
  vi.useRealTimers();
});

function deferred(): { promise: Promise<void>; land: () => void } {
  let land: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    land = resolve;
  });
  return { promise, land };
}

describe('isSegmentRelevant', () => {
  it.each([
    { type: 'product', name: 'Product viewed' },
    { type: 'product', name: 'Added to cart' },
    { type: 'track', name: 'View Page' },
    { type: 'track', name: 'Session start' },
    { type: 'track', name: 'Added to cart' },
    { type: 'track', name: 'Signed up' },
  ])('treats $type $name as relevant', (data) => {
    expect(isSegmentRelevant(data)).toBe(true);
  });

  it.each(['Click On', 'Change On', 'Submit On', 'Leave Page', 'CLICK ON'])(
    'does not treat track "%s" as relevant (5 s batch or own path)',
    (name) => {
      expect(isSegmentRelevant({ type: 'track', name })).toBe(false);
    },
  );

  it.each(['record', 'identify', 'group', 'consent'])(
    'does not treat %s as relevant',
    (type) => {
      expect(isSegmentRelevant({ type, name: 'x' })).toBe(false);
    },
  );
});

describe('SegmentFlush', () => {
  it('sends a relevant event without waiting for the 5 s timer when the payload is segment-gated', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(true);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);

    expect(flush).toHaveBeenCalledTimes(1);
    segmentFlush.dispose();
  });

  it('flushes only after the enqueue has landed, so the event is in the batch', async () => {
    const flush = vi.fn();
    setSegmentGated(true);
    const segmentFlush = new SegmentFlush(flush);
    const queued = deferred();

    segmentFlush.relevantQueued(queued.promise);
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).not.toHaveBeenCalled();

    queued.land();
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).toHaveBeenCalledTimes(1);
    segmentFlush.dispose();
  });

  it('sends a second relevant event within 500 ms once, as a trailing flush at +500 ms', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(true);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SEGMENT_FLUSH_GAP_MS - 101);
    expect(flush).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(flush).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(flush).toHaveBeenCalledTimes(2);
    segmentFlush.dispose();
  });

  it('keeps one trailing timer for a burst of relevant events', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(true);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) {
      segmentFlush.relevantQueued(Promise.resolve());
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(SEGMENT_FLUSH_GAP_MS);

    expect(flush).toHaveBeenCalledTimes(2);
    segmentFlush.dispose();
  });

  it('flushes the queued head once when the gate turns true (payload arrival)', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(false);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).not.toHaveBeenCalled();

    setSegmentGated(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).toHaveBeenCalledTimes(1);
    segmentFlush.dispose();
  });

  it('does not flush while the payload is not segment-gated', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(false);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(SEGMENT_FLUSH_GAP_MS * 4);

    expect(flush).not.toHaveBeenCalled();
    segmentFlush.dispose();
  });

  it('coalesces a burst of enqueue promises into one flush after all have landed', async () => {
    setSegmentGated(true);
    const flush = vi.fn();
    // Gate before construction: flipping it afterwards fires the gate-on flush.
    const segmentFlush = new SegmentFlush(flush);

    const burst = Array.from({ length: 10 }, () => deferred());
    for (const queued of burst) segmentFlush.relevantQueued(queued.promise);

    for (let i = 0; i < burst.length - 1; i++) {
      burst[i]!.land();
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).not.toHaveBeenCalled();
    }

    burst[burst.length - 1]!.land();
    await vi.advanceTimersByTimeAsync(0);
    expect(flush).toHaveBeenCalledTimes(1);
    segmentFlush.dispose();
  });

  it('requests a single-shot (non-draining) flush', async () => {
    setSegmentGated(true);
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith({ drain: false });
    segmentFlush.dispose();
  });

  it('dispose() clears a pending trailing flush and stops the gate listener', async () => {
    const flush = vi.fn();
    const segmentFlush = new SegmentFlush(flush);
    setSegmentGated(true);

    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    segmentFlush.relevantQueued(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    segmentFlush.dispose();

    await vi.advanceTimersByTimeAsync(SEGMENT_FLUSH_GAP_MS * 4);
    setSegmentGated(false);
    setSegmentGated(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(flush).toHaveBeenCalledTimes(1);
  });
});
