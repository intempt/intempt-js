import { dispatchExposure } from './shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { isPreviewing } from './shared/preview.ts';
import { getSharedStore, type Store } from './shared/store.ts';
import { getAssignment } from './assignments.ts';
import {
  currentView,
  isNotApplicable,
  markRendered,
} from './targetingRuntime.ts';

const log = createLogger('Modification');

let exposed = new Set<string>();
let silenced = new Set<string>();
// A frequency-gated arm stays through a same-URL locationchange and re-renders: still one exposure.
let gated = new Set<string>();
let gatedView = '';

/** Row 61/402: live arm changes are new renders; dedupe is per (experience, arm) per page view. */
function exposureKey(store: Store, experienceId: string): string {
  const assignment = getAssignment(store, experienceId);
  if (!assignment) return `${experienceId}|control`;
  if (assignment.variantKey === null && assignment.variantId === null) {
    return `${experienceId}|control`;
  }
  return `${experienceId}|${assignment.variantId ?? ''}|${assignment.variantKey ?? ''}`;
}

if (typeof window !== 'undefined') {
  window.addEventListener('locationchange', () => {
    exposed = new Set();
    if (currentView() !== gatedView) gated = new Set();
  });
}

export function silenceExposure(experienceId: string): void {
  silenced.add(String(experienceId));
}

export function unsilenceExposure(experienceId: string): void {
  silenced.delete(String(experienceId));
}

/** Tests only. */
export function resetExposureDedupe(): void {
  exposed = new Set();
  silenced = new Set();
  gated = new Set();
}

/**
 * Announces that a block rendered the visitor's answer (a variant, or control when the
 * answer is null or absent). Posting it is the tracker's job, so without a tracker there
 * is nothing to announce to and no exposure is sent.
 */
export function exposeRendered(
  experienceId: string,
  source: 'block' = 'block',
  store: Store = getSharedStore(),
): boolean {
  if (isPreviewing(experienceId)) return false;
  if (silenced.has(experienceId)) return false;
  if (!store.hasRole('tracker')) {
    log.warn(`no tracker on this page; exposure for ${experienceId} not sent`);
    return false;
  }
  // Per visitor: after logOut the next one's exposures are their own.
  const dedupeKey =
    store.get('ids')?.profileId + exposureKey(store, experienceId);
  if (exposed.has(dedupeKey) || gated.has(dedupeKey)) return false;
  // Before the dedupe add: a suppressed call must not block a later applicable exposure on this page view.
  if (isNotApplicable(store, experienceId)) return false;
  exposed.add(dedupeKey);

  const assignment = getAssignment(store, experienceId);
  if (assignment?.variantKey) {
    if (markRendered(store, experienceId, assignment.variantKey)) {
      gated.add(dedupeKey);
      gatedView = currentView();
    }
  }
  const variantKey = assignment?.variantKey ?? null;
  dispatchExposure({
    experienceId,
    variantKey,
    ...(variantKey !== null && assignment?.variantId
      ? { variantId: assignment.variantId }
      : {}),
    source,
  });
  return true;
}
