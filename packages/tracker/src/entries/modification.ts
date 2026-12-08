import { createLogger } from '../shared/logger/logger.ts';
import { findExperienceLink } from '../modification/shared/experienceLink.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { SDK_VERSION } from '../shared/version.ts';
import {
  isShortToken,
  readTokenClaims,
} from '../modification/shared/sourceAuth.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { defineVariantElement } from '../modification/variantElement.ts';
import { startSession, type SessionHandle } from '../modification/stream.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { isCrawlerPage } from '../guard/crawlerCheck.ts';
import {
  createProductViewTracker,
  startExposureSender,
} from '../modification/bridge.ts';

type CoreApi = {
  isUserOptIn?: () => boolean;
  productView?: (id: string) => void;
};
const core = (): CoreApi | undefined =>
  (window as Window & { intempt?: CoreApi }).intempt;

const PAGE_EVENT = 'intempt:page';

const log = createLogger('Modification');

let loaded: DomainPayload | null = null;
let session: SessionHandle | null = null;
let stopWiring: (() => void) | null = null;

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
export async function init({
  token,
  shopify = false,
}: {
  token: string;
  shopify?: boolean;
}): Promise<void> {
  try {
    if (isCrawlerPage()) return;
    const claims =
      readTokenClaims(token) ??
      (isShortToken(token)
        ? { organization: '', project: '', sourceId: '' }
        : null);
    if (!claims) {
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
    // Before the patterns are set: a live earlier tracker would react to them.
    session?.stop();
    stopWiring?.();
    loaded = body;
    if (body.pagePatterns) store.set('pagePatterns', body.pagePatterns);
    if (Array.isArray(body.flags)) {
      store.set(
        'flagDefs',
        Object.fromEntries(
          body.flags
            .filter((f) => f?.kind === 'flag' && typeof f.key === 'string')
            .map((f) => [f.key, String(f.valueType)]),
        ),
      );
    }
    defineVariantElement();
    const api = EnvConfig.getApi();
    const stopIds = startIdsSync(store);
    const stopExposure = startExposureSender({
      store,
      api,
      organization: claims.organization,
      project: claims.project,
      sourceId: claims.sourceId,
      isOptedIn: () => core()?.isUserOptIn?.() ?? false,
    });
    // Shopify pages already send `Product viewed` from the platform integration.
    const views = shopify
      ? null
      : createProductViewTracker({
          store,
          emit: (id) => core()?.productView?.(id),
        });
    const onPage = (e: Event): void => {
      const name = (e as CustomEvent<{ eventName?: string }>).detail?.eventName;
      if (name !== 'Leave Page') views?.onNewPage();
    };
    if (views) document.addEventListener(PAGE_EVENT, onPage);
    // The page view that loaded this bundle already happened.
    views?.onPage();
    stopWiring = () => {
      stopIds();
      stopExposure();
      views?.dispose();
      document.removeEventListener(PAGE_EVENT, onPage);
    };
    session = startSession({
      api,
      organization: claims.organization,
      project: claims.project,
      sourceId: claims.sourceId,
      clientToken: token,
      store,
      isOptedIn: () => core()?.isUserOptIn?.() ?? false,
    });
  } catch (error) {
    log.error('modification failed to start', error);
  }
}
