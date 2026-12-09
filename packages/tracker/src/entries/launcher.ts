import {
  configUrl,
  isDomainPayload,
} from '../modification/shared/configUrl.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { init as initTracker } from './tracker.ts';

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

type ModificationGlobal = {
  init(args: {
    token: string;
    shopify?: boolean;
    payload?: DomainPayload;
  }): Promise<void>;
};

export interface LauncherDeps {
  cdnLink: string;
  fetchConfig: (url: string) => Promise<unknown>;
  /** False when this instance must stand down (another tracker owns the page, a crawler, SSR). */
  startTracker: (cfg: LauncherConfig) => boolean;
  inject: (src: string, onLoad?: () => void) => void;
  modification: () => ModificationGlobal | undefined;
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
 * Starts the tracker on the short-token route, fetches the source's config file in parallel and,
 * once a valid v1 file arrived, loads modification. The tracker is bundled here: the frozen core
 * only speaks the legacy long route and would need organization, project, source id and key.
 */
export function runLauncher(cfg: LauncherConfig, deps: LauncherDeps): void {
  if (!deps.startTracker(cfg)) {
    log.debug('another tracker owns this page; launcher stands down');
    return;
  }
  const config = deps
    .fetchConfig(configUrl(cfg.token, deps.cdnLink))
    .catch((): unknown => null);
  void config.then((payload) => {
    if (!isDomainPayload(payload)) return;
    // An IIFE cannot code-split: modification is a sibling file of the launcher's CDN directory.
    const modUrl = new URL('modification.min.js', deps.cdnLink).href;
    deps.inject(modUrl, () => {
      void deps.modification()?.init({
        token: cfg.token,
        shopify: cfg.shopify === true,
        payload,
      });
    });
  });
}

export { configUrl };

export function browserDeps(nonce: string | undefined): LauncherDeps {
  return {
    cdnLink: EnvConfig.getCdnLink(),
    fetchConfig: async (url) => {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) return null;
      return res.json().catch(() => null);
    },
    startTracker: (cfg) =>
      initTracker({ token: cfg.token, shopify: cfg.shopify }) !== null,
    inject: (src, onLoad) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      if (nonce) el.nonce = nonce;
      if (onLoad) el.onload = onLoad;
      el.onerror = () => log.warn(`script failed to load: ${src}`);
      document.head.appendChild(el);
    },
    modification: () =>
      (window as Window & { IntemptModification?: ModificationGlobal })
        .IntemptModification,
  };
}
