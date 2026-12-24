import {
  fetchJsonConfig,
  loadDomainPayload,
  resolveCdnHost,
} from '../modification/shared/configUrl.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { readBooleanParam } from '../shared/readBooleanParam.ts';
import { init as initTracker } from './tracker.ts';
import {
  CHOOSE_CONTRACT_VERSION,
  CHOOSE_FILE,
  CHOOSE_GLOBAL,
  HIDE_CAP_MS,
} from '../modification/hideContract.ts';
import {
  clearHide,
  controlOnly,
  hidePending,
  hideToControl,
  isVariantDefined,
} from '../modification/hideStub.ts';
import { getSdkScriptNonce } from '../shared/cspNonce.ts';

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

/** What the lazy choose file hands over (choose.iife.ts): its version and its init and release. */
export interface ChooseEntry {
  version: number;
  init: (args: {
    token: string;
    shopify?: boolean;
    payload: DomainPayload;
  }) => Promise<void>;
  release: () => void;
}

export interface LauncherDeps {
  cdnHost: string;
  fetchConfig: (url: string) => Promise<unknown>;
  /** False when this instance must stand down (another tracker owns the page, a crawler, SSR). */
  startTracker: (cfg: LauncherConfig) => boolean;
  /** Loads the second CDN file (choose); rejects when it does not load. */
  loadChoose: () => Promise<ChooseEntry>;
}

type Holder = {
  __INTEMPT_TOKEN__?: unknown;
  __intemptSource?: { token?: unknown; extra?: { shopify?: unknown } };
};

/**
 * Token source, in order: an injected `__INTEMPT_TOKEN__`, the last path segment of this script's
 * own URL, then the `token` of the older `__intemptSource` object (its other fields are ignored).
 *
 * `shopify` also comes from this script's own URL (`?shopify=true`, staging PR #308): the
 * shared `readBooleanParam` rules, so a bare `?shopify` opts in and `?shopify=false` does not.
 * The older object's `extra.shopify` still applies when the URL carries no such parameter.
 */
export function readLauncherConfig(
  win: Holder = window as unknown as Holder,
  scriptSrc: string | null = (
    document.currentScript as HTMLScriptElement | null
  )?.src ?? null,
): LauncherConfig | null {
  const legacy = win.__intemptSource;
  const url = (() => {
    try {
      return new URL(scriptSrc ?? '');
    } catch {
      return null;
    }
  })();
  const fromPath = url?.pathname.split('/').filter(Boolean).pop();
  const token = [win.__INTEMPT_TOKEN__, fromPath, legacy?.token].find(
    (t): t is string => isShortToken(t as string),
  );
  if (!token) return null;
  const fromUrl =
    url === null ? undefined : readBooleanParam(url.searchParams, 'shopify');
  const shopify = legacy?.extra?.shopify;
  return {
    token,
    shopify: fromUrl ?? (shopify === true || shopify === 'true' ? true : false),
  };
}

/**
 * The script-tag file: starts the tracker, loads the choose file and the source's config file in
 * parallel. Slots stay hidden until choose settles; every exit shows them as control (ANS-D16).
 */
export function runLauncher(cfg: LauncherConfig, deps: LauncherDeps): void {
  if (!deps.startTracker(cfg)) {
    log.debug('another tracker owns this page; launcher stands down');
    // Crawlers and localhost never define the element: without this, every child paints.
    controlOnly();
    return;
  }
  // Before any fetch: slots already in the page must not paint their children while the files load.
  hidePending();
  let entry: ChooseEntry | null = null;
  let settled = false;
  let exited = false;
  const toControl = (): void => {
    if (isVariantDefined()) entry?.release();
    else hideToControl();
  };
  const exit = (reason: string, level: 'debug' | 'warn'): void => {
    if (exited || settled) return;
    exited = true;
    log[level](`choose not started: ${reason}`);
    toControl();
  };
  // The cap runs from launch; a choose that settles later still governs the slots.
  setTimeout(() => {
    if (!settled) toControl();
  }, HIDE_CAP_MS);
  const choose = deps.loadChoose().then(
    (loaded) => {
      if (loaded.version !== CHOOSE_CONTRACT_VERSION) {
        exit('choose file version mismatch', 'warn');
        return null;
      }
      entry = loaded;
      return loaded;
    },
    () => {
      exit('choose file did not load', 'warn');
      return null;
    },
  );
  const config = loadDomainPayload({
    token: cfg.token,
    cdnHost: deps.cdnHost,
    fetchConfig: deps.fetchConfig,
  }).catch(() => null);
  void Promise.all([choose, config])
    .then(async ([loaded, payload]) => {
      if (!loaded || exited) return;
      if (!payload) {
        exit('config file missing or invalid; modification idle', 'warn');
        return;
      }
      // K1 (INT-8032 T6.2): with no experiences, flags or page patterns there is
      // nothing for modification to do — stay idle until the next reload/init.
      // Page patterns still start choose (product-view tracking); choose skips
      // the handshake and stream session itself when there are no experiences or flags.
      if (
        payload.experiences.length === 0 &&
        (payload.flags?.length ?? 0) === 0 &&
        (payload.pagePatterns?.length ?? 0) === 0
      ) {
        exit(
          'config has no experiences, flags or page patterns; modification idle',
          'debug',
        );
        return;
      }
      await loaded.init({
        token: cfg.token,
        shopify: cfg.shopify === true,
        payload,
      });
      settled = true;
      // A define that happened is governed by the element; otherwise the rule keeps control only.
      if (isVariantDefined()) clearHide();
      else controlOnly();
    })
    .catch(() => exit('choose init failed', 'warn'));
}

export function browserDeps(): LauncherDeps {
  const cdnHost = resolveCdnHost(undefined, EnvConfig.getCdnLink());
  return {
    cdnHost,
    fetchConfig: fetchJsonConfig,
    startTracker: (cfg) =>
      initTracker({ token: cfg.token, shopify: cfg.shopify }) !== null,
    loadChoose: () =>
      loadChooseFile(new URL(`v1/${CHOOSE_FILE}`, cdnHost).href),
  };
}

/** Injects the choose file; it sets its entry on window while it evaluates, and the entry is taken here. */
function loadChooseFile(url: string): Promise<ChooseEntry> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    const nonce = getSdkScriptNonce();
    if (nonce) script.nonce = nonce;
    script.onload = () => {
      const holder = window as unknown as Record<
        string,
        ChooseEntry | undefined
      >;
      const loaded = holder[CHOOSE_GLOBAL];
      delete holder[CHOOSE_GLOBAL];
      if (loaded) resolve(loaded);
      else reject(new Error('choose file loaded without its entry'));
    };
    script.onerror = () => reject(new Error('choose file failed to load'));
    (document.head ?? document.documentElement).appendChild(script);
  });
}
