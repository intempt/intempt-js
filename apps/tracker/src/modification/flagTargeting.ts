import type { Store } from './shared/store.ts';
import { modificationDevice } from './device.ts';
import {
  experienceApplies,
  variantApplies,
  type TargetingContext,
} from './targeting.ts';

/**
 * Client-side flag targeting (plan item 194 split targeting): a flag experience in the CDN
 * payload (stored under `flagTargets` by choose init) decides URL, device, date and time-window
 * targeting for the served flag value and its matched variation. No payload entry => today's
 * behavior (the handshake value is served as-is).
 */
export function flagTargetingApplies(
  key: string,
  variationId: number | string | null | undefined,
  store: Store,
): boolean {
  const target = store.get('flagTargets')?.[key];
  if (!target) return true;
  if (typeof window === 'undefined') return true;
  const timezone =
    store.get('timezone') ?? store.get('orgTimezone') ?? '';
  const ctx: TargetingContext = {
    url: window.location?.href ?? '',
    device: modificationDevice(),
    now: new Date(),
    timezone,
    segmentIds: store.get('segments')?.ids ?? [],
  };
  if (!experienceApplies(target, ctx)) return false;
  if (variationId !== undefined && variationId !== null) {
    const variant = target.variants?.find(
      (v) => String(v.id) === String(variationId),
    );
    if (variant && !variantApplies(variant, ctx)) return false;
  }
  return true;
}
