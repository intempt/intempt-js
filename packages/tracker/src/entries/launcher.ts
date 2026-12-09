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
  coreReady: () => Promise<void>;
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
  deps.inject(coreUrl(cfg, deps.cdnLink));
  void config.then(async (payload) => {
    if (!isDomainPayload(payload)) return;
    // Core's script load event fires before its async init assigns window.intempt, and
    // modification reads that once at init (opt-in, variant()): wait for the object, not the script.
    await deps.coreReady();
    // An IIFE cannot code-split: modification is a sibling file of the launcher's CDN directory.
    const modUrl = new URL('modification.min.js', deps.cdnLink).href;
    deps.inject(modUrl, () => {
      void deps.modification()?.init({
        token: cfg.token,
        shopify: Boolean(cfg.extra?.shopify),
        payload,
      });
    });
  });
}

/** Resolves when `window.intempt` exists, or after `timeoutMs` so a failed core cannot block modification. */
export function waitForCore(
  win: { intempt?: unknown } = window,
  timeoutMs = 3000,
  stepMs = 25,
): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = (): void => {
      if (win.intempt || Date.now() - started >= timeoutMs) return resolve();
      setTimeout(tick, stepMs);
    };
    tick();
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
      el.onerror = () => log.warn(`script failed to load: ${src}`);
      document.head.appendChild(el);
    },
    coreReady: () => waitForCore(),
    modification: () =>
      (window as Window & { IntemptModification?: ModificationGlobal })
        .IntemptModification,
  };
}
