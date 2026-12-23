import { createLogger } from '../shared/logger/logger.ts';
import {
  fetchJsonConfig,
  isDomainPayload,
  loadDomainPayload,
  resolveCdnHost,
} from '../modification/shared/configUrl.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { clearProductBodies } from '../modification/productBody.ts';
import {
  payloadIsSegmentGated,
  setSegmentGated,
} from '../modification/shared/segmentGate.ts';
import { SDK_VERSION } from '../shared/version.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { readPreview } from '../modification/shared/preview.ts';
import { startRelease, variant } from '../modification/variant.ts';
import { startVariantBodyApply } from '../modification/variantBody.ts';
import {
  defineVariantElement,
  holdElements,
  markElementsReady,
  releaseHeldElements,
} from '../modification/variantElement.ts';
import { controlOnly } from '../modification/hideStub.ts';
import { startSession, type SessionHandle } from '../modification/stream.ts';
import { trackProductId } from '../modification/productId.ts';
import {
  applyPayloadMetadata,
  applyRefreshedPayload,
  promotePending,
  reconcile,
  resetTargetingRuntime,
  seedFromStoredAnswers,
} from '../modification/targetingRuntime.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { isCrawlerPage } from '../guard/crawlerCheck.ts';
import { isLocalHost } from '../shared/localhostGuard.ts';
import { readOptOut } from '../shared/consentState.ts';
import { shouldSuppressForBrowserSignal } from '../shared/privacy/doNotTrackSignals.ts';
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

/**
 * A loaded tracker's answer wins (it knows `ignore_dnt`). Before it loads, the stored opt-out and
 * DNT/GPC are read directly: a missing answer must not read as opted out.
 */
function isOptedOut(): boolean {
  const optedIn = core()?.isUserOptIn?.();
  return optedIn === undefined
    ? readOptOut() || shouldSuppressForBrowserSignal()
    : !optedIn;
}

const log = createLogger('Modification');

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
    if (isCrawlerPage() || isLocalHost()) {
      // This path returns before defineVariantElement(), so without this rule every child paints.
      controlOnly();
      releaseHeldElements();
      return;
    }
    if (!isShortToken(token)) {
      log.warn(
        'init needs the short per-source client token; modification not started',
      );
      releaseHeldElements();
      return;
    }
    const store = getSharedStore();
    if (!store.claimRole('modification', SDK_VERSION)) {
      releaseHeldElements();
      return;
    }
    if (!store.hasRole('tracker')) {
      log.warn(
        'no tracker on this page; modification sends no exposure until one starts',
      );
    }
    // Defined before the config fetch: slots already in the page must wait for the first reconcile.
    holdElements();
    defineVariantElement();
    if (isOptedOut()) {
      // Slots read the stored answers themselves; reconcile rebuilds them after an opt-in.
      for (const key of [
        'answers',
        'answerOrder',
        'arms',
        'variantBodies',
        'assignments',
        'pendingAssignments',
      ] as const) {
        store.remove(key);
      }
      clearProductBodies();
      // A preview is the author's own request and sends nothing: render that experience only.
      if (!readPreview()?.experienceId) {
        session?.stop();
        stopWiring?.();
        setSegmentGated(false);
        store.releaseRole('modification');
        releaseHeldElements();
        exposeVariant();
        return;
      }
    }
    const resolvedCdnHost = resolveCdnHost(cdnHost, EnvConfig.getCdnLink());
    const load = (previous?: DomainPayload) =>
      loadDomainPayload({
        token,
        cdnHost: resolvedCdnHost,
        fetchConfig: fetchJsonConfig,
        previous,
      });
    const body: unknown = payload ?? (await load());
    if (!isDomainPayload(body)) {
      log.warn('config file missing or not v1; modification idle');
      setSegmentGated(false);
      store.releaseRole('modification');
      releaseHeldElements();
      return;
    }
    // Before the patterns are set: a live earlier tracker would react to them.
    session?.stop();
    stopWiring?.();
    loaded = body;
    let disposed = false;
    setSegmentGated(payloadIsSegmentGated(body));
    resetTargetingRuntime(store);
    applyPayloadMetadata(store, body);
    const refreshConfig = async (): Promise<void> => {
      const next = await load(loaded ?? undefined);
      if (disposed || !isDomainPayload(next)) return;
      loaded = next;
      setSegmentGated(payloadIsSegmentGated(next));
      applyRefreshedPayload(store, next);
    };
    const api = EnvConfig.getApi();
    const stopIds = startIdsSync(store);
    // Before the session starts: its first handshake sends the product on this page.
    const productId = trackProductId(store);
    const stopExposure = startExposureSender({
      store,
      api,
      isOptedIn: () => core()?.isUserOptIn?.() ?? false,
    });
    // Promote stored push state and reconcile stored answers under payload targeting before the
    // first release, so ineligible/stale answers never render or expose.
    seedFromStoredAnswers(store);
    promotePending(store);
    reconcile(store);
    // After the sender: stored answers release their blocks inside startRelease, and an exposure
    // raised before the sender listens is lost (CJS-EXPOSE3).
    const stopRelease = startRelease(store);
    const stopBodyApply = startVariantBodyApply(store);
    markElementsReady();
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
      disposed = true;
      stopIds();
      productId.stop();
      stopRelease();
      stopBodyApply();
      stopExposure();
      views?.dispose();
      document.removeEventListener(PAGE_EVENT, onPage);
    };
    session =
      body.experiences.length > 0 || (body.flags?.length ?? 0) > 0
        ? startSession({
            api,
            clientToken: token,
            sourceId: body.sourceId,
            store,
            productId,
            isOptedIn: () => core()?.isUserOptIn?.() ?? false,
            refreshConfig,
          })
        : null;
  } catch (error) {
    log.error('modification failed to start', error);
    releaseHeldElements();
  }
}
