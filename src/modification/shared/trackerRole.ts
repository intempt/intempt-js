import { SDK_VERSION } from '../../shared/version.ts';
import { getSharedStore } from './store.ts';

/**
 * Without this claim `exposeRendered` drops every exposure on the page (it needs an owning
 * tracker, contracts.md C-6.1). Claimed by the per-source launcher or the npm tracker entry,
 * never by core. False means another tracker owns the page, or there is no window (SSR).
 */
export function claimTrackerRole(): boolean {
  return getSharedStore().claimRole('tracker', SDK_VERSION);
}
