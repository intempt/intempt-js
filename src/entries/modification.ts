import { createLogger } from '../shared/logger/logger.ts';
import { findExperienceLink } from '../shared/experienceLink.ts';
import { getSharedStore } from '../shared/store.ts';
import { SDK_VERSION } from '../shared/version.ts';
import { readTokenClaims } from '../intemptJs/modules/auth/sourceAuth.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { defineVariantElement } from '../modification/variantElement.ts';

const log = createLogger('Modification');

let loaded: DomainPayload | null = null;

/** The payload the link tag delivered; the handshake step (C-5.2, open) reads it from here. */
export function getLoadedPayload(): DomainPayload | null {
  return loaded;
}

function isPayload(value: unknown): value is DomainPayload {
  const p = value as Partial<DomainPayload> | null;
  return (
    p !== null &&
    typeof p === 'object' &&
    p.v === 1 &&
    Array.isArray(p.experiences)
  );
}

/**
 * contracts.md C-6.3: `token` is the per-source client token, passed in code only; the experience
 * config is the payload fetched by the page's experience link tag (C-5.1). Never throws into the
 * host page.
 */
export async function init({ token }: { token: string }): Promise<void> {
  try {
    if (!readTokenClaims(token)) {
      log.warn(
        'init needs the per-source client token; modification not started',
      );
      return;
    }
    const store = getSharedStore();
    if (!store.claimRole('modification', SDK_VERSION)) return;
    if (!store.hasRole('tracker')) {
      log.warn(
        'no tracker on this page; modification sends no exposure until one starts',
      );
    }
    const link = findExperienceLink();
    if (!link) {
      log.warn('no experience link tag; modification not started');
      store.releaseRole('modification');
      return;
    }
    const res = await fetch(link.href, { credentials: 'omit' });
    const body: unknown = res.ok ? await res.json() : null;
    if (!isPayload(body)) {
      log.warn('experience payload missing or not v1; modification idle');
      return;
    }
    loaded = body;
    defineVariantElement();
  } catch (error) {
    log.error('modification failed to start', error);
  }
}
