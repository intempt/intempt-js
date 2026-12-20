/**
 * Row 61 (plan.md 394/402/403) variant-body limits and validation.
 *
 * A served non-control assignment body is a JSON object rendered by audience-service; control
 * carries no body. The SDK defensively drops non-objects and bodies over these caps so a bad
 * server/old peer can never blow up the shared localStorage copy.
 */
export type VariantBody = Record<string, unknown>;

export const MAX_VARIANT_BODY_BYTES = 64 * 1024;
export const MAX_TOTAL_VARIANT_BODY_BYTES = 512 * 1024;

export function isVariantBodyObject(value: unknown): value is VariantBody {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function variantBodyBytes(body: VariantBody): number | null {
  try {
    const text = JSON.stringify(body);
    if (typeof text !== 'string') return null;
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text).length;
    }
    return text.length;
  } catch {
    return null;
  }
}

/** Returns the object when it is valid and within the per-body cap; null otherwise. */
export function normalizeVariantBody(value: unknown): VariantBody | null {
  if (!isVariantBodyObject(value)) return null;
  const bytes = variantBodyBytes(value);
  if (bytes === null || bytes > MAX_VARIANT_BODY_BYTES) return null;
  return value;
}

export function bodyHashOf(body: VariantBody | null): string {
  if (!body) return 'null';
  try {
    return JSON.stringify(body);
  } catch {
    return 'invalid';
  }
}
