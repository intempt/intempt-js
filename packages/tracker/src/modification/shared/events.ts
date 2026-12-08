/** contracts.md C-6.2: the DOM events tracker and modification exchange. */
export const EXPOSURE_EVENT = 'intempt:exposure';
export const VARIANT_EVENT = 'intempt:variant';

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

export function dispatchExposure(
  d:
    | Omit<ExperienceExposureDetail, 'contract'>
    | Omit<FlagExposureDetail, 'contract'>,
): void {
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
