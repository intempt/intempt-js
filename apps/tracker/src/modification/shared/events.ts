/** contracts.md C-6.2: the DOM events tracker and modification exchange. */
export const EXPOSURE_EVENT = 'intempt:exposure';
export const VARIANT_EVENT = 'intempt:variant';
export const OPT_OUT_EVENT = 'intempt:optout';

export const EVENT_CONTRACT = 1;

export interface ExperienceExposureDetail {
  contract: typeof EVENT_CONTRACT;
  kind?: 'experience';
  experienceId: string;
  variantKey: string | null;
  variantId?: string;
  source: 'block';
}

/** A flag value that was used (plan.md Decisions 8 Dec item 95); posted as a `{key, variationId}` item. */
export interface FlagExposureDetail {
  contract: typeof EVENT_CONTRACT;
  kind: 'flag';
  flagKey: string;
  variationId: number | string;
}

export type ExposureDetail = ExperienceExposureDetail | FlagExposureDetail;

export interface VariantDetail {
  contract: typeof EVENT_CONTRACT;
  experienceId: string;
  variantKey: string | null;
}

function emit(name: string, detail: object): void {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(
    new CustomEvent(name, { bubbles: true, cancelable: true, detail }),
  );
}

export const dispatchOptOut = (): void =>
  emit(OPT_OUT_EVENT, { contract: EVENT_CONTRACT });

// On window, not in module state: the npm package ships the emitter (main bundle) and the sender
// (choose bundle) as separate bundles, each with its own copy of this module.
interface PendingExposures {
  senders: number;
  items: ExposureDetail[];
}
const PENDING_KEY = '__intemptExposurePending';
const PENDING_MAX = 50;

function pending(): PendingExposures | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, PendingExposures | undefined>;
  return (w[PENDING_KEY] ??= { senders: 0, items: [] });
}

/**
 * variant() releases a stored answer the moment its block registers, which in the npm app is
 * before choose's init has finished its config fetch and attached the sender (CJS-EXPOSE4). With
 * no sender attached the exposure is kept here and handed over by `claimPendingExposures`.
 */
export function dispatchExposure(
  d:
    | Omit<ExperienceExposureDetail, 'contract'>
    | Omit<FlagExposureDetail, 'contract'>,
): void {
  const detail = { contract: EVENT_CONTRACT, ...d } as ExposureDetail;
  const p = pending();
  if (p && p.senders === 0 && p.items.length < PENDING_MAX)
    p.items.push(detail);
  emit(EXPOSURE_EVENT, detail);
}

/** Registers a sender and returns what was raised before it; `releasePendingClaim` undoes it. */
export function claimPendingExposures(): ExposureDetail[] {
  const p = pending();
  if (!p) return [];
  p.senders += 1;
  return p.items.splice(0);
}

export function releasePendingClaim(): void {
  const p = pending();
  if (p && p.senders > 0) p.senders -= 1;
}

export function dispatchVariant(d: Omit<VariantDetail, 'contract'>): void {
  emit(VARIANT_EVENT, { contract: EVENT_CONTRACT, ...d });
}

/**
 * A detail whose contract number is not ours is dropped: a newer package may
 * change the shape, and acting on a half-understood exposure would send a wrong one.
 */
export function listen<T extends { contract: number }>(
  name: string,
  cb: (detail: T) => void,
): () => void {
  if (typeof document === 'undefined') return () => {};
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<T>).detail;
    if (detail && detail.contract === EVENT_CONTRACT) cb(detail);
  };
  document.addEventListener(name, handler);
  return () => document.removeEventListener(name, handler);
}
