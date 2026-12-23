import type { DomainPayload } from '../payload.types.ts';
import { ALL_SEGMENTS } from '../targeting.ts';

/**
 * Page-scoped: true while this page's domain payload has a segment-gated
 * experience or variant. Window state, not a StoreKeys entry: storage would
 * keep a gate from a previous page, and an idle page (no payload) would never
 * clear it. Same pattern as `flagsPageState()`.
 */
export const SEGMENT_GATE_KEY = '__intemptSegmentGate';
export const SEGMENT_GATE_EVENT = 'intempt:segment-gate';

interface SegmentGateState {
  gated: boolean;
}

function gateState(): SegmentGateState | null {
  if (typeof window === 'undefined') return null;
  const holder = window as unknown as Record<
    string,
    SegmentGateState | undefined
  >;
  return (holder[SEGMENT_GATE_KEY] ??= { gated: false });
}

export function isSegmentGated(): boolean {
  return gateState()?.gated ?? false;
}

/** Fires on a flip only, so a repeated payload does not re-trigger a flush. */
export function setSegmentGated(gated: boolean): void {
  const state = gateState();
  if (!state || state.gated === gated) return;
  state.gated = gated;
  window.dispatchEvent(
    new CustomEvent<{ gated: boolean }>(SEGMENT_GATE_EVENT, {
      detail: { gated },
    }),
  );
}

export function onSegmentGateChange(cb: (gated: boolean) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (e: Event) =>
    cb((e as CustomEvent<{ gated: boolean }>).detail.gated);
  window.addEventListener(SEGMENT_GATE_EVENT, listener);
  return () => window.removeEventListener(SEGMENT_GATE_EVENT, listener);
}

/**
 * Only segment targeting makes the SDK wait on a segment push: a gated payload
 * is one where some experience or variant names a segment. Everything else
 * (npm-only pages included) keeps the 5 s batch.
 */
export function payloadIsSegmentGated(payload: DomainPayload): boolean {
  // segmentIds is read on its own: the server omits segmentId for a pair, so segmentId alone reads as absent.
  return payload.experiences.some(
    (experience) =>
      (experience.segmentIds?.length ?? 0) > 0 ||
      experience.segmentId !== ALL_SEGMENTS ||
      experience.variants.some((v) => v.segmentId !== ALL_SEGMENTS),
  );
}

/** Tests only: clears the page-scoped gate. */
export function resetSegmentGate(): void {
  if (typeof window === 'undefined') return;
  delete (window as unknown as Record<string, unknown>)[SEGMENT_GATE_KEY];
}
