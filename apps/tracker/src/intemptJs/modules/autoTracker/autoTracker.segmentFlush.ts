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
  private readonly stopListening: () => void;

  constructor(private readonly flushQueue: () => unknown) {
    this.stopListening = onSegmentGateChange((gated) => {
      if (gated) this.request();
    });
  }

  /** Call with the enqueue promise: the flush must see the event in the queue. */
  relevantQueued(queued: Promise<unknown>): void {
    void queued.then(() => this.request());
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
    void this.flushQueue();
  }
}
