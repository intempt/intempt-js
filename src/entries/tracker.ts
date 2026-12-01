import { IntemptJs } from '../intemptJs/intemptJs.ts';
import type { IntemptConfig } from '../intemptJs/types/intemptJs.types.ts';
import { SDK_VERSION } from '../shared/version.ts';
import { getSharedStore } from '../shared/store.ts';

/**
 * Without this claim `exposeRendered` drops every exposure on the page (it needs an owning
 * tracker, contracts.md C-6.1), so every path that starts tracking goes through it.
 * False means another tracker already owns the page, or there is no window (SSR).
 */
export function claimTrackerRole(): boolean {
  return getSharedStore().claimRole('tracker', SDK_VERSION);
}

/** npm `intempt-tracker` entry. Returns null when this instance must stand down. */
export function initTracker(config: IntemptConfig): IntemptJs | null {
  return claimTrackerRole() ? new IntemptJs(config) : null;
}

export { IntemptJs };
export type { IntemptConfig };
