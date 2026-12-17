import {
  fetchJsonConfig,
  loadDomainPayload,
  resolveCdnHost,
} from '../modification/shared/configUrl.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { init as initTracker } from './tracker.ts';
import { init as initChoose } from './choose.ts';
import {
  defineVariantElement,
  holdElements,
  releaseHeldElements,
} from '../modification/variantElement.ts';

const log = createLogger('Launcher');

/**
 * What the launcher takes from the page: the short source token and the one legacy switch that
 * is not derivable from it. No organization, project, source id or write key reach the browser
 * (plan.md Decisions 9 Dec item 110): the gateway resolves them from the token (C-7.2b).
 */
export interface LauncherConfig {
  token: string;
  shopify?: boolean;
}

export interface LauncherDeps {
  cdnHost: string;
  fetchConfig: (url: string) => Promise<unknown>;
  /** False when this instance must stand down (another tracker owns the page, a crawler, SSR). */
  startTracker: (cfg: LauncherConfig) => boolean;
  startChoose: (args: {
    token: string;
    shopify?: boolean;
    payload: DomainPayload;
  }) => Promise<void>;
}

type Holder = {
  __INTEMPT_TOKEN__?: unknown;
  __intemptSource?: { token?: unknown; extra?: { shopify?: unknown } };
};

/**
 * Token source, in order: an injected `__INTEMPT_TOKEN__`, the last path segment of this script's
 * own URL, then the `token` of the older `__intemptSource` object (its other fields are ignored).
 */
export function readLauncherConfig(
  win: Holder = window as unknown as Holder,
  scriptSrc: string | null = (
    document.currentScript as HTMLScriptElement | null
  )?.src ?? null,
): LauncherConfig | null {
  const legacy = win.__intemptSource;
  const fromPath = (() => {
    try {
      return new URL(scriptSrc ?? '').pathname.split('/').filter(Boolean).pop();
    } catch {
      return undefined;
    }
  })();
  const token = [win.__INTEMPT_TOKEN__, fromPath, legacy?.token].find(
    (t): t is string => isShortToken(t as string),
  );
  if (!token) return null;
  const shopify = legacy?.extra?.shopify;
  return { token, shopify: shopify === true || shopify === 'true' };
}

/**
 * The script-tag file: the npm `init` (tracker) and the `intemptjs/choose` entry bundled into one
 * IIFE, no frozen core and no second CDN file (plan 111 item 5). Starts the tracker, fetches the
 * source's config file in parallel and, once a valid v1 file arrived, starts choose.
 */
export function runLauncher(cfg: LauncherConfig, deps: LauncherDeps): void {
  if (!deps.startTracker(cfg)) {
    log.debug('another tracker owns this page; launcher stands down');
    return;
  }
  // Before the fetch: slots already in the page would paint for the whole config fetch. Every
  // exit below releases the hold; init() holds again, so the choose entry is unchanged.
  holdElements();
  defineVariantElement();
  const config = loadDomainPayload({
    token: cfg.token,
    cdnHost: deps.cdnHost,
    fetchConfig: deps.fetchConfig,
  }).catch(() => null);
  void config
    .then((payload) => {
      if (!payload) {
        log.warn('config file missing or invalid; modification idle');
        releaseHeldElements();
        return;
      }
      // K1 (INT-8032 T6.2): with neither experiences nor flags there is nothing
      // for modification to do — stay idle (no handshake/SSE) until the next
      // reload/init. Flags are experiences through this same flow, so a
      // flag-only source still starts choose.
      if (
        payload.experiences.length === 0 &&
        (payload.flags?.length ?? 0) === 0
      ) {
        log.debug('config has no experiences or flags; modification idle');
        releaseHeldElements();
        return;
      }
      void deps
        .startChoose({
          token: cfg.token,
          shopify: cfg.shopify === true,
          payload,
        })
        .catch(() => releaseHeldElements());
    })
    .catch(() => releaseHeldElements());
}

export function browserDeps(): LauncherDeps {
  return {
    cdnHost: resolveCdnHost(undefined, EnvConfig.getCdnLink()),
    fetchConfig: fetchJsonConfig,
    startTracker: (cfg) =>
      initTracker({ token: cfg.token, shopify: cfg.shopify }) !== null,
    startChoose: (args) => initChoose(args),
  };
}
