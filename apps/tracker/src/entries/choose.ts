import { createLogger } from '../shared/logger/logger.ts';
import {
  isDomainPayload,
  loadDomainPayload,
  resolveCdnHost,
} from '../modification/shared/configUrl.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { SDK_VERSION } from '../shared/version.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { startRelease, variant } from '../modification/variant.ts';
import { defineVariantElement } from '../modification/variantElement.ts';
import { startSession, type SessionHandle } from '../modification/stream.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { isCrawlerPage } from '../guard/crawlerCheck.ts';
import { isLocalHost } from '../shared/localhostGuard.ts';
import {
  createProductViewTracker,
  startExposureSender,
} from '../modification/bridge.ts';

type CoreApi = {
  variant?: typeof variant;
  isUserOptIn?: () => boolean;
  productView?: (id: string) => void;
};
const core = (): CoreApi | undefined =>
  (window as Window & { intempt?: CoreApi }).intempt;

const PAGE_EVENT = 'intempt:page';

// The frozen core has no variant(); the launcher path gives the page the same signature as the
// npm IntemptJs. Retried on each page event because core's script can run after this bundle.
function exposeVariant(): void {
  const c = core();
  if (c && typeof c.variant !== 'function') c.variant = variant;
}

const log = createLogger('Modification');

async function fetchConfig(url: string): Promise<unknown> {
  const res = await fetch(url, { credentials: 'omit' });
  return res.ok ? res.json().catch(() => null) : null;
}

let loaded: DomainPayload | null = null;
let session: SessionHandle | null = null;
let stopWiring: (() => void) | null = null;

/** The config file payload; the handshake step (C-5.2, open) reads it from here. */
export function getLoadedPayload(): DomainPayload | null {
  return loaded;
}

/**
 * contracts.md C-6.3: `token` is the per-source client token, passed in code only; the experience
 * config is the config file payload (C-5.1), passed in by the launcher or fetched by token. Never throws into the
 * host page.
 */
export async function init({
  token,
  shopify = false,
  payload,
  cdnHost,
}: {
  token: string;
  shopify?: boolean;
  payload?: DomainPayload;
  /** Absolute https CDN base for the per-source config files; defaults to the build-time host. */
  cdnHost?: string;
}): Promise<void> {
  try {
    if (isCrawlerPage() || isLocalHost()) return;
    if (!isShortToken(token)) {
      log.warn(
        'init needs the short per-source client token; modification not started',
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
    const body: unknown =
      payload ??
      (await loadDomainPayload({
        token,
        cdnHost: resolveCdnHost(cdnHost, EnvConfig.getCdnLink()),
        fetchConfig,
      }));
    if (!isDomainPayload(body)) {
      log.warn('config file missing or not v1; modification idle');
      store.releaseRole('modification');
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
      isOptedIn: () => core()?.isUserOptIn?.() ?? false,
    });
    // After the sender: stored answers release their blocks inside startRelease, and an exposure
    // raised before the sender listens is lost (CJS-EXPOSE3).
    const stopRelease = startRelease(store);
    // Shopify pages already send `Product viewed` from the platform integration.
    const views = shopify
      ? null
      : createProductViewTracker({
          store,
          emit: (id) => core()?.productView?.(id),
        });
    exposeVariant();
    const onPage = (e: Event): void => {
      exposeVariant();
      const name = (e as CustomEvent<{ eventName?: string }>).detail?.eventName;
      if (name !== 'Leave Page') views?.onNewPage();
    };
    if (views) document.addEventListener(PAGE_EVENT, onPage);
    // The page view that loaded this bundle already happened.
    views?.onPage();
    stopWiring = () => {
      stopIds();
      stopRelease();
      stopExposure();
      views?.dispose();
      document.removeEventListener(PAGE_EVENT, onPage);
    };
    session = startSession({
      api,
      clientToken: token,
      store,
      isOptedIn: () => core()?.isUserOptIn?.() ?? false,
    });
  } catch (error) {
    log.error('modification failed to start', error);
  }
}
