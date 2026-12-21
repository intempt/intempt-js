import {
  isSegmentGated,
  onSegmentGateChange,
} from '../../../modification/shared/segmentGate.ts';

/**
 * Two segmentation-relevant sends are never closer than this on a gated page.
 * Keeps a burst of page or product events to one request per gap, with the
 * rest on one trailing send.
 */
export const SEGMENT_FLUSH_GAP_MS = 500;

const NOT_RELEVANT_TYPES = new Set(['record', 'identify', 'group', 'consent']);

// Click/Change/Submit stay on the 5 s batch: they are high volume and rarely
// move a segment. Leave Page already leaves at once, on its own path.
const NOT_RELEVANT_NAMES = new Set([
  'click on',
  'change on',
  'submit on',
  'leave page',
]);

export function isSegmentRelevant(data: {
  name: string;
  type?: string;
}): boolean {
  if (data.type && NOT_RELEVANT_TYPES.has(data.type)) return false;
  return !NOT_RELEVANT_NAMES.has(data.name.toLowerCase());
}

/**
 * Flushes the batch at once after a segmentation-relevant event lands, on a
 * page whose payload is segment-gated. Also flushes the queued head when the
 * gate turns on, since events fired before the payload arrived wait for it.
 */
export class SegmentFlush {
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = 0;
  private readonly stopListening: () => void;

  constructor(
    private readonly flushQueue: (options?: { drain?: boolean }) => unknown,
  ) {
    this.stopListening = onSegmentGateChange((gated) => {
      if (gated) this.request();
    });
  }

  /**
   * Call with the enqueue promise: the flush must see the event in the queue.
   * A synchronous burst settles its enqueue promises one after another, so
   * wait for the whole burst before triggering: otherwise the first promise
   * flushes a memQueue that holds only its own event.
   */
  relevantQueued(queued: Promise<unknown>): void {
    this.pending += 1;
    const settle = (): void => {
      this.pending -= 1;
      if (this.pending === 0) this.request();
    };
    void queued.then(settle, settle);
  }

  dispose(): void {
    this.stopListening();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private request(): void {
    if (!isSegmentGated() || this.timer !== null) return;
    const wait = this.lastFlushAt + SEGMENT_FLUSH_GAP_MS - Date.now();
    if (wait <= 0) {
      this.fire();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fire();
    }, wait);
  }

  private fire(): void {
    this.lastFlushAt = Date.now();
    // Single-shot: a success must not auto-drain the queue inside the 500 ms gap.
    void this.flushQueue({ drain: false });
  }
}
