import { IntemptJs } from '../intemptJs/intemptJs.ts';
import type { IntemptConfig } from '../intemptJs/types/intemptJs.types.ts';
import { startIdsSync } from '../modification/shared/coreIds.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { claimTrackerRole } from '../modification/shared/trackerRole.ts';

export { claimTrackerRole };

/**
 * npm `intempt-tracker` entry. Returns null when this instance must stand down. The ids sync is
 * installed before core starts so modification sees the first page event.
 */
export function initTracker(config: IntemptConfig): IntemptJs | null {
  if (!claimTrackerRole()) return null;
  startIdsSync(getSharedStore());
  return new IntemptJs(config);
}

export { IntemptJs };
export type { IntemptConfig };
