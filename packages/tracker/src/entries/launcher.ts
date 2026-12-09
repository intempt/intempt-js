import { claimTrackerRole } from '../modification/shared/trackerRole.ts';
import {
  configUrl,
  isDomainPayload,
} from '../modification/shared/configUrl.ts';
import type { DomainPayload } from '../modification/payload.types.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { createLogger } from '../shared/logger/logger.ts';

const log = createLogger('Launcher');

/**
 * contracts.md C-7.4: what the per-source file at `cdn.intempt.com/<token>` hands the launcher.
 * `extra` carries the legacy core switches that live in the embed query (shopify, magento, privacy).
 */
export interface SourceConfig {
  v: 1;
  organization: string;
  project: string;
  sourceId: string;
  writeKey: string;
  token: string;
  extra?: Record<string, string>;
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
  claimTracker: () => boolean;
  syncIds: () => void;
  inject: (src: string, onLoad?: () => void) => void;
  modification: () => ModificationGlobal | undefined;
}

export function isSourceConfig(value: unknown): value is SourceConfig {
  const c = value as Partial<SourceConfig> | null;
  return (
    !!c &&
    typeof c === 'object' &&
    c.v === 1 &&
    [c.organization, c.project, c.sourceId, c.writeKey, c.token].every(
      (f) => typeof f === 'string' && f !== '',
    )
  );
}

/**
 * Core reads org/project/source/key from its own script src query (the legacy embed form), so the
 * launcher rebuilds that URL; core itself stays unchanged. `source` is the param name, not `sourceId`.
 */
export function coreUrl(cfg: SourceConfig, cdnLink: string): string {
  const url = new URL(cdnLink);
  url.searchParams.set('organization', cfg.organization);
  url.searchParams.set('project', cfg.project);
  url.searchParams.set('source', cfg.sourceId);
  url.searchParams.set('key', cfg.writeKey);
  for (const [k, v] of Object.entries(cfg.extra ?? {})) {
    url.searchParams.set(k, v);
  }
  return url.href;
}

export { configUrl };

/**
 * Claims the tracker role and starts the ids sync BEFORE core so modification sees the first page
 * event, starts fetching the source's config file (plan.md item 96: no customer link tag, in
 * parallel with core and its handshake), then loads core. Modification loads once a valid v1
 * config file arrived; any other answer leaves core running alone. A second launcher on the page
 * stands down.
 */
export function runLauncher(cfg: SourceConfig, deps: LauncherDeps): void {
  if (!deps.claimTracker()) {
    log.debug('another tracker owns this page; launcher stands down');
    return;
  }
  deps.syncIds();
  const config = deps
    .fetchConfig(configUrl(cfg.token, deps.cdnLink))
    .catch((): unknown => null);
  let coreSettled = false;
  let startModification: (() => void) | null = null;
  // Core assigns window.intempt while its script evaluates and modification reads it once at init
  // (opt-in, variant()): two unordered async scripts lost that race on every cached reload.
  deps.inject(coreUrl(cfg, deps.cdnLink), () => {
    coreSettled = true;
    startModification?.();
  });
  void config.then((payload) => {
    if (!isDomainPayload(payload)) return;
    // An IIFE cannot code-split: modification is a sibling file of the launcher's CDN directory.
    const modUrl = new URL('modification.min.js', deps.cdnLink).href;
    startModification = () =>
      deps.inject(modUrl, () => {
        void deps.modification()?.init({
          token: cfg.token,
          shopify: Boolean(cfg.extra?.shopify),
          payload,
        });
      });
    if (coreSettled) startModification();
  });
}

export function browserDeps(nonce: string | undefined): LauncherDeps {
  return {
    cdnLink: EnvConfig.getCdnLink(),
    fetchConfig: async (url) => {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) return null;
      return res.json().catch(() => null);
    },
    claimTracker: claimTrackerRole,
    syncIds: () => void startIdsSync(getSharedStore()),
    inject: (src, onLoad) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      if (nonce) el.nonce = nonce;
      if (onLoad) el.onload = onLoad;
      el.onerror = () => {
        log.warn(`script failed to load: ${src}`);
        onLoad?.();
      };
      document.head.appendChild(el);
    },
    modification: () =>
      (window as Window & { IntemptModification?: ModificationGlobal })
        .IntemptModification,
  };
}
