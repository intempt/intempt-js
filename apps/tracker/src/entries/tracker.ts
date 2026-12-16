import { IntemptJs } from '../intemptJs/intemptJs.ts';
import type { IntemptConfig } from '../intemptJs/types/intemptJs.types.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { claimTrackerRole } from '../modification/shared/trackerRole.ts';
import {
  extractStubPromises,
  extractStubQueue,
  removeStubScriptTag,
  replayQueuedCalls,
} from '../loaders/sdkLoader.ts';
import { isCrawlerPage } from '../guard/crawlerCheck.ts';
import { isLocalHost } from '../shared/localhostGuard.ts';
import { localStorageCache } from '../shared/storageHandler.ts';
import { isShortToken } from '../modification/shared/sourceAuth.ts';

export { claimTrackerRole };

/**
 * Every query parameter the script-tag snippet accepted, as a typed option (plan.md Decisions 8 Dec
 * item 82). `token` replaces `organization`, `project`, `source` and `key`: the short token is
 * opaque and the gateway resolves the ids from it (contracts.md C-7.2b), so none of the four is
 * offered here and a JWT or write key is refused.
 */
export interface TrackerOptions {
  token: string;
  shopify?: boolean;
  magento?: boolean;
  ignoreDnt?: boolean;
  piiScrubbing?: IntemptConfig['piiScrubbing'];
  autocapture?: IntemptConfig['autocapture'];
  useIpAddressForGeolocation?: boolean;
  apiHost?: string;
  allowBots?: boolean;
}

/**
 * `init({ token, ...options })`: the npm entry for bundler, SPA and SSR apps. On the server (no
 * `window`) it does nothing and returns null, so a shared module can call it unconditionally.
 */
export function init(options: TrackerOptions): IntemptJs | null {
  if (!isShortToken(options?.token)) {
    throw new Error(
      'intemptjs init: a short source `token` is required (24 characters, from the Intempt console).',
    );
  }
  if (typeof window === 'undefined') return null;
  const stubQueue = extractStubQueue();
  const stubPromises = extractStubPromises();
  const instance = initTracker(
    {
      token: options.token,
      shopify: options.shopify ?? false,
      magento: options.magento ?? false,
      ignore_dnt: options.ignoreDnt,
      piiScrubbing: options.piiScrubbing,
      autocapture: options.autocapture,
      useIpAddressForGeolocation: options.useIpAddressForGeolocation,
      apiHost: options.apiHost,
      allowBots: options.allowBots ?? false,
    },
    options.allowBots === true,
  );
  // The script-tag build replaces the snippet's stub with the instance; customer page code calls
  // window.intempt.track / consent, so the npm and launcher path must offer the same global.
  if (instance) {
    window.intempt = instance;
    if (stubQueue) {
      replayQueuedCalls(instance, stubQueue, stubPromises);
      removeStubScriptTag();
    }
  }
  return instance;
}

/**
 * npm `intempt-tracker` entry. Returns null when this instance must stand down, a crawler included. The ids sync is
 * installed before core starts so modification sees the first page event.
 */
export function initTracker(
  config: IntemptConfig,
  allowBots = false,
): IntemptJs | null {
  if ((!allowBots && isCrawlerPage()) || isLocalHost() || !claimTrackerRole()) {
    return null;
  }
  clearLegacyChangesKeys();
  startIdsSync(getSharedStore());
  return new IntemptJs(config);
}

/**
 * One-time sweep of the old core's `changes_<path>` localStorage keys (K2,
 * INT-8032 T6.8): nothing in the live SDK reads them, and pages that ran the
 * old bundle still carry them. The marker sits in the `intempt:` family so a
 * future store migration sweeps it too. When storage is unavailable the sweep
 * simply retries on the next load — harmless, and deliberately NOT hoisted to
 * a module-level flag, which would break pages hosting more than one bundle.
 * A cleanup failure must never block init.
 */
function clearLegacyChangesKeys(): void {
  const MARKER = 'intempt:legacy-changes-cleaned-v1';
  try {
    if (localStorageCache.get(MARKER) !== null) return;
    for (const key of localStorageCache.getAllKeys()) {
      if (key.startsWith('changes_')) localStorageCache.remove(key);
    }
    localStorageCache.set(MARKER, true);
  } catch {
    // Storage unavailable (private mode, quota): retry next load.
  }
}

export { IntemptJs };
export type { IntemptConfig };
