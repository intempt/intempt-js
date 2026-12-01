/** contracts.md C-6.2: the DOM events tracker and modification exchange. */
export const EXPOSURE_EVENT = 'intempt:exposure';
export const VARIANT_EVENT = 'intempt:variant';

export const EVENT_CONTRACT = 1;

export interface ExposureDetail {
  contract: typeof EVENT_CONTRACT;
  experienceId: string;
  variantKey: string | null;
  variantId?: string;
  source: 'block' | 'flag';
  /** Set for a served flag: the tracker posts it to `/flags/expose` instead of the experience route. */
  flag?: { key: string; variationId: string | number; variant: string | null };
}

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

export function dispatchExposure(d: Omit<ExposureDetail, 'contract'>): void {
  emit(EXPOSURE_EVENT, { contract: EVENT_CONTRACT, ...d });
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
