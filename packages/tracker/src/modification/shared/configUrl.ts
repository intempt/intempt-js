import type { DomainPayload } from '../payload.types.ts';

/**
 * Where the per-source config file lives (plan.md Decisions 8 Dec item 96; contracts.md C-5.1).
 * OPEN: audience publishes `experiences/<sourceId>.json` (S3DomainPayloadPublisher, C-35.1) but the
 * browser only knows the token, so this is the one place to change when Beso picks the key.
 */
export function configUrl(token: string, cdnLink: string): string {
  return new URL(`/experiences/${token}.json`, cdnLink).href;
}

export function isDomainPayload(value: unknown): value is DomainPayload {
  const p = value as Partial<DomainPayload> | null;
  return (
    p !== null &&
    typeof p === 'object' &&
    p.v === 1 &&
    Array.isArray(p.experiences)
  );
}
