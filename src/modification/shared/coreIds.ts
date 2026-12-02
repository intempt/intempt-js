import { getCookie } from '../../shared/storageHandler.ts';
import type { Store } from './store.ts';

/**
 * Core intempt.js exposes no id getter and stays unchanged, so the visitor ids are read from the
 * cookies it persists (`profileId`, `intempt_session`). The cookie-less in-memory fallback of the
 * core is private to its bundle, so a page that blocks cookies publishes no ids and modification
 * stays idle (S23 finding).
 */
export function readCoreIds(): { profileId: string; sessionId: string } | null {
  try {
    const profileId = getCookie('profileId')?.profileId ?? '';
    const raw = getCookie('intempt_session')?.intempt_session;
    const sessionId = raw
      ? ((JSON.parse(raw) as { id?: string }).id ?? '')
      : '';
    return profileId && sessionId ? { profileId, sessionId } : null;
  } catch {
    return null;
  }
}

/** The tracker owns the visitor ids; modification reads them from the shared store (C-6.1). */
export function publishIds(
  store: Store,
  ids: { profileId?: string; sessionId?: string },
  userId?: string,
): void {
  if (!ids.profileId || !ids.sessionId) return;
  const prev = store.get('ids');
  const nextUser = userId ?? prev?.userId;
  if (
    prev &&
    prev.profileId === ids.profileId &&
    prev.sessionId === ids.sessionId &&
    prev.userId === nextUser
  ) {
    return;
  }
  store.set('ids', {
    profileId: ids.profileId,
    sessionId: ids.sessionId,
    ...(nextUser ? { userId: nextUser } : {}),
  });
}

const SYNC_EVENTS = ['intempt:page', 'intempt:identify', 'intempt:event'];

/**
 * Publishes the ids now and again on every core event that can change them. `intempt:event`
 * carries the identified user on `identify`. Install it BEFORE core starts so the first page
 * event is seen. Returns the unsubscribe function.
 */
export function startIdsSync(store: Store): () => void {
  if (typeof document === 'undefined') return () => {};
  const sync = (e?: Event): void => {
    const ids = readCoreIds();
    if (!ids) return;
    const event = (
      e as CustomEvent<{ event?: { userId?: unknown } }> | undefined
    )?.detail?.event;
    publishIds(
      store,
      ids,
      typeof event?.userId === 'string' ? event.userId : undefined,
    );
  };
  sync();
  SYNC_EVENTS.forEach((name) => document.addEventListener(name, sync));
  return () =>
    SYNC_EVENTS.forEach((name) => document.removeEventListener(name, sync));
}
