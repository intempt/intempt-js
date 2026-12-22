import type { Store } from './shared/store.ts';
import type { PayloadExperience } from './payload.types.ts';

type Mode = PayloadExperience['display'] | undefined;

function optedOut(store: Store): boolean {
  const c = store.get('consent');
  return Boolean(c && (c.optIn === false || c.dnt));
}

/** `always` (or a missing display) is never gated. `once_per_visit` keys on the tracker sessionId. */
export function shouldDisplay(
  store: Store,
  displayableId: string,
  mode: Mode,
): boolean {
  if (!mode || mode === 'always') return true;
  const entry = store.get('display')?.[displayableId];
  if (!entry) return true;
  if (mode === 'once') return !entry.once;
  const sessionId = store.get('ids')?.sessionId;
  return !(sessionId && entry.visit === sessionId);
}

/** An opted-out visitor gets no gate state at all, so nothing outlives their choice. */
export function markDisplayed(
  store: Store,
  displayableId: string,
  mode: Mode,
): void {
  if (!mode || mode === 'always' || optedOut(store)) return;
  const sessionId = store.get('ids')?.sessionId;
  if (mode === 'once_per_visit' && !sessionId) return;
  const display = { ...(store.get('display') ?? {}) };
  const entry = { ...(display[displayableId] ?? {}) };
  if (mode === 'once') entry.once = true;
  else entry.visit = sessionId;
  display[displayableId] = entry;
  store.set('display', display);
}
